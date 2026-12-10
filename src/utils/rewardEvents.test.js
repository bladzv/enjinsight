import { describe, it, expect } from 'vitest'
import {
  createEraAccumulator, collectPoolRewards, scanEraRewards,
  REWARD_SCAN_MAX, REWARD_SCAN_QUIET,
} from './rewardEvents.js'

const paid = (pool, era, reward, commission = null) =>
  ({ event: { section: 'nominationPools', method: 'RewardPaid', data: [pool, era, 'enStash', reward, commission] } })
const processed = (pool, era, reinvested) =>
  ({ event: { section: 'nominationPools', method: 'EraRewardsProcessed', data: [pool, era, reinvested] } })

describe('collectPoolRewards', () => {
  it('routes several pools in one block to their own totals', () => {
    const acc = createEraAccumulator([1, 2])
    const n = collectPoolRewards([paid(1, 10, '100'), paid(2, 10, '50'), paid(1, 10, '0x0a')], 10, acc, 7)
    expect(n).toBe(3)
    expect(acc.get(1).reinvested).toBe(110n)
    expect(acc.get(2).reinvested).toBe(50n)
    expect(acc.get(1).blocks).toEqual([7])
  })

  it('nets RewardPaid of commission and clamps at zero', () => {
    const acc = createEraAccumulator([1, 2])
    collectPoolRewards([
      paid(1, 10, '100', { beneficiary: 'enX', amount: '7' }),
      paid(2, 10, '5', { beneficiary: 'enX', amount: '9' }),
    ], 10, acc, 1)
    expect(acc.get(1).reinvested).toBe(93n)
    expect(acc.get(2).reinvested).toBe(0n)
  })

  it('lets EraRewardsProcessed override RewardPaid, before or after it', () => {
    const acc = createEraAccumulator([1])
    collectPoolRewards([paid(1, 10, '100'), processed(1, 10, '42'), paid(1, 10, '100')], 10, acc, 1)
    expect(acc.get(1)).toMatchObject({ reinvested: 42n, final: true })
  })

  it('ignores other eras, pools, pallets and malformed events', () => {
    const acc = createEraAccumulator([1])
    const n = collectPoolRewards([
      paid(1, 9, '100'),
      paid(3, 10, '100'),
      { event: { section: 'staking', method: 'Rewarded', data: [1, 10, '100'] } },
      { event: { section: 'nominationPools', method: 'RewardPaid', data: null } },
      null,
    ], 10, acc, 1)
    expect(n).toBe(0)
    expect(acc.get(1).reinvested).toBe(0n)
  })

  it('accepts named-field event data', () => {
    const acc = createEraAccumulator([1])
    collectPoolRewards([{ event: { section: 'nominationPools', method: 'RewardPaid',
      data: { poolId: 1, era: 10, reward: '100', commission: null } } }], 10, acc, 1)
    expect(acc.get(1).reinvested).toBe(100n)
  })
})

// Fake chain: payouts keyed by block number.
function reader(byBlock, { fail = [] } = {}) {
  const calls = []
  return {
    calls,
    read: async blk => {
      calls.push(blk)
      if (fail.includes(blk)) throw new Error('WebSocket is not connected')
      return byBlock[blk] ?? []
    },
  }
}

describe('scanEraRewards', () => {
  it('finds payouts past the old 41-block window', async () => {
    const r = reader({ 1041: [paid(1, 10, '500')], 1046: [paid(2, 10, '300')] })
    const res = await scanEraRewards({ era: 10, poolIds: [1, 2], start: 1000, readBlockEvents: r.read })
    expect(res.rewards.get(1)).toBe(500n)
    expect(res.rewards.get(2)).toBe(300n)
    expect(res.unresolved).toEqual([])
    expect(res.failed).toEqual([])
  })

  it('stops after the quiet run once every pool has matched', async () => {
    const r = reader({ 1041: [paid(1, 10, '1')], 1043: [paid(2, 10, '1')] })
    const res = await scanEraRewards({ era: 10, poolIds: [1, 2], start: 1000, readBlockEvents: r.read })
    expect(res.lastBlock).toBe(1043 + REWARD_SCAN_QUIET)
    expect(r.calls.length).toBe(44 + REWARD_SCAN_QUIET)
  })

  it('keeps summing a later payout for the same pool inside the quiet run', async () => {
    const r = reader({ 1041: [paid(1, 10, '1')], 1055: [paid(1, 10, '2')] })
    const res = await scanEraRewards({ era: 10, poolIds: [1], start: 1000, readBlockEvents: r.read })
    expect(res.rewards.get(1)).toBe(3n)
  })

  it('stops immediately when every pool is final', async () => {
    const r = reader({ 1002: [processed(1, 10, '9')] })
    const res = await scanEraRewards({ era: 10, poolIds: [1], start: 1000, readBlockEvents: r.read })
    expect(res.lastBlock).toBe(1002)
    expect(res.rewards.get(1)).toBe(9n)
  })

  it('reports a pool with no payout in range as unresolved, never zero', async () => {
    const r = reader({ 1041: [paid(1, 10, '1')] })
    const res = await scanEraRewards({ era: 10, poolIds: [1, 2], start: 1000, readBlockEvents: r.read })
    expect(res.unresolved).toEqual([2])
    expect(res.rewards.has(2)).toBe(false)
    expect(res.lastBlock).toBe(1000 + REWARD_SCAN_MAX)
  })

  it('fails every non-final pool when any block could not be read', async () => {
    const r = reader({ 1041: [paid(1, 10, '1'), processed(2, 10, '5')] }, { fail: [1050] })
    const res = await scanEraRewards({ era: 10, poolIds: [1, 2], start: 1000, readBlockEvents: r.read })
    expect(res.failed).toEqual([1])
    expect(res.rewards.get(2)).toBe(5n)
    expect(res.failedBlocks).toEqual([1050])
  })

  it('fails every pool when all blocks fail', async () => {
    const fail = Array.from({ length: REWARD_SCAN_MAX + 1 }, (_, i) => 1000 + i)
    const r = reader({}, { fail })
    const res = await scanEraRewards({ era: 10, poolIds: [1, 2], start: 1000, readBlockEvents: r.read })
    expect(res.failed).toEqual([1, 2])
    expect(res.unresolved).toEqual([])
  })

  it('honours abort', async () => {
    const ctl = new AbortController()
    ctl.abort()
    await expect(scanEraRewards({ era: 10, poolIds: [1], start: 1000, readBlockEvents: async () => [], signal: ctl.signal }))
      .rejects.toThrow('Aborted')
  })
})
