# GP-ZK-FINAL deliverable 6: recovery and fund-safety report

> **Draft.** Some evidence files cited here (`settlement.json`, `stress.json`, final `fuzz-sdk-*.json`) are still being produced. This banner is removed once every citation has been checked against its file.

Scope: note derivation, encrypted note storage, seed backup, recovery from chain events, and the paths that can lock
or lose funds. Workspace: `packages/pool-sdk` (`notes.ts`, `store.ts`, `recover.ts`, `flows.ts`, `sync.ts`).

## Fund-safety findings and their status

| ID | Severity | Fund-safety effect | Status | Evidence |
|---|---|---|---|---|
| GPZK-03 | high | Anyone can deposit a second leaf reusing a published precommitment (the contract does not refuse it). Both notes share one nullifier, so spending the smaller one locks the larger one for good. | SDK mitigation: `prepareWithdrawal` refuses with `NOTE_SHADOWED`, and spending the largest sibling never loses value. The contract guard is owner decision D-1. | `gpzk.audit-fixes.test.ts` (GPZK-03 block); audit verifiers confirmed high (contract-1, recovery-2) |
| GPZK-04 | high | `recoverNotes` stopped at `maxIndex` (200) and returned an index already in use as `nextIndex`, so the next note would share a nullifier with an existing one. | Fixed: one seed access scans in windows until `RECOVERY_GAP` (20) consecutive unused indexes, up to `RECOVERY_SCAN_LIMIT` (65,536). Past that it fails closed with `RECOVERY_INCOMPLETE`. | GPZK-04 tests; `stress.json` S1 (600 notes over 4,096 leaves) |
| GPZK-15 | medium | A stale cached index or an old backup let `planDeposit` reuse an index that already holds a deposit. | Fixed when a mirror is passed (`planDeposit(…, synced)`). A race between two devices is owner decision D-5. | GPZK-15 tests; `fuzz-sdk-state` counts `undetectableChangeIndexReuseAccepted` (by design, never applied) |
| GPZK-06 | medium | The same passphrase typed in another Unicode normalization form could not open a backup. | Fixed: NFKC on export and import, with a fallback to the raw form for legacy backups, so no existing backup is stranded. | GPZK-06 tests (both directions and a legacy blob) |
| GPZK-01 | medium | The spec said HKDF-Expand only; the code runs full HKDF with an empty salt. A second implementation following the spec would derive different notes and recover nothing. | Fixed in docs (spec, README, JSDoc). Pinned KAT vectors and a 200-case independent `node:crypto` comparison now protect the derivation. | `notes-derivation.kat.test.ts`; `commitment-parity.json` derivation 10,000/10,000 |
| FSS-2 | low | `restoreNotes` restored out-of-schema records as altered notes, or threw untyped errors. | Fixed: v1 schema, fail closed with `INVALID_INPUT`. Every record `openNotes` ever returned still restores. | FSS-2 tests; `fuzz-sdk-state` record-corruption |
| GPZK-05 | medium | A relayer reply was treated like settlement. | Fixed: `relay()` returns the hash only. `relayWithStatus()` fails closed on anything but `confirmed`/`pending`. Settlement evidence is the `Withdrawn` event matched by `findSettledWithdrawal`. | GPZK-05 tests; `settlement.json` |

## Invariants and the evidence for each

- **Derivation is deterministic and matches an independent implementation.** KAT vectors (4 pinned), 200 random
  comparisons with `node:crypto` HKDF, 10,000 derivation tuples (`commitment-parity`) and 1,000 (`fuzz-sdk-state`
  derivation-spec), outputs in `[1, p)`, nullifier ≠ secret.
- **Recovery finds every note the seed made and never proposes a used index.** `fuzz-sdk-state` recovery histories
  (target 10,000, with interruption and reorg rollbacks) and stress S1.
- **The encrypted store fails closed.** AES-256-GCM with AAD `ghostpay/pool-notes/v1` and a key derived from the seed
  by HKDF. Store round trips, corrupted ciphertexts that must give `STORE_CORRUPT` (stress S5: 1,000 corruptions),
  record-corruption probes (`fuzz-sdk-state`, target 40,000).
- **The only copy is never deleted.** No code path deletes or overwrites a store or backup. Import never applies the
  export-only bounds, so every v1 export stays openable (existing `recovery.adversarial.test.ts`, 55 seeded cases).
- **One seed access per recovery** (session isolation). `recoverNotes` calls `withSeed` exactly once, even when the scan
  grows (regression test added with GPZK-04).

## Residual risks

- Shared-nullifier collisions from a cross-device race (D-5). The contract guard (D-1) would turn the GPZK-03 attack
  into a revert.
- Seed backup security rests on the passphrase. scrypt `logN` is 10–20, and nothing enforces passphrase strength beyond
  8 characters after NFKC.
- Recovery depends on the RPC's event history. A pruned or lying RPC can hide notes; sync detects only `RPC_BEHIND`
  and reorgs.
