# GP-AMTSHAPE-FINAL: partial-payment qualification and bounded stress

Not a professional audit. Synthetic data, fixed seeds, no network. The amount-blur library only plans and accounts;
it signs, sends and schedules nothing. Nothing here claims anonymity, hidden amounts or unlinkability.

Machine: 4 cores (`nproc` = 4), Node v22.23.5, Linux 6.18, vitest 5.0.5. Timings are one machine and will differ on CI.

## Files

- `packages/amount-blur/src/partial-payment.test.ts` (23 tests, deterministic examples, seeds 1, 2, 3, 5, 6, 7, 8, 9, 11, 13, 17, 21, 42, 99, 2026, 31337).
- `packages/amount-blur/src/financial.stress.test.ts` (9 tests, seeds 0..N and 77, 1_000_003 offset).
- Reuses `financial.oracle.testutil.ts` (`oracleCheckPlan`, `oracleRemaining`) and `rng.testutil.ts` (`seeded`).

## A. Partial-payment qualification (what each test pins)

- Interrupted sequences: stop after j of k parts (j = 0..k, 8 seeds) and every paid subset of a 5-part plan (32 masks):
  `remainingAfter` equals `oracleRemaining`; paid + unpaid gross == grossTotal; resuming only `unpaidIndexes` never exceeds grossTotal.
- Remaining balance: unpaidGross == sum of unpaid part grosses; received net + outstanding net == netTotal; order independent.
- Duplicate observations: `Set` semantics; arrays, Maps, look-alikes and out-of-range, fractional, NaN or Infinity indexes are rejected;
  `matchSplitGroup` rejects duplicate ids including case variants (`0xAA`/`0xaa`, `0xaA`/`0XAa`) with `INVALID_INPUT`.
- Cancellation before authorization: with `setTimeout`, `setInterval`, `setImmediate`, `queueMicrotask` and `fetch` replaced by throwing stubs,
  `planSplit` completes, touches none of them, draws only from the injected random source, and returns frozen plain data
  (bigint, number, boolean fields only); after a 20 ms wait the random draw count is unchanged. A failing source gives `RANDOM_FAILED`.
- Expired terms: `expiresInSec` below the margin gives `HORIZON_TOO_SHORT`; every `deadlineOffsetMs` is `<= expiresInSec*1000` and equals due + margin;
  a part past its deadline at a simulated clock is reported unpaid and `remainingAfter` is idempotent (no clock, no callback, no retry).
  The exported API from `src/index.ts` has no name matching submit/sign/send/retry/timer/broadcast/wallet/execute; the only schedule-like export is the pure `planSchedule`.
- Stale previews: plans and parts are frozen (writes throw); `splitPart(part.gross)` equals stored fee and net; modified copies
  (net, fee, dropped part, below floor) fail `assertPlanInvariants`; a plan with swapped indexes is refused by `remainingAfter`.
- Partial completion: the seller net received is strictly below netTotal until all parts are paid, and equals `invoiceNet + overpayNet` only when all are paid;
  status is `unresolved` whenever the unpaid net exceeds the plan overpay.
- Truthful reporting: `reviewPlan` figures equal the plan and oracle; `AB_NOT_PROTECTED` and `ABCopy` contain no unnegated forbidden word (`findForbiddenWords`),
  and the lint catches "hidden and untraceable".

## B. Stress workloads

Each workload records wall-clock (`performance.now`) and heapUsed delta/peak growth (`process.memoryUsage().heapUsed`, no `global.gc`, so figures are coarse
and garbage-inclusive; negative deltas are collections). Time assertions are about 10x the default-mode measurement (multiplied by 10 in full mode);
the 10^5 history also asserts `time(10^5) < 60 x time(10^4)` (linear validation). Heap growth ceiling 1.5 GB per workload.

Recording (the test prints the table only in full mode, or with `AMTSHAPE_STRESS_REPORT=1`; default prints nothing):

| Workload | Default (ms / heap MB) | Size | Full 10x (ms / heap MB) | Size | Failures |
|---|---|---|---|---|---|
| repeated planSplit (same seed identical; other seeds oracle-valid) | 230 / 12 | 4,500 plans | 1,870 / 10 (peak 15) | 45,000 | 0 invalid |
| max inputs (net = ORACLE_MAX_NET - 2^20, decimals 36, kMax 8, minPartBase up to MAX/9) | 29 / 0 | 200 plans | 237 / 0 | 2,000 | 0 |
| denom, q = 64 and 65 top-step parts and digit patterns | 31 / 0 | 300 | 293 / 9 | 3,000 | typed CAP_EXCEEDED 200 of 300, 1/3 valid and oracle-clean (same ratio in full) |
| matchSplitGroup 10^4 payments | 28 / 1 | 10^4 | 30 / 1 | 10^4 | none |
| matchSplitGroup 10^5 (full: 10^6) payments, truncated | 64 / 21 | 10^5 | 1,046 / 89 | 10^6 | none; full run hit the 256 cap (capped=true) |
| 10^4 (full: 10^5) remainingAfter calls | 14 / 4 | 10^4 | 104 / 7 | 10^5 | 0 oracle mismatches |
| invalid-input burst | 86 / 3 | 10^4 | 820 / 2 | 10^5 | 0 not rejected; default codes: INVALID_INPUT 7222, CHAIN_NOT_ALLOWED 1111, PART_BELOW_FLOOR 1111, HORIZON_TOO_SHORT 556; full: 72222, 11111, 11111, 5556 |
| worst case 16 equal payments (12,870 matches cut to 256) | 482 / 0 | 10 calls | 4,642 / 142 | 100 calls | none |
| ids and tokens of 256 chars | 392 / 31 | 5 calls | 3,922 / 0 (peak growth 0) | 50 calls | none |
| whole stress file | about 1,550 total | | 14,204 total | | |

The 10^4 and 10^5 history timings (28 ms, 64 ms) are consistent with linear validation plus a fixed 2^16 subset search over the 16 most recent payments.

## Commands run (packages/amount-blur)

- `npx tsc -p tsconfig.json --noEmit`: pass.
- `npx eslint --config ../../eslint.config.js src/partial-payment.test.ts src/financial.stress.test.ts`: pass. Whole `src` currently reports 3 pre-existing
  `no-unnecessary-type-assertion` errors in `financial.fuzz.test.ts` (lines 256, 454, 955), not part of these files.
- `npx vitest run src/partial-payment.test.ts src/financial.stress.test.ts --coverage=false`: 32 passed, about 2.1 s (3 runs).
- `AMTSHAPE_FUZZ=full npx vitest run src/financial.stress.test.ts src/partial-payment.test.ts --coverage=false --disable-console-intercept`: 32 passed, 14.9 s.
- `npx vitest run`: 17 files, 191 tests passed, 11.9 s. `npm test` (with coverage): 17 files, 191 passed, 16.5 s, coverage 99.79 / 99.69 / 100 / 100, thresholds met.

## Observation (not a failing test)

With decimals 36, `invoiceNet = ORACLE_MAX_NET - 2^20`, `roundMaxBps: 1` and `minPartBase = 10^30`, `planSplit` throws a typed
`INVALID_INPUT` ("gross total out of router range") because upward rounding would exceed the router maximum. It is typed and safe, but
a caller sees "invalid input" rather than a rounding-cap message; the stress test pins that it is `INVALID_INPUT`.
