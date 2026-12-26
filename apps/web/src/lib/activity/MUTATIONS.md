# Mutation checks for the activity layer

Method: each mutation below was applied alone to the committed source, then the unit tests (`npx vitest run src/lib/activity --coverage=false`) and the nocov fuzz and stress tests (`npx vitest run --config vitest.nocov.config.ts src/lib/activity`) were run, and the file was reverted with `git checkout -- <file>`. A mutation counts as killed when at least one test fails. The driver was a throwaway script run from the lead's session; it is not part of the repository.

Baseline on the unmutated head: unit 708 passed (8 files), nocov 9 passed (2 files; the fuzz run is about 41,000 generated cases, the stress run 10,000 rows plus about 9,000 scope and format operations).

Each mutation reverses one fix made after the independent review of this folder (findings F1 to F11). All 23 below were run by the lead; 22 were killed on the first run and 1 survived, then was killed after its test gap was closed (see m04).

| Id | Mutation (temporary) | File | Unit tests | Nocov | Result |
|---|---|---|---|---|---|
| m01 | Upper-case hex accepted (`re.test(v.toLowerCase())`) | `map.ts` | 10 failed | 1 failed | killed |
| m02 | `verified-at-scan` accepted with a candidate scan source | `map.ts` | 2 failed | 0 | killed |
| m03 | `pending-at-scan` accepted with a verified scan source | `map.ts` | 1 failed | 0 | killed |
| m04 | `lateAcceptedAt` accepted without a verified scan source | `map.ts` | 0 (survived) | 0 (survived) | survived, then killed: 1 unit and 1 nocov failure after adding a unit test and generating `lateAcceptedAt` in the fuzz |
| m05 | Record id not recomputed from the evidence fields | `map.ts` | 1 failed | 1 failed | killed |
| m06 | Object with a non-plain prototype accepted | `map.ts` | 1 failed | 0 | killed |
| m07 | Unknown keys accepted | `map.ts` | 1 failed | 2 failed | killed |
| m08 | Finality set kept by reference instead of copied | `map.ts` | 4 failed | 0 | killed |
| m09 | Unusable block time falls back to the device clock | `map.ts` | 2 failed | 1 failed | killed |
| m10 | Accepted snapshot not frozen | `scope.ts` | 1 failed | 0 | killed |
| m11 | Accepted snapshot keeps the producer's array (no copy) | `scope.ts` | 3 failed | 0 | killed |
| m12 | Row shape not checked in `acceptSnapshot` | `scope.ts` | 4 failed | 0 | killed |
| m13 | Resolution `state` read from the prototype chain | `status.ts` | 1 failed | 0 | killed |
| m14 | `unverified-at-scan` maps to `observed` | `status.ts` | 4 failed | 1 failed | killed |
| m15 | Recorded time sorted at whole-second precision | `query.ts` | 1 failed | 1 failed | killed |
| m16 | Content tie-break removed from the comparator | `query.ts` | 2 failed | 0 | killed |
| m17 | Row counted as excluded when two limitations apply | `query.ts` | 1 failed | 1 failed | killed |
| m18 | Fractional date bound accepted | `query.ts` | 1 failed | 0 | killed |
| m19 | Unknown status filter value accepted | `query.ts` | 1 failed | 1 failed | killed |
| m20 | Masking fails open on a truthy non-boolean | `format.ts` | 5 failed | 0 | killed |
| m21 | Compatibility-form symbol (for example fullwidth) not flagged | `format.ts` | 4 failed | 0 | killed |
| m22 | Compact amount never flagged lossy | `format.ts` | 5 failed | 1 failed | killed |
| m23 | `submitted` wallet attempt maps to `finalized` | `status.ts` | 8 failed | 2 failed | killed |

Not mutated, and why:

- Removing the `evidenceSource === 'verified-router-scan'` term from the incoming finality gate in `map.ts` is an equivalent mutant while the status/source coupling holds: a `verified-at-scan` record always has a verified source, so no test can tell them apart. The term is kept as defence in depth.
- The mutations recorded in an earlier version of this file (masking, scope key comparison, mapper scope check, amount parsing, outgoing amount, date range with unknown time, sort tie-break) were reported by the worker that wrote the first version. The lead re-ran two of them (masked amount text, `submitted` to `finalized`) and both were killed. The rest were not re-run and are not claimed here.

Seeds: fuzz `0x5eed2026` (override with `ACTIVITY_FUZZ_SEED`), stress `0x57e55` (override with `ACTIVITY_STRESS_SEED`). A failure message prints the seed and case number.
