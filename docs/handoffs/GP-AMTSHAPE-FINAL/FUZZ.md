# GP-AMTSHAPE-FINAL: seeded fuzz campaigns (amount-blur)

Scope: `packages/amount-blur` (dormant, default-off, testnet-only library). Synthetic data only, fixed seeds, no network. This is test evidence for the library's own invariants. It is not an audit and says nothing about anonymity, hidden amounts or unlinkability.

Files: `src/financial.fuzz.test.ts`, `src/matching.fuzz.test.ts`, `src/payment-state.fuzz.test.ts` (all reuse `src/financial.oracle.testutil.ts` and `src/rng.testutil.ts`; no source file was edited).

## How to run

```
cd packages/amount-blur
npx vitest run src/financial.fuzz.test.ts src/matching.fuzz.test.ts src/payment-state.fuzz.test.ts          # default (CI) budgets
AMTSHAPE_FUZZ=full npx vitest run src/<file>.fuzz.test.ts --coverage=false                                   # full campaign
AMTSHAPE_FUZZ=full AMTSHAPE_FUZZ_REPORT=<dir> ...                                                             # also writes <dir>/<file>.json with seeds, executions, kill tables
```

Every property is `fc.assert(fc.property(...), { seed, numRuns })` with a fixed seed. A counter inside each property body counts actual executions and the test asserts `executions === numRuns`. On a failure fast-check prints seed, path and the shrunk counterexample; none occurred in the final runs (see "Failures and counterexamples").

## Budgets and the default scaling

| Campaign (mission) | Full budget | Default budget (1/25) | Where |
|---|---|---|---|
| Financial arithmetic | 100,000 each | 4,000 each | planSplit (split+denom), snapUp, splitPart, totalsOf/feeDelta (400,000 total full) |
| Malformed / boundary input | 50,000 | 2,000 | 22 exported functions, junk mixed per argument position |
| Payment state / partial completion | 20,000 | 800 | state-machine sequences (plus 5,000 invalid/tampered, 5,000 frozen, 5,000 mutation full) |
| Matching / resource bound | 10,000 differential | 400 | plus 1,000 worst-case pools, 2,000 duplicate ids, 2,000 id lengths full |

Justification for 1/25: it keeps every file far below the 25 s limit under coverage (measured with `--coverage`, default budgets: financial 4.59 s, matching 6.61 s, payment-state 1.35 s; whole package `npx vitest run --coverage`: 17 files, 191 tests, 12.5 s wall) while still exercising every property, every mutant and every non-vacuity assertion in each run (mutants are all killed at the default budget, not only at full). The full campaign is the evidence of record. Default mode prints nothing.

## Full-mode results (AMTSHAPE_FUZZ=full, `--coverage=false`, machine shared with other workers)

| File | Result | Wall time (vitest "Duration") | Property executions (counted) |
|---|---|---|---|
| financial | 14 passed | 31.45 s | planSplit 100,000; snapUp 100,000; splitPart 100,000; totalsOf/feeDelta 100,000; AB-R4 info 20,000; plan mutation 20,000; snapUp mutation 20,000; fee mutation 20,000; malformed 50,000 |
| matching | 6 passed | 56.15 s | differential 10,000 (each also against 15 mutated oracles); worst-case 1,000; duplicate ids 2,000; id lengths 2,000 |
| payment-state | 4 passed | 10.02 s | state machine 20,000 (96,439 events); invalid/tampered 5,000; frozen 5,000; mutation 5,000 (+5,000 seller-status control) |

Seeds (fast-check `seed`): financial `0xa11ce001` planSplit, `0xa11ce002` snapUp, `0xa11ce003` splitPart, `0xa11ce004` totalsOf/feeDelta, `0xa11ce005` AB-R4, `0xa11ce006` plan mutation, `0xa11ce007` snapUp mutation, `0xa11ce008` fee mutation, `0xa11ce009` malformed. Matching `0xb10c0001` differential, `0xb10c0002` worst case, `0xb10c0003` duplicate ids, `0xb10c0004` id lengths. Payment state `0xc0de0001` state machine, `0xc0de0002` invalid/tampered, `0xc0de0003` frozen, `0xc0de0004` mutation, `0xc0de0005` status control.

## Financial arithmetic

Generator for `planSplit`: mode split/denom, chain in {31337, 11155111, 84532}, decimals 0..36, invoiceNet log-uniform over bit lengths 0..252 (capped at `ORACLE_MAX_NET - 2^20`; 25% of cases use a net built from a sum of denominations so denom mode succeeds), kMin 2..8 / kMax up to 8, minPartBase from four families (400..1e6, `defaultMinPartBase(d)`, log-uniform huge, and exactly `G/k +- 2` to hit the `k * minPartBase <= G` boundary), roundMaxBps 0..500, gaps, first offset, margin, horizon (including exactly at the mean-gap boundary) and expiry (including exactly `horizon + margin +- 3`).

