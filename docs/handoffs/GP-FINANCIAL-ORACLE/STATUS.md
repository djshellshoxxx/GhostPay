# GP-FINANCIAL-ORACLE status

Base: `origin/main` `b40f2eca`. Branch: `nodata/bold-goodall-3c93rp`. Draft PR:
[djshellshoxxx/GhostPay#918](https://github.com/djshellshoxxx/GhostPay/pull/918). Updated per checkpoint (2026-12-09).
AI-assisted engineering work, not a professional audit or certification.

States: PASS (ran, all required checks green), FAIL, BLOCKED (cannot run here; owner action named), NOT RUN,
NOT APPLICABLE. A skipped required test is never a pass.

| Milestone | State | Evidence |
|---|---|---|
| Ownership reconciliation | PASS | claim in `docs/ai/ACTIVE_WORK.md`; owners listed below |
| A requirement inventory | PASS | REQUIREMENTS.md, requirements.json: 68 rows (42 core-beta, 14 dormant, 10 unclear, 2 stopped) |
| B independent oracle | PASS | `src/oracle/**` (exact integers and rationals, no production imports, no floats); 100% line and function coverage |
| C contract differential | PASS locally / BLOCKED in hosted CI | DIFFERENTIAL_RESULTS.md: 1,600 mined cases on 3 compiled contracts, 0 disagreements. Hosted CI skips the anvil suites for this workspace (CI owner action) |
| D cross-feature consistency | PASS | DIFFERENTIAL_RESULTS.md, FUZZ_RESULTS.md (X1, X2); stale terms refused per field |
| E fuzz | PASS | FUZZ_RESULTS.md: 17 campaigns, 750,000 cases at full budget, 0 failures |
| F mutation | IN PROGRESS | runner hardened after the audit; campaign runs alone after the audit fixes land |
| G stress | PASS locally | STRESS_RESULTS.md: 400,000 model ops with SIGKILL and resume; 10,000 mined payments with dump/load resume |
| H independent audit | DONE, fixes IN PROGRESS | FINDINGS.md "Independent audit": 23 confirmed (none a production defect), 5 refuted |
| I QA | NOT RUN (final) | runs on the final head: typecheck, lint, test with coverage, package-map check, secret scan, hosted CI |

## Production findings (routed, not fixed here)

FIN-F01 (low, core-beta, fails closed) and FIN-F02 (info): both already addressed in open #796/#897 except
`chain-adapters/DEVIATIONS.md:16`. FIN-F05 (low, dormant) and FIN-F06 (info, stopped F13 library): no live owner,
integration coordinator decision. Owner decisions FIN-D01..D04. See FINDINGS.md.

## Ownership reconciliation (2026-12-09)

- Read: `AGENTS.md` (stop-work + shared-core privacy clarification), `docs/ai/STOP_WORK_20261125.md`, `docs/ai/HANDOFF.md`,
  `docs/ai/WORKFLOW.md`, `docs/ai/ACTIVE_WORK.md`, PR #380 (ledger, lease held, no takeover), PR #907 (parallel-completion lanes).
- Live financial owners (open PRs, read-only for this mission): C05 #897 and #796 (ordinary fees, gross-for-net boundary),
  C10 #898/#900 (signed receipts), sweep #772/#774, deploy fee-freeze #834, fee read-outage #763, P12 #873/#903,
  AMTSHAPE #912/#913 (dormant), P13 #888/#901/#902 (dormant).
- Existing differential: `packages/chain-adapters/src/router.anvil.test.ts` compares chain-adapters fee math with the compiled
  router. It is not independent of production arithmetic (it imports `routerFee`/`routerSplit`); this mission adds the third,
  independent leg and reuses its anvil start pattern.
- No existing independent financial oracle found (searched tree, open PRs, remote refs for oracle/financial/differential).
- No production, contract, CI workflow or other-owner file is modified by this branch (verified with `git diff --stat
  origin/main...HEAD`; only `packages/financial-oracle/**`, `docs/handoffs/GP-FINANCIAL-ORACLE/**`, the package-lock
  workspace entry, the package map row and the ACTIVE_WORK claim).
