/**
 * Nomination-pool reward event matching for Reward History.
 *
 * Pure: no RPC, no React. `useRewardHistory` supplies a block reader; everything
 * that decides *which* events count and *when* a scan may stop lives here so it
 * can be unit-tested.
 *
 * Why a per-era scan with a bounded range instead of a fixed 41-block window:
 * validator payouts land a variable number of blocks after the era boundary
 * (eras 1266–1268 paid at +41…+50), so the old +0…+40 window silently dropped
 * paid rewards. Reading each era's blocks once also removes the per-pool
 * re-reads that made scans slow. See docs/reward-block-index-proposal.md §4.1.
 *
 * Chain data is untrusted input: every field is parsed defensively and an
 * unparseable value is ignored rather than coerced into a number.
 */
import { netReinvested } from './rewardMath.js'
import { REWARD_SCAN_MAX, REWARD_SCAN_QUIET } from '../constants.js'

export { REWARD_SCAN_MAX, REWARD_SCAN_QUIET }

// ── Loose parsers (moved from useRewardHistory.js, behaviour unchanged) ─────

export function parseBigIntLoose(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null

  // Common codec JSON form for U128 on this chain is hex ("0x...").
  if (/^-?0x[0-9a-f]+$/i.test(s)) {
    try { return BigInt(s) } catch { return null }
  }

  // Decimal strings may include separators.
  const cleaned = s.replace(/[,_\s]/g, '')
  if (/^-?\d+$/.test(cleaned)) {
    try { return BigInt(cleaned) } catch { return null }
  }

  // Last-resort fallback for malformed strings with extra characters.
  const digitsOnly = cleaned.replace(/[^0-9-]/g, '')
  if (/^-?\d+$/.test(digitsOnly)) {
    try { return BigInt(digitsOnly) } catch { return null }
  }

  return null
}

export function toIntLoose(v) {
  if (v == null) return null
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'string') {
    const parsed = parseBigIntLoose(v)
    if (parsed == null) return null
    const n = Number(parsed)
    return Number.isFinite(n) ? Math.trunc(n) : null
  }
  if (typeof v === 'object') {
    if ('value' in v) return toIntLoose(v.value)
    if ('index' in v) return toIntLoose(v.index)
    if ('amount' in v) return toIntLoose(v.amount)
  }
  return null
}

export function toBigIntLoose(v) {
  if (v == null) return 0n
  if (typeof v === 'bigint') return v
  if (typeof v === 'number') return Number.isFinite(v) ? BigInt(Math.trunc(v)) : 0n
  if (typeof v === 'string') {
    return parseBigIntLoose(v) ?? 0n
  }
  if (Array.isArray(v)) {
    if (v.length >= 2) return toBigIntLoose(v[1])
    if (v.length === 1) return toBigIntLoose(v[0])
    return 0n
  }
  if (typeof v === 'object') {
    if ('amount' in v) return toBigIntLoose(v.amount)
    if ('value' in v) return toBigIntLoose(v.value)
    if ('commission' in v) return toBigIntLoose(v.commission)
    if (typeof v.toString === 'function') return toBigIntLoose(v.toString())
  }
  return 0n
}

export function eventField(obj, keys, fallback = null) {
  if (Array.isArray(obj)) {
    return fallback != null ? obj[fallback] : undefined
  }
  if (obj && typeof obj === 'object') {
    for (const k of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) return obj[k]
    }
  }
  return undefined
}

// ── Accumulator ────────────────────────────────────────────────────────────

/**
 * Per-era accumulator: one entry per pool the wallet held in that era.
 * `final` is set by `EraRewardsProcessed`, which carries the pool's total and
 * so overrides any `RewardPaid` sum.
 */
export function createEraAccumulator(poolIds) {
  const acc = new Map()
  for (const id of poolIds) acc.set(id, { reinvested: 0n, final: false, blocks: [] })
  return acc
}

/**
 * Route one block's events into the accumulator.
 *
 * @param {Array} records  polkadot-js `EventRecord`s or plain `{event:{section,method,data}}`
 * @param {number} era     only events whose `era` field equals this count
 * @param {Map} acc        from `createEraAccumulator`
 * @param {number} blockNumber recorded per matching pool for diagnostics
 * @returns {number} matching events in this block (for the quiet-stop rule)
 */