Independent predicate (derived from the contract, evaluated before looking at the result):
1. usable horizon `min(horizon, expires - margin) < 0` => `HORIZON_TOO_SHORT`;
2. else no k in `[kMin, kMax]` with `k * minPartBase <= oracleMinGross(net)` => `PART_BELOW_FLOOR`;
3. else no such k fits `first + (k-1) * meanGap <= horizon` => `HORIZON_TOO_SHORT`;
4. else split mode must return a plan (CAP_EXCEEDED, RANDOM_FAILED, CHAIN_NOT_ALLOWED never occur) and the plan must satisfy `oracleCheckPlan(...) == []`, `snapSlackGross <= floor(G * bps / 10000)` (no double rounding inside the planner), `reviewPlan` equal to the plan totals with `feeDeltaBase` equal to `oracleFee(grossTotal) - feeTotal` in `[0, k-1]`, and every part's `splitPart` equal to `gross/400`.

Refusal rates in the 100,000-run planSplit campaign (code per mode):

| Outcome | Count | Justification |
|---|---|---|
| split/ok | 23,453 | plan passes the oracle |
| split/PART_BELOW_FLOOR | 16,987 | exact predicate (2) |
| split/HORIZON_TOO_SHORT | 9,375 | exact predicates (1) and (3) |
| split/INVALID_INPUT | 62 | all satisfy `G + floor(G*bps/10000) > MAX_ROUTER_GROSS` (FINDINGS I3: rounding may push the total above the router maximum, fails closed); nets within 2^22 of the maximum |
| denom/ok | 4,643 | passes the oracle including "every non-remainder part is a denomination" |
| denom/PART_BELOW_FLOOR | 17,149 | exact predicate (2) |
| denom/HORIZON_TOO_SHORT | 9,565 (+14 info) | 9,565 exact predicate; 14 "after draft": `denomDraft` can return k+1 or k+2 parts (3-way split) although only k was checked for horizon fit, then `planSchedule` refuses; accepted only when some k in range was infeasible |
| denom/CAP_EXCEEDED | 18,766 | rate recorded, not independently derived (the denomination search is heuristic: more than 64 work parts, no merge within the cap, no split option). Only allowed in denom mode |

`snapUp` (100,000): never lowers, increase `<= floor(g*bps/10000)`, result a multiple of an oracle grid step (unless `ROUND_CAP` returns the input unchanged), `<= ORACLE_MAX_GROSS`, `rounded` flag exact, and result equal to an independently written "coarsest feasible step" reference. `splitPart` (100,000): fee/net equal the independent `gross/400` formula over the full range, `0`/negative/over-max rejected. `totalsOf`/`feeDelta` (100,000): conservation `gross = fee + net`, `feeDelta` equals the oracle and lies in `[0, k-1]`.

AB-R4 (info, FINDINGS I1): `snapUp(snapUp(1,234,567)) = 1,250,000` exceeds the single cap 12,345; over 20,000 random cases a double application exceeded the single cap in 412. The planner is asserted not to double round (slack bound above, 100,000 plans).

### Malformed / boundary input (50,000 runs)

All 22 exported functions get arguments built per position from the valid generator mixed with junk: `undefined`, `null`, NaN, +-Infinity, -0, unsafe and huge integers, bigints (negative, 2^256, `MAX_ROUTER_GROSS + 1`), wrong types, symbols, functions, null-prototype objects, throwing random sources, non-testnet chain ids (1, 8453, 137, 10, '31337'), out-of-range bps/decimals/k, and `fc.anything()`. Every call is classified: valid result (with per-function result checks), `AmountBlurError` with a stable code, raw error, or slow (> 2 s). The test fails on any raw error not covered by `KNOWN_UNTYPED`, on any `RangeError`, on any slow call, and (non-vacuity) when a function never produced both a valid result and a refusal. Max single-call time observed: 7.5 ms (`matchSplitGroup`). A guard test asserts every exported function has a target.

`KNOWN_UNTYPED` (one entry per function, `TypeError` only): `reviewPlan`, `planSchedule`, `totalsOf`, `assertPlanInvariants`, `pickBufferPart`, `honestyMeter`, `findForbiddenWords`, `shuffle`, `snapUp`, `remainingAfter`. A separate test (`KNOWN_UNTYPED entries still reproduce`) runs one minimal input per entry and fails with "remove it from KNOWN_UNTYPED" once a function is repaired, so the list can only shrink. `feeDelta` was checked and is typed (its `try` also wraps the subtraction).

