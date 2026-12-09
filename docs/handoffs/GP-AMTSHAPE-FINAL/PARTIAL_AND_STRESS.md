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
- Partial completion: for every paid subset of every part set (all 2^k masks, three plan variants, 8 seeds) a strict subset is `unresolved` exactly when the missing net exceeds `overpayNet`
  and `settled` otherwise; all parts paid is `settled` with received net equal to `netTotal`. The test asserts both branches are taken (unresolved count > 0 and early-settled count > 0);
  separately, partial totals are strictly below `netTotal`, and received net equals `invoiceNet + overpayNet` only when all are paid.
- Truthful reporting: `reviewPlan` figures equal the plan and oracle; `AB_NOT_PROTECTED` and `ABCopy` contain no unnegated forbidden word (`findForbiddenWords`),
  and the lint catches "hidden and untraceable".

## B. Stress workloads

Each workload records wall-clock (`performance.now`) and heapUsed delta/peak growth (`process.memoryUsage().heapUsed`, no `global.gc`, so figures are coarse
and garbage-inclusive; negative deltas are collections). Time assertions are about 10x the default-mode measurement (multiplied by 10 in full mode);
the 10^5 history also asserts `time(10^5) < 60 x time(10^4)` (linear validation). Heap growth ceiling 1.5 GB per workload.

Recording (the test prints the table only in full mode, or with `AMTSHAPE_STRESS_REPORT=1`; default prints nothing). Sources: default column
`evidence/fuzz-post-merge/stress-default-raw.txt`, full column `evidence/fuzz-post-merge/stress-partial-raw.txt` (the `AMTSHAPE_STRESS` line, run with `--disable-console-intercept`):

| Workload | Default (ms / heap MB) | Size | Full 10x (ms / heap MB) | Size | Failures |
|---|---|---|---|---|---|
| repeated planSplit (same seed identical; other seeds oracle-valid) | 281 / 8 (peak 14) | 4,500 plans | 1,858 / 3 (peak 15) | 45,000 | 0 invalid |
| max inputs (net = ORACLE_MAX_NET - 2^20, decimals 36, kMax 8, minPartBase up to MAX/9) | 26 / -6 | 200 plans | 186 / 6 | 2,000 | 0 |
| denom, q = 64 and 65 top-step parts and digit patterns | 35 / 11 | 300 | 262 / -4 | 3,000 | typed CAP_EXCEEDED 200 of 300 (default) and 2,000 of 3,000 (full); 1/3 valid and oracle-clean |
| matchSplitGroup 10^4 payments | 36 / 5 | 10^4 | 28 / 0 | 10^4 | none |
| matchSplitGroup 10^5 (full: 10^6) payments, truncated | 99 / 7 | 10^5 | 1,245 / 106 | 10^6 | none; default 1 candidate (not capped); full run hit the 256 cap (capped=true) |
| 10^4 (full: 10^5) remainingAfter calls | 32 / -8 | 10^4 | 228 / -6 | 10^5 | 0 oracle mismatches |
| invalid-input burst | 102 / 3 | 10^4 | 1,006 / 9 | 10^5 | 0 not rejected; default codes: INVALID_INPUT 7222, CHAIN_NOT_ALLOWED 1111, PART_BELOW_FLOOR 1111, HORIZON_TOO_SHORT 556; full: 72222, 11111, 11111, 5556 |
| worst case 16 equal payments (12,870 matches cut to 256) | 362 / -18 | 10 calls | 3,347 / 149 | 100 calls | none |
| ids and tokens of 256 chars | 123 / 15 | 5 calls | 1,278 / 71 | 50 calls | none |
| whole stress file | 1,314 total | | 10,823 total | | |

The default-mode 10^4 and 10^5 history timings (36 ms, 99 ms) are consistent with linear validation plus a fixed 2^16 subset search over the 16 most recent payments.

## Commands run (packages/amount-blur)

Evidence directory: `docs/handoffs/GP-AMTSHAPE-FINAL/evidence/fuzz-post-merge/`.

- `npx tsc --noEmit -p .`: pass. `npx eslint --config ../../eslint.config.js src/financial.fuzz.test.ts src/financial.oracle.testutil.ts src/financial.stress.test.ts src/partial-payment.test.ts`: pass.
- `AMTSHAPE_STRESS_REPORT=1 npx vitest run src/financial.stress.test.ts src/partial-payment.test.ts --coverage=false --disable-console-intercept`: 32 passed, 1.93 s (`stress-default-summary.txt`).
- `AMTSHAPE_FUZZ=full npx vitest run src/financial.stress.test.ts src/partial-payment.test.ts --coverage=false --disable-console-intercept`: 32 passed, 11.36 s (`stress-partial-summary.txt`).

## Near the router maximum (post-#912, merge 8be841d2)

With decimals 36, `invoiceNet = ORACLE_MAX_NET - 2^20`, `roundMaxBps: 100` and `minPartBase = 10^30`, `planSplit` now succeeds: since #912 the rounding slack is
clamped to `MAX_ROUTER_GROSS - G`, so the plan stays within the router maximum instead of being refused as `INVALID_INPUT`. The stress test asserts exactly that:
the call succeeds, `grossTotal <= ORACLE_MAX_GROSS` and `oracleCheckPlan(plan, options)` returns no violation. (History, pre-merge 50874727: the same input was refused with a typed
`INVALID_INPUT`, and the test accepted either outcome; that wording is superseded.)
