# Mutation checks for the activity layer

Each mutation below was applied alone to the committed source, the unit tests (`npx vitest run src/lib/activity --coverage=false`) and the nocov tests (`npx vitest run --config vitest.nocov.config.ts src/lib/activity`) were run, and the file was then reverted with `git checkout -- <file>`. After every revert `git diff` and `git status` were empty. A mutation counts as caught when at least one test fails.

Baseline on the unmutated head: unit 597 passed (6 files), nocov 9 passed (2 files), all green.

| Id | Mutation (temporary) | File | Unit tests | Nocov (fuzz / stress) | Caught |
|---|---|---|---|---|---|
| a | Masked amount text also shows the first three digits of the amount | `format.ts` | 1 failed: `describeAmount > masked output contains none of the amount, in text or aria label` | 2 failed: fuzz `masked output never contains a digit`, stress run | yes |
| b1 | `acceptSnapshot` no longer compares the incoming scope key with the current one | `scope.ts` | 2 failed: `rejects another scope even with a higher generation...`, `A to B to A: ...` | 2 failed: fuzz `scope fuzz`, stress run | yes |
| b2 | Mapper no longer rejects a record outside the seller and chain scope | `map.ts` | 1 failed: `rejects a record that is out of scope...` | 1 failed: fuzz `reconciliation records` (differential validity) | yes |
| c1 | Incoming amount parsed with `BigInt(Number(text))` | `map.ts` | 1 failed: `keeps the largest uint256 amount exact` | 1 failed: fuzz `reconciliation records` | yes |
| c2 | Exact amount string computed with `Number(value) / 10 ** decimals` | `format.ts` | 13 failed across `format.test.ts` and `map.test.ts` | 2 failed: fuzz `format` and `reconciliation records` | yes |
| d | Outgoing row amount is `unknownAssetAmount(0n)` instead of `{ kind: 'unknown' }` | `map.ts` | 2 failed: `never derives an amount or an invoice reference...`, `maps a submitted attempt without a resolution...` | 1 failed: fuzz `wallet attempts` | yes |
| e | `submitted` wallet attempt maps to `finalized` | `status.ts` | 7 failed across `status.test.ts` (4) and `map.test.ts` (3) | 2 failed: fuzz `wallet attempts`, stress run | yes |
| f | Rows with unknown time are included by a date range instead of excluded and counted | `query.ts` | 4 failed: all in `date range` | 1 failed: fuzz `query` | yes |
| g | Sort tie-break chain (chain, transaction, ordinal, id, content) removed, comparator returns 0 on equal time | `query.ts` | 6 failed: total-order, permutation-stability and tie-break tests | 1 failed: fuzz `query` | yes |

Notes:

- Mutation g is caught by the unit tests and the query fuzz, not by the stress test: the stress test checks order with the shipped comparator, so it only guards speed, determinism of two input orders and scope handling.
- Mutation c1 only shows above 2^53: small amounts survive a `Number()` round trip, which is why the largest-uint256 case and the fuzz oracle (digit-string slicing, no division) are the guards.
- Fuzz seed: `0x5eed2026` (override with `ACTIVITY_FUZZ_SEED`); stress seed `0x57e55` (override with `ACTIVITY_STRESS_SEED`). A failure message prints the seed and case number.