Raw-error counts in the full run (of ~2,200-2,300 calls per function): reviewPlan 1,109, totalsOf 1,171, shuffle 700, assertPlanInvariants 687, remainingAfter 559, snapUp 277, pickBufferPart 56, findForbiddenWords 21, honestyMeter 8, planSchedule 4. Zero for the other 12 functions.

## Matching

Independent oracle (`oracleMatch`): recursive combination enumeration with explicit insertion sort, written from the `matchSplitGroup` contract: same token case-insensitive, net > 0, top-16 most recent by blockTime descending then id ascending, `minParts..8` parts, `expectedNet <= sum <= floor(expectedNet*(10000+tol)/10000)`, spread `<= windowSec`, minimal (`sum - min < expectedNet`), ordered by size then joined-id order, capped at 256, `truncated`/`capped` flags. Valid prunes only (sum above the upper bound, spread above the window).

Differential, 10,000 cases (pools 0..20 payments, mixed tokens and token case, blockTime ties, nets 0..4 and log-uniform, fractional/negative times, minParts 1..8): oracle equals implementation on candidates, `truncated` and `capped` in every case. Corpus coverage: 2,587 cases with matches, 61 truncated, 563 capped, 314 empty pools, 1,180 with `minParts = 1`, max 256 candidates, 243,844 candidates in total. Each candidate also satisfies the contract on its own (no repeated id, ids subset of input, distinct candidates, sorted, size range, token, sum range, spread, minimality, ordering).

Mutant oracles run on the same corpus (kills = cases where the mutant differs from the implementation):

| Mutant | Kills / 10,000 |
|---|---|
| non-minimal sets allowed | 1,729 |
| minimality `<=` instead of `<` | 1,319 |
| upper bound exclusive | 1,270 |
| window strict | 305 |
| 16 oldest instead of 16 newest | 35 |
| token compared case-sensitively | 2,576 |
| cap 255 | 566 |
| cap 257 | 563 |
| zero-net payments included | 105 |
| `minParts` ignored | 2,381 |
| ordered by key only | 1,751 |
| up to 9 parts | 151 |
| `truncated` never set | 61 |
| id tie-break descending | 35 |
| lower bound `expectedNet - 1` | 2,274 |

All 15 mutants survive zero times (default budget kills all 15 as well). Hand-built corpus: 17 tied payments (id order picks the 16 searched), exactly 120 and 560 subsets (cap boundary), and a non-minimal positive control.

Resource and validation: 1,000 worst-case pools (16..24 payments, tiny equal nets, all matching, ids up to 256 chars): max 74 ms per call (bound 5 s), always `<= 256` candidates, 365 capped. Duplicate ids (exact and case variants, 1,025 case variants, also when the duplicate has another token or net 0) are always `INVALID_INPUT`, and the list without the duplicate is accepted. Ids and tokens of 0 chars or more than 256 chars (257, 258, 100,000 included) are `INVALID_INPUT` for payment id, payment token and query token; 1..256 are accepted.

## Payment state

Random plans (split and denom, decimals 0..18, log-uniform nets, k 2..8, rounding 0/100/300 bps) then up to 30 events: pay part i, duplicate observation of an already paid part, cancel/stop (a stopped plan is not resumed: later pay events are ignored), clock ticks of up to 30 minutes with refusal to pay after `deadlineOffsetMs`, stale-preview recomputation (`splitPart(part.gross)` against stored fee/net). After every event: `remainingAfter` equals `oracleRemaining`, `paidGross + unpaidGross == grossTotal`, `paidGross <= grossTotal` and monotone, duplicates change nothing, `unpaidIndexes` ascending and exactly the unpaid ones, expired unpaid parts stay in `unpaidIndexes`, the paid set and the plan are not mutated, result arrays are fresh.

Seller-side truth (test-local helper, no new API): status is `settled` when the summed net of paid parts is `>= invoiceNet`, else `unresolved`. Asserted: any unpaid part with paid net below invoiceNet is `unresolved`; all parts paid is `settled`; settled never reverts. Coverage over 20,000 sequences (96,439 events): 19,047 payments, 9,566 duplicate observations, 6,669 pay attempts after cancel, 7,829 pay attempts after expiry, 55,329 partial-unresolved checks, 697 early-settled checks (overpay slack lets a strict subset reach the net), 877 fully paid sequences, 5,642 denom plans, 25,708 expired unpaid parts at the end of a sequence.

