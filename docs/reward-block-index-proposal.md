# Proposal: Reward Block Index — faster reward scans and next-payout prediction

| | |
|---|---|
| **Status** | Step 1 (per-era scan) **implemented** 2026-12-11 with a 200-block bounded range; Steps 2–3 proposed |
| **Date** | 2026-12-11 |
| **Affects** | Reward History (scan speed and accuracy), era reference data, optionally Era Explorer / Staking Cadence |
| **Network** | Enjin Relaychain (mainnet). Canary is covered in §4.2 as an explicit decision point |

## 1. Summary

The Reward History tool finds each era's pool rewards by reading the events of the 41 blocks after
every era boundary, separately for every pool the wallet is in. That is slow, and a payout that lands
later than the window is silently dropped. This proposal has three steps:

1. **Read each era's blocks once for all pools** (code-only quick win).
2. **Record the actual block range where each era's rewards landed** in the era reference CSV, so the
   scan reads only those few blocks.
3. **Optionally predict the next payout block** from the era cadence plus the recorded offsets.

Steps 1 and 2 can each ship on their own. Step 3 depends on step 2. Implement them in order, as
separate pull requests.

§8 maps which tools depend on Subscan, what this proposal changes about that (very little), and
a step-by-step path to removing Subscan entirely, with its trade-offs.

**Verified on chain on 2026-12-11** (§3.2–3.4, §8.3): payouts are sent by an off-chain bot and are drifting
later each era. §9 lists three problems found along the way, the most urgent being that **today's 40-block
window already misses part of every era since 1266**.

---

## 2. Background: how the Reward History scan works today

All references are to `src/hooks/useRewardHistory.js` unless stated otherwise. Line numbers are
approximate (as of commit `12342a0`); search for the named symbol if they have drifted.

### 2.1 The scan pipeline

1. **Load era boundaries** from `public/relay-era-reference.csv` through `loadEraCSV()` (~line 187),
   which uses `loadEraCsvRows()` from `src/utils/eraCache.js` (1-hour localStorage cache, key prefix
   `LS_PREFIX = 'era-ref-v2:'`). Eras missing from the CSV are resolved by RPC binary search
   (`findEraStartBlock`, ~line 439).
2. **Discover pools** the wallet is in and read the member balance and pool supply per era × pool via archive
   RPC (Phase 3).
3. **Cost pre-flight** (~line 831): `estimatedCalls = eraRange × memberPools.length × 2`, compared to
   `MAX_REWARD_RPC_CALLS = 2000` (`src/constants.js`). **This estimate doesn't count the event
   reads**, which are the most expensive part (see 2.3).
4. **Phase 4: reward event scan** (~lines 968–1010). For each entry of `eraPoolData` (one per
   era × pool):
   - `eventStart = eraEndBoundary` where `eraEndBoundary = eraEndBlock + 1` (~line 855), i.e. the
     first block of era N+1.
   - `eventEnd = eventStart + EVENT_SCAN_AFTER` with `EVENT_SCAN_AFTER = 40` (~line 39), so the window holds
     **41 blocks**.
   - Calls `findReinvestedViaRpc(api, poolId, era, eventStart, eventEnd, signal)` (~line 364).

### 2.2 What `findReinvestedViaRpc` does per block

For **every** block in the window it calls:

1. `api.rpc.chain.getBlockHash(blk)`
2. `api.at(blockHash)` (a decorated API at that block, which may need runtime metadata)
3. `atBlock.query.system.events()` (downloads and decodes **all** events in the block)

It then keeps only `nominationPools` events whose `pool_id` and `era` match:

- `EraRewardsProcessed` (**pre-v1060 runtime**, before about era 880): returns `reinvested` immediately.
  It is already net of commission. **This is the only early exit.**
- `RewardPaid` (**v1060+ runtime**, all recent eras): fires once per nominated validator. It adds up
  `netReinvested(reward, commission)` (`src/utils/rewardMath.js:22`, i.e. `max(reward − commission, 0)`).
  **No event marks "all validators paid"**, so the loop always runs to the end of the window.

Failure handling: per-block read errors are counted. If *every* block in the window fails, it throws,
so a broken read is never reported as "0 ENJ". Keep this behaviour in every change below.

### 2.3 Why it is slow

- **Recent eras always read all 41 blocks**, because the `RewardPaid` path can't exit early.
- **The same blocks are re-read for each pool.** The loop runs per era × pool, and every pool of the
  same era scans the identical 41 blocks.

Worked example: a wallet in **3 pools**, querying **7 eras** (`MAX_REWARD_ERA_SPAN = 7`):

| | Block reads |
|---|---|
| Today (era × pool × 41) | 3 × 7 × 41 = **861** |
| After step 1 (era × 41) | 7 × 41 = **287** |
| After step 2 (era × ~1–3 listed blocks) | 7 × ~2 = **~14** |

Each "block read" is 2–3 RPC round-trips, plus decoding every event in the block.

### 2.4 Known accuracy gap

