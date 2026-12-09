# GP-FINANCIAL-ORACLE status

Base: `origin/main` `b40f2eca`; main `1366f40c` merged in at `d02991aee`. Branch: `nodata/bold-goodall-3c93rp`. Draft PR:
[djshellshoxxx/GhostPay#918](https://github.com/djshellshoxxx/GhostPay/pull/918). Final checkpoint 2026-12-09.
AI-assisted engineering work, not a professional audit or certification.

States: PASS (ran, all required checks green), FAIL, BLOCKED (cannot run here; owner action named), NOT RUN,
NOT APPLICABLE. A skipped required test is never a pass.

| Milestone | State | Evidence |
|---|---|---|
| Ownership reconciliation | PASS | claim in `docs/ai/ACTIVE_WORK.md`; owners listed below |
| A requirement inventory | PASS | REQUIREMENTS.md, requirements.json: 68 rows (42 core-beta, 14 dormant, 10 unclear, 2 stopped); per-row oracle coverage: core-beta 22 covered, 9 partial, 11 not covered (each with a reason) |
| B independent oracle | PASS | `src/oracle/**` (exact integers and rationals, no production imports, no floats; isolation guard with 53 negative controls); 100% statement, line and function coverage |
| C contract differential | PASS locally / BLOCKED in hosted CI | DIFFERENTIAL_RESULTS.md: 1,600 mined cases on 3 compiled contracts plus 12 native grosses above 2^127 simulated with transfer traces, 0 disagreements; invoice `tokenAmount` (D-3) against invoice-schema. Hosted CI skips the anvil suites for this workspace (CI owner action, NEXT_STEPS.md) |
| D cross-feature consistency | PASS | DIFFERENTIAL_RESULTS.md, FUZZ_RESULTS.md (X1, X2); stale terms refused per field |
| E fuzz | PASS | FUZZ_RESULTS.md: 16 beta campaigns, 720,000 cases at full budget, 0 failures; 2 dormant ux-fiat campaigns (50,000) reported separately |
| F mutation | PASS | MUTATION_RESULTS.md: 24 of 24 injected defects detected (14 TypeScript, 10 Solidity, at least one per rule with a production implementation), clean baseline, clean tree before and after |
| G stress | PASS locally | STRESS_RESULTS.md: 400,000 model ops with SIGKILL and strict resume identity; 10,000 mined payments with dump/load resume |
| H independent audit | PASS (AI-assisted) | FINDINGS.md: 23 confirmed (0 high, 2 medium, 14 low, 7 info after refutation; none a production defect), 5 refuted; 22 fixed in code or docs, 1 routed (C03, hosted CI wiring) |
| I QA | PASS locally / hosted CI pending | verification.json: typecheck, lint, test with coverage and anvil (18 files, 137 tests, 0 skipped), package-map, secret scan, action pins all PASS on code head `ca144581`; hosted CI on the final head is pending (verification.json `hosted-ci-final-head` NOT RUN); its result is to be recorded in the PR #918 body (NEXT_STEPS item 1) |

Implementation: 100% of the in-scope deliverables (A-I). Qualification: 12 of 14 applicable checks PASS
(verification.json); the other two are hosted CI on the final head (pending when this was written) and the hosted
anvil legs (BLOCKED, CI owner). Merge: the owner authorized merging #918 once every check on the exact head is green
(2026-12-09). The integration lock (generation 81, held by another coordinator, lease expired 2026-12-04) is not adopted
or edited. Hosted results and the merge outcome are recorded in the PR #918 description, so recording them creates no new
unqualified head.

## Production findings (routed, not fixed here)

FIN-F01 (low, core-beta, fails closed) and FIN-F02 (info): both already addressed in open #796/#897 except
`chain-adapters/DEVIATIONS.md:16` and the dormant copy at `ux-fees/src/preview.ts:187` (#897 edits that file's `grossFor`
but leaves the sentence). FIN-F05 (low, dormant) and FIN-F06 (info, stopped F13 library): no live owner,
integration coordinator decision. Owner decisions FIN-D01..D04. See FINDINGS.md.

## Ownership reconciliation (2026-12-09)

- Read: `AGENTS.md` (stop-work + shared-core privacy clarification), `docs/ai/STOP_WORK_20261125.md`, `docs/ai/HANDOFF.md`,
  `docs/ai/WORKFLOW.md`, `docs/ai/ACTIVE_WORK.md`, PR #380 (ledger, lease held, no takeover), PR #907 (parallel-completion lanes).
- Live financial owners (open PRs, read-only for this mission): C05 #897 and #796 (ordinary fees, gross-for-net boundary),
  C10 #898/#900 (signed receipts), sweep #772/#774, deploy fee-freeze #834, fee read-outage #763, P12 #903 (#873 merged 2026-12-09),
  AMTSHAPE #912/#913 (dormant), P13 #901/#902 (dormant; #888 merged into main as `608fad6f8`).
- Existing differential: `packages/chain-adapters/src/router.anvil.test.ts` compares chain-adapters fee math with the compiled
  router. It is not independent of production arithmetic (it imports `routerFee`/`routerSplit`); this mission adds the third,
  independent leg and reuses its anvil start pattern.
- No existing independent financial oracle found (searched tree, open PRs, remote refs for oracle/financial/differential).
- No production, contract, CI workflow or other-owner file is modified by this branch (verified with `git diff --stat
  origin/main...HEAD`; only `packages/financial-oracle/**`, `docs/handoffs/GP-FINANCIAL-ORACLE/**`, the package-lock
  workspace entry, the package map row and the ACTIVE_WORK claim).
