# GP-FINANCIAL-ORACLE findings

Base `origin/main` `b40f2eca`. Severity: **high** wrong value moves or is recorded; **medium** a wrong value is
displayed or authorized but caught before funds move; **low** fail-closed refusal or unreachable edge; **info**
documentation or spec gap. AI-assisted engineering review, not a professional audit.

Each confirmed production finding is routed to its existing owner; nothing here changes production code.

## Confirmed

| Id | Sev | Scope | Finding | Reproduction | Owner |
|---|---|---|---|---|---|
| FIN-F01 | low | core-beta | `grossForNet(net(MAX_ROUTER_GROSS))` throws `INVALID_INPUT net too large` although `MAX_ROUTER_GROSS` delivers that net exactly. Cause: `packages/chain-adapters/src/fees.ts:87` rejects the first estimate `ceil(400N/399) = G*+1` before the downward correction at `:88`. Only this single net (about 4.62e75 base units) is affected; it fails closed. Every consumer inherits the refusal: adapter, reconciliation registration and web receipt binding (140 + 24 full-scale fuzz hits, all refused). | `src/differential/fees.differential.test.ts` "FIN-F01"; `grossForNet(4620104360568916197400482301846647523345472388159058505174357601915733872634n)` | open #796 and #897 (C05) both already remove the early bound check; the oracle tests accept either outcome and record which |
| FIN-F02 | info | core-beta (+ dormant copy) | The claim that the minimal gross "may deliver more than `net` by at most 1 base unit" is false: the oracle proves and tests that it delivers **exactly** `net` for every representable net (invariant N-2: `net(g)` is surjective). The sentence appears at `chain-adapters/src/fees.ts:77`, `chain-adapters/DEVIATIONS.md:16` and `ux-fees/src/preview.ts:187`, where it justifies an informational warning that can never fire (`ux-fees` is dormant). Wording only. | `src/oracle/oracle.test.ts` (40,000-net brute force), campaign E2 (100,000 cases) | `fees.ts` wording is already corrected in open #796 and #897 (C05); `DEVIATIONS.md:16` is not touched by either and goes to the same C05 owner; `ux-fees` text is dormant (informational) |
| FIN-F06 | info | stopped (F13 library) | `@ghostpay/ux-fiat` `parseUnits` bounds results by 78 decimal digits (`decimal.ts:3` "uint256-sized", check `absBig(amount) >= 10^78` at `:25`), but 10^78 - 1 is about 8.6 times 2^256 - 1. It returns the exact value for text above uint256, e.g. `parseUnits('9'.repeat(78), 0) = 10^78 - 1`; every other production parser refuses. `ux-fiat` is preserved F13 code (STOP_WORK F13, permanently archived; requirement PARSE-UXFIAT-01 is `stopped`) and no app imports it (repository grep), so the value cannot reach a payment. | `src/dormant/uxFiatDecimal.test.ts` "FIN-F06" (pins current behaviour; flips when fixed); isolated from the beta suites | No live owner (F13 archived, #566 closed). Integration coordinator decision; if shared-core exact-amount parsing needs a uint256 bound, that is separate core work, not F13 repair |
| FIN-F05 | low | dormant | `@ghostpay/payer-sponsor` `routerFee` (`routerTargets.ts:84`) keeps its own fee copy with no `MAX_ROUTER_GROSS` guard, so it returns a fee for a gross where both routers revert; it is also used internally by `assertRouterPayCanSucceed` (`:226`). Not wired into apps; on-chain revert is the backstop. | `src/dormant/payerSponsorFee.test.ts` | No owner of `routerTargets.ts`: open #878 is the adjacent live payer-sponsor PR but does not touch this file. Integration coordinator decision (dormant) |

## Owner decisions (spec gaps, no defect claimed)

| Id | Gap | Current behaviour | Source |
|---|---|---|---|
| FIN-D01 (S-ROUND) | `FEE_SCHEDULE.md` section 2 gives the F-SPONSOR policy `max(gas x 1.10, 50 bps)` capped at 300 bps but not its rounding. | `chain-adapters` `sponsorFee` rounds both terms up and floors the cap; the oracle accepts either rounding and records this. | MATHEMATICAL_INVARIANTS S-ROUND |
| FIN-D02 | Sponsored sweep of a very small amount: the floor-rounded cap is 0 below 34 base units, so the fee is 0. | `sponsorFee(1..33, gas) = 0`; relayer refuses uneconomical quotes separately. | requirements FEE-SPONSOR-01, FEE-SWP-02 |
| FIN-D03 | Decimal text grammar differs across parsers (whitespace trimming, trailing zeros beyond the token's decimals, maximum digits) without a single written rule. Values never differ where two parsers both accept (see DIFFERENTIAL_RESULTS). | web `format.ts`, `ux-fiat`, `payment-uri` | requirements PARSE-* |
| FIN-D04 | Invoice tax rounding (half-up) has no ADR. | out of beta scope for this oracle | requirements TAX-TOTALS-01 |

## Policy differences recorded (no defect claimed)

- Zero: web `parseUnits`, `ux-fiat`, `ux-export`, `merchant-billing` and `ux-links` (with `allowZero`) return `0n` for
  `'0'`; `payment-uri` and default `ux-links` refuse. The web invoice path refuses a zero token amount at the caller
  (`apps/web/src/lib/invoiceCreate.ts:133`, `units <= 0n` throws). Pinned in `decimal.differential.test.ts`.
- Only the lean web parser trims surrounding whitespace; only `payment-uri` accepts trailing zeros beyond the token
  decimals (it strips them); `ux-links` refuses any fraction ending in 0. Covered by FIN-D03.
- `assertPreviewMatchesCalldata` reports a native-to-ERC-20 change as `field method` (compared before `token`); fee
  policy changes below 400 base units produce identical calldata and are correctly accepted.

## Contract differential

1,600 mined cases on GhostPayRouter, GhostPaySweepRelayer and GhostPayPolicyRouter: no disagreement with the oracle
(DIFFERENTIAL_RESULTS.md).

## Independent audit (milestone H)

Five independent reviewers (oracle mathematics, false-pass risk, evidence integrity, scope compliance, finding
re-verification), each finding then attacked by two refuters (61 agents, `wf_eda70a94-abd`). AI-assisted review, not a
professional audit. 28 raw findings: **23 confirmed** (after refutation, severities: 0 high, 2 medium-or-low,
13 low, 8 info), **5 refuted**. None is a production defect; FIN-F02, FIN-F05 and FIN-F06 were corrected above from
the re-verification lens. Disposition of each confirmed item is in the table below (AUDIT_FIXES pending until the fix
workflow lands).

## Pending

Mutation results are recorded here when they finish.