`docs/reward-history-computation.md` §8–9 already flags this. If a payout lands **more than 40
blocks** after the era boundary, the scan logs *"no reward events found in blocks X–Y"* and **omits the
row**. The user sees a missing era, not an error. Section 3 shows this really happened for older eras.

### 2.5 Same logic in other places (parity)

- `scripts/staking-rewards-rpc.py`, `find_reinvested()` (~line 554): the same `+40` window. **Note:**
  it still uses a bare `except Exception: continue` per block, the silent-failure pattern the web
  app removed (see 2.2). Fix this when mirroring step 1 or 2.
- `scripts/enjinsight_cli.py`: `EVENT_SCAN_AFTER = 40` (~line 201), used by its Reward History mode.
  The CLI is a standalone download and can't import `src/`. `scripts/SYNCED_FROM` lists the web-app files
  CI watches for drift. `useRewardHistory.js` is **not** currently on that list, so drift here is not
  caught automatically.

---

## 3. Evidence: the existing `public/rewards-era-reference.csv`

The repo already holds a forgotten dataset that is relevant here.

- **Contents:** eras **98–903**, one row per era, header `Era,Extrinsic Index,Block Timestamp`.
  Example row: `500,7430816,2024-10-31T19:15:06Z`.
- **Status:** stale (ends at era 903, while the era CSV is past 1,230) and **not read by any code**.
  It's only listed in the `README.md` file tree.
- **The column labelled "Extrinsic Index" is actually a block number.** Verified on chain (§3.2): it is
  the block holding the `nominationPools.processPayouts` transaction that emits
  `EraRewardsProcessed` with `era == Era`. It is **not** the block where `RewardPaid` lands, so it
  is not a reliable record of reward timing.

### 3.1 Measured offsets

Comparing each row's block with the start block of the same era in `relay-era-reference.csv`
(`offset = rewards_block − start_block(Era)`):

| Offset from era start | Eras |
|---|---|
| ≤ 40 blocks | **746** |
| 41–200 | 2 |
| 201–2,000 | 10 |
| > 2,000 | **48** |

- Recent eras are very regular: era 500 → **+12**, era 880 → **+13**, era 902 → **+13**.
  **Correction (2026-12-11):** eras 1266–1268 paid at **+41…+50** (some pools), so "recent = +12/+13"
  does not hold today; see §3.2 and §9.1.
- Old eras were often very late: era 612 → **+6,782** blocks (~11 hours). The **last era with an offset over 40
  is 624**.
- ~~A row labelled era N appears to be the payout for era N − 1.~~ **Superseded by §3.2:** the late rows
  measure the separate `processPayouts` transaction, not the reward payments. For example, eras 461 and 611
  had `RewardPaid` on time (+2…+12) even though their rows look hundreds or thousands of blocks late.

### 3.2 On-chain verification (2026-12-11)

A read-only script queried `wss://archive.relay.blockchain.enjin.io` (about 9,500 `chain_*` / `state_*`
calls, no Subscan, no errors or disconnects). Two results were spot-checked by hand. Head at the time:
block 18,507,633, active era 1270, runtime spec 1082.

**Offsets of `RewardPaid` (era field = N), counted from era N's end block + 1:**

| Era N | Reward blocks (offset first → last) | Blocks with rewards | Largest gap |
|---|---|---|---|
| 100 | +27 → +47 | 5 | 16 |
| 200 / 300 / 400 | +1 → +7/+8 | 6–8 | 2 |
| 461, 462, 499, 500, 600, 611, 612, 624 | +2 → +12 | 10 | 2 |
| **623** | **+259 → +269** | 10 | 2 |
| 700, 800, 879, 880, 900, 1000 | +1 → +13 | 13 | 1 |
| 1100 | +20 → +32 | 13 | 1 |
| 1200 | +8 → +21 | 14 | 1 |
| 1265 | +24 → +38 | 15 | 1 |
| **1266** | **+30 → +44** | 15 | 1 |
| **1267** | **+33 → +47** | 15 | 1 |
| **1268** | **+38 → +52** | 15 | 1 |

(Era 1268's boundary is block 18,492,229, found on chain because the era CSV stops at era 1231; see §9.3.
Spot-check: block +37 has no `RewardPaid`, block +38 has 7.)

**What this means**

1. **One block range per era is enough.** Each era's rewards land in one tight run of 5–15 blocks with gaps
   of at most 2 (16 for era 100), so `reward_start_block,reward_end_block` captures them.
2. **The offset isn't stable, and it's drifting.** It moves about +4 blocks per era across 1265–1268, so
   **today's 40-block window already misses part of every recent era** (§9.1).
3. **Late payouts happen in old and new eras alike** (era 100, era 623 at +259, and 1266 onwards), because payouts
   are sent by an off-chain bot (§3.3).

### 3.3 How payouts are triggered

Every reward event in the sampled blocks has phase `ApplyExtrinsic`, i.e. it comes from a **signed
transaction**, not automatic runtime logic:

- `nominationPools.payoutRewards` → `staking.PayoutStarted(era N)`, `staking.Rewarded`,
  `nominationPools.RewardPaid(era N)`. Mostly signed by `enBxQBHccYkdiFoGZdQaSMmJCzKKuorpRfP72peFQbtXvZvKt`.
