// ── API ────────────────────────────────────────────────────────────────────
export const SUBSCAN_BASE = 'https://enjin.api.subscan.io'

// Exact whitelisted path suffixes — any deviation is rejected
export const ENDPOINTS = {
  validators:  '/api/scan/staking/validators',
  nominators:  '/api/scan/staking/nominators',
  eraStat:     '/api/scan/staking/era_stat',
  pools:       '/api/scan/nomination_pool/pools',
  voted:       '/api/scan/staking/voted',
  rewardSlash:     '/api/v2/scan/account/reward_slash',
  extrinsics:      '/api/v2/scan/extrinsics',
  extrinsicParams: '/api/scan/extrinsic/params',
  events:          '/api/v2/scan/events',
}

// Subscan explorer base for external links
export const EXPLORER_BASE = 'https://enjin.subscan.io'

// Detect production build (Vite)
export const IS_PROD = import.meta.env.PROD === true

// Build a proxied URL in production (Vercel function) or return full upstream URL in dev
export function buildProxyUrl(fullUrl) {
  if (IS_PROD) return `/api/${encodeURIComponent(fullUrl)}`
  return fullUrl
}

// ── Request tuning ─────────────────────────────────────────────────────────
export const REQUEST_TIMEOUT_MS    = 15000
export const MAX_RETRIES           = 3     // retry attempts on 429 rate-limit responses
export const MAX_RETRY_ATTEMPTS    = 5     // general retry attempts for transient errors
export const RETRY_BASE_MS         = 1000  // base backoff in ms for retries (exponential)
export const API_DELAY_MS          = 500   // global delay between sequential API requests (2 req/s)

// Subscan free-plan hard cap on `row` (page size).  Requesting more is either
// rejected or silently clamped, so every paginated call must use this value and
// page for the rest.
export const SUBSCAN_MAX_ROW       = 25
// Safety cap on pages walked by a single paginated fetch (25 x 400 = 10,000 rows).
// Guards the 20,000 req/day free-tier quota against a runaway loop.
export const SUBSCAN_MAX_PAGES     = 400
export const ERA_VALIDATORS_SAMPLE = 3    // validators to try when topping up era block ranges from Subscan
// Upper bound on eras the Pool Checker will resolve over archive RPC when the
// era reference CSV and Subscan between them cannot close the gap to the live
// era. Each era costs a binary search over the chain head (~50 RPC calls), so
// this is a cost guard: a gap wider than this means something is wrong with the
// reference data, and grinding through it silently is worse than saying so.
export const MAX_ERA_RPC_TOPUP     = 8

// ── Defaults ───────────────────────────────────────────────────────────────
export const DEFAULT_ERA_COUNT     = 2
export const MIN_ERA_COUNT         = 1
// Scan-range ceiling. 1 era = 1 day on Enjin, so this is "one week" in both
// units. Deliberately far below Subscan's 90-day index window
// (SUBSCAN_HISTORY_DAYS): the binding constraint is scan cost, not data
// availability — a wide range burns request quota and runs for many minutes.
// Enforced in the UI *and* re-clamped inside the hooks, so a programmatic
// caller cannot exceed it either.
export const MAX_ERA_COUNT         = 7
// Same ceiling expressed in days, for the date-range inputs.
export const MAX_SCAN_DAYS         = 7
// Reward History era-span ceiling (its own name because it bounds a
// start..end range rather than a "last N eras" count).
export const MAX_REWARD_ERA_SPAN   = 7
// How far back Subscan's free tier indexes. Descriptive, not a limit we set —
// used in copy to explain why older data may come back empty.
export const SUBSCAN_HISTORY_DAYS  = 90
export const CONSECUTIVE_MISS_THRESHOLD = 3   // eras before critical alert

// ── ENJ precision ─────────────────────────────────────────────────────────
export const PLANCK_PER_ENJ        = BigInt('1000000000000000000') // 10^18

