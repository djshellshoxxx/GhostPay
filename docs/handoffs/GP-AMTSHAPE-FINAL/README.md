# GP-AMTSHAPE-FINAL evidence ledger

Mission: financial correctness, safety and qualification of `@ghostpay/amount-blur`. Package-local. The package stays dormant, default-off and testnet-only (chain ids 31337, 11155111, 84532). This is AI-assisted engineering review, not a professional audit or security certification.

## Source pins

| Item | Value |
|---|---|
| Base main | `b40f2eca49318539a3c118d5a5bc797d7bd08f25` |
| Branch | `nodata/modest-goodall-pci2ph` |
| Foundry | v1.8.5 (`forge` commit `51a52c59`), tarball SHA-256 `6c66ffcc…b226` as pinned in `infra/integration/Dockerfile.runner` |
| Node | 22, `npm ci --ignore-scripts && npm run build:libs` |

## Ownership (verified 2026-12-09)

- PR #907 matrix: AMTSHAPE, impl 54 %, qual 30 %, no live owner, eligible.
- 208 open PRs scanned by changed files. Only C05 (#796 head `ce2b3418`, #897 head `9dfda245`) touches amount-blur source: it adds `src/split.feeBoundary.test.ts` and changes `chain-adapters/src/fees.ts` `grossForNet` near `MAX_ROUTER_GROSS`. Both are excluded from this mission. Seven other PRs only bump `packages/amount-blur/package.json`.
- No app or package outside amount-blur imports `@ghostpay/amount-blur` (grep at base). The library is unwired.

## Baseline

`npx vitest run` in `packages/amount-blur` at base: 10 files, 102 tests, PASS.

## Milestones

| # | Milestone | Commit | Result |
|---|---|---|---|
| 0 | Ownership claim and ledger, draft PR #913 | `d7ea781c` | recorded |
| 1 | Defects D1-D4: failing regressions, then repairs (`FINDINGS.md`) | `7337922f` | red 24/26 on base, green 26/26; package 11 files / 128 tests PASS; typecheck, lint PASS; coverage 98.37 / 96.35 / 100 / 99.73 |
| 2 | Independent financial oracle (`src/financial.oracle.testutil.ts`) | `f4a6193d` | smoke: 3,000 seeded plans, 0 violations; fee and minimal gross equal chain-adapters on boundary vectors |
| 3 | Contract differential on anvil, partial-payment qualification, stress (`DIFFERENTIAL.md`, `PARTIAL_AND_STRESS.md`) | `d724d488` | differential 7/7 (434 txs default, 1,554 full; pre-merge, superseded by milestone 7), partial 23/23, stress 9/9; skip without anvil, fail under `REQUIRE_ANVIL=1` without anvil |
| 4 | Requirement reconciliation (`REQUIREMENTS.md`) | `7eadaad6` | recorded |
| 5 | Fuzz campaigns (`FUZZ.md`) | `50874727` | full budgets pass; package 17 files / 191 tests, coverage 99.79 / 99.69 / 100 / 100 |
| 6 | Merge #912 head `db43a099`, re-apply D2a/D2b/D3/D4 on its structure, align fuzz oracles | `d984ea6d`, `85e6a2f0`, `8be841d2` | 21 files / 222 tests PASS with anvil and `REQUIRE_ANVIL=1` (includes #912's tests); coverage 98.65 / 98.02 / 100 / 99.61; full-budget fuzz replay PASS (financial 38 s, matching 58 s, payment state 12 s); `KNOWN_UNTYPED` empty |
| 7 | Review round 1 repairs R1-R4 and test/evidence refresh (`FINDINGS.md`, `REVIEW.md`) | `727339ed`, `656dc19e`, `921e30e5`, `2f405fee`, next commit | red-first for R1-R3; clamp mutant fails the campaign (R4); differential default 7/7 (431 router txs, 439 total) and full 7/7 (1,541 / 1,549) with `REQUIRE_ANVIL=1` |
| 8 | Review round 2 repairs R5a-R5d, final QA (`evidence/QA-final-r5.txt`) | `656dc19e`, `921e30e5`, next commit | 21 files / 252 tests PASS with `REQUIRE_ANVIL=1`; coverage 98.24 / 97.37 / 100 / 99.65; full-budget fuzz 26/26; typecheck, lint, build, secret scan PASS |
| 9 | Verification review round 3 (`REVIEW.md`): no code defect; 8 doc/claim corrections | `21a3750c` (head) | docs only; hygiene and lint tests 20/20 after the edits |
| 10 | Merged to `main` by the repository owner, 2026-12-11T07:49Z | merge `834d7b18` | final head `21a3750c`: 44 check runs, 40 success, 3 skipped, 1 neutral (Mergify), none failed or cancelled; #912's commits landed unchanged with it |

## Worker ownership

| Worker | Model | Owned files |
|---|---|---|
| Lead | Opus | `src/financial.oracle.testutil.ts`, `src/input-safety.regression.test.ts`, repairs in `src/{split,group,index}.ts`, `FINDINGS.md`, this ledger, integration |
| differential | Sonnet | `src/contract.differential.anvil.test.ts`, `src/anvil.testutil.ts`, `DIFFERENTIAL.md` |
| fuzz | Sonnet | `src/{financial,matching,payment-state}.fuzz.test.ts`, `FUZZ.md` |
| partial-stress | Sonnet | `src/partial-payment.test.ts`, `src/financial.stress.test.ts`, `PARTIAL_AND_STRESS.md` |
| requirements | Haiku | `REQUIREMENTS.md` |
| reviewer | Opus (independent, did not implement) | `REVIEW.md` |

## Continuation

Workers finished (workflow `wf_6da93fd0-61f`, 4/4). Independent review round 1 (`wf_cfffd16c-fdd`) and round 2 (`wf_95b02dca-b9c`) done and repaired; final QA in `evidence/QA-final-r5.txt`. Verification review round 3 (`wf_f8b3012f-b99`) found no code defect; its doc corrections are in milestone 9. The owner merged #913 on 2026-12-11 (milestone 10). The claim is released. The package stays dormant: nothing here wires it into the web app or activates it.

Post-merge check, `main` at `7c72d5da` (2026-12-24), CI run 51572146543, job `ts-test (rest-1)` 159704980529: success. In that job the contract differential ran 7/7 and the router integration 4/4 against the compiled router. The run itself failed in `ts-test (web)`, `e2e (lean)` and `e2e (full)` (web test timeouts), outside this package. Since the merge, commit `1dba9ea1` added `src/split.feeBoundary.test.ts` (fee-boundary regressions ported from #991). It is not part of this mission.

Open items (not this worker's files):

- CI does not set `REQUIRE_ANVIL=1` for `packages/amount-blur`. Its anvil tests run on `main` only because `rest-1` also holds `packages/chain-adapters`, which triggers the contracts build. If the shard assignment changes, they would skip silently. Open draft #1104 (CI lane owner) builds the contract artifacts in every shard, but leaves amount-blur out of the `REQUIRE_ANVIL` list. Add `packages/amount-blur` to that list after #1104 lands, in coordination with its owner. #932, which this item previously waited on, closed unmerged.
- I2 (`grossForNet` near the maximum, C05) and AB-R4 stay as recorded in `FINDINGS.md`.
- Activation stays gated: web wiring needs an explicit owner instruction and the release gates.

To resume in a new session: `git fetch origin main && git checkout origin/main`, `npm ci --ignore-scripts && npm run build:libs`, install Foundry v1.8.5 (SHA-256 above), `cd packages/contracts && forge build`, then `cd packages/amount-blur && ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1 npx vitest run`.

## Coordination with PR #912 (GP-ANTIGRAVITY-PARALLEL)

- Prior claim: GP-ANTIGRAVITY-PARALLEL claimed AMTSHAPE in a comment on #907 at 05:43Z and opened draft #912 (`feat/amount-blur-qualification-and-hardening`, head `db43a099`, base `b40f2eca`) at 06:10Z. This mission's 06:00Z preflight read the #907 body and the open-PR file lists, not #907 comments, so it missed the claim. #912 predates this claim.
- On #913 (06:37Z) the other orchestrator paused #912 and offered reuse. To avoid two competing implementations, this branch will merge #912's head and keep only work #912 does not cover. No push to #912's branch.
- Overlap at `db43a099`: #912 already fixes the D1 (options snapshot), D2c (typed field checks) and D3 (`remainingAfter` checks) classes, with `readProp`/`guardRead`. Not in #912: D2a (ids repeating ignoring case), D2b (unbounded id length), D4 (address/key format, so `0x` variants cannot evade AB-S7). Those three are re-applied on #912's structure.
- The integration coordinator chooses the merge order. If #912 lands first, #913 reduces to its own delta. If #913 lands, it carries #912's commits unchanged.
- Outcome: #913 landed first and carried #912's commits unchanged, so GitHub marks #912 merged as well. #912's branch was not pushed to.