- `nominationPools.processPayouts` → `nominationPools.EraRewardsProcessed` (pre-v1060 only), signed by
  various accounts, sometimes hours later (e.g. +6,782 blocks for the row labelled 612).

So payout timing depends on when an outside account sends these transactions. Lateness can come back at
any time, and no on-chain rule guarantees a window.

### 3.4 `EraRewardsProcessed` is labelled one era ahead, and includes a bonus

In era 499's payout window (blocks +2…+12 after era 499 ends), `RewardPaid` carries `era = 499`, but
`EraRewardsProcessed` carries **`era = 500`**. Its fields: `pool_id, era, commission, bonus, reinvested,
bonus_cycle_ended`. Its `reinvested` is **larger** than the `RewardPaid` net sum, because it includes the early-bird
`bonus`:

| Pool | Σ `RewardPaid` net, era 499 | `EraRewardsProcessed.reinvested`, era field 500 |
|---|---|---|
| 0 | 29,679.43 ENJ | 31,430.03 ENJ |
| 1 | 28,193.77 ENJ | 29,916.55 ENJ |
| 2 | 28,086.85 ENJ | 38,403.41 ENJ |

Consequence: see §9.2.

---

## 4. Recommended improvements

### 4.1 Step 1 — Read each era's events once for all pools (quick win)

**Goal:** remove the per-pool re-reads. No data or format changes.

**Design**

- In Phase 4, group `eraPoolData` by `era`. For each era, read the window's blocks **once**, and for
  each block's `nominationPools` events, route by `pool_id` into a
  `Map<poolId, { reinvested: bigint, final: boolean }>` for the pools the wallet holds in that era.
  - `EraRewardsProcessed` → set that pool's value and mark it `final`.
  - `RewardPaid` → add `netReinvested(reward, commission)` unless the pool is already `final`.
  - Ignore events whose `era` differs, and pools the wallet doesn't hold.
- **Early exit:** only once *every* wanted pool of the era is `final` (pre-v1060 only).
- **Failure semantics stay the same:** count attempted and failed blocks per era. If all of them fail, every
  pool of that era is a fetch failure (`rewardFetchFailures`, a WARN log, the row omitted), never zero.
- Keep everything else unchanged: result order and shape, `accumulatedByPool`, the APY math, progress
  (`patchPhase('rewards', …)` still counts era × pool pairs), log messages, `signal.aborted` checks
  between blocks, and closing the event API.

**Files**

- `src/hooks/useRewardHistory.js`: restructure Phase 4. Replace or generalize `findReinvestedViaRpc`.
- **Recommended:** move the pure event-matching logic into a new helper, e.g.
  `src/utils/rewardEvents.js`, exporting
  `collectPoolRewards(events, era, poolIds, accumulator)`. It takes decoded event records and has no RPC,
  so it can be unit-tested.
- `src/utils/rewardEvents.test.js` (new).
- Mirror it in `scripts/staking-rewards-rpc.py` and `scripts/enjinsight_cli.py` (also fix the silent
  `except: continue` in the former).

**Tests** (Vitest, in the style of `src/utils/rewardMath.test.js`)

- Several pools in the same block, each routed correctly.
- `RewardPaid` summed net of commission; commission larger than reward → clamped at 0.
- `EraRewardsProcessed` wins over `RewardPaid` for the same pool.
- Events for another era, another pool, or another pallet are ignored.
- All blocks failing → error, not zero. Some blocks failing → still a result.
- Early exit only when all pools are final.

**Acceptance criteria**

- Same numbers as before on a real wallet with ≥ 2 pools over the same era range (compare an export
  before and after).
- Block reads per run equal eras × 41 instead of eras × pools × 41 (check the log or count calls).
- `npm run test`, `npm run lint` and `npm run build` pass.

**Risks:** low. The logic change is local to one hook. The main risk is breaking the
all-failed-means-error rule, which the tests above cover.

---

### 4.2 Step 2 — Record each era's reward block range in the era reference CSV

**Goal:** read only the blocks where rewards actually landed, and stop dropping late payouts.

#### 4.2.1 Data design — per era, not per pool

All pools of an era are paid in the same few blocks, so **one range per era** gives almost the whole
speedup. A per-pool table would be about 1,230 eras × dozens of pools, which is tens of thousands of rows in a file
that **five tools load at startup**. Not worth it.

Add two columns **at the end** of `public/relay-era-reference.csv`:

```
era,start_block,end_block,start_block_hash,start_timestamp_unix,start_datetime_utc,end_timestamp_unix,end_datetime_utc,reward_start_block,reward_end_block
```

