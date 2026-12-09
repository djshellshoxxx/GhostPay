# GP-FINANCIAL-ORACLE status

Base: `origin/main` `b40f2eca`. Branch: `nodata/bold-goodall-3c93rp`. Updated per checkpoint.

| Milestone | State |
|---|---|
| Ownership reconciliation | DONE (claim in `docs/ai/ACTIVE_WORK.md`) |
| A requirement inventory | DONE: 68 rows (42 core-beta, 14 dormant, 10 unclear, 2 stopped), REQUIREMENTS.md |
| B independent oracle | IN PROGRESS |
| C contract differential | NOT RUN |
| D cross-feature consistency | NOT RUN |
| E fuzz | NOT RUN |
| F mutation | NOT RUN |
| G stress | NOT RUN |
| H independent audit | NOT RUN |
| I QA | NOT RUN |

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
