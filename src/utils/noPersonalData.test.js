import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

// The owner's own wallet must never land in the repo again (it was scrubbed
// from history on 2026-12-11). Only SHA-256 hashes are stored here — storing
// the address itself would defeat the purpose. To block another value, add
// `sha256(value)` (hex, no trailing newline) to BLOCKED.
const BLOCKED = new Set([
  'ad6197f34e83ebe2da89d3873c0af62afdc6d116a0d987739c925804652f837f', // personal SS58 address
  'a7614e6e2346c88d26a88da84083eb1b7d0d6739cbe930b05579086a482fe1a0', // its public key (hex, no 0x)
])

// Enjin SS58 addresses (prefix "en", 49 chars) and 32-byte hex public keys.
const CANDIDATE = /en[1-9A-HJ-NP-Za-km-z]{47}|[0-9a-fA-F]{64}/g
const sha256 = s => createHash('sha256').update(s).digest('hex')

function trackedFiles() {
  try {
    return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0').filter(Boolean)
  } catch {
    return null // not a git checkout (e.g. a source tarball) — nothing to guard
  }
}

describe('no personal data in tracked files', () => {
  const files = trackedFiles()

  it.skipIf(files === null)('contains none of the blocked values', () => {
    const hits = []
    for (const file of files) {
      let text
      try { text = readFileSync(file, 'utf8') } catch { continue } // deleted in working tree
      for (const m of text.matchAll(CANDIDATE)) {
        if (BLOCKED.has(sha256(m[0].toLowerCase())) || BLOCKED.has(sha256(m[0]))) hits.push(file)
      }
    }
    expect([...new Set(hits)], 'personal address or key found — replace it with a test value').toEqual([])
  })
})
