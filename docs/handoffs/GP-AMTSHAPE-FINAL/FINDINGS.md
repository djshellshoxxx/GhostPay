# GP-AMTSHAPE-FINAL findings

Severity scale: High (wrong funds moved or wrong paid status applied), Medium (wrong figure or proposal shown, or unbounded work), Low (malformed input handled with an untyped crash or a fail-closed inconsistency), Info (documented limitation, no repair). Every repaired finding has a regression that failed on base `b40f2eca` first (`evidence/D1-D4-red-b40f2eca.txt`: 24 failed, 2 passed) and passes after the repair (`evidence/D1-D4-green.txt`: 26 passed).

| ID | Sev | Area | Finding | Evidence | Status |
|---|---|---|---|---|---|
| D1 | Low | `planSplit` stale/mutated input | Options were read up to five times. An accessor returning a different `invoiceNet` on a late read produced `overpayNet = -7,999,999` (type promises `>= 0`). A random source that mutated the options object was caught only by the final invariant check. Non-object options threw a raw `TypeError`. | `src/input-safety.regression.test.ts` D1 | Fixed: every option is read once into a frozen snapshot; non-object rejected `INVALID_INPUT`. |
| D2a | Medium | `matchSplitGroup` duplicate ids | Ids differing only in letter case (`0xAB`, `0xab`: one hex tx seen from two sources) were both accepted and proposed together as one 1000-unit group from a single 500-unit payment (double-counted paid amount). | D2 "letter case" | Fixed: ids compared ignoring case; a repeat is `INVALID_INPUT` (fail closed, as for exact repeats). |
| D2b | Medium | `matchSplitGroup` resource bound | Id length was unbounded and the sort joined ids on every comparison: 16 ids of 100,000 chars took 179 s (probe on base). | D2 "longer than", "maximum length" | Fixed: ids and tokens 1..256 chars (`MAX_PAYMENT_ID_LENGTH`), sort keys built once. 16 ids of 256 chars: well under the 5 s test bound. |
| D2c | Low | `matchSplitGroup` input types | Non-string or empty token or id, a `null` entry, a non-array list or a non-object query threw a raw `TypeError`; a numeric id `5` and string `'5'` were both accepted. Payment fields were re-read after validation (accessor could inflate `net`). | D2 type cases, "reads each payment field once" | Fixed: typed `INVALID_INPUT`; every field read once into a copy. |
| D3 | Low | `remainingAfter` | A non-Set `paid` threw a raw `TypeError`; a plan whose part indexes did not match positions was accepted (paid/unpaid split computed on the wrong parts). | D3 | Fixed: `paid` must be a `Set`; part `index` must equal its position. |
| D4 | Low | `assertDistinctPartKeys` (AB-S7) | Reuse detection compared raw strings: `0xab…` and `ab…`, or empty strings, passed as distinct. | D4 | Fixed: address `0x`+40 hex, key `0x02`/`0x03`+64 hex (the router's 33-byte rule); malformed is `INVALID_INPUT`. |
| I1 | Info | AB-R4 non-idempotent `snapUp` | Applying `snapUp` twice can exceed the authorised bound relative to the original gross: 1,234,567 at 100 bps snaps to 1,240,000 then 1,250,000, total +15,433 against a 12,345 cap. | probe (base); see `REQUIREMENTS.md` | No repair (documented deviation 4). In-package callers apply it once to an unsnapped value (`freeDraft` per part; `denomDraft` once on the remainder part, with total slack checked against the cap of the original gross). No caller outside the package exists. Fuzz invariant: `snapSlackGross <= floor(G * roundMaxBps / 10000)`. Future callers must snap only the original gross. |
| I2 | Info | top of the router range | On main, `grossForNet` can refuse a representable net near `MAX_ROUTER_GROSS`, so `planSplit` returns `INVALID_INPUT` there. | C05 #796/#897 | Owned by C05; not duplicated here. Fuzz ranges stay below that boundary. |
| I3 | Info (closed) | `feeDelta` near the top | With rounding, `grossTotal` can exceed `MAX_ROUTER_GROSS` (every part is still valid on chain); `feeDelta` then fails closed with `INVALID_INPUT`. | source review; full-budget fuzz before the merge (62 refusals) | Fixed by #912 at merge `8be841d2`: rounding slack is clamped to `MAX_ROUTER_GROSS - G`, so no refusal remains (post-merge full run: 0). |

## After merging #912 (`8be841d2`)

- #912 independently fixed the D1, D2c and D3 classes and the 10 raw-`TypeError` entry points the fuzz campaign listed in `KNOWN_UNTYPED` (now empty), plus I3 (rounding slack clamped to `MAX_ROUTER_GROSS - G`). Its `readProp`/`guardRead` structure replaces this branch's own snapshot code.
- Kept on top of #912: D2a (case-insensitive id uniqueness), D2b (`MAX_PAYMENT_ID_LENGTH`), D3 strictness (real `Set`; part `index` equals position; #912 accepted a permuted plan and any Set-like object such as an empty `Map`), D4 (address and key formats; #912 checked only non-empty, trimmed strings).
- #912 refuses negative block times; the matching fuzz generator now draws non-negative times and a separate test pins the refusal.

## Independent review rounds (AI-assisted, not a professional audit; `REVIEW.md`)

Severities below use this file's scale (top of the page). The reviewers' own labels differ in places and are kept in `REVIEW.md`. Round 1 (workflow `wf_cfffd16c-fdd`, 4 lenses, 2 adversarial verifiers per finding) found no defect that moves funds or sets a wrong paid status. Repairs below each have a regression that failed first.

| ID | Sev | Area | Finding | Evidence | Status |
|---|---|---|---|---|---|
| R1 | Medium | `reviewPlan` | Read only `parts.length` and the stated totals: a rebuilt plan with self-consistent but false totals, empty-object parts, a fee delta of -3 or 10 (k = 2) or any `overpayNet` was shown as review figures. | `R1-R2-red.txt` (14 failed), `R1-R2-green.txt` | Fixed: parts read once, part `index` must equal its position, fee/net checked against the router split, totals recomputed from the parts, `feeDeltaBase` in `0..k-1`, `overpayNet` in `0..netTotal-1`. |
| R2 | Low | hostile arrays | `Array.isArray`, `.length` or `.slice` ran outside `guardRead` in `matchSplitGroup`, `assertDistinctPartKeys`, `totalsOf`, `assertPlanInvariants`, `pickBufferPart`, `shuffle`: a revoked or throwing Proxy surfaced as a raw error. | `R1-R2-red.txt`, `R1-R2-green.txt` | Fixed: reads inside `guardRead`, typed `INVALID_INPUT`. |
| R3 | Low | AB-H2 copy lint | A negation up to 24 characters earlier exempted a word across `,` `;` `:` dashes or `only`/`but`/`and` ("No fee, fully private." passed); noun forms were never checked. | `R3-red.txt`, `R3-green.txt` | Fixed: negation must govern the word; noun and derived forms added (stricter than spec, DEVIATIONS 12). |
| R4 | Low | fuzz oracle | After #912's slack clamp the planSplit campaign still excused an `INVALID_INPUT` near the router maximum (old I3), so removing the clamp passed; the oracle skipped the fee-delta check above the maximum. | `R4-clamp-mutant.txt` | Fixed: escape removed, oracle flags any gross above `MAX_ROUTER_GROSS`; the clamp mutant now fails the campaign. |
| T1 | Low | tests and evidence | Stress test accepted either outcome near the maximum; a partial-payment assertion was implied by its own condition; native and T2 differential rejections lacked revert-reason, log and balance checks; FUZZ, DIFFERENTIAL, PARTIAL_AND_STRESS and REQUIREMENTS described pre-merge results. | review round 1 | Fixed: real assertions; docs regenerated from post-merge runs (`evidence/fuzz-post-merge/`, `evidence/differential-post-merge/`). |

Round 2 (re-review of the round 1 repairs, `wf_95b02dca-b9c`, 2 lenses, 2 verifiers each):

| ID | Sev | Area | Finding | Evidence | Status |
|---|---|---|---|---|---|
| R5a | Low | `remainingAfter` | `paid instanceof Set` and its iteration ran outside `guardRead`: a revoked-proxy `paid` threw a raw `TypeError` (12 of 2,318 full-budget fuzz calls), and a Set subclass with a throwing iterator leaked its error. | `R5-red.txt` (7 failed), `R5-green.txt` | Fixed: check and iteration inside `guardRead`; full-budget fuzz 26/26. |
| R5b | Medium | `reviewPlan` | `parts.length` was read six times: a Proxy reporting 2 then 3 gave `walletPrompts` 3 for 2 checked parts. | `R5-red.txt`, `R5-green.txt` | Fixed: length read once. |
| R5c | Low | `shuffle`, `snapUp` grid | `slice()` let an Array subclass's `Symbol.species` choose the copy, which was then read outside `guardRead`. | `R5-red.txt`, `R5-green.txt` | Fixed: copy by index into a plain array inside `guardRead`. |
| R5d | Medium | AB-H2 copy lint | `or` ended the negation scope, so "not anonymous or untraceable" was flagged; each occurrence scanned back to the sentence start (220 KB without a sentence break took about 59 s). | `R5-red.txt`, `R5-green.txt` | Fixed: `or` keeps the scope; fixed-size look-back window (0 differences from the sentence-wide version on 300,000 random token strings). |

Refuted (2 of 2 verifiers each): unbounded iteration of a caller-supplied endless Set iterator, and a Proxy whose prototype chain is a cycle. Caller-supplied code that never returns can hang any call; recorded as a limit in DEVIATIONS 12, not repaired.

