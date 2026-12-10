/**
 * useRewardHistory — Computes per-era staking rewards for a wallet address
 * directly from the Enjin archive node RPC.
 *
 * Mirrors the logic of staking-rewards-rpc.py:
 *  1. Load relay-era-reference.csv for era block boundaries.
 *  2. Connect to archive node WebSocket.
 *  3. Discover pool memberships from chain RPC (BondedPools + TokenAccounts).
 *     Optional history mode augments pool IDs from Subscan extrinsics.
 *  4. For each era × pool: read member balance + total pool supply via archive RPC.
 *  5. For each era: read the blocks after the era boundary once (up to
 *     REWARD_SCAN_MAX) and route NominationPools reward events to every pool
 *     the wallet held — see src/utils/rewardEvents.js. A pool with no payout
 *     in that range is skipped and reported, never counted as zero.
 *  6. Reward = (memberBalance × reinvested) / poolSupply.
 *     APY    = ((poolSupply + reinvested) / poolSupply)^365 − 1.
 */
import { useReducer, useCallback, useRef, useEffect } from 'react'
import {
  WS_CONNECT_TIMEOUT_MS,
  PLANCK_PER_ENJ,
  MAX_REWARD_ERA_SPAN,
  REWARD_SCAN_MAX,
  MAX_REWARD_RPC_CALLS,
} from '../constants.js'
import { WsProvider, ApiPromise } from '@polkadot/api'
import { validateWsEndpoint, buildTokenAccountKey, buildTokenKey, decodeCompactFirst, buildBondedPoolsPrefix, poolIdFromBondedPoolsKey, computePoolBondedAccountId, buildStakingLedgerKey, decodeStakingLedgerActive, TIMESTAMP_NOW_KEY, decodeTimestampMs } from '../utils/substrate.js'
import { scanEraRewards } from '../utils/rewardEvents.js'
import {
  fetchHistoricalPoolIds, fetchAllPools, delay, enqueueRequest,
  resetSubscanRequestCount, readSubscanRequestCount,
} from '../utils/api.js'
import { nowHHMMSS } from '../utils/format.js'
import { poolRate, memberEraReward } from '../utils/rewardMath.js'
import { SubstrateRPC } from '../utils/rpc.js'
import { loadEraCsvRows } from '../utils/eraCache.js'

// ── Constants ──────────────────────────────────────────────────────────────
const ARCHIVE_WSS    = 'wss://archive.relay.blockchain.enjin.io'
const COLLECTION_ID  = 1n          // sENJ multi-token collection
const ERAS_PER_YEAR  = 365
// Block reads during the payout scan: attempts per block before it counts as
// failed, and how long to wait for the event socket to come back after a drop
// (WsProvider retries the connection every WS_CONNECT_TIMEOUT_MS).
const BLOCK_READ_ATTEMPTS  = 3
const RECONNECT_WAIT_MS    = WS_CONNECT_TIMEOUT_MS * 3
const CSV_PATHS      = ['/relay-era-reference.csv']

// Rate-delta watchdog thresholds.
// A single era diverges legitimately when the pool's sENJ supply churns mid-era (members
// joining/exiting), so the systematic signal is the MEDIAN across all rows: a formula-level
// defect shifts every row the same way, whereas churn scatters in both directions.
//
// Calibrated against Enjin relaychain era 1000 (pools 14 and 17), where a ~2.5% supply drift
// produced divergences of +5.75% and −0.52%. A commission sign error shows ≈−13%, so 8% sits
// clear of observed churn while still catching that defect with margin.
const WATCHDOG_MEDIAN_WARN_PCT = 8   // |median| above this ⇒ likely systematic formula error
const WATCHDOG_ROW_WARN_PCT    = 25  // single-row divergence above this ⇒ likely missing events

// Staking.ActiveEra storage key: twox128("Staking") + twox128("ActiveEra")
// Used to query the current era index at any block hash.
// Verified against live Enjin relay chain (returns null with the Polkadot default).
const STAKING_ACTIVE_ERA_KEY = '0x5f3e4907f716ac89b6347d15ececedca487df464e44a534ba6b0cbb32407b587'

// Decode Staking.ActiveEra from raw storage bytes.
// Handles both:
//   - Option<ActiveEraInfo>: 0x01 + <u32 index> + ...
//   - direct struct encoding: <u32 index> + ...
function decodeActiveEraIndex(hex) {
  if (!hex || hex === '0x') return null
  const s = hex.startsWith('0x') ? hex.slice(2) : hex
  if (s.length < 8) return null

  const readU32LEAt = (byteOffset) => {
    const i = byteOffset * 2
    if (s.length < i + 8) return null
    const b0 = parseInt(s.slice(i, i + 2), 16)
    const b1 = parseInt(s.slice(i + 2, i + 4), 16)
    const b2 = parseInt(s.slice(i + 4, i + 6), 16)
    const b3 = parseInt(s.slice(i + 6, i + 8), 16)
    return ((b0) | (b1 << 8) | (b2 << 16) | (b3 * 16777216)) >>> 0
  }

  // Option::Some prefix
  const firstByte = parseInt(s.slice(0, 2), 16)
  if (firstByte === 0x01) {
    const v = readU32LEAt(1)
    if (v != null) return v
  }
  return readU32LEAt(0)
}

function toPosInt(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null
}

function parseHexU32(hex) {
  if (!hex || typeof hex !== 'string') return null
  const n = Number.parseInt(hex, 16)
  return Number.isFinite(n) ? n : null
}

function getEraRow(cache, era) {
  const idx = Number.parseInt(String(era), 10)
  if (!Number.isFinite(idx)) return null
  return cache?.[idx] ?? null
}

// ── Status ─────────────────────────────────────────────────────────────────
export const RH_STATUS = {
  IDLE:       'idle',
  LOADING:    'loading',
  DONE:       'done',
  STOPPED:    'stopped',
  ERROR:      'error',
}

// ── Formatting helper (module-level to avoid closure issues) ───────────────
function fmtEnj(planck) {
  if (planck === 0n) return '0.000000'
  const whole = planck / PLANCK_PER_ENJ
  const frac  = String(planck % PLANCK_PER_ENJ).padStart(18, '0').slice(0, 6)
  return `${whole.toLocaleString()}.${frac}`
}

// ── Reducer ────────────────────────────────────────────────────────────────
const initialState = {
  status:   RH_STATUS.IDLE,
  results:  [],        // [{era,poolId,poolLabel,memberBalance,poolSupply,reinvested,reward,accumulated,apy,eraStartBlock,eraStartDateUtc}]
  logs:     [],
  progress: null,      // {phases:[...]}
  csvCount: 0,
  errorMsg: null,
  // Era×pool rewards left out of `results`: [{era, poolId, poolLabel,
  // reason: 'not-found'|'read-failed', scanFrom, scanTo, estimatedReward?}]
  skipped:  [],
}