export function collectPoolRewards(records, era, acc, blockNumber) {
  let matches = 0
  for (const rec of records ?? []) {
    try {
      const ev = rec?.event ?? rec
      if (String(ev?.section ?? '') !== 'nominationPools') continue
      const method = String(ev?.method ?? '')
      if (method !== 'EraRewardsProcessed' && method !== 'RewardPaid') continue

      const data = ev?.data?.toJSON?.() ?? ev?.data ?? []
      const poolId = toIntLoose(eventField(data, ['pool_id', 'poolId'], 0))
      const evEra = toIntLoose(eventField(data, ['era', 'era_index', 'eraIndex'], 1))
      if (evEra !== era || !acc.has(poolId)) continue

      const entry = acc.get(poolId)
      matches++
      if (!entry.blocks.includes(blockNumber)) entry.blocks.push(blockNumber)

      if (method === 'EraRewardsProcessed') {
        entry.reinvested = toBigIntLoose(eventField(data, ['reinvested'], 2))
        entry.final = true
      } else if (!entry.final) {
        const reward = toBigIntLoose(eventField(data, ['reward'], 3))
        const commission = toBigIntLoose(eventField(data, ['commission'], 4))
        // Net of commission — see rewardMath.js for the on-chain semantics.
        entry.reinvested += netReinvested(reward, commission)
      }
    } catch {
      // A malformed event is skipped; it cannot be attributed to a pool.
    }
  }
  return matches
}

// ── Era scan driver ────────────────────────────────────────────────────────

/**
 * Scan one era's payout blocks for every wanted pool.
 *
 * Reads blocks `start … start + maxOffset` in order and stops early when every
 * pool is final, or every pool has matched and `quiet` consecutive blocks
 * since the last match held nothing for this era.
 *
 * Failure semantics (no silent zeros):
 *   - a block whose read throws is recorded in `failedBlocks` and does not
 *     count towards the quiet run;
 *   - if any block failed, every pool not already `final` is reported in
 *     `failed` — its sum may be missing a payout from the unread block;
 *   - a pool with no match and no failure is `unresolved` (not found in range).
 *
 * @param {object} p
 * @param {number} p.era
 * @param {number[]} p.poolIds
 * @param {number} p.start            first block of era+1 (the boundary)
 * @param {(blk:number)=>Promise<Array>} p.readBlockEvents  throws on failure
 * @param {AbortSignal} [p.signal]
 * @param {number} [p.maxOffset]
 * @param {number} [p.quiet]
 * @param {(blk:number, offset:number)=>void} [p.onBlock]
 * @returns {Promise<{rewards: Map<number,bigint>, blocks: Map<number,number[]>,
 *   failed: number[], unresolved: number[], failedBlocks: number[], lastBlock: number}>}
 */
export async function scanEraRewards({
  era, poolIds, start, readBlockEvents, signal,
  maxOffset = REWARD_SCAN_MAX, quiet = REWARD_SCAN_QUIET, onBlock,
}) {
  const acc = createEraAccumulator(poolIds)
  const failedBlocks = []
  let sinceLastMatch = 0
  let lastBlock = start - 1

  const allFinal = () => [...acc.values()].every(e => e.final)
  const allMatched = () => [...acc.values()].every(e => e.final || e.blocks.length > 0)

  for (let blk = start; blk <= start + maxOffset; blk++) {
    if (signal?.aborted) throw new Error('Aborted')
    lastBlock = blk

    let records
    try {
      records = await readBlockEvents(blk)
    } catch {
      if (signal?.aborted) throw new Error('Aborted')
      failedBlocks.push(blk)
      sinceLastMatch = 0
      onBlock?.(blk, blk - start)
      continue
    }

    const matches = collectPoolRewards(records, era, acc, blk)
    sinceLastMatch = matches > 0 ? 0 : sinceLastMatch + 1
    onBlock?.(blk, blk - start)

    if (allFinal()) break
    if (allMatched() && sinceLastMatch >= quiet) break
  }

  const rewards = new Map()
  const blocks = new Map()
  const failed = []
  const unresolved = []
  for (const [poolId, e] of acc) {
    blocks.set(poolId, e.blocks)
    if (!e.final && failedBlocks.length > 0) { failed.push(poolId); continue }
    if (!e.final && e.blocks.length === 0) { unresolved.push(poolId); continue }
    rewards.set(poolId, e.reinvested)
  }

  return { rewards, blocks, failed, unresolved, failedBlocks, lastBlock }
}