Invalid inputs (5,000): paid sets containing -1, 1.5, -0.5, NaN, +-Infinity, 2^53, MAX_SAFE_INTEGER, 1e21, '0', 0n, null, undefined, {}, true or an index above the range, non-Set `paid` (array, Map, null, undefined, object, number, string, WeakSet, Set-like) and tampered plans (index changed, -1, fractional, reversed order, duplicated part, undefined index, swapped positions) are all `INVALID_INPUT`; the untampered control is accepted. Frozen plans (5,000): plan, `parts` and every part are frozen, all 13 write attempts (assign, push, pop, length, index write, delete, defineProperty, Object.assign) throw `TypeError` in strict mode, and the serialized plan is unchanged.

Note: `remainingAfter` trusts the `gross` values (it only checks indexes); a tampered `gross` is caught by `oracleCheckPlan`/`previewStale`, not by `remainingAfter` (covered by the mutation table below).

## Mutation checks (positive controls)

| Check | Mutants | Result |
|---|---|---|
| `oracleCheckPlan` on valid plans (financial, 5,577 valid plans of 20,000 runs, 3,437 with rounding slack) | part fee+1, net-1, gross+1, gross below 400, slack-1, slack+1, duplicate index, grossTotal+1, feeTotal+1, netTotal-1, overpayNet+1, extraGasParts+1, drop last part, deadline past expiry, deadline != due + margin, due after horizon, extra remainder (split mode), unfrozen plan, invoiceNet raised above netTotal, roundMaxBps lowered | every mutant killed in 100% of attempts (5,577/5,577 each; 4,633 for the remainder mutant; 3,437 for roundMaxBps) |
| `snapUp` checker (20,000) | rounds down, ignores cap, +1 over cap, off grid, finest instead of coarsest step, wrong `rounded` flag | killed 5,830 / 1,744 / 20,000 / 5,830 / 7,353 / 20,000 |
| fee arithmetic (20,000) | fee rounds up, fee+1, net forgets fee, 24 bps, feeDelta operands swapped | killed 19,967 / 20,000 / 14,756 / 14,568 / 7,452 |
| `remainingAfter` checker (payment state, 5,000) | paidGross+1, unpaidGross-1, paid index also unpaid, drops last unpaid, descending order, counts net, double counts duplicate observations, ignores paid set, last part ignored | killed 5,000 / 5,000 / 4,504 / 3,419 / 2,228 / 4,504 / 3,404 / 4,504 / 3,160 |
| plan mutants vs oracle (payment state, 5,000) | fee+1, net-1, gross+1, slack-1, duplicate index | 5,000 / 5,000 each; duplicate index also `INVALID_INPUT` from `remainingAfter` |
| stale preview | fee+1, net-1, gross+1, gross-1 | 5,000 / 5,000 each |
| seller status | "settled once anything is paid" | disagrees with the truth in 4,528 of 5,000 |
| malformed classifier | RangeError, TypeError, out-of-set code, 2 s busy loop | classified raw / raw / raw / slow |
| matching oracle | 15 mutants above | all killed |

## Failures and counterexamples

No product failure was found by the final campaigns. Every counterexample seen while building the tests came from the test's own predicates and was fixed in the test: denom mode can return k+1 or k+2 parts so `HORIZON_TOO_SHORT` after the draft is possible (now an explicit, counted exception); a `feeDelta` property fed a total above the router maximum (FINDINGS I3; generator corrected); the first `KNOWN_UNTYPED` guess listed `feeDelta`, which is typed (removed), and omitted `snapUp` and `remainingAfter` (added). Recorded counterexample of the last kind: seed `-1591943159` path `10:1` `remainingAfter({parts:[null]}, new Set([0]))` raised a raw `TypeError`.

## Suspected defects (not repaired here)

All are raw `TypeError`s from malformed input where the function documents or implies `AmountBlurError(INVALID_INPUT)`. Minimal reproductions:

- `reviewPlan(null)` and `reviewPlan(501)`
- `planSchedule(null)`
- `totalsOf(null)`; `totalsOf([{ gross: 1n, fee: 0n }])` (missing `net`, bigint + undefined)
- `assertPlanInvariants(null, 1n, 0n, 400n)`
- `pickBufferPart(null)`; `pickBufferPart([{ gross: 1n }, undefined])`
- `honestyMeter(null)`
- `findForbiddenWords(Symbol('s'))`
- `shuffle(seeded(1), null)`; `shuffle(seeded(1), 5n)`
- `snapUp(1n, null, 0, 84532)`; `snapUp(1n, {}, 0, 84532)`
- `remainingAfter(null, new Set())`; `remainingAfter({ parts: [null] }, new Set([0]))`
