# GP-FINANCIAL-ORACLE worker ledger

Lead: Claude Code session `session_01KtKj8ketR5Y5CmFonedqi8` (configured model Opus 5.5). Subagents ran through the
Workflow tool. "inherit" means the session model (Opus); `sonnet` and `haiku` were explicit selectors. No Fable worker
was used. All workers wrote only their listed files and never committed; the lead reviewed, ran and committed.

| Workflow / run | Worker | Model | Owned files | Result |
|---|---|---|---|---|
| `wf_af514c87-5bc` inventory | 5 area inventories | haiku | none (read-only) | 68 requirement rows |
| `wf_af514c87-5bc` inventory | 5 area critics | sonnet | none (read-only) | citations spot-checked, rows corrected/added |
| lead | oracle, fee differential, E1-E3 campaigns, stress, mutation runner, docs | lead | `src/oracle/**`, `src/isolation.test.ts`, `src/differential/{fees.differential.test.ts,vectors.testutil.ts}`, `src/fuzz/{campaign.testutil.ts,fees.fuzz.test.ts}`, `src/stress/**`, `src/dormant/**`, `scripts/**`, docs | committed |
| `wf_33000af2-b1a` anvil differential | implementer + skeptic | sonnet | `src/differential/{anvil.testutil.ts,router,sweep,policyRouter .anvil.test.ts}` | 65 passed; skeptic: no false pass, 6 minor gaps; `c233f289` closed five (policy-router native overflow remains a documented limit, DIFFERENTIAL_RESULTS.md); the sixth (native grosses above 2^127 checked by `eth_call` only) was closed with `eth_simulateV1` transfer traces in `cce70243` (`wf_ff7c2aad-0a1`) |
| `wf_c923e19a-f58` cross-feature/decimal/stateful | worker 1 + skeptic | sonnet | `src/fuzz/{decimal,ledger}.fuzz.test.ts`, `src/differential/decimal.differential.test.ts` | committed `b9be5692`; skeptic found 7 false-pass risks |
| `wf_c923e19a-f58` cross-feature/decimal/stateful | worker 2 + skeptic | sonnet | `src/differential/crossfeature{.test,.testutil}.ts`, `src/fuzz/crossfeature.fuzz.test.ts` | committed `b9be5692`; skeptic found 4 problems (2 vacuous-pass risks, an unasserted FIN-F01 tolerance, missing ERC-20 boundary vectors); the lead added the skipped CLI test as a 5th fix item |
| `wf_afaad73c-600` review fixes | 2 fixers + 2 skeptics | sonnet | worker 1 and worker 2 files | all risks closed or documented; 39 tests; committed `6205ec3f` |
| `wf_eda70a94-abd` independent audit (H) | 5 lens auditors + 2 refuters per finding (61 agents) | inherit (Opus) | none (read-only) | 23 confirmed, 5 refuted; FINDINGS.md |
| `wf_ff7c2aad-0a1` audit fixes | 6 fixers + 6 skeptics | fixers: ledger+isolation and mutation runner inherit (Opus); decimal+dormant, stress, anvil tests, requirements sonnet; skeptics sonnet | disjoint: ledger+isolation; decimal+dormant ux-fiat; mutation runner; stress+README; anvil tests; requirements | every item closed by its skeptic except C04/C12, rated closed for catchable signals and partial for SIGKILL by design (limit documented in MUTATION_RESULTS.md); lead reconciled `oracle.test.ts:156` with the 200-character cap, made the dormant classifier value-check out-of-domain accepts (negative control red), forced an `ORACLE_MAX_NET` share in model stress; committed `cce70243` |
| lead | full-scale fuzz run 2, mutation campaigns, QA | lead | evidence and result docs | 720,000 beta fuzz cases pass; 16/16 mutants detected (`36471565`) |
| `wf_d9886a1a-6bb` final doc review | 4 claim checkers + 1 refuter per discrepancy (38 agents) | inherit (Opus) | none (read-only) | 34 reported, 32 confirmed, 2 refuted; all 32 corrected (`b0f3320a`) |
| lead | gaps found by that review | lead | `src/differential/invoiceAmount.differential.test.ts`, `scripts/mutation.mjs` | D-3 differential (AMT-01 now covered); mutants S05-S09, M13-M15 for rules without one; S09 rewritten to avoid an overflow-only detection; 24/24 detected (`ca144581`); QA PASS on `ca144581` |
| lead | merge with main (PR was unmergeable, so no hosted runs were created) | lead | `docs/ai/ACTIVE_WORK.md`, handoff docs | merged `origin/main` `1366f40c` at `d02991aee` keeping both ACTIVE_WORK claims; oracle suite rerun after rebuilding ux-vault (18 files, 137 tests, 0 skipped); stale queued CI run on `97772cc9` force-cancelled (it held the concurrency group); #932 same-line `ci.yml` overlap recorded; owner merge authorization recorded |

Worker summaries (three sentences or fewer each) are in the workflow journals under
`~/.claude/projects/-home-user-GhostPay/<session>/subagents/workflows/<run>/journal.jsonl` on the lead's machine; the
results that matter are folded into the result documents in this directory.
