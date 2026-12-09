# GP-FINANCIAL-ORACLE findings

Base `origin/main` `b40f2eca`. Severity: **high** wrong value moves or is recorded; **medium** a wrong value is
displayed or authorized but caught before funds move; **low** fail-closed refusal or unreachable edge; **info**
documentation or spec gap. AI-assisted engineering review, not a professional audit.

Each confirmed production finding is routed to its existing owner; nothing here changes production code.

## Confirmed

| Id | Sev | Scope | Finding | Reproduction | Owner |
|---|---|---|---|---|---|
| FIN-F01 | low | core-beta | `grossForNet(net(MAX_ROUTER_GROSS))` throws `INVALID_INPUT net too large` although `MAX_ROUTER_GROSS` delivers that net exactly. Cause: `packages/chain-adapters/src/fees.ts:87` rejects the first estimate `ceil(400N/399) = G*+1` before the downward correction at `:88`. Only this single net (about 4.62e75 base units) is affected; it fails closed. | `src/differential/fees.differential.test.ts` "FIN-F01"; `grossForNet(4620104360568916197400482301846647523345472388159058505174357601915733872634n)` | #796 / #897 (C05) |
| FIN-F02 | info | core-beta | `fees.ts:76` says the minimal gross "may deliver more than `net` by at most 1 base unit". The oracle proves and tests that it delivers **exactly** `net` for every representable net (invariant N-2: `net(g)` is surjective). Wording only. | `src/oracle/oracle.test.ts` (40,000-net brute force), campaign E2 | #897 (C05 owns `fees.ts`) |
| FIN-F05 | low | dormant | `@ghostpay/payer-sponsor` `routerFee` (`routerTargets.ts:84`) keeps its own fee copy with no `MAX_ROUTER_GROSS` guard, so it returns a fee for a gross where both routers revert. Not wired into apps; on-chain revert is the backstop. | `src/dormant/payerSponsorFee.test.ts` | #878 (PH-1..PH-4) |

## Owner decisions (spec gaps, no defect claimed)

| Id | Gap | Current behaviour | Source |
|---|---|---|---|
| FIN-D01 (S-ROUND) | `FEE_SCHEDULE.md` section 2 gives the F-SPONSOR policy `max(gas x 1.10, 50 bps)` capped at 300 bps but not its rounding. | `chain-adapters` `sponsorFee` rounds both terms up and floors the cap; the oracle accepts either rounding and records this. | MATHEMATICAL_INVARIANTS S-ROUND |
| FIN-D02 | Sponsored sweep of a very small amount: the floor-rounded cap is 0 below 34 base units, so the fee is 0. | `sponsorFee(1..33, gas) = 0`; relayer refuses uneconomical quotes separately. | requirements FEE-SPONSOR-01, FEE-SWP-02 |
| FIN-D03 | Decimal text grammar differs across parsers (whitespace trimming, trailing zeros beyond the token's decimals, maximum digits) without a single written rule. Values never differ where two parsers both accept (see DIFFERENTIAL_RESULTS). | web `format.ts`, `ux-fiat`, `payment-uri` | requirements PARSE-* |
| FIN-D04 | Invoice tax rounding (half-up) has no ADR. | out of beta scope for this oracle | requirements TAX-TOTALS-01 |

## Pending (in progress, not yet confirmed or refuted)

Contract differential, cross-feature consistency, decimal and stateful campaigns, mutation results and the
independent audit are recorded here when they finish.
