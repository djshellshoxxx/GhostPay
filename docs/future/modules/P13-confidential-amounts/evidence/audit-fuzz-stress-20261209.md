# P13 audit fuzz and stress ledger (2026-12-09)

**Pre-fix campaign** against `origin/main` b40f2eca4. The failures below were fixed afterwards (see
`../AUDIT_20261209.md`); the `audit-repro.*` files named here are now `regression.audit-*.test.ts`.

Synthetic fixtures only; no network. Executed cases only (precondition skips are counted separately and never added).
One row per property (largest executed run). Targets: 1,000,000 for cheap pure-parser properties, 100,000 for
stateful, crypto and concurrency properties. Seed 12092026 for every property.

| Property | File | Class | Runs | Seed | Wall ms | Target | Result |
|---|---|---|---:|---:|---:|---:|---|
| audit.concurrency.cap-race | src/future/p13/stress.audit-cap-race.test.ts | stateful-or-crypto | 2 | 12092026 | 55 | 100,000 | FAIL (counterexample, see findings) |
| audit.concurrency.claims-race | src/future/p13/stress.audit-concurrency.test.ts | stateful-or-crypto | 100,000 | 12092026 | 1,071,620 | 100,000 | pass |
| audit.concurrency.create-same-id | src/future/p13/stress.audit-concurrency.test.ts | stateful-or-crypto | 100,000 | 12092026 | 305,318 | 100,000 | pass |
| audit.concurrency.faults | src/future/p13/stress.audit-concurrency.test.ts | stateful-or-crypto | 100,000 | 12092026 | 1,069,337 | 100,000 | pass |
| audit.concurrency.salt-removal-race | src/future/p13/stress.audit-concurrency.test.ts | stateful-or-crypto | 14 | 12092026 | 145 | 100,000 | FAIL (counterexample, see findings) |
| audit.concurrency.single-store-burst | src/future/p13/stress.audit-concurrency.test.ts | stateful-or-crypto | 100,000 | 12092026 | 1,206,569 | 100,000 | pass |
| audit.parsers.decryption-proof.random | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 15,038 | 1,000,000 | pass |
| audit.parsers.decryption-proof.structured | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 49,883 | 1,000,000 | pass |
| audit.parsers.handle | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 19,351 | 1,000,000 | pass |
| audit.parsers.input-evidence.random | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 20,694 | 1,000,000 | pass |
| audit.parsers.input-evidence.structured | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 40,978 | 1,000,000 | pass |
| audit.parsers.parse-address | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 60,030 | 1,000,000 | pass |
| audit.parsers.proof-bytes | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 150,753 | 1,000,000 | pass |
| audit.parsers.uint64 | src/fuzz.audit-parsers.test.ts | cheap-pure | 1,000,000 | 12092026 | 9,289 | 1,000,000 | pass |
| audit.records.backup-import-malformed | src/future/p13/fuzz.audit-records.test.ts | stateful-or-crypto | 100,000 | 12092026 | 50,057 | 100,000 | pass |
| audit.records.decode-mutation | src/future/p13/fuzz.audit-records.test.ts | cheap-pure | 1,000,000 | 12092026 | 128,639 | 1,000,000 | pass |
| audit.records.decode-random | src/future/p13/fuzz.audit-records.test.ts | cheap-pure | 1,000,000 | 12092026 | 25,304 | 1,000,000 | pass |
| audit.store.model-commands | src/future/p13/fuzz.audit-store-model.test.ts | stateful-or-crypto | 100,000 | 12092026 | 2,218,381 | 100,000 | pass |
| audit.terms.malleability | src/future/p13/fuzz.audit-terms.test.ts | stateful-or-crypto | 100,000 | 12092026 | 115,453 | 100,000 | pass |
| audit.terms.parse-text-mutation | src/future/p13/fuzz.audit-terms.test.ts | stateful-or-crypto | 100,000 | 12092026 | 64,579 | 100,000 | pass |
| audit.terms.payload-validation | src/future/p13/fuzz.audit-terms.test.ts | stateful-or-crypto | 100,000 | 12092026 | 49,863 | 100,000 | pass |
| audit.terms.settlement-mode-table | src/future/p13/fuzz.audit-terms.test.ts | cheap-pure | 1,000,000 | 12092026 | 17,170 | 1,000,000 | pass |
| audit.terms.sign-verify-differential | src/future/p13/fuzz.audit-terms.test.ts | stateful-or-crypto | 100,000 | 12092026 | 819,760 | 100,000 | pass |

