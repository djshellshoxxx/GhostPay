# GP-AMTSHAPE-FINAL review and qualification record

These reviews are AI-assisted. Independent model instances reviewed the work; none of them implemented it. This is not a professional security audit or certification.

## Review rounds

| Round | Workflow | Scope | Lenses | Verification | Result |
|---|---|---|---|---|---|
| 1 | `wf_cfffd16c-fdd` | branch at `13ca8c2d` (post #912 merge) vs base `b40f2eca` | financial, inputs, tests, disclosure | 2 adversarial verifiers per finding | 13 confirmed (reviewer labels: 2 medium, both stale evidence docs; 11 low), 2 refuted. No funds or paid-status defect. |
| 2 | `wf_95b02dca-b9c` | round 1 repairs | code, tests-evidence | 2 adversarial verifiers per finding | 9 confirmed (reviewer labels: 1 medium, the `remainingAfter` revoked-proxy `paid`; 8 low), 0 refuted. |
| 3 | `wf_f8b3012f-b99` | round 2 repairs and the final ledger claims at `285230e8` | code, evidence | 2 adversarial verifiers per finding | No code defect: 40,000 seeded planSplit attempts (all 28 mode/k/rounding combinations) reviewed unchanged; 550,413 forged-figure mutations all refused; hostile `paid` values typed; lint equal to two references on 300,000 strings and linear on 2 MB inputs. 8 low doc/claim inaccuracies confirmed and corrected (README and REQUIREMENTS overpay wording, DEVIATIONS 12 species and part-index wording, FUZZ.md matching count and max call time, REQUIREMENTS evidence pointers, severity labels); 1 refuted. |

Round 1 financial lens: re-derived the bounds (per-part slack caps, conservation, seller net >= N, overpay <= slack + k - 1, fee delta in 0..k-1), compared the oracle with `GhostPayRouter.sol` (fee = gross*25/10000, overflow above (2^256-1)/25) and with `chain-adapters` `grossForNet`, probed nets 1, 398-400, 797-800 and near `ORACLE_MAX_NET` in both modes, and ran the anvil differential and the full planSplit campaign. It found no financial defect in the source.

Every confirmed finding and its repair is in `FINDINGS.md` (R1-R5d, T1), where severities follow the FINDINGS scale (Medium: wrong figure shown or unbounded work; Low: untyped crash or fail-closed inconsistency) rather than the reviewers' labels. Every code repair has a regression that failed first (`evidence/R1-R2-red.txt`, `R3-red.txt`, `R5-red.txt`). The fuzz-oracle repair is shown by a mutant (`evidence/R4-clamp-mutant.txt`).

Refuted in round 1 (2 of 2 verifiers each): hangs from a caller-supplied endless Set iterator and from a Proxy with a cyclic prototype chain. Caller code that never returns can hang any call; this is recorded as a limit (DEVIATIONS 12).

Not repaired here (outside the package, recorded): hosted CI runs the anvil tests without `REQUIRE_ANVIL=1` and only through shard co-location with chain-adapters (DEVIATIONS 9); `grossForNet` near the top of the range (I2) is owned by C05.

## Qualification results (final, `evidence/QA-final-r5.txt` unless noted)

| Check | Command | Result |
|---|---|---|
| Package tests with coverage, anvil enforced | `ANVIL_BIN=/root/.foundry/bin/anvil REQUIRE_ANVIL=1 npm test` in `packages/amount-blur` | PASS: 21 files, 252 tests; coverage 98.24 / 97.37 / 100 / 99.65 (thresholds 95 / 90 / 95 / 95, unchanged) |
| Typecheck | `npm run typecheck -w packages/amount-blur` | PASS |
| Lint | `npm run lint -w packages/amount-blur` | PASS |
| Build | `npm run build -w packages/amount-blur` | PASS |
| Anvil contract differential | `REQUIRE_ANVIL=1 npx vitest run src/contract.differential.anvil.test.ts` (default and `AMTSHAPE_FUZZ=full`) | PASS: 7/7 and 7/7 (`evidence/differential-post-merge/`) |
| Router anvil integration (#912) | `REQUIRE_ANVIL=1 npx vitest run src/router.anvil.integration.test.ts` | PASS: 4/4 |
| Full-budget fuzz (100k arithmetic, 50k malformed, 20k payment-state, 10k matching) | `AMTSHAPE_FUZZ=full npx vitest run src/{financial,matching,payment-state}.fuzz.test.ts` | PASS: 26/26 (`evidence/fuzz-post-merge/full-fuzz-raw.txt` and JSON reports) |
| Clamp mutant | `evidence/R4-clamp-mutant.txt` | PASS: campaign fails under the mutant, passes restored |
| Stress and partial payment | default and full budgets | PASS: 32/32 (`evidence/fuzz-post-merge/stress-*`) |
| GhostPayRouter forge suite | `forge test` in `packages/contracts` | PASS: 82/82 (`evidence/QA-13ca8c2d.txt`; contracts unchanged since) |
| Secret scan | `bash scripts/scan-secrets.sh` | PASS |
| Affected-check selection | `node scripts/agent/affected.mjs` | PASS: only `packages/amount-blur` affected; no dependents |
| Action pin check | `bash scripts/check-actions-pinned.sh` | NOT APPLICABLE: no workflow change |
| Shared code (contracts, chain-adapters, package.json, lockfile) | `git diff --stat origin/main...HEAD -- ...` | NOT APPLICABLE: untouched |
| Live testnet run | - | NOT RUN: out of scope (no deployment authorized) |
| Hosted CI with `REQUIRE_ANVIL=1` for amount-blur | - | BLOCKED: needs a `ci.yml` change outside this package |
| Merge to main | - | BLOCKED: integration coordinator only |
