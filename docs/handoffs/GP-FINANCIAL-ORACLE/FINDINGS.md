# GP-FINANCIAL-ORACLE findings

Base `origin/main` `b40f2eca`. Severity: **high** wrong value moves or is recorded; **medium** a wrong value is
displayed or authorized but caught before funds move; **low** fail-closed refusal or unreachable edge; **info**
documentation or spec gap. AI-assisted engineering review, not a professional audit.

Confirmed production findings go to their existing owner where one exists (FIN-F01, FIN-F02: the C05 owner, #796/#897);
FIN-F05 and FIN-F06 have no live owner and go to the integration coordinator. Nothing here changes production code.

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
| FIN-D04 | Invoice tax rounding (half-up) has no ADR. | out of beta scope for this oracle | requirements TAX-TOTALS-01-LINE-TAX |

## Policy differences recorded (no defect claimed)

- Zero: web `parseUnits`, `ux-export`, `merchant-billing` and `ux-links` (with `allowZero`) return `0n` for
  `'0'`; `payment-uri` and default `ux-links` refuse. The web invoice path refuses a zero token amount at the caller
  (`apps/web/src/lib/invoiceCreate.ts:133`, `units <= 0n` throws). Pinned in `decimal.differential.test.ts`. Stopped
  F13 `ux-fiat` also returns `0n`; that is pinned separately in `src/dormant/uxFiatDecimal.test.ts`.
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
professional audit. 28 raw findings: **23 confirmed**, **5 refuted**. Severity as filed: 1 high, 9 medium, 11 low,
2 info. Severity after refutation (the higher of the two refuters' corrected severities): **0 high, 2 medium, 14 low,
7 info**. None is a production defect; all concern this package's evidence, tooling or handoff text.

| Id | Filed / corrected | Finding (short) | Disposition | Status |
|---|---|---|---|---|
| C00 | medium / low | Ledger dedupes payment keys per invoice, not ledger-wide (L-2) | ledger-isolation fix, regression first | FIXED (`cce70243`) |
| C01 | info / info | Independence guard misses side-effect and dynamic imports | ledger-isolation: guard widened | FIXED (`cce70243`) |
| C02 | info / info | Decimal oracle calls >200-char exact texts 'invalid' | decimal-dormant: 'unsupported' + cap test | FIXED (`cce70243`) |
| C03 | high / medium | Anvil differential suites skip in hosted PR CI while CI passes | Shared CI workflow is not this mission's to edit; exact `ci.yml` patch in NEXT_STEPS.md | ROUTED (CI owner) |
| C04 | medium / low | Mutation runner leaves sources mutated if interrupted | mutation-runner: journal, signal handlers, startup recovery | FIXED (`cce70243`) |
| C05 | medium / medium | 'DETECTED' = any non-zero exit, no clean baseline | mutation-runner: baseline + DETECTED/ERROR/SURVIVED | FIXED (`cce70243`) |
| C06 | low / low | Dirty check misses staged changes | mutation-runner: clean-tree requirement | FIXED (`cce70243`) |
| C07 | low / info | Partial run overwrites committed full results | mutation-runner: `--only` needs `--out`, id validation | FIXED (`cce70243`) |
| C08 | low / info | Model-stress settlement history missing from digest/checkpoints; settlement ids covered 32 of 512 | stress: all 512 ids used; the ledger leg is still not in the digest or checkpoints, stated as a limit (oracle self-consistency, rebuilt on resume; STRESS_RESULTS.md) | FIXED (ids, `cce70243`) + DOC_FIXED (limit) |
| C09 | low / info | Model-stress grossForNet never reaches ORACLE_MAX_NET | stress: ORACLE_MAX_NET draw + counters | FIXED (`cce70243`) |
| C10 | low / low | `interruptIdentical` not checked against a mid-run kill | stress.mjs strict check | FIXED (`cce70243`) |
| C11 | low / low | Docs: stress budgets scale with FIN_ORACLE_SCALE (they do not) | stress README | FIXED (`cce70243`) |
| C12 | medium / low | Duplicate of C04 (other lens) | as C04 | FIXED (`cce70243`) |
| C13 | medium / low | Duplicate of C05 (other lens) | as C05 | FIXED (`cce70243`) |
| C14 | medium / low | FIN-F06 routed to archived F13 PR #566; stopped ux-fiat exercised by non-dormant suites | FIN-F06 reclassified; ux-fiat checks and pin moved to `src/dormant/` (still run by default `npm test`, outside beta acceptance) | DOC_FIXED + FIXED (`cce70243`) |
| C15 | medium / low | Handoff status docs stale; PR body pointer | STATUS/WORKER_LEDGER/NEXT_STEPS rewritten (90d8ca1d) | DOC_FIXED |
| C16 | low / low | CI skip mechanism misdescribed | DIFFERENTIAL_RESULTS: shard placement (90d8ca1d) | DOC_FIXED |
| C17 | low / low | Undeclared source reads from apps/web | edges documented in `packages/financial-oracle/README.md` "Cross-workspace source reads"; affected-check selection and the package map still do not see them | DOC_FIXED (`cce70243`) |
| C18 | medium / low | FIN-F06 labelled shared-core | reclassified as stopped F13 library, coordinator decision | DOC_FIXED |
| C19 | medium / low | REQUIREMENTS rows not traced to tests | requirements: per-row coverage column + summary | FIXED (`cce70243`) |
| C20 | low / low | STATUS/WORKER_LEDGER underclaim | rewritten (90d8ca1d) | DOC_FIXED |
| C21 | low / info | FIN-F02 reach underclaimed | widened to fees.ts, DEVIATIONS.md, ux-fees preview (90d8ca1d) | DOC_FIXED |
| C22 | low / info | FIN-F05 owner #878 wrong | no live owner; coordinator decision (90d8ca1d) | DOC_FIXED |

Refuted (kept for the record, no change made on their account): ledger aliasing; PolicyAccount not modelled; sweep
domain separator unchecked; native >2^127 eth_call only; dormant test in the default suite. The third and fourth
were still strengthened (sweep `DOMAIN_SEPARATOR` check, `eth_simulateV1` transfer traces) because the cost was low.
`src/dormant/` (payer-sponsor since `1cf5ff74`, ux-fiat since `cce70243`) still runs in the default `npm test` suite.

Status key: FIXED = code change from the audit-fix workflow (`wf_ff7c2aad-0a1`), each verified by an independent
skeptic, integrated and run in full with anvil before commit `cce70243`; DOC_FIXED = corrected in the handoff docs; ROUTED = needs an owner outside this mission.

## Mutation (milestone F)

24 of 24 injected financial defects (14 TypeScript, 10 Solidity) were detected by oracle comparisons; 0 survived,
0 errors. No new finding. Details in MUTATION_RESULTS.md.
