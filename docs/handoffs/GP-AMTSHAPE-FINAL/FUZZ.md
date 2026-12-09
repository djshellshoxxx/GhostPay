# GP-AMTSHAPE-FINAL: seeded fuzz campaigns (amount-blur)

Scope: `packages/amount-blur` (dormant, default-off, testnet-only library). Synthetic data only, fixed seeds, no network. This is test evidence for the library's own invariants. It is not an audit and says nothing about anonymity, hidden amounts or unlinkability.

Files: `src/financial.fuzz.test.ts`, `src/matching.fuzz.test.ts`, `src/payment-state.fuzz.test.ts` (all reuse `src/financial.oracle.testutil.ts` and `src/rng.testutil.ts`; this work edits test files, the oracle test utility and docs only; the source changes come from #912, merged at 8be841d2).

Status of this document: regenerated from the post-merge full-budget runs at base commit `be213e2b` plus the uncommitted working tree of this branch (reports in `docs/handoffs/GP-AMTSHAPE-FINAL/evidence/fuzz-post-merge/`; every figure below is copied from `financial.json`, `matching.json`, `payment-state.json` or `full-fuzz-raw.txt` there). History note: the previous version of this file reported pre-merge results at 50874727 (for example split/INVALID_INPUT 62, denom/ok 4,643, denom/CAP_EXCEEDED 18,766, and 10 raw-error functions); those figures are superseded.

## How to run

```
cd packages/amount-blur
npx vitest run src/financial.fuzz.test.ts src/matching.fuzz.test.ts src/payment-state.fuzz.test.ts          # default (CI) budgets
AMTSHAPE_FUZZ=full npx vitest run src/<file>.fuzz.test.ts --coverage=false                                   # full campaign
AMTSHAPE_FUZZ=full AMTSHAPE_FUZZ_REPORT=<dir> ...                                                             # also writes <dir>/<file>.json with seeds, executions, kill tables
```

Every property is `fc.assert(fc.property(...), { seed, numRuns })` with a fixed seed. A counter inside each property body counts actual executions and the test asserts `executions === numRuns`. On a failure fast-check prints seed, path and the shrunk counterexample; one occurred in the post-merge full run (see "Failures and counterexamples").

## Budgets and the default scaling

| Campaign (mission) | Full budget | Default budget (1/25) | Where |
|---|---|---|---|
| Financial arithmetic | 100,000 each | 4,000 each | planSplit (split+denom), snapUp, splitPart, totalsOf/feeDelta (400,000 total full) |
| Malformed / boundary input | 50,000 | 2,000 | 22 exported functions, junk mixed per argument position |
| Payment state / partial completion | 20,000 | 800 | state-machine sequences (plus 5,000 invalid/tampered, 5,000 frozen, 5,000 mutation full) |
| Matching / resource bound | 10,000 differential | 400 | plus 1,000 worst-case pools, 2,000 duplicate ids, 2,000 id lengths full |

Justification for 1/25: it keeps every file far below the 25 s limit under coverage (timings measured earlier, pre-merge, and not re-measured here, so no figure is repeated; re-measure with `--coverage` at default budgets) while still exercising every property, every mutant and every non-vacuity assertion in each run (mutants are all killed at the default budget, not only at full). The full campaign is the evidence of record. Default mode prints nothing.

## Full-mode results (AMTSHAPE_FUZZ=full, `--coverage=false`, machine shared with other workers)

Source: `evidence/fuzz-post-merge/full-fuzz-raw.txt` (vitest output after the R5 repairs, 3 files, 26 tests: 26 passed, vitest Duration 47.40 s; the earlier run in `full-fuzz-summary.txt` had 1 failure, the `remainingAfter` revoked-proxy case repaired in R5) and the three JSON reports (`totalMs` is the test-body wall time).

| File | Result | Wall time (`totalMs` in the JSON) | Property executions (counted) |
|---|---|---|---|
| financial (`financial.json`) | 15 passed | 31.84 s | planSplit 100,000; snapUp 100,000; splitPart 100,000; totalsOf/feeDelta 100,000; AB-R4 info 20,000; plan mutation 20,000; snapUp mutation 20,000; fee mutation 20,000; malformed 50,000 |
| matching (`matching.json`) | 6 passed | 47.24 s | differential 10,000 (each also against 15 mutated oracles); worst-case 1,000; duplicate ids 2,000; id lengths 2,000 |
| payment-state (`payment-state.json`) | 4 passed | 10.96 s | state machine 20,000 (96,439 events); invalid/tampered 5,000; frozen 5,000; mutation 5,000 (+5,000 seller-status control) |

Seeds (fast-check `seed`): financial `0xa11ce001` planSplit, `0xa11ce002` snapUp, `0xa11ce003` splitPart, `0xa11ce004` totalsOf/feeDelta, `0xa11ce005` AB-R4, `0xa11ce006` plan mutation, `0xa11ce007` snapUp mutation, `0xa11ce008` fee mutation, `0xa11ce009` malformed. Matching `0xb10c0001` differential, `0xb10c0002` worst case, `0xb10c0003` duplicate ids, `0xb10c0004` id lengths. Payment state `0xc0de0001` state machine, `0xc0de0002` invalid/tampered, `0xc0de0003` frozen, `0xc0de0004` mutation, `0xc0de0005` status control.

## Financial arithmetic

Generator for `planSplit`: mode split/denom, chain in {31337, 11155111, 84532}, decimals 0..36, invoiceNet log-uniform over bit lengths 0..252 (capped at `ORACLE_MAX_NET - 2^20`; 25% of cases use a net built from a sum of denominations so denom mode succeeds), kMin 2..8 / kMax up to 8, minPartBase from four families (400..1e6, `defaultMinPartBase(d)`, log-uniform huge, and exactly `G/k +- 2` to hit the `k * minPartBase <= G` boundary), roundMaxBps 0..500, gaps, first offset, margin, horizon (including exactly at the mean-gap boundary) and expiry (including exactly `horizon + margin +- 3`).

Independent predicate (derived from the contract, evaluated before looking at the result):
1. usable horizon `min(horizon, expires - margin) < 0` => `HORIZON_TOO_SHORT`;
2. else no k in `[kMin, kMax]` with `k * minPartBase <= oracleMinGross(net)` => `PART_BELOW_FLOOR`;
3. else no such k fits `first + (k-1) * meanGap <= horizon` => `HORIZON_TOO_SHORT`;
4. else split mode must return a plan (CAP_EXCEEDED, RANDOM_FAILED, CHAIN_NOT_ALLOWED never occur) and the plan must satisfy `oracleCheckPlan(...) == []`, `snapSlackGross <= floor(G * bps / 10000)` (no double rounding inside the planner), `reviewPlan` equal to the plan totals with `feeDeltaBase` equal to `oracleFee(grossTotal) - feeTotal` in `[0, k-1]`, and every part's `splitPart` equal to `gross/400`.

Refusal rates in the 100,000-run planSplit campaign (code per mode; source `evidence/fuzz-post-merge/financial.json`, key `planSplitOutcomes`):

| Outcome | Count | Justification |
|---|---|---|
| split/ok | 23,515 | plan passes the oracle |
| split/PART_BELOW_FLOOR | 16,987 | exact predicate (2) |
| split/HORIZON_TOO_SHORT | 9,375 | exact predicates (1) and (3) |
| split/INVALID_INPUT | 0 | not allowed: since #912 (merge 8be841d2) rounding slack is clamped to `MAX_ROUTER_GROSS - G`, so the old top-of-range refusal (FINDINGS I3) cannot occur; the campaign now fails any `INVALID_INPUT` on a predicted-feasible input as an unjustified refusal, asserts the count is 0 in both modes, and records it as `planSplitI3TopOfRangeRefusals` = 0 |
| denom/ok | 4,794 | passes the oracle including "every non-remainder part is a denomination" |
| denom/PART_BELOW_FLOOR | 17,149 | exact predicate (2) |
| denom/HORIZON_TOO_SHORT | 9,565 (+14 info) | 9,565 exact predicate; 14 "after draft": `denomDraft` can return k+1 or k+2 parts (3-way split) although only k was checked for horizon fit, then `planSchedule` refuses; accepted only when some k in range was infeasible |
| denom/CAP_EXCEEDED | 18,615 | rate recorded, not independently derived (the denomination search is heuristic: more than 64 work parts, no merge within the cap, no split option). Only allowed in denom mode |

History (pre-merge 50874727, superseded): split/ok 23,453, split/INVALID_INPUT 62, denom/ok 4,643, denom/CAP_EXCEEDED 18,766.

`oracleCheckPlan` now also reports a violation when `grossTotal` (summed, or as stated by the plan) or any part gross exceeds the router maximum, and the fee-delta check is no longer skipped above the maximum.

`snapUp` (100,000): never lowers, increase `<= floor(g*bps/10000)`, result a multiple of an oracle grid step (unless `ROUND_CAP` returns the input unchanged), `<= ORACLE_MAX_GROSS`, `rounded` flag exact, and result equal to an independently written "coarsest feasible step" reference. `splitPart` (100,000): fee/net equal the independent `gross/400` formula over the full range, `0`/negative/over-max rejected. `totalsOf`/`feeDelta` (100,000): conservation `gross = fee + net`, `feeDelta` equals the oracle and lies in `[0, k-1]`.

AB-R4 (info, FINDINGS I1): `snapUp(snapUp(1,234,567)) = 1,250,000` exceeds the single cap 12,345; over 20,000 random cases a double application exceeded the single cap in 412. The planner is asserted not to double round (slack bound above, 100,000 plans).

### Malformed / boundary input (50,000 runs)

All 22 exported functions get arguments built per position from the valid generator mixed with junk: `undefined`, `null`, NaN, +-Infinity, -0, unsafe and huge integers, bigints (negative, 2^256, `MAX_ROUTER_GROSS + 1`), wrong types, symbols, functions, null-prototype objects, throwing random sources, non-testnet chain ids (1, 8453, 137, 10, '31337'), out-of-range bps/decimals/k, `fc.anything()`, and four Proxy shapes (revoked proxy of an object, revoked proxy of an array, object and array proxies whose `get` trap throws). fast-check cannot hold a revoked proxy as a generated value (it calls `hasCloneMethod` on it), so the generator emits a plain sentinel and the property body swaps in a fresh proxy before each call; 3,838 proxy arguments were materialized in the full run (`malformedProxyArgsMaterialized`). Every call is classified: valid result (with per-function result checks), `AmountBlurError` with a stable code, raw error, or slow (> 2 s). The test fails on any raw error (`KNOWN_UNTYPED` is empty and must stay empty), on any `RangeError`, on any slow call, and (non-vacuity) when a function never produced both a valid result and a refusal. Max single-call time observed: 2.6 ms (`planSchedule`; `malformedPerFunction` in `financial.json`). A guard test asserts every exported function has a target.

`KNOWN_UNTYPED` is resolved by #912 (merge 8be841d2): the set is empty and its reproduction test is vacuous. History: before the merge (50874727) it listed 10 functions (`reviewPlan`, `planSchedule`, `totalsOf`, `assertPlanInvariants`, `pickBufferPart`, `honestyMeter`, `findForbiddenWords`, `shuffle`, `snapUp`, `remainingAfter`).

Raw-error counts in the full run (source `evidence/fuzz-post-merge/financial.json`, `malformedPerFunction`; 2,200 to 2,341 calls per function): zero for all 22 functions. The junk now includes a revoked Proxy and a Proxy whose `get` trap throws. The first full run with that junk found one raw `TypeError`: `remainingAfter(plan, paid)` with `paid` a revoked Proxy (12 of 2,318 calls, `paid instanceof Set` outside `guardRead`). It was repaired in R5 (`FINDINGS.md`) with a failing regression first; the rerun records `remainingAfter calls=2318 ok=41 typed=2277 rawTypeError=0`.

## Matching

Independent oracle (`oracleMatch`): recursive combination enumeration with explicit insertion sort, written from the `matchSplitGroup` contract: same token case-insensitive, net > 0, top-16 most recent by blockTime descending then id ascending, `minParts..8` parts, `expectedNet <= sum <= floor(expectedNet*(10000+tol)/10000)`, spread `<= windowSec`, minimal (`sum - min < expectedNet`), ordered by size then joined-id order, capped at 256, `truncated`/`capped` flags. Valid prunes only (sum above the upper bound, spread above the window).

Differential, 10,000 cases (pools 0..20 payments, mixed tokens and token case, blockTime ties, nets 0..4 and log-uniform, non-negative block times (integers 0..20 and fractions 0..1000), minParts 1..8): oracle equals implementation on candidates, `truncated` and `capped` in every case. Corpus coverage (source `evidence/fuzz-post-merge/matching.json`, `differentialCoverage`): 2,534 cases with matches, 61 truncated, 531 capped, 314 empty pools, 1,203 with `minParts = 1`, max 256 candidates, 238,258 candidates in total. Each candidate also satisfies the contract on its own (no repeated id, ids subset of input, distinct candidates, sorted, size range, token, sum range, spread, minimality, ordering).

Mutant oracles run on the same corpus (kills = cases where the mutant differs from the implementation; source `evidence/fuzz-post-merge/matching.json`, `mutantKills`):

| Mutant | Kills / 10,000 |
|---|---|
| non-minimal sets allowed | 1,612 |
| minimality `<=` instead of `<` | 1,207 |
| upper bound exclusive | 1,318 |
| window strict | 300 |
| 16 oldest instead of 16 newest | 40 |
| token compared case-sensitively | 2,528 |
| cap 255 | 532 |
| cap 257 | 531 |
| zero-net payments included | 97 |
| `minParts` ignored | 2,386 |
| ordered by key only | 1,680 |
| up to 9 parts | 181 |
| `truncated` never set | 61 |
| id tie-break descending | 38 |
| lower bound `expectedNet - 1` | 2,250 |

All 15 mutants survive zero times (default budget kills all 15 as well). Hand-built corpus: 17 tied payments (id order picks the 16 searched), exactly 120 and 560 subsets (cap boundary), and a non-minimal positive control.

Resource and validation: 1,000 worst-case pools (16..24 payments, tiny equal nets, all matching, ids up to 256 chars): max 34 ms per call in this run (35 ms in the earlier run; bound 5 s; `worstCaseStats` in `matching.json`), always `<= 256` candidates, 365 capped. Duplicate ids (exact and case variants, 1,025 case variants, also when the duplicate has another token or net 0) are always `INVALID_INPUT`, and the list without the duplicate is accepted. Ids and tokens of 0 chars or more than 256 chars (257, 258, 100,000 included) are `INVALID_INPUT` for payment id, payment token and query token; 1..256 are accepted.

## Payment state

Random plans (split and denom, decimals 0..18, log-uniform nets, k 2..8, rounding 0/100/300 bps) then up to 30 events: pay part i, duplicate observation of an already paid part, cancel/stop (a stopped plan is not resumed: later pay events are ignored), clock ticks of up to 30 minutes with refusal to pay after `deadlineOffsetMs`, stale-preview recomputation (`splitPart(part.gross)` against stored fee/net). After every event: `remainingAfter` equals `oracleRemaining`, `paidGross + unpaidGross == grossTotal`, `paidGross <= grossTotal` and monotone, duplicates change nothing, `unpaidIndexes` ascending and exactly the unpaid ones, expired unpaid parts stay in `unpaidIndexes`, the paid set and the plan are not mutated, result arrays are fresh.

Seller-side truth (test-local helper, no new API): status is `settled` when the summed net of paid parts is `>= invoiceNet`, else `unresolved`. Asserted: any unpaid part with paid net below invoiceNet is `unresolved`; all parts paid is `settled`; settled never reverts. Coverage over 20,000 sequences (96,439 events; source `evidence/fuzz-post-merge/payment-state.json`, `stateMachineCoverage`): 19,041 payments, 9,557 duplicate observations, 6,669 pay attempts after cancel, 7,837 pay attempts after expiry, 55,282 partial-unresolved checks, 708 early-settled checks (overpay slack lets a strict subset reach the net), 876 fully paid sequences, 5,989 denom plans, 25,706 expired unpaid parts at the end of a sequence.

Invalid inputs (5,000): paid sets containing -1, 1.5, -0.5, NaN, +-Infinity, 2^53, MAX_SAFE_INTEGER, 1e21, '0', 0n, null, undefined, {}, true or an index above the range, non-Set `paid` (array, Map, null, undefined, object, number, string, WeakSet, Set-like) and tampered plans (index changed, -1, fractional, reversed order, duplicated part, undefined index, swapped positions) are all `INVALID_INPUT`; the untampered control is accepted. Frozen plans (5,000): plan, `parts` and every part are frozen, all 13 write attempts (assign, push, pop, length, index write, delete, defineProperty, Object.assign) throw `TypeError` in strict mode, and the serialized plan is unchanged.

Note: `remainingAfter` trusts the `gross` values (it only checks indexes); a tampered `gross` is caught by `oracleCheckPlan`/`previewStale`, not by `remainingAfter` (covered by the mutation table below).

## Mutation checks (positive controls)

| Check | Mutants | Result |
|---|---|---|
| `oracleCheckPlan` on valid plans (financial, 5,622 valid plans of 20,000 runs, 3,467 with rounding slack; `financial.json` `mutation/*`) | part fee+1, net-1, gross+1, gross below 400, slack-1, slack+1, duplicate index, grossTotal+1, feeTotal+1, netTotal-1, overpayNet+1, extraGasParts+1, drop last part, deadline past expiry, deadline != due + margin, due after horizon, extra remainder (split mode), unfrozen plan, invoiceNet raised above netTotal, roundMaxBps lowered | every mutant killed in 100% of attempts (5,622/5,622 each; 4,650/4,650 for the remainder mutant; 3,467/3,467 for roundMaxBps) |
| `snapUp` checker (20,000) | rounds down, ignores cap, +1 over cap, off grid, finest instead of coarsest step, wrong `rounded` flag | killed 5,830 / 1,744 / 20,000 / 5,830 / 7,353 / 20,000 |
| fee arithmetic (20,000) | fee rounds up, fee+1, net forgets fee, 24 bps, feeDelta operands swapped | killed 19,967 / 20,000 / 14,756 / 14,568 / 7,452 |
| `remainingAfter` checker (payment state, 5,000) | paidGross+1, unpaidGross-1, paid index also unpaid, drops last unpaid, descending order, counts net, double counts duplicate observations, ignores paid set, last part ignored | killed 5,000 / 5,000 / 4,504 / 3,425 / 2,230 / 4,504 / 3,404 / 4,504 / 3,158 |
| plan mutants vs oracle (payment state, 5,000) | fee+1, net-1, gross+1, slack-1, duplicate index | 5,000 / 5,000 each; duplicate index also `INVALID_INPUT` from `remainingAfter` |
| stale preview | fee+1, net-1, gross+1, gross-1 | 5,000 / 5,000 each |
| seller status | "settled once anything is paid" | disagrees with the truth in 4,531 of 5,000 |
| malformed classifier | RangeError, TypeError, out-of-set code, 2 s busy loop | classified raw / raw / raw / slow |
| matching oracle | 15 mutants above | all killed |

## Failures and counterexamples

No product defect is open in the final full run. The one found by the new Proxy junk (`remainingAfter` with a revoked-proxy `paid`, 12 raw `TypeError`s of 2,318 calls) was repaired in R5 and the rerun passes. No other product failure was found. Every counterexample seen while building the tests came from the test's own predicates and was fixed in the test: denom mode can return k+1 or k+2 parts so `HORIZON_TOO_SHORT` after the draft is possible (now an explicit, counted exception); a `feeDelta` property fed a total above the router maximum (FINDINGS I3; generator corrected, and the I3 refusal escape in the planSplit campaign has since been removed); the first `KNOWN_UNTYPED` guess listed `feeDelta`, which is typed (removed), and omitted `snapUp` and `remainingAfter` (added).

## Suspected defects (resolved by #912 at merge 8be841d2)

Resolved. The raw `TypeError`s listed here in the pre-merge version (50874727: `reviewPlan(null)`, `planSchedule(null)`, `totalsOf(null)`, `assertPlanInvariants(null, ...)`, `pickBufferPart(null)`, `honestyMeter(null)`, `findForbiddenWords(Symbol('s'))`, `shuffle(seeded(1), null)`, `snapUp(1n, null, ...)`, `remainingAfter(null, ...)`) no longer reproduce: those inputs are `INVALID_INPUT` and `KNOWN_UNTYPED` is empty. The single remaining case is the revoked-proxy `paid` argument of `remainingAfter` above.
