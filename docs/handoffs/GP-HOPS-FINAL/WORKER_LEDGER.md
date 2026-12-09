# GP-HOPS-FINAL worker ledger

Lead: Claude Code session `01KtKj8k6w3K4uQ4AojzctK3` (this branch, `nodata/laughing-ride-iz0niv`). Sole writer of `packages/hops/**` and this directory. Subagents are read-only unless listed as writers below.

| Worker | Model | Scope | Write access | Status | Output |
|---|---|---|---|---|---|
| ledger:inventory | Haiku (low effort) | requirement inventory from spec 6/8/9 | none | done | `verification.json` draft rows |
| ledger:validate | Sonnet | independent check of each row | none | done (13 state corrections) | `REQUIREMENTS.md` |
| audit:recovery | Opus (high) | state machine, crash/concurrency | none | done, 7 findings | `FINDINGS.md` |
| audit:finance | Opus (high) | arithmetic, fee caps, binding | none | done, 7 findings | `FINDINGS.md` |
| audit:serial | Opus (high) | parse/serialize, secrets, disclosure, dormancy | none | done, 5 findings (1 refuted) | `FINDINGS.md` |
| verify:* (19) | Sonnet | adversarial refutation per finding | none | done: 18 confirmed (severities lowered), 1 refuted | `FINDINGS.md` notes |
| campaign:fuzz | Sonnet | seeded fuzz (parser, arithmetic, state machine, concurrency) | wrote `packages/hops/src/fuzz.campaign.test.ts` only (reviewed and committed by lead) | done; 1 finding (txHash, = HOPS-E-1) | `TEST_RESULTS.md` M-F |
| campaign:stress | Sonnet | model + bounded anvil stress | wrote `packages/hops/test/stress.campaign.test.ts` only (reviewed and committed by lead) | done; 1 finding (= HOPS-E-7) | `TEST_RESULTS.md` M-G |
| review:E | Opus (high) | independent review of fix diff 17636a85..1ed94b06 | wrote `packages/hops/src/review-e.adversarial.test.ts` only (red tests; lead adapted to decided behaviour) | done; 9 findings, all fixed | `FINDINGS.md` second review |
| lead | Opus | M-B anvil e2e, regressions, fixes, integration | `packages/hops/**`, this dir, ACTIVE_WORK claim | active | commits on this branch |

Fable: not used (no unresolved invariant needed it so far).