// ── Historical Balance Viewer ──────────────────────────────────────────────
// Network presets for the archive node dropdown.
// Only networks with publicly documented archive WS endpoints are listed.
export const ENJIN_NETWORKS = [
  {
    key:          'matrixchain',
    label:        'Enjin Matrixchain',
    endpoint:     'wss://archive.matrix.blockchain.enjin.io',
    addrHint:     'e.g. efTpCuJYg7jnjA8HxYb9dFKp7…',
    ss58Prefix:   1110,
  },
  {
    key:              'relaychain',
    label:            'Enjin Relaychain',
    endpoint:         'wss://archive.relay.blockchain.enjin.io',
    addrHint:         'e.g. enqFfD3mAaH7dzXxFhHNwxnk2…',
    ss58Prefix:       2135,
    supportsDateRange: true,   // relay-era-reference.csv covers this network
  },
  {
    key:          'canary-matrix',
    label:        'Canary Matrixchain',
    endpoint:     'wss://archive.matrix.canary.enjin.io',
    addrHint:     'e.g. cxLNrtPNJnnEUkZMjWxPiHvNe…',
    ss58Prefix:   9030,
  },
  {
    key:              'canary-relay',
    label:            'Canary Relaychain',
    endpoint:         'wss://archive.relay.canary.enjin.io',
    addrHint:         'e.g. cnLNrtPNJnnEUkZMjWxPiHvNe…',
    ss58Prefix:       69,
    supportsDateRange: true,   // canary-relay-era-reference.csv covers this network
    eraRefCsv:        '/canary-relay-era-reference.csv',
  },
  {
    key:          'custom',
    label:        'Custom endpoint…',
    endpoint:     '',
    addrHint:     'SS58 wallet address',
    ss58Prefix:   null,
  },
]
export const WS_DEFAULT_ENDPOINT   = ENJIN_NETWORKS[0].endpoint
export const WS_CONNECT_TIMEOUT_MS = 10000
export const WS_CALL_TIMEOUT_MS    = 15000
export const MAX_RPC_CALLS         = 2000   // upper cap on block-range query size
// Reward History cost ceiling, checked once pool membership is known: the
// balance sweep is (era span × pools) archive reads, which the era-span cap
// alone cannot bound — a 7-era window over a wallet in many pools still
// multiplies out. Balance Viewer has had MAX_RPC_CALLS since day one; this is
// the equivalent guard for the reward path.
export const MAX_REWARD_RPC_CALLS  = 2000
// Reward History payout search, per era: blocks after the era boundary read
// for nominationPools reward events. Payouts land a variable distance after
// the boundary (eras 1266–1268 paid at +41…+50), so the range must be wide; a
// pool still unmatched at the cap is reported as skipped, never as zero.
export const REWARD_SCAN_MAX       = 200    // ≈20 min of 6 s blocks
// Once every pool has a match, stop after this many blocks with no match.
export const REWARD_SCAN_QUIET     = 20
export const CHART_MAX_PTS         = 250    // decimate chart data above this many points
export const MAX_IMPORT_MB         = 10     // maximum import file size in megabytes (legacy Balance/Reward exports)
// Staking Cadence and Infusion Checker exports are nested (per-validator/pool
// era arrays, or per-token metadata) and scale with real usage in a way the
// legacy flat exports don't: a 28-validator/500-nominator scan measured
// ~9 MB, and a 20,000-token wallet export measured ~10.2 MB — already at the
// legacy cap. Set well above the largest plausible real export rather than
// at it, so the tool never writes a file it then refuses to read back.
export const MAX_SCAN_IMPORT_MB    = 64     // maximum import file size for scanExport.js schemas
// The IS_NEW_LOGIC flag bit distinguishes the new frozen-field format
export const IS_NEW_LOGIC_BIT      = 1n << 127n
// System account prefix for building storage keys (System.Account map)
export const SYS_ACCT_PREFIX       = '26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9'
// Balance chart field definitions (order matters for stacked rendering)
export const BALANCE_FIELDS = [
  { key: 'free',       label: 'Free',        color: '#00d9ff', colorBg: 'rgba(0,217,255,.65)'  },
  { key: 'reserved',   label: 'Reserved',    color: '#ffc400', colorBg: 'rgba(255,196,0,.65)'  },
  { key: 'miscFrozen', label: 'Misc Frozen', color: '#ff7a35', colorBg: 'rgba(255,122,53,.65)' },
  { key: 'feeFrozen',  label: 'Fee Frozen',  color: '#ff2d78', colorBg: 'rgba(255,45,120,.65)' },
]

// ── Motion tuning (durations/easings live as --m-* tokens in index.css) ────
// Only the thresholds JS has to decide on are here; everything else is CSS.
export const STAGGER_MAX_ROWS = 25   // above this, fade a <tbody> as one element instead of per-row
export const BULK_FLUSH_MAX   = 5    // log lines appended at once before the stream-in is skipped

// ── Typical chain sizes (used for scan-time estimates in ControlPanel) ──────
// Approximate counts for Enjin Relaychain at time of writing. Used only for
// pre-scan time estimates; actual counts are determined during the scan itself.
export const TYPICAL_VALIDATOR_COUNT = 28  // typical active validators on Enjin Relaychain
export const TYPICAL_POOL_COUNT      = 40  // typical nomination pools on Enjin Relaychain

// ── Endpoint probe configurations (Step 0) ────────────────────────────────
// probeEndpoint sends {} (empty body) to each path. Subscan responds with
// HTTP 200 + code 400 ("EOF") when required fields are absent — that is enough
// to confirm the endpoint path is correct and the API key is accepted.
export const VALIDATOR_ENDPOINTS_TO_PROBE = [
  { key: 'validators', label: 'Validators list' },
  { key: 'nominators', label: 'Nominators'      },
  { key: 'eraStat',    label: 'Era statistics'  },
]

export const POOL_ENDPOINTS_TO_PROBE = [
  { key: 'pools',       label: 'Nomination pools' },
  { key: 'voted',       label: 'Voted validators' },
  { key: 'rewardSlash', label: 'Reward events'    },
]
