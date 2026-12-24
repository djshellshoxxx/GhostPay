# P12 durable receipt-issuance registry — handoff (2026-12-08)

Branch `p12/durable-issuance-registry-20261208`, base `9cf9b3d2` (`future/p12-selective-disclosure-isolated`, PR #831).
Resume from the branch head; read the PR body for the exact SHA and results.

## Defect

The only `ReceiptIssuanceRegistry` in `packages/selective-disclosure` was `EphemeralTestReceiptIssuanceRegistry`.
Its issuance and export reservations are lost on reload, which silently re-allows the second disclosure direction
(receipt after key export, or key export after receipt). DESIGN.md section 7 requires a durable, atomic registry
that the app supplies; none existed. Not claimed by #831, #861 (tests only) or #873 (seller receipt archive in
`packages/ux-vault`, a different store).

## Change (dormant, no app import)

- `src/durableRegistry.ts`: `DurableReceiptIssuanceRegistry(store, namespace)` over `AtomicRecordStore`
  (`get`, `compareAndSwap`). Success needs a won swap plus an exact read-back. Records it did not write (corrupt,
  other type, unknown schema version) are never overwritten and block both kinds. Bounded retries on lost races.
  Keys: domain-separated, not secret, hash of (namespace, address): the store MUST be encrypted vault storage, else keys allow address-membership tests. Values: `v1:issued` or `v1:exported`. Nothing logged.
- `src/testutil/faultStore.testutil.ts`: fault-injecting store (lost ack, interrupted write, quota, dropped write,
  garbage read, non-boolean answer, yields for interleaving). Test-only.
- Tests: `durableRegistry.test.ts` (unit), `durableRegistry.fuzz.test.ts` (seeded model-based fuzz, invariants I1-I6
  in the file header).
- `docs/DESIGN.md` section 7 note; `index.ts` exports the class and store type.

## Reproduce

```
cd packages/selective-disclosure
npx vitest run src/durableRegistry.test.ts src/durableRegistry.fuzz.test.ts
GHOSTPAY_P12_FUZZ_SEEDS=20 GHOSTPAY_P12_FUZZ_CASES=5000 npx vitest run src/durableRegistry.fuzz.test.ts   # 100000 cases
GHOSTPAY_P12_FUZZ_REPLAY=<seed>:<case> npx vitest run src/durableRegistry.fuzz.test.ts                    # one case
```

Seeds are `0x5d120001 + i` for `i` in `0..SEEDS-1`. No failing seed has occurred. Mutants removed one at a time (no
read-back, dropped-write trust, ignored swap result, missing opposite-kind check) were each caught by the fuzz or unit
tests.

Review (independent, read-only, on fa18c2a3): APPROVE; findings on key secrecy wording, namespace stability, a vacuous
test, `get` null contract and timeouts addressed in the follow-up commit. Namespace MUST be stable across restore.
Fuzz evidence: 100000 cases, 20 seeds, 0 failures, on fa18c2a3.

## Still open (app side, unchanged from DESIGN.md section 7)

Back the store with encrypted vault storage and the IndexedDB compare-and-swap adapter; treat an empty registry on a
restored wallet as unknown; backfill past exports; Tron/other encodings. Nothing here mounts P12. Real-browser reload
behavior is not tested here: the fault store models the store contract, not IndexedDB.
