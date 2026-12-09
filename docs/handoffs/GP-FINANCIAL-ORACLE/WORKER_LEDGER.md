# GP-FINANCIAL-ORACLE worker ledger

Lead: Claude Code session `session_01KtKj8ketR5Y5CmFonedqi8` (configured model Opus 5.5). Subagents ran through the
Workflow tool with the model selectors `haiku` and `sonnet`; no Fable or separate Opus selector was used unless a row
says so. All workers wrote only their listed files and never committed; the lead reviewed, ran and committed.

| Workflow / run | Worker | Model | Owned files | Result |
|---|---|---|---|---|
| `wf_af514c87-5bc` inventory | 5 area inventories | haiku | none (read-only) | 68 requirement rows |
| `wf_af514c87-5bc` inventory | 5 area critics | sonnet | none (read-only) | citations spot-checked, rows corrected/added |
| lead | oracle, fee differential, E1-E3 campaigns, stress, mutation runner | lead | `src/oracle/**`, `src/isolation.test.ts`, `src/differential/{fees.differential.test.ts,vectors.testutil.ts}`, `src/fuzz/{campaign.testutil.ts,fees.fuzz.test.ts}`, `src/stress/**`, `src/dormant/**`, `scripts/**`, docs | committed |
| `wf_33000af2-b1a` anvil differential | implementer + skeptic | sonnet | `src/differential/{anvil.testutil.ts,router.anvil.test.ts,sweep.anvil.test.ts,policyRouter.anvil.test.ts}` | in progress |
| `wf_c923e19a-f58` cross-feature/decimal/stateful | worker 1 + skeptic | sonnet | `src/fuzz/{decimal,ledger}.fuzz.test.ts`, `src/differential/decimal.differential.test.ts` | in progress |
| `wf_c923e19a-f58` cross-feature/decimal/stateful | worker 2 + skeptic | sonnet | `src/differential/crossfeature{.test,.testutil}.ts`, `src/fuzz/crossfeature.fuzz.test.ts` | in progress |