function reducer(state, action) {
  switch (action.type) {
    case 'START':
      return { ...initialState, status: RH_STATUS.LOADING, progress: action.payload }
    case 'CSV_LOADED':
      return { ...state, csvCount: action.count }
    case 'SET_PROGRESS':
      return { ...state, progress: action.payload }
    case 'SET_RESULTS':
      return { ...state, results: action.results }
    case 'LOG':
      // Uncapped — see TerminalLog, which windows what it renders.
      return { ...state, logs: [...state.logs, action.payload] }
    case 'DONE':
      return { ...state, status: RH_STATUS.DONE, results: action.results, skipped: action.skipped ?? [], progress: action.progress ?? state.progress }
    case 'STOP':
      return { ...state, status: RH_STATUS.STOPPED, progress: action.progress ?? state.progress }
    case 'ERROR':
      return { ...state, status: RH_STATUS.ERROR, errorMsg: action.msg, progress: null }
    case 'RESET':
      return { ...initialState }
    default:
      return state
  }
}

// ── Hook ───────────────────────────────────────────────────────────────────
export function useRewardHistory() {
  const [state, dispatch] = useReducer(reducer, initialState)
  const abortRef = useRef(null)
  // The AbortController alone only gates the checkpoint polls between awaits.
  // Without direct handles, stop() left the raw RPC issuing calls and the
  // polkadot-js provider auto-reconnecting in the background.
  const rpcRef = useRef(null)
  const eventApiRef = useRef(null)

  /** Abort the active run and tear down both transports. Safe to call repeatedly. */
  const teardown = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    try { rpcRef.current?.close() } catch { /* noop */ }
    rpcRef.current = null
    const handle = eventApiRef.current
    eventApiRef.current = null
    // close() is async; nothing awaits it here, but failures must not escape.
    if (handle?.close) Promise.resolve(handle.close()).catch(() => {})
  }, [])

  // Unmounting mid-scan previously left the archive socket and a full ApiPromise
  // alive, both dispatching into a reducer that no longer exists.
  useEffect(() => teardown, [teardown])

  const log = useCallback((level, message) => {
    dispatch({ type: 'LOG', payload: { id: Date.now() + Math.random(), ts: nowHHMMSS(), level, message } })
  }, [])

  // ── Load era CSV (localStorage-cached via eraCache) ──────────────────
  async function loadEraCSV() {
    for (const path of CSV_PATHS) {
      try {
        const rows = await loadEraCsvRows(path)
        const cache = {}
        let count = 0
        for (const row of rows) {
          const era = parseInt(row.era, 10);        if (isNaN(era)) continue
          const sb  = parseInt(row.start_block, 10); if (isNaN(sb)) continue
          const eb  = row.end_block ? parseInt(row.end_block, 10) : NaN
          cache[era] = {
            startBlock:     sb,
            endBlock:       isNaN(eb) ? null : eb,
            startBlockHash: row.start_block_hash   || null,
            startDateUtc:   row.start_datetime_utc || null,
            endDateUtc:     row.end_datetime_utc   || null,
          }
          count++
        }
        if (count === 0) continue
        dispatch({ type: 'CSV_LOADED', count })
        return { cache, path }
      } catch {}
    }
    return { cache: {}, path: null }
  }

  // ── Enumerate all bonded pool IDs from chain (NominationPools.BondedPools) ──────────────
  // Mirrors Python's api.query_map("NominationPools", "BondedPools").
  // Uses state_getKeysPaged to walk the storage map and extract pool IDs from keys.
  async function enumerateBondedPools(rpc, logFn, signal) {
    const prefix   = buildBondedPoolsPrefix()
    const poolIds  = []
    let startKey   = null
    const pageSize = 500
    try {
      while (true) {
        if (signal?.aborted) throw new Error('Aborted')
        const params = startKey
          ? [prefix, pageSize, startKey]
          : [prefix, pageSize]
        const keys = await rpc.call('state_getKeysPaged', params)
        if (!Array.isArray(keys) || keys.length === 0) break
        for (const k of keys) {
          const id = poolIdFromBondedPoolsKey(k)
          if (id !== null && !isNaN(id)) poolIds.push(id)
        }
        if (keys.length < pageSize) break
        startKey = keys[keys.length - 1]
        await delay(200)
      }
    } catch (e) {
      if (signal?.aborted) throw e
      logFn('WARN', `BondedPools RPC enumeration failed: ${e.message}`)
    }
    return poolIds
  }

  // ── Discover member pools (check sENJ balance at finalized chain head) ──────
  // Mirrors Python's find_member_pools(): checks MultiTokens.TokenAccounts for non-zero balance.
  // headHash is passed explicitly so the archive node receives an unambiguous block reference
  // (archive nodes return null for state_getStorage calls without a block hash).
  async function discoverMemberPools(rpc, allPools, address, headHash, logFn, signal) {
    logFn('INFO', `Checking sENJ balance in ${allPools.length} pool(s) at current chain head…`)
    const memberPools = []
    for (const pool of allPools) {
      if (signal?.aborted) throw new Error('Aborted')
      const key = buildTokenAccountKey(COLLECTION_ID, BigInt(pool.poolId), address)
      try {
        const queryParams = headHash ? [key, headHash] : [key]
        const raw = await rpc.call('state_getStorage', queryParams)
        const bal = decodeCompactFirst(raw)
        if (bal > 0n) {
          memberPools.push(pool)
          logFn('OK', `Pool #${pool.poolId} (${pool.metadata || 'unnamed'}): ${fmtEnj(bal)} sENJ (current chain head — era-start balances will be read per-era)`)
        }
      } catch (e) {
        logFn('WARN', `Pool #${pool.poolId}: balance check failed — ${e.message}`)
      }
    }
    return memberPools
  }

  async function openRpcEventApi(endpoint) {
    const provider = new WsProvider(endpoint, WS_CONNECT_TIMEOUT_MS)
    const api = await ApiPromise.create({
      provider,
      throwOnConnect: true,
      noInitWarn: true,
      noTelemetryWarn: true,
    })
    await api.isReady
    return {
      api,
      async close() {
        try { await api.disconnect() } catch {}
      },
    }
  }

  // Resolve once the event API's socket is back, or reject on timeout/abort.
  function waitForConnected(api, signal) {
    return new Promise((resolve, reject) => {
      if (api.isConnected) { resolve(); return }
      let timer = null
      const cleanup = () => {
        clearTimeout(timer)
        api.off?.('connected', onConnected)
        signal?.removeEventListener('abort', onAbort)
      }
      const onConnected = () => { cleanup(); resolve() }
      const onAbort = () => { cleanup(); reject(new Error('Aborted')) }
      timer = setTimeout(() => {
        cleanup()
        reject(new Error(`archive node did not reconnect within ${RECONNECT_WAIT_MS / 1000}s`))
      }, RECONNECT_WAIT_MS)
      api.on('connected', onConnected)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  // Read one block's events. A dropped socket used to fail every remaining
  // block of the run; now each read waits for the provider's auto-reconnect
  // and retries with backoff before the block counts as failed. The caller
  // (scanEraRewards) turns a failed block into failed pools, never into zero.
  async function readBlockEvents(api, blk, signal) {
    let lastError = null
    for (let attempt = 0; attempt < BLOCK_READ_ATTEMPTS; attempt++) {
      if (signal?.aborted) throw new Error('Aborted')
      try {
        if (!api.isConnected) await waitForConnected(api, signal)
        const blockHash = await api.rpc.chain.getBlockHash(blk)
        // `api.query.system.events.at(hash)` is the removed legacy form; the
        // supported equivalent is a decorated API at that block.
        const atBlock = await api.at(blockHash)
        return await atBlock.query.system.events()
      } catch (e) {
        if (signal?.aborted || e?.message === 'Aborted') throw new Error('Aborted', { cause: e })
        lastError = e
        if (attempt < BLOCK_READ_ATTEMPTS - 1) await delay(500 * 2 ** attempt)
      }
    }
    throw lastError ?? new Error(`could not read block ${blk}`)
  }

  async function eraAtBlock(rpc, blockNumber) {
    const bh = await rpc.call('chain_getBlockHash', [blockNumber])
    if (!bh || /^0x0+$/.test(bh)) return null
    const raw = await rpc.call('state_getStorage', [STAKING_ACTIVE_ERA_KEY, bh])
    return decodeActiveEraIndex(raw)
  }

  // Mirrors staking-rewards-rpc.py find_era_start_block()
  // loHint: supply a known lower block bound (e.g. previous era's start block) to
  // drastically shrink the search space and speed up convergence.
  async function findEraStartBlock(rpc, era, chainHead, signal, loHint = 1) {
    let lo = loHint > 1 ? loHint : 1
    let hi = chainHead
    let result = null

    while (lo <= hi) {
      if (signal?.aborted) throw new Error('Aborted')
      const mid = Math.floor((lo + hi) / 2)
      let midEra = null

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          midEra = await eraAtBlock(rpc, mid)
          break
        } catch {
          if (attempt < 2) await delay(1000)
        }
      }

      if (midEra == null) {
        lo = mid + 1
        continue
      }

      if (midEra < era) lo = mid + 1
      else if (midEra > era) hi = mid - 1
      else {
        result = mid
        hi = mid - 1
      }
    }

    if (result == null) return null

    while (result > 1) {
      if (signal?.aborted) throw new Error('Aborted')
      let prevEra = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          prevEra = await eraAtBlock(rpc, result - 1)
          break
        } catch {
          if (attempt < 2) await delay(1000)
        }
      }
      if (prevEra == null || prevEra !== era) break
      result -= 1
    }

    return result
  }

  // ── Main run ──────────────────────────────────────────────────────────
  const run = useCallback(async ({ address, startEra, endEra: endEraInput, endpoint, includeHistory = false }) => {
    // Abort any previous run before replacing the controller. Two overlapping
    // runs would otherwise interleave SET_RESULTS/DONE into the same reducer.
    teardown()

    const ctrl = new AbortController()
    abortRef.current = ctrl
    const signal = ctrl.signal
    resetSubscanRequestCount()
    let resolvedEndpoint  // always assigned before use, at validateWsEndpoint() below

    // endEra may be clamped to the current active era after connecting (mirrors Python)
    let endEra = endEraInput
    let eraRange = endEra - startEra + 1

    // Hard span ceiling, enforced here as well as in the UI — the component's
    // validation is advisory to any programmatic caller, and this tool had no
    // cost ceiling of its own before. Refuse rather than silently truncate: a
    // quietly shortened range would report rewards for eras the user did not
    // ask about and omit ones they did.
    if (!Number.isFinite(eraRange) || eraRange < 1) {
      dispatch({ type: 'ERROR', msg: 'Start era must be ≤ end era.' })
      return
    }
    if (eraRange > MAX_REWARD_ERA_SPAN) {
      dispatch({
        type: 'ERROR',
        msg: `Era span is limited to ${MAX_REWARD_ERA_SPAN} eras (requested ${eraRange}). Narrow the range and run again.`,
      })
      return
    }

    // Mutable phases array — avoids the functional-update anti-pattern with useReducer
    const phasesArr = [
      { key: 'csv',       label: 'Load Era Reference',       status: 'in_progress', total: 1, completed: 0 },
      { key: 'poolnames', label: 'Fetch Pool Names',         status: 'pending',     total: 1, completed: 0 },
      { key: 'connect',   label: 'Connect to Archive Node',  status: 'pending',     total: 1, completed: 0 },
      { key: 'pools',    label: 'Discover Pool Membership', status: 'pending',     total: 1,        completed: 0 },
      ...(includeHistory ? [{ key: 'history', label: 'Fetch Past Pool Interactions', status: 'pending', total: 1, completed: 0 }] : []),
      { key: 'balances', label: 'Query Era Balances',        status: 'pending',     total: eraRange, completed: 0 },
      { key: 'rewards',  label: 'Fetch Reinvested Amounts',  status: 'pending',     total: 0,        completed: 0 },
    ]

    const syncProgress = () =>
      dispatch({ type: 'SET_PROGRESS', payload: { phases: phasesArr.map(p => ({ ...p })) } })

    const patchPhase = (key, patch) => {
      const idx = phasesArr.findIndex(p => p.key === key)
      if (idx >= 0) phasesArr[idx] = { ...phasesArr[idx], ...patch }
    }

    dispatch({
      type: 'START',
      payload: { phases: phasesArr.map(p => ({ ...p })) },
    })

    // Local log helper that also dispatches
    const logFn = (level, message) => {
      dispatch({ type: 'LOG', payload: { id: Date.now() + Math.random(), ts: nowHHMMSS(), level, message } })
    }

    // Helpers to produce consistent phase-numbered log messages that match the
    // progress `phasesArr` order (so the log drawer and progress bar remain in sync).
    const phaseInfo = (key) => {
      const idx = phasesArr.findIndex(p => p.key === key)
      const label = (phasesArr[idx] && phasesArr[idx].label) || key
      return { idx, label }
    }
    const logPhase = (key, level = 'INFO', suffix = '') => {
      const { idx, label } = phaseInfo(key)
      const suf = suffix ? ` ${suffix}` : ''
      logFn(level, `─── Phase ${idx}: ${label}${suf} ───`)
    }

    let rpc = null
    let eventApiHandle = null

    try {
      resolvedEndpoint = validateWsEndpoint(endpoint || ARCHIVE_WSS)

      // ── Phase 0: Load CSV ────────────────────────────────────────────
      logPhase('csv', 'INFO')
      const { cache: eraCache, path: csvPath } = await loadEraCSV()
      const csvEras  = Object.keys(eraCache).map(Number)
      logFn('OK', `Era CSV: ${csvEras.length} era(s) loaded.`)
      if (csvPath) logFn('INFO', `Using CSV source: ${csvPath}`)
      patchPhase('csv', { status: 'completed', completed: 1 })
      patchPhase('poolnames', { status: 'in_progress' })
      syncProgress()
      if (signal.aborted) { dispatch({ type: 'STOP' }); return }

      // ── Phase 0.5: Fetch pool names from Subscan ──────────────────────
      logPhase('poolnames', 'INFO')
      const poolNameMap = new Map()  // poolId (number) -> name (string)
      try {
        const poolList = await enqueueRequest(() =>
          fetchAllPools('', signal, (pg, cnt) => logFn('INFO', `Pool names page ${pg}: ${cnt} pool(s) fetched.`))
        )
        for (const p of poolList) {
          const id   = Number(p?.pool_id)
          const name = String(p?.metadata ?? '').trim()
          if (id > 0 && name) poolNameMap.set(id, name)
        }
        logFn('OK', `Pool names fetched: ${poolNameMap.size} named pool(s).`)
      } catch (e) {
        if (signal.aborted) { dispatch({ type: 'STOP' }); return }
        logFn('WARN', `Pool name fetch failed: ${e.message} — pool names will show as IDs.`)
      }
      patchPhase('poolnames', { status: 'completed', completed: 1 })
      patchPhase('connect', { status: 'in_progress' })
      syncProgress()
      if (signal.aborted) { dispatch({ type: 'STOP' }); return }

      // ── Phase 1: Connect to archive ──────────────────────────────────
      logPhase('connect', 'INFO', `(${resolvedEndpoint})`)
      rpc = new SubstrateRPC(resolvedEndpoint, { concurrency: 3 })
      rpcRef.current = rpc
      signal.addEventListener('abort', () => { try { rpc.close() } catch { /* noop */ } }, { once: true })
      await rpc.connect()
      logFn('OK', 'Archive node connected.')

      // Fetch the current active era and clamp endEra — mirrors Python's
      //   if end_era > current_era: end_era = current_era
      let currentEra = null
      let headHash   = null    // saved for Phase 2 pool-membership queries
      let chainHead  = null
      try {
        headHash               = await rpc.call('chain_getFinalizedHead', [])
        const headHeader       = await rpc.call('chain_getHeader', [headHash])
        chainHead              = parseHexU32(headHeader?.number)
        const activeEraRaw = await rpc.call('state_getStorage', [STAKING_ACTIVE_ERA_KEY, headHash])
        currentEra = decodeActiveEraIndex(activeEraRaw)
        if (currentEra !== null) {
          logFn('INFO', `Current chain era: ${currentEra}`)
          if (endEra > currentEra) {
            logFn('WARN', `endEra clamped from ${endEra} to ${currentEra} (cannot query future eras)`)
            endEra = currentEra
          }
        }
      } catch (e) {
        logFn('WARN', `Could not fetch current era: ${e.message} — proceeding with requested endEra.`)
      }
      eraRange = endEra - startEra + 1

      patchPhase('connect', { status: 'completed', completed: 1 })
      patchPhase('pools', { status: 'in_progress' })
      syncProgress()
      if (signal.aborted) { dispatch({ type: 'STOP' }); return }

      // ── Phase 1.5: Resolve exact era boundaries ───────────────────────
      // Priority:
      //   1) If era exists in relay-era-reference.csv, trust its start_block/end_block.
      //   2) Otherwise use era-range-fetch.py-style binary search for start_block.
      //   3) Compute end_block as (start_block of next era - 1).
      for (let era = startEra; era <= endEra; era++) {
        const row = getEraRow(eraCache, era)
        if (!row) continue
        const sb = toPosInt(row.startBlock)
        const eb = toPosInt(row.endBlock)
        if (sb != null) row.startBlock = sb
        if (eb != null) {
          row.endBlock = eb
          // If next-era row is absent, derive its start from this CSV end.
          const next = getEraRow(eraCache, era + 1)
          if (!next) eraCache[era + 1] = {}
          if (toPosInt(getEraRow(eraCache, era + 1)?.startBlock) == null) {
            eraCache[era + 1].startBlock = eb + 1
          }
        } else {
          row.endBlock = null
        }
      }

      if (chainHead != null) {
        const missingStarts = []
        for (let era = startEra; era <= endEra + 1; era++) {
          if (toPosInt(getEraRow(eraCache, era)?.startBlock) == null) missingStarts.push(era)
        }
        if (missingStarts.length > 0) {
          logFn('WARN',
            `Era reference CSV is missing ${missingStarts.length} era(s) (${missingStarts[0]}–${missingStarts[missingStarts.length - 1]}). ` +
            `Resolving block boundaries via archive RPC — this may take extra time. ` +
            `Update relay-era-reference.csv to avoid this.`
          )
          logFn('INFO', `Finding exact start block for ${missingStarts.length} era(s) via RPC binary search…`)
        }

        for (const era of missingStarts) {
          if (signal.aborted) { dispatch({ type: 'STOP' }); return }
          if (currentEra !== null && era > currentEra + 1) {
            logFn('WARN', `Era ${era}: beyond queryable boundary (current era ${currentEra}).`)
            continue
          }

          // Seed lo from the previous era's known start block so the binary
          // search converges ~6× faster than starting from block 1.
          const prevRow = era > 1 ? getEraRow(eraCache, era - 1) : null
          const loHint  = toPosInt(prevRow?.startBlock) ?? 1
          const found = await findEraStartBlock(rpc, era, chainHead, signal, loHint)
          if (found == null) {
            logFn('WARN', `Era ${era}: start block not found on chain.`)
            continue
          }

          const existing = getEraRow(eraCache, era) || {}
          const hash = existing.startBlockHash || await rpc.call('chain_getBlockHash', [found]).catch(() => null)
          // The CSV carries each era's start date; an era resolved here needs it
          // read from Timestamp.Now at its start block, or the export's
          // era_date_utc column is left blank.
          let startDateUtc = existing.startDateUtc || null
          if (!startDateUtc && hash) {
            try {
              const ms = decodeTimestampMs(await rpc.call('state_getStorage', [TIMESTAMP_NOW_KEY, hash]))
              if (ms) startDateUtc = new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
            } catch (e) {
              if (signal.aborted) { dispatch({ type: 'STOP' }); return }
              logFn('INFO', `Era ${era}: start date unavailable (${e.message}); the date column stays blank.`)
            }
          }
          eraCache[era] = {
            ...existing,
            startBlock: found,
            startBlockHash: hash || existing.startBlockHash || null,
            startDateUtc,
            endBlock: toPosInt(existing.endBlock),
            endDateUtc: existing.endDateUtc || null,
          }

          // Same as era-range-fetch.py: when era N+1 start is known, era N end = start(N+1)-1.
          if (era > 1) {
            if (!getEraRow(eraCache, era - 1)) eraCache[era - 1] = {}
            if (toPosInt(getEraRow(eraCache, era - 1)?.endBlock) == null) {
              eraCache[era - 1].endBlock = found - 1
            }
          }

          logFn('INFO', `Era ${era}: start block ${found.toLocaleString()}`)
        }
      } else {
        logFn('WARN', 'Could not determine chain head; binary-search fallback skipped.')
      }

      // Final normalize pass: ensure each queried era has start_block and end_block.
      for (let era = startEra; era <= endEra; era++) {
        const row = getEraRow(eraCache, era) || {}
        const sb = toPosInt(row.startBlock)
        let eb = toPosInt(row.endBlock)
        if (sb == null) continue

        const nextStart = toPosInt(getEraRow(eraCache, era + 1)?.startBlock)
        if (eb == null && nextStart != null && nextStart > sb) {
          eb = nextStart - 1
        }

        eraCache[era] = {
          ...row,
          startBlock: sb,
          endBlock: eb,
        }

        if (eb != null) {
          if (!getEraRow(eraCache, era + 1)) eraCache[era + 1] = {}
          if (toPosInt(getEraRow(eraCache, era + 1)?.startBlock) == null) {
            eraCache[era + 1].startBlock = eb + 1
          }
        }
      }

      // ── Phase 2: Enumerate all bonded pools from chain, then discover membership ──────────
      // Mirrors Python: query NominationPools.BondedPools via RPC to get all pool IDs,
      // then check MultiTokens.TokenAccounts for the user's sENJ balance.
      logPhase('pools', 'INFO')
      const bondedPoolIds = await enumerateBondedPools(rpc, logFn, signal)
      if (signal.aborted) { dispatch({ type: 'STOP' }); return }

      let poolIdCount = bondedPoolIds.length
      logFn('INFO', `Chain reports ${poolIdCount} bonded pool(s).`)

      // Build the pool list solely from chain-enumerated IDs.
      // Enrich with names fetched in Phase 0.5.
      const allPools = bondedPoolIds.map(id => ({
        poolId:   id,
        metadata: poolNameMap.get(id) ?? '',
      }))

      if (!allPools.length) {
        dispatch({ type: 'ERROR', msg: 'No bonded nomination pools found on chain.' })
        return
      }

      const memberPools = await discoverMemberPools(rpc, allPools, address, headHash, logFn, signal)

      if (signal.aborted) { dispatch({ type: 'STOP' }); return }

      if (memberPools.length === 0 && !includeHistory) {
        logFn('WARN', 'No active sENJ balance found at chain head.')
        logFn('INFO', 'Enable "Include past pool interactions" to scan pools you have previously exited.')
        dispatch({ type: 'DONE', results: [] })
        return
      }

      if (memberPools.length === 0) {
        logFn('INFO', 'No active pool memberships at chain head. Scanning historical pools only…')
      } else {
        logFn('OK', `Active member of ${memberPools.length} pool(s): ${memberPools.map(p => `#${p.poolId}`).join(', ')}`)
      }
      patchPhase('pools', { status: 'completed', completed: 1 })

      // ── Optional: fetch historical pool interactions ───────────────────────
      if (includeHistory) {
        patchPhase('history', { status: 'in_progress' })
        syncProgress()
        logPhase('history', 'INFO')
        try {
          const histPoolIds = await enqueueRequest(() =>
            fetchHistoricalPoolIds(address, signal, (pg, cnt) => {
              logFn('INFO', `Extrinsics page ${pg + 1}: ${cnt} record(s) fetched.`)
            })
          )
          let added = 0
          for (const pid of histPoolIds) {
            const alreadyMember = memberPools.some(p => p.poolId === pid)
            if (!alreadyMember) {
              // Find pool metadata from allPools list
              const poolMeta = allPools.find(p => p.poolId === pid)
              if (poolMeta) {
                memberPools.push(poolMeta)
              } else {
                // Pool may have been destroyed; keep a stub with name from Subscan if available.
                memberPools.push({ poolId: pid, metadata: poolNameMap.get(pid) ?? '' })
              }
              logFn('INFO', `[HISTORICAL] Pool #${pid}: added from past interactions.`)
              added++
            }
          }
          logFn('OK', `Historical scan complete. ${added} additional pool(s) added (${memberPools.length} total).`)
          patchPhase('history', { status: 'completed', completed: 1 })
        } catch (e) {
          if (signal.aborted) { dispatch({ type: 'STOP' }); return }
          logFn('WARN', `Historical pool fetch failed: ${e.message} — proceeding with current pools only.`)
          patchPhase('history', { status: 'completed', completed: 1 })
        }
        syncProgress()
      }

      // ── Cost ceiling ──────────────────────────────────────────────────
      // Pool membership is only known now, so this is the first point the real
      // size of the sweep can be checked. Each era × pool costs two archive
      // reads (member balance + pool supply) and can add an event scan on top,
      // so the era-span cap alone does not bound it — a wallet in many pools
      // multiplies out. Mirrors useBalanceExplorer's MAX_RPC_CALLS pre-flight.
      const estimatedCalls = eraRange * memberPools.length * 2
      if (estimatedCalls > MAX_REWARD_RPC_CALLS) {
        logFn('ERR', `Estimated ${estimatedCalls.toLocaleString('en')} archive calls for ${eraRange} era(s) × ${memberPools.length} pool(s).`)
        dispatch({
          type: 'ERROR',
          msg: `Query would need about ${estimatedCalls.toLocaleString('en')} archive calls (max ${MAX_REWARD_RPC_CALLS.toLocaleString('en')}) for ${eraRange} era(s) across ${memberPools.length} pool(s). Narrow the era range and run again.`,
        })
        return
      }

      patchPhase('balances', { status: 'in_progress', total: eraRange * memberPools.length })
      syncProgress()

      // ── Phase 3: Query era balances via archive RPC ───────────────────
      logPhase('balances', 'INFO', `for ${eraRange} era(s) × ${memberPools.length} pool(s)`)

      const eraPoolData = []
      let balCompleted = 0

      for (let era = startEra; era <= endEra; era++) {
        if (signal.aborted) { dispatch({ type: 'STOP' }); return }

        const eraRow = getEraRow(eraCache, era)
        const eraStartBlock = toPosInt(eraRow?.startBlock)
        const eraEndBlock = toPosInt(eraRow?.endBlock)
        const eraEndBoundary = eraEndBlock != null ? eraEndBlock + 1 : toPosInt(getEraRow(eraCache, era + 1)?.startBlock)

        if (eraStartBlock != null && eraEndBlock != null) {
          logFn('INFO', `Era ${era}: CSV boundaries start ${eraStartBlock}, end ${eraEndBlock} (scan starts ${eraEndBlock + 1}).`)
        }

        if (eraStartBlock == null || eraEndBoundary == null) {
          logFn('WARN', `Era ${era}: missing exact era boundary block(s), skipping.`)
          balCompleted += memberPools.length
          patchPhase('balances', { completed: balCompleted })
          syncProgress()
          continue
        }

        const derivedEnd = eraEndBlock != null ? eraEndBlock : (eraEndBoundary - 1)
        logFn('INFO', `Era ${era}: using block range ${eraStartBlock}-${derivedEnd} (scan window starts at ${eraEndBoundary})`)

        let blockHash = eraRow?.startBlockHash ?? null

        if (!blockHash) {
          try {
            blockHash = await rpc.call('chain_getBlockHash', [eraStartBlock])
            if (blockHash) {
              eraCache[era] = { ...(eraCache[era] || {}), startBlockHash: blockHash }
            }
          } catch (e) {
            logFn('WARN', `Era ${era}: failed to get block hash — ${e.message}`)
          }
        }

        if (!blockHash) {
          logFn('WARN', `Era ${era}: no block hash available — skipping.`)
          balCompleted += memberPools.length
          patchPhase('balances', { completed: balCompleted })
          syncProgress()
          continue
        }

        for (const pool of memberPools) {
          if (signal.aborted) { dispatch({ type: 'STOP' }); return }

          let memberBalance = 0n
          try {
            const key = buildTokenAccountKey(COLLECTION_ID, BigInt(pool.poolId), address)
            const raw = await rpc.call('state_getStorage', [key, blockHash])
            memberBalance = decodeCompactFirst(raw)
          } catch (e) {
            logFn('WARN', `Era ${era} Pool #${pool.poolId}: balance error — ${e.message}`)
          }

          let poolSupply = 0n
          if (memberBalance > 0n) {
            try {
              const key = buildTokenKey(COLLECTION_ID, BigInt(pool.poolId))
              const raw = await rpc.call('state_getStorage', [key, blockHash])
              poolSupply = decodeCompactFirst(raw)
            } catch (e) {
              logFn('WARN', `Era ${era} Pool #${pool.poolId}: supply error — ${e.message}`)
            }
          }

          // Fetch Staking.Ledger for the pool's bonded account to get exact activeStake.
          // activeStake is the actual ENJ bonded — used as APY denominator for accuracy.
          let activeStake = 0n
          if (memberBalance > 0n && poolSupply > 0n) {
            try {
              const bondedIdHex = computePoolBondedAccountId(pool.poolId)
              const ledgerKey   = buildStakingLedgerKey(bondedIdHex)
              const ledgerRaw   = await rpc.call('state_getStorage', [ledgerKey, blockHash])
              activeStake = decodeStakingLedgerActive(ledgerRaw)
            } catch {
              // non-fatal: fallback to poolSupply-based APY below
            }
          }

          if (memberBalance > 0n && poolSupply > 0n) {
            eraPoolData.push({
              era,
              pool,
              memberBalance,
              poolSupply,
              activeStake,
              blockHash,
              startBlock:   eraStartBlock,
              endBlock:     eraEndBlock,
              eraEndBoundary,
              startDateUtc: eraRow?.startDateUtc ?? null,
            })
            logFn('INFO', `Era ${era} Pool #${pool.poolId}: member ${fmtEnj(memberBalance)} / supply ${fmtEnj(poolSupply)} sENJ`)
          } else if (memberBalance === 0n) {
            logFn('INFO', `Era ${era} Pool #${pool.poolId}: not a member at era start — skipping.`)
          }

          balCompleted++
          patchPhase('balances', { completed: balCompleted })
          syncProgress()
        }
      }

      if (signal.aborted) { dispatch({ type: 'STOP' }); return }

      patchPhase('balances', { status: 'completed' })
      patchPhase('rewards', { status: 'in_progress', total: eraPoolData.length })
      syncProgress()

      // Open a dedicated polkadot-js API client for runtime event decoding via RPC.
      // This keeps reward scanning RPC-only (no Subscan events).
      eventApiHandle = await openRpcEventApi(resolvedEndpoint)
      eventApiRef.current = eventApiHandle
      // WsProvider reconnects on its own; only an explicit disconnect stops it.
      signal.addEventListener('abort', () => {
        Promise.resolve(eventApiHandle.close?.()).catch(() => {})
      }, { once: true })

      // ── Phase 4: Scan reward payouts, one pass per era ──────────────────
      // Every pool the wallet held in an era is paid in the same stretch of
      // blocks after the era boundary, so each era's blocks are read once and
      // events are routed by pool (src/utils/rewardEvents.js). The old per-pool
      // fixed 41-block window both re-read the same blocks per pool and missed
      // payouts landing later than +40 (eras 1266–1268 paid at +41…+50).
      logPhase('rewards', 'INFO', `for ${eraPoolData.length} era+pool pair(s), up to ${REWARD_SCAN_MAX} blocks per era`)
      const results = []
      const accumulatedByPool = {}
      // Counts era+pool pairs whose payout blocks could not all be read, so a
      // partial scan cannot be mistaken for a complete one at the end.
      let rewardFetchFailures = 0
      const skipped = []

      const pairsByEra = new Map()
      for (const d of eraPoolData) {
        if (!pairsByEra.has(d.era)) pairsByEra.set(d.era, [])
        pairsByEra.get(d.era).push(d)
      }

      let rewardsCompleted = 0
      for (const [era, pairs] of pairsByEra) {
        if (signal.aborted) { dispatch({ type: 'STOP' }); return }

        const scanFrom = pairs[0].eraEndBoundary
        let scan
        try {
          scan = await scanEraRewards({
            era,
            poolIds: pairs.map(d => d.pool.poolId),
            start: scanFrom,
            signal,
            readBlockEvents: blk => readBlockEvents(eventApiHandle.api, blk, signal),
          })
        } catch (e) {
          // scanEraRewards records read failures per block and only throws on abort.
          if (signal.aborted || e.message === 'Aborted') { dispatch({ type: 'STOP' }); return }
          throw e
        }
        const scanTo = scan.lastBlock

        if (scan.failedBlocks.length > 0) {
          logFn('WARN',
            `Era ${era}: ${scan.failedBlocks.length} block(s) in ${scanFrom}-${scanTo} could not be read after ` +
            `${BLOCK_READ_ATTEMPTS} attempts (first: ${scan.failedBlocks[0]}).`)
        } else {
          logFn('INFO', `Era ${era}: payout blocks ${scanFrom}-${scanTo} scanned (+0…+${scanTo - scanFrom}).`)
        }

        for (const d of pairs) {
          const { pool, memberBalance, poolSupply, activeStake, startBlock, startDateUtc } = d
          const poolLabel = pool.metadata ? `#${pool.poolId} — ${pool.metadata}` : `#${pool.poolId}`

          if (scan.failed.includes(pool.poolId)) {
            rewardFetchFailures++
            skipped.push({ era, poolId: pool.poolId, poolLabel, reason: 'read-failed', scanFrom, scanTo })
            logFn('WARN',
              `Era ${era} Pool #${pool.poolId}: reward data incomplete — ${scan.failedBlocks.length} unreadable block(s) ` +
              `in ${scanFrom}-${scanTo}. This row is omitted, not zero.`)
            continue
          }
          if (scan.unresolved.includes(pool.poolId)) {
            skipped.push({ era, poolId: pool.poolId, poolLabel, reason: 'not-found', scanFrom, scanTo })
            logFn('WARN',
              `Era ${era} Pool #${pool.poolId}: no payout found in blocks ${scanFrom}-${scanTo} ` +
              `(expected range +0…+${REWARD_SCAN_MAX}). This row is skipped.`)
            continue
          }

          const reinvested = scan.rewards.get(pool.poolId) ?? 0n
          const offsets = (scan.blocks.get(pool.poolId) ?? []).map(b => `+${b - scanFrom}`).join(', ')
          if (reinvested === 0n) {
            logFn('INFO', `Era ${era} Pool #${pool.poolId}: payout event(s) at ${offsets} net to 0 ENJ after commission — no row.`)
            continue
          }

          // reward = (memberBalance × reinvested) / poolSupply
          const reward = (memberBalance * reinvested) / poolSupply

          // APY: use activeStake (actual ENJ bonded) as denominator when available.
          // Fallback to poolSupply (sENJ points) if ledger fetch failed.
          // Compute via scaled BigInt division to avoid Number precision loss.
          const RATIO_PREC = 1_000_000_000n
          const apyDenom = activeStake > 0n ? activeStake : poolSupply
          const perEraGainScaled = apyDenom > 0n ? (reinvested * RATIO_PREC) / apyDenom : 0n
          const ratio = 1 + Number(perEraGainScaled) / Number(RATIO_PREC)
          const apy   = (Math.pow(ratio, ERAS_PER_YEAR) - 1) * 100

          accumulatedByPool[pool.poolId] = (accumulatedByPool[pool.poolId] ?? 0n) + reward

          results.push({
            era,
            poolId:       pool.poolId,
            poolLabel,
            memberBalance,
            poolSupply,
            activeStake,
            reinvested,
            reward,
            accumulated:  accumulatedByPool[pool.poolId],
            apy,
            eraStartBlock:   startBlock,
            eraStartDateUtc: startDateUtc,
          })
          logFn('OK', `Era ${era} Pool #${pool.poolId}: reward ${fmtEnj(reward)} ENJ (APY ~${apy.toFixed(2)}%, paid at ${offsets})`)
        }

        dispatch({ type: 'SET_RESULTS', results: [...results] })
        rewardsCompleted += pairs.length
        patchPhase('rewards', { completed: rewardsCompleted })
        syncProgress()
      }

      patchPhase('rewards', { status: 'completed' })
      syncProgress()

      // ── Post-process: rolling APY (15-era window, per pool) ──────────────
      const ROLLING_WINDOW = 15
      const RATIO_PREC2 = 1_000_000_000n
      const rowsByPool = {}
      for (const r of results) {
        if (!rowsByPool[r.poolId]) rowsByPool[r.poolId] = []
        rowsByPool[r.poolId].push(r)
      }
      for (const rows of Object.values(rowsByPool)) {
        rows.sort((a, b) => a.era - b.era)
        for (let i = 0; i < rows.length; i++) {
          const window = rows.slice(Math.max(0, i - ROLLING_WINDOW + 1), i + 1)
          const windowRatio = window.reduce((prod, r) => {
            const denom = (r.activeStake > 0n ? r.activeStake : r.poolSupply)
            const gainScaled = denom > 0n ? (r.reinvested * RATIO_PREC2) / denom : 0n
            return prod * (1 + Number(gainScaled) / Number(RATIO_PREC2))
          }, 1)
          rows[i].rollingApy = (Math.pow(windowRatio, ERAS_PER_YEAR / window.length) - 1) * 100
        }
      }

      // ── Post-process: rate-delta watchdog ────────────────────────────────
      // Two independent routes to a member's era reward should agree:
      //   (a) pro-rata   : memberBalance × reinvested ÷ poolSupply   ← the displayed value
      //   (b) rate-delta : memberBalance × changeInRate ÷ 1e18
      // (b) reads only on-chain state (bonded stake and point supply), so unlike (a) it cannot
      // misinterpret commission semantics. Systematic disagreement therefore flags a
      // formula-level defect — precisely the class of bug where commission was added instead of
      // subtracted, inflating (a) by ~15%. See src/utils/rewardMath.js.
      //
      // IMPORTANT: era N's reward is bonded at the N/N+1 boundary, so the rate movement it causes
      // is rate(start of N+1) − rate(start of N). The SUCCESSOR era's rate is required, not the
      // predecessor's. Balances here are all read at each era's start block.
      try {
        // Rates come from every era×pool the wallet held, not only rows with a
        // reward, so a skipped pair can still be explained below.
        const rateByKey = new Map()
        for (const d of eraPoolData) {
          // activeStake === 0n means the staking-ledger read failed — rate is unknown, not zero.
          if (d.activeStake > 0n && d.poolSupply > 0n) {
            rateByKey.set(`${d.pool.poolId}:${d.era}`, poolRate(d.activeStake, d.poolSupply))
          }
        }

        // Rows at the top of the requested range have no successor among the scanned eras.
        // Fetch that one extra era's pool-level state (2 reads per pool, no member balance
        // needed). Era endEra+1's boundary was already resolved into eraCache earlier.
        const succEra  = endEra + 1
        const succHash = getEraRow(eraCache, succEra)?.startBlockHash ?? null
        const succPoolIds = [...new Set(eraPoolData.filter(d => d.era === endEra).map(d => d.pool.poolId))]

        if (succHash) {
          for (const poolId of succPoolIds) {
            if (signal.aborted) break
            try {
              const sRaw    = await rpc.call('state_getStorage', [buildTokenKey(COLLECTION_ID, BigInt(poolId)), succHash])
              const sSupply = decodeCompactFirst(sRaw)
              const lRaw    = await rpc.call('state_getStorage', [buildStakingLedgerKey(computePoolBondedAccountId(poolId)), succHash])
              const sActive = decodeStakingLedgerActive(lRaw)
              if (sSupply > 0n && sActive > 0n) {
                rateByKey.set(`${poolId}:${succEra}`, poolRate(sActive, sSupply))
              }
            } catch {
              // non-fatal: this era/pool simply goes unchecked
            }
          }
        }

        const divergencesBps = []
        let compared = 0
        let unchecked = 0

        for (const r of results) {
          const cur = rateByKey.get(`${r.poolId}:${r.era}`)
          const nxt = rateByKey.get(`${r.poolId}:${r.era + 1}`)
          // No successor rate (member exited, ledger read failed, or era outside range).
          if (cur === undefined || nxt === undefined) { unchecked++; continue }

          const changeInRate = nxt - cur
          // Non-positive movement: slash era or flat era. memberEraReward clamps to 0, so a
          // comparison here would be meaningless rather than informative.
          if (changeInRate <= 0n) { unchecked++; continue }

          const rateDeltaReward = memberEraReward(r.memberBalance, changeInRate)
          r.rewardRateDelta = rateDeltaReward   // diagnostic only; not part of the export schema

          if (r.reward === 0n || rateDeltaReward === 0n) { unchecked++; continue }

          // Signed divergence in basis points, exact BigInt math (no Number precision loss).
          // A commission sign error makes the displayed value too high ⇒ negative divergence.
          const bps = Number(((rateDeltaReward - r.reward) * 10_000n) / r.reward)
          divergencesBps.push(bps)
          compared++

          const absPct = Math.abs(bps) / 100
          if (absPct >= WATCHDOG_ROW_WARN_PCT) {
            logFn('WARN',
              `Era ${r.era} Pool #${r.poolId}: reward cross-check differs by ${absPct.toFixed(1)}% ` +
              `(shown ${fmtEnj(r.reward)} vs rate-derived ${fmtEnj(rateDeltaReward)} ENJ). ` +
              `Likely a second payout outside the ${REWARD_SCAN_MAX}-block expected range, or mid-era pool churn.`)
          }
        }

        // Skipped pairs have no row to compare, so the check above cannot see
        // them. Use the same rate movement to say whether a reward was paid
        // (and roughly how much) or whether the pool simply earned nothing yet.
        for (const sk of skipped) {
          const cur = rateByKey.get(`${sk.poolId}:${sk.era}`)
          const nxt = rateByKey.get(`${sk.poolId}:${sk.era + 1}`)
          const held = eraPoolData.find(d => d.era === sk.era && d.pool.poolId === sk.poolId)
          if (cur === undefined || nxt === undefined || !held) {
            logFn('INFO', `Era ${sk.era} Pool #${sk.poolId}: cannot estimate the skipped reward (no pool rate for era ${sk.era + 1}).`)
            continue
          }
          const delta = nxt - cur
          if (delta > 0n) {
            sk.estimatedReward = memberEraReward(held.memberBalance, delta)
            logFn('WARN',
              `Era ${sk.era} Pool #${sk.poolId}: stake grew by ≈${fmtEnj(sk.estimatedReward)} ENJ but ` +
              (sk.reason === 'read-failed'
                ? `blocks ${sk.scanFrom}-${sk.scanTo} could not all be read; skipped.`
                : `no payout was found in blocks ${sk.scanFrom}-${sk.scanTo}; skipped (paid outside the expected range).`))
          } else {
            logFn('INFO', `Era ${sk.era} Pool #${sk.poolId}: pool rate did not rise into era ${sk.era + 1} — likely no payout yet, or no reward this era.`)
          }
        }

        if (compared > 0) {
          const sorted = [...divergencesBps].sort((a, b) => a - b)
          const mid = Math.floor(sorted.length / 2)
          const medianBps = sorted.length % 2 === 0
            ? (sorted[mid - 1] + sorted[mid]) / 2
            : sorted[mid]
          const medianPct = medianBps / 100

          logFn('INFO',
            `Reward cross-check: ${compared} row(s) verified against on-chain rate movement, ` +
            `${unchecked} not checkable. Median divergence ${medianPct >= 0 ? '+' : ''}${medianPct.toFixed(2)}%.`)

          if (Math.abs(medianPct) > WATCHDOG_MEDIAN_WARN_PCT) {
            logFn('WARN',
              `Reward figures diverge systematically from on-chain rate movement ` +
              `(median ${medianPct >= 0 ? '+' : ''}${medianPct.toFixed(2)}%). Two independent methods ` +
              `should agree; a consistent gap suggests a reward-formula defect rather than pool churn. ` +
              `A commission sign error shows ≈−13%.`)
          }
        } else if (unchecked > 0) {
          // Most likely cause: every Staking.Ledger read returned empty, so activeStake is 0n for
          // every row and no rate can be formed. That failure is otherwise completely silent —
          // state_getStorage returns null for a missing key and the decoder yields 0n — so name it.
          const noLedger = results.every(r => r.activeStake === 0n)
          logFn('WARN',
            `Reward cross-check could not run (${unchecked} row(s) skipped)` +
            (noLedger
              ? ': the pool bonded-account staking ledger read returned empty for every row, so APY '
                + 'is using the sENJ supply fallback rather than bonded ENJ.'
              : '.'))
        }
      } catch (e) {
        // The watchdog must never break a completed scan.
        logFn('INFO', `Reward cross-check skipped — ${e.message}`)
      }

      const total = results.reduce((s, r) => s + r.reward, 0n)
      logFn('OK', `─── Done. ${results.length} era+pool record(s). Grand total: ${fmtEnj(total)} ENJ ───`)
      if (rewardFetchFailures > 0) {
        logFn(
          'WARN',
          `${rewardFetchFailures} era+pool pair(s) could not be read and are missing from this total — it is a lower bound, not a complete figure.`,
        )
      }
      const notFound = skipped.filter(sk => sk.reason === 'not-found').length
      if (notFound > 0) {
        logFn(
          'WARN',
          `${notFound} reward(s) skipped: payout not found in the expected block range (+0…+${REWARD_SCAN_MAX}). The total is a lower bound.`,
        )
      }
      logFn('INFO', `${readSubscanRequestCount()} Subscan requests used this run.`)
      dispatch({ type: 'DONE', results, skipped })

    } catch (e) {
      if (signal.aborted || e.message === 'Aborted') {
        dispatch({ type: 'STOP' })
      } else {
        logFn('ERR', `Fatal error: ${e.message}`)
        dispatch({ type: 'ERROR', msg: e.message })
      }
    } finally {
      try { await eventApiHandle?.close?.() } catch { /* noop */ }
      rpc?.close()
      // Only release refs this run still owns — a newer run may have replaced them.
      if (rpcRef.current === rpc) rpcRef.current = null
      if (eventApiRef.current === eventApiHandle) eventApiRef.current = null
      if (abortRef.current === ctrl) abortRef.current = null
    }
    // findEraStartBlock/readBlockEvents (and everything they call:
    // eraAtBlock, waitForConnected) are
    // pure — parameter-driven only, no closure over hook state/props/refs — so
    // they cannot go stale despite being recreated on every render. Adding them
    // here would only make `run` itself unstable across every render for no
    // correctness benefit. The correct long-term fix is hoisting them to module
    // scope so they are actually reference-stable too; deferred as a larger,
    // separate change rather than folded into this lint pass.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teardown])

  const stop = useCallback(() => {
    teardown()
    dispatch({ type: 'STOP' })
  }, [teardown])

  const reset = useCallback(() => {
    teardown()
    dispatch({ type: 'RESET' })
  }, [teardown])

  return { ...state, run, stop, reset, log }
}