- **Meaning (must be written into the script's docstring):** `reward_start_block` and
  `reward_end_block` on row **N** are the first and last block containing a `nominationPools.RewardPaid`
  event whose `era` field equals **N**, i.e. rewards *for* era N, paid after era N ends. That matches how the
  scan uses the row today (`eraEndBoundary` of era N).
- **Don't** use `EraRewardsProcessed` to define the range: its `era` field is N + 1 for the same payout,
  and its `processPayouts` transaction can land thousands of blocks later (§3.3–3.4). If pre-v1060 eras
  need it (§9.2), record its block in a separate optional column, e.g. `processed_block`.
- Leave both blank when unknown (not yet scanned, or no events found within the cap).

**Why append rather than insert:** two components parse this CSV **by column position**:
`src/components/RewardHistoryViewer.jsx:46` (`loadEraDataRH`) and
`src/components/BalanceExplorer.jsx:61` (`loadEraData`). `src/utils/eraCache.js` and the hooks parse
**by header name**. Appending keeps both kinds working with no change.

**Cache:** bump `LS_PREFIX` in `src/utils/eraCache.js` from `'era-ref-v2:'` to `'era-ref-v3:'` so
browsers holding cached rows without the new columns refetch them. (Even without the bump the code
must cope with missing columns, because of the fallback below.)

#### 4.2.2 Fetch script

`scripts/relay-era-range-fetch.py` (uses `substrate-interface`; `CSV_COLUMNS` at ~line 71;
`read_csv` / `write_csv` at ~lines 88/119):

- Append `reward_start_block`, `reward_end_block` to `CSV_COLUMNS`. Have `read_csv` keep existing values.
- For each era N whose end block is known and whose reward columns are blank: scan forward from
  `end_block + 1` and read events per block.
  - Record the first and last block holding a matching event for era N.
  - **Stop rule:** once at least one matching block has been seen, stop after `K` consecutive
    blocks with no matching event (suggest `K = 20`). Before the first match, keep going up to a hard
    cap. The latest `RewardPaid` seen was +259 (era 623, §3.2), but payouts are bot-driven and can be later,
    so suggest **8,000 blocks** (~13 h). If nothing is found by the cap, leave the columns blank and log it.
  - A per-block read error must not be treated as "no events". Retry, or leave the era blank and log it.
- **Only fill eras that are fully paid out.** Skip the current era and the era just closed until
  the K-block quiet rule is met, otherwise a still-running payout gets a truncated range.
- **Canary:** `scripts/canary-era-range-fetch.py` and `public/canary-relay-era-reference.csv` use
  the same format. Either apply the same change there or record explicitly that canary is out of
  scope (the app then just uses the fallback for canary).

#### 4.2.3 Backfill and weekly updates

- **Backfill (one time, run locally, not in CI):** about 1,230 eras × ~15–41 blocks each, plus up to
  thousands of blocks for the ~60 late old eras. Expect a long run against
  `wss://archive.relay.blockchain.enjin.io`. It must be **resumable**: skip rows that already have
  values, and write progress regularly.
- **Cross-check:** `public/rewards-era-reference.csv` is **not** a valid cross-check for `RewardPaid`
  ranges, because it records `processPayouts` blocks (§3.2). Instead, spot-check a sample of backfilled eras by hand
  (e.g. the eras in the §3.2 table) and investigate any era over +60 or with gaps over 5 blocks.
- **Weekly:** `.github/workflows/update-era-reference.yml` (Mondays 00:00 UTC, 30-minute timeout)
  then only fills the roughly 7 new eras per week.
  ⚠️ **`.github/` is a protected path in this project: changing the workflow needs its own written
  plan (files, rollback, tests) approved by the repo owner first.** The script change alone may be
  enough if the workflow already runs it unchanged. Confirm the runtime stays under the 30-minute timeout.
- After the backfill: decide whether to **delete** `public/rewards-era-reference.csv` and its
  `README.md` entry. Deleting it needs the repo owner's OK.

#### 4.2.4 App changes

`src/hooks/useRewardHistory.js`:

- `loadEraCSV()`: read `reward_start_block` / `reward_end_block` into `eraCache[era]` as
  `rewardStartBlock` / `rewardEndBlock` (with `toPosInt`; blank → `null`). Check that
  `rewardStartBlock > endBlock` and `rewardEndBlock ≥ rewardStartBlock`, and ignore the values otherwise.
- Phase 4: per era, when both values are present, scan **only** `rewardStartBlock..rewardEndBlock`.
  When they're absent (the newest ≤ 7 eras, unscanned rows, canary, or eras resolved by RPC), use
  today's window `eraEndBoundary .. eraEndBoundary + EVENT_SCAN_AFTER`. **That fixed 40-block window is
  already too short for recent eras** (§3.2, §9.1). The fallback must use a quiet-block stop rule like the
  fetch script's, not a fixed +40.
- **Safety net (required):** if the listed range yields **no** event for a pool that had a non-zero
  balance, log a WARN ("listed reward blocks had no events for pool X era N, widening search") and
  re-scan with the fallback window. Bad data must never turn into a silent zero or a silently
  missing row.
- **Cost pre-flight:** include the expected event reads in `estimatedCalls` (listed range length, or
  41 for fallback eras) so the `MAX_REWARD_RPC_CALLS` cap reflects the real cost.
- Log which source each era used (`listed` vs `fallback window`) so users and developers can see it.

**Mirror** the listed-range logic in `scripts/staking-rewards-rpc.py` and `scripts/enjinsight_cli.py`.

**Docs to update in the same PR:** `docs/reward-history-computation.md` §8–9 (the window limitation and
its fix), the CSV description in `README.md`, and the "Key Files" / CSV notes in `CLAUDE.md` (a protected
file: needs the owner's OK).

**Tests**

- CSV parsing with and without the new columns. Blank values become `null`. Invalid ranges are ignored.
- The positional parsers in `RewardHistoryViewer.jsx` and `BalanceExplorer.jsx` still read the old columns
  correctly from a 10-column file.
- The scan uses the listed range when present and the fallback when absent.
- The safety net: an empty listed range triggers the fallback scan and a WARN.
- `estimatedCalls` includes the event reads.

**Acceptance criteria**

- Reward History results are identical to step 1 on recent eras, using far fewer block reads.
- For a sample old late era (e.g. around 612, if the wallet was in a pool then), a row that was missing before is now
  present.
- All existing tools still load the CSV (Era Explorer, Balance Viewer, Reward History, Staking
  Cadence, Infusion Checker).

**Risks:** medium. It changes a shared data file and adds a long backfill. Mitigations: append-only
columns, the cache prefix bump, the safety net, and the cross-check against the old dataset.

---

### 4.3 Step 3 (optional) — Predict the next payout block

**Goal:** show users roughly when the next reward will land.

**Design**

- Era boundaries follow a steady cadence of **14,400 blocks per era** (`ERA_LEN` in
  `src/hooks/useEraExplorer.js:18`, ~6 s blocks, ~24 h). The next era start is already predictable
  from the CSV and the current head.
- With step 2's data, compute the typical **payout offset** = `reward_start_block − (end_block + 1)`
  over the last ~30 filled eras. Use the **median** (robust to outliers) and report the spread
  (min–max or p10–p90).
- Prediction: `next_payout_block ≈ next_era_start + median_offset`. Convert to time using the
  block-time estimate Era Explorer already uses.
- Put it in a **pure function**, e.g. `predictNextPayout(rows, currentHead, nowMs)` in a new
  `src/utils/payoutPrediction.js`, returning `{ block, etaMs, spread, basedOnEras }` or `null`
  when there's too little data.
- UI: one line in Era Explorer (or Staking Cadence), e.g. *"Next payout expected around block
  13,4xx,xxx (≈ 19:15 UTC), estimate based on the last 30 eras"*. **Always label it an estimate.**

**Honest framing:** most of the prediction comes from the era cadence, which the app can already
compute. The offset adds precision, not a new capability. That's why it's optional.

**Caution from §3.2–3.3:** payouts are sent by an off-chain bot and the offset is **drifting** (about +4
blocks per era across 1265–1268), so a 30-era median would lag behind reality. Weight recent eras heavily
(e.g. the last 3–5, or a linear trend), always show the spread, and don't present the estimate as a
guarantee. Before building this, check whether the bot runs on a fixed wall-clock time: compare the first
payout's block timestamp across eras. If it does, predicting by **time of day** is more accurate than by
block offset.

**Tests:** stable offsets, an outlier era, too few rows (returns `null`), a head right at an era
boundary.

**Risks:** low (display only). Run the `ui-tester` agent after the UI change.

---

## 5. Constraints every implementer must follow

From the project `CLAUDE.md` and the owner's working rules:

- **Cancellation:** every async scan stays cancellable via `AbortController`. Check `signal.aborted`
  between blocks.
- **WebSockets:** `rpc.close()` in `finally`, set `dead = true` to reject in-flight calls, and use
  `WS_CONNECT_TIMEOUT_MS` / `WS_CALL_TIMEOUT_MS` from `src/constants.js`.
- **Balances:** always `BigInt` Planck, never `Number`.
- **No `innerHTML`**: render through JSX only.
- **Logs:** every log entry carries a stable `id` (never an array index).
- **No new packages** without asking the owner (exact name, weekly downloads, age, repository link)
  and running the `dependency-auditor` agent. None should be needed: Python already uses
  `substrate-interface`, and JS already uses polkadot-js.
- **Protected paths** (`.github/`, `CLAUDE.md`, `.env*`, `.claude/`): a written plan approved by
  the owner comes first.
- **Commands** after every change: `npm run test`, `npm run lint` (`--max-warnings=0`),
  `npm run build`. Stop and report if any fail.
- No secrets or absolute local paths in committed files.

---

## 6. Open questions — verify before implementing step 2

Questions 1–3 were answered on chain on 2026-12-11 (§3.2–3.4). Questions 4–5 are decisions for the
repo owner and are still open.

1. ✅ **What does `rewards-era-reference.csv` actually record?** The block of the
   `nominationPools.processPayouts` transaction that emits `EraRewardsProcessed` with `era == Era` (eras 462,
   500, 612, 880 and 902 checked). It doesn't mark when `RewardPaid` lands. See §3.2.
2. ✅ **How are payouts triggered on Enjin?** By signed transactions from off-chain accounts
   (`payoutRewards`, `processPayouts`), not by the runtime. Late payouts can recur at any time. See §3.3.
3. ✅ **Is one range per era always enough?** Yes. Every sampled era's `RewardPaid` blocks form one run
   (largest gap 16 blocks, usually ≤ 2). Keep a guard in the backfill that flags large gaps anyway.
4. ⏳ **Should `useRewardHistory.js` be added to the watched files in `scripts/SYNCED_FROM`**, so CI
   flags CLI drift for the reward scan too? *(Owner decision; edits a CI-related file.)*
5. ⏳ **Canary:** in scope for step 2 or not? *(Owner decision. If yes, rerun the same read-only
   checks against `wss://archive.relay.canary.enjin.io` first.)*
6. ⏳ **Does the payout bot run on a fixed wall-clock time?** Matters for §4.3 and for explaining the drift
   in §9.1. Compare first-payout timestamps across eras.

---

## 7. Suggested order and delivery

| Order | Step | PR | Depends on | Touches protected paths? |
|---|---|---|---|---|
| 1 | §4.1 read each era once for all pools | separate | nothing | No |
| 2a | §6 verification (read-only spot checks): **done 2026-12-11**, see §3.2–3.4 | none | nothing | No |
| 2b | §4.2 script + backfill + app changes | separate | 2a | `CLAUDE.md` doc note, needs the owner's OK |
| 2c | §4.2.3 weekly workflow update (if needed) | separate | 2b | **Yes (`.github/`)**, plan first |
| 3 | §4.3 next-payout prediction | separate | 2b | No |

Each step ends with tests, lint and the build passing, plus a short risk summary for the owner (files
changed or deleted, packages, data format changes, anything that could break existing tools).

---

## 8. Subscan dependency — today, after this proposal, and a path to removing it

### 8.1 Who uses Subscan today

Subscan is called only through `src/utils/api.js` (`subscanPost` behind the proxy `api/[...proxy].js`),
and only three hooks import it: `useRewardHistory.js`, `usePoolChecker.js` and `useValidatorChecker.js`.

| Tool | Subscan? | Subscan calls (helper in `api.js` → endpoint) | What each provides |
|---|---|---|---|
| **Era Explorer** | No | n/a | Already RPC and era CSV only |
| **Balance Viewer** | No | n/a | Already RPC and era CSV only |
| **ENJ Infusion Checker** | No | n/a | Uses Ethereum services (Etherscan, Alchemy) through the proxy, not Subscan |
| **Reward History** | Partly | `fetchAllPools` → `nomination_pool/pools` | Pool names / labels |
| | | `fetchHistoricalPoolIds` → `v2/scan/extrinsics` + `extrinsic/params` | Pools the wallet **used to** be in (from past `bond` / `unbond` / `withdraw_unbonded*` extrinsics). **Already incomplete:** the free plan only indexes ~3 months, and paging stops at `SUBSCAN_MAX_PAGES = 400` |
| | | *(reward amounts)* | Already RPC (`findReinvestedViaRpc`) |
| **Staking Cadence — pool mode** (`usePoolChecker.js`) | Yes | `fetchAllPools` → `nomination_pool/pools` | Pool list, stash and reward accounts, names |
| | | `fetchVoted` → `staking/voted` | Validators each pool nominates (with bonded amount, active flag, identity display) |
| | | `fetchEraStat` → `staking/era_stat` | Era block ranges, to top up the era CSV (an RPC fallback `fetchEraBoundariesFromRpc` already exists) |
| | | `fetchRewardSlash` → `v2/scan/account/reward_slash` | Reward events per pool stash, per era payout block range: the "was this era paid?" check |
| **Staking Cadence — validator mode** (`useValidatorChecker.js`) | Yes | `fetchValidators` → `staking/validators` | Validator list with identities |
| | | `fetchNominators` → `staking/nominators` | Nominators of each validator, with bonded amounts |
| | | `fetchEraStat` → `staking/era_stat` | Per era: `validator_reward_total`, `validator_stash_amount`, `nominator_stash_amount`, `reward_point`, `block_produced`, start and end blocks |

### 8.2 After this proposal (§4.1–4.3)

**No change in Subscan dependency.** The proposal speeds up the part of Reward History that is
already RPC-only. Optional follow-up idea: once §4.2's reward block ranges exist, Staking Cadence
pool mode could confirm payouts on-chain (read `nominationPools.RewardPaid` in the listed blocks,
or `Staking.ClaimedRewards`) instead of calling `fetchRewardSlash`. That replaces **one** of its four
Subscan calls and reduces rate-limit pressure. It doesn't remove Subscan.

### 8.3 Can Subscan be removed entirely? Yes, technically — with trade-offs

Everything Subscan provides here comes from chain state or events, and an **archive** node
(`wss://archive.relay.blockchain.enjin.io`) can read state at any past block, including eras older than
`HISTORY_DEPTH` (84, see `useEraExplorer.js:22`). The storage items below were **checked on chain
on 2026-12-11**, sampling every runtime spec version found (100, 102, 120, 1022, 1025, 1026, 1032,
1033, 1050, 1063, 1070, 1082). Spec numbers below are the first sampled version where the item
appears or disappears.

| Item | Present in |
|---|---|
| `Staking.ErasRewardPoints`, `ErasValidatorReward`, `ErasStakers`, `ErasStakersClipped`, `Nominators`, `Validators`, `Ledger`; `Session.Validators`; `NominationPools.BondedPools`; `Authorship.Author` | All sampled versions |
| `Staking.ErasStakersOverview`, `ErasStakersPaged`, `ClaimedRewards` | **From spec 1032** |
| `StakingLedger.claimed_rewards` | Up to spec 1026; renamed `legacy_claimed_rewards` from 1032 |
| `Identity.IdentityOf`, `SuperOf` | **From spec 120** (on the relay chain) |
| `ImOnline.AuthoredBlocks` | Up to spec 1050; **pallet removed by spec 1063** |
| `NominationPools.Metadata` | **Never.** Enjin keeps the pool name as a `name` field inside each `BondedPools` value (e.g. pool 30: "The Six Dragons: Stake & Drops") |

| Subscan call | On-chain replacement | Cost | Confidence |
|---|---|---|---|
| `fetchAllPools` (list, names) | Enumerate `NominationPools.BondedPools` (already done in `enumerateBondedPools`, `useRewardHistory.js`). The **name is in the same value** (`name` field), along with commission, state, `tokenId` and capacity | 1 paged scan | **Confirmed** |
| `fetchHistoricalPoolIds` | For each queried era, read the wallet's sENJ balance in **every** pool at the era start block (`buildTokenAccountKey`, `decodeCompactFirst` in `substrate.js`, already used per era × pool). Enumerate pools *at that block* so destroyed pools count too | pools × eras reads (e.g. 50 × 7 = 350) | High, and **more complete than Subscan's 3-month window** |
| `fetchVoted` (pool → validators) | `Staking.Nominators(poolBondedAccount).targets` (bonded account via `computePoolBondedAccountId`) | 1 read per pool | High |
| `fetchEraStat` (boundaries only) | Era CSV + `fetchEraBoundariesFromRpc` (`src/utils/eraRpc.js`) | Already exists | High |
| `fetchRewardSlash` (was the era paid?) | `Staking.ClaimedRewards(era, validator)` and/or events in §4.2's listed reward blocks | 1 read per validator × era, or a few blocks per era | High once §4.2 lands |
| `fetchValidators` | `Staking.Validators` (all candidates) + `Session.Validators` (active set) | 2 scans | High |
| `fetchNominators` | Spec ≥ 1032: `ErasStakersPaged(era, validator)`. Before: `ErasStakers` / `ErasStakersClipped`. Or a full `Staking.Nominators` scan filtered by targets | One scan of the map, or a few reads per validator per era | **Confirmed**, with two code paths split at spec 1032 |
| `fetchEraStat` — reward points | `Staking.ErasRewardPoints(era)`: **one read covers all validators** | 1 read per era | High |
| `fetchEraStat` — validator reward | `Staking.ErasValidatorReward(era)` × (validator points ÷ total points) | 1 read per era | High (same formula Subscan uses; verify) |
| `fetchEraStat` — own / nominator stake | Spec ≥ 1032: `ErasStakersOverview(era, validator)` (`own`, `total`). Before: `ErasStakers(era, validator)` | 1 read per validator × era | **Confirmed**, two code paths |
| `fetchRewardSlash` / claimed check (older eras) | Spec ≥ 1032: `Staking.ClaimedRewards`. Before: `Ledger.claimed_rewards` (`legacy_claimed_rewards` after 1032) | 1 read per validator × era | **Confirmed**, two code paths |
| `fetchEraStat` — **blocks produced** | No per-era store. `ImOnline.AuthoredBlocks` existed only up to spec 1050 and was removed by 1063. Counting BABE block authors from headers (present: `PreRuntime:BABE`) cost **~78 ms per header ≈ 19 minutes per era** at 10 parallel requests | Too heavy in-browser | **Precompute offline (§8.4) or drop the column** |
| Identity display names (`account_display`) | `Identity.IdentityOf` + `SuperOf` on the relay chain. Only **13** `IdentityOf` entries exist. Validators mostly use **sub-identities** (`SuperOf` → parent), so it takes `SuperOf(v)` then `IdentityOf(parent)`. 6 of the first 10 active validators had a name | 1–2 reads per address | **Confirmed** |

### 8.4 Trade-offs and recommended approach

**Benefits of going Subscan-free**

- No Subscan API key, quota or 403 `row_limit_exceeded` failures. The drift incident documented in
  `scripts/SYNCED_FROM` was caused by a Subscan plan change.
- Historical pool discovery becomes **complete** rather than limited to 3 months.
- Fewer outside services to trust.

**Costs**

- **Many more RPC calls**, especially validator mode (all validators × all eras). The public archive
  node may rate-limit, and scans will be slower than Subscan's pre-computed answers.
- **Blocks produced** has no cheap on-chain source (see table). Identity names do, but need two reads.
- Historical eras need **two code paths** for staking storage (before and after spec 1032).
- **The proxy stays.** The Infusion Checker still needs `api/[...proxy].js` for Etherscan and Alchemy
  keys. Removing Subscan removes one upstream from it, not the proxy itself.
- A large rewrite of `usePoolChecker.js` and `useValidatorChecker.js`, plus the CLI
  (`scripts/enjinsight_cli.py`), which CI keeps in sync via `scripts/SYNCED_FROM`.

**Not recommended:** running the Subsquid indexer in `indexer/` as a live service. It needs
PostgreSQL, Redis and a GraphQL server, which contradicts this app's "no backend DB" architecture.

**Recommended, in order:**

1. **Reward History: drop Subscan first.** Replace `fetchHistoricalPoolIds` with the per-era balance
   check and `fetchAllPools` with `BondedPools` (names included). Both building blocks already exist in the hook.
   Small scope, and it fixes the 3-month gap.
2. **Staking Cadence pool mode:** replace `fetchVoted`, `fetchRewardSlash` (after §4.2) and
   `fetchAllPools`. The remaining validator data comes from per-era storage reads.
3. **Staking Cadence validator mode:** move points, rewards, stakes and identities to RPC. For **blocks produced**,
   use the same pattern as the era CSV: a
   **static dataset precomputed by a scheduled job** and committed to `public/`, e.g.
   `validator-era-stats.csv`. The heavy counting then runs once, offline, and the app stays
   backend-free. (The workflow lives in `.github/`, a protected path, so it needs an approved plan.)
4. Remove the Subscan endpoints from `ENDPOINTS` and the proxy allowlist only after all three are
   done and verified.

**Open questions for §8: answered 2026-12-11**

- ✅ **Storage items across runtimes:** see the table at the top of §8.3. New-style items exist from spec 1032,
  legacy items before.
- ✅ **Identities:** on the relay chain (from spec 120), mostly as sub-identities. **No per-validator
  block counter** exists since spec 1063 (`ImOnline` removed).
- ✅ **Archive node rate limit (light probe):** 100 sequential calls, 0 errors, p50 236 ms, p95 355 ms. Three bursts
  of 20 parallel calls, 0 errors (~240–360 ms each). The ~9,500-call verification run had no errors or
  disconnects. This shows no limit at **this** load. Heavy validator-mode scans should still batch
  (~10 parallel) and back off on errors.

---

## 9. Problems found during verification (each needs its own plan; none fixed yet)

### 9.1 The 40-block window already misses recent rewards — high priority

Since era 1266, part of every era's `RewardPaid` lands past +40 (1266: +30…+44, 1267: +33…+47, 1268:
+38…+52), and the offset grows by about 4 blocks per era (§3.2). The live Reward History therefore
**under-reports or omits** recent eras today, and it will get worse. The same `+40` lives in
`scripts/staking-rewards-rpc.py` and `scripts/enjinsight_cli.py` (`EVENT_SCAN_AFTER`).

- Fix direction: replace the fixed window with a quiet-block stop rule (scan until N quiet blocks after
  the last match, with a hard cap). The uncommitted step-1 work in the working tree (`src/utils/rewardEvents.js`,
  `REWARD_SCAN_MAX` / `REWARD_SCAN_QUIET` in `src/constants.js`) appears to go this way. Check it
  against the §3.2 offsets, and mirror the fix in both Python scripts.

### 9.2 Pre-v1060 eras may be under-reported (missing early-bird bonus)

`EraRewardsProcessed` for era N's payout carries `era = N + 1` (§3.4). Both the current scan and the
in-progress `rewardEvents.js` match events on `era == N`, so in era N's window the `EraRewardsProcessed`
branch effectively never matches, and the scan falls back to summing `RewardPaid`. That sum **leaves out the
`bonus`** that `EraRewardsProcessed.reinvested` includes (e.g. pool 2, era 499: 28,086.85 vs 38,403.41 ENJ).
`processPayouts` can also land hours after the payout window (§3.3), so a window scan may not see it at all.

- Before changing anything, decide **what Reward History should report** for pre-v1060 eras:
  reward excluding bonus (today's behaviour in practice) or including it (what actually compounded, per
  `docs/reward-history-computation.md`). Also check against the indexer research in
  `docs/STAKING_REWARDS_RESEARCH.md` §"eraIndex stored = eventData.era + 1". Then match `era == N + 1`
  for `EraRewardsProcessed` and record its block separately (§4.2.1).
- The claims in `docs/reward-history-computation.md` §8–9 that the `EraRewardsProcessed` branch "was always correct"
  need re-checking in light of this.

### 9.3 The era reference CSV stopped updating

`public/relay-era-reference.csv` was last updated by the weekly job on 2026-11-02 and ends at era
**1231** (no end block), while the chain was at era **1270** on 2026-12-11. The newest ~39 eras fall back
to slower RPC lookups in every tool. Check the `Update Era Reference CSV` workflow runs on GitHub (failing,
disabled, or not committing). `.github/` is a protected path, so any workflow fix needs an approved plan.