Aggregate executed cases: **12,000,016**.

## Measurements (stress notes)

- `audit.parsers.huge-inputs-ms` (src/fuzz.audit-parsers.test.ts): {"proofBytes.huge":0.08,"decryption.huge":0.03,"input.huge":0.06,"handle.huge":10.75,"proofBytes.odd":0.03,"decryption.odd":0.02,"input.odd":0.04,"handle.odd":16.54,"proofBytes.bad":0.03,"decryption.bad":0.03,"input.bad":0.03,"handle.bad":12.1,"decryption.max-signers":4.92,"decryption.33-signers":0.76,"proofBytes.cap":0.29}
- `audit.concurrency.single-store-burst.false-rollbacks` (src/future/p13/stress.audit-concurrency.test.ts): {"burstRollbacks":1151}
- `audit.concurrency.claims-race.false-rollbacks` (src/future/p13/stress.audit-concurrency.test.ts): {"falseRollbacks":598,"wins":116671,"conflicts":79770}
- `audit.resources.store-10k` (src/future/p13/stress.audit-resources.test.ts): {"createMs":22705,"createBucketsMs":[829,1287,1501,1713,2072,2417,2645,3045,3453,3743],"lastToFirstBucketRatio":4.52,"listMs":2069,"exportMs":885,"importMs":2902,"reconcileMs":3827,"claim200Ms":455,"storedMiB":11.2,"heapBeforeMiB":22.4,"heapAfterMiB":499.7}
- `audit.resources.hostile-values` (src/future/p13/stress.audit-resources.test.ts): {"listMs":12,"exportMs":891}
- `audit.resources.backup-page` (src/future/p13/stress.audit-resources.test.ts): {"importMs":277,"hostileMs":3,"hostileHeapDeltaMiB":0.3,"b64":4}
## Campaign

Run on 2026-12-09 against `origin/main` b40f2eca4 plus the new audit test files (no product file changed), three
sequential vitest processes (at most two at once, `--no-file-parallelism`, coverage off), `P13_AUDIT_RUNS=1000000`,
`P13_AUDIT_RUNS_HEAVY=100000`: process 1 parsers/records/terms 1,639 s; process 2 store model and concurrency
3,732 s; process 3 concurrency, cap race and resources 2,181 s. Wall time of the whole campaign about 64 minutes.

## Failures and findings

- `audit.concurrency.salt-removal-race` fails at case 14 (counterexample `[0, 4, true]`): FZ-01, two records commit
  one transaction hash when the claim-salt key disappears between one tab's salt resolution and its claim write.
  Reproduction: `src/future/p13/audit-repro.FZ-01.test.ts`.
- `audit.concurrency.cap-race` fails at case 2 (counterexample `[1, 3, 0]`): FZ-04, racing creates exceed twice a
  configured cap and every read path refuses with `P13_RECORD_LIMIT`. Reproduction: `audit-repro.FZ-04.test.ts`.
- `claims-race` and `single-store-burst` pass with `P13_RECORD_ROLLBACK` tolerated and counted (598 and 1,151
  occurrences): FZ-02 (a committed create/update reported as rollback) and FZ-03 (a same-store in-flight read reported
  as rollback, or as `corrupt` by `list`). Reproductions: `audit-repro.FZ-02.test.ts`, `audit-repro.FZ-03.test.ts`.
- Info: record creation reads every key of the namespace (`#ownKeys`) on each create, so filling to 10,000 records
  costs O(n^2) key scans (last 1,000 creates 4.5x slower than the first 1,000 in memory).
