# GP-HOPS-FINAL test results

Environment: Linux container, Node v22.23.5, Foundry v1.8.5 (`forge`/`anvil` from the release tarball, SHA-256 `6c66ffcc55fa4249197721baa3098bc208014ea1d8aa04b2ed50ac6bccffb226`, same pin as `infra/integration/Dockerfile.runner`). Contracts built with `cd packages/contracts && forge build` (solc 0.8.28).

## M-B contract qualification (local anvil 31337, synthetic funds)

Command: `cd packages/hops && REQUIRE_ANVIL=1 npx vitest run test/e2e.anvil.test.ts --coverage=false`

| Run | Head | Result |
| --- | --- | --- |
| B-1 | working tree on `da26adff` | 6 passed, 0 failed, 0 skipped |

Artifact digests (SHA-256 of the forge JSON, printed by the test):

| Artifact | SHA-256 |
| --- | --- |
| GhostPaySweepRelayer | `a5b3116db3172ddfcdaf23d572976d933d9a637a1c0c946e5b85be9a13666875` |
| PermitToken | `35be7d1f50da1b6f64293f9f08fa346185a275c0f5b5e3da3c4336cb5db8ac55` |
| GhostPayRouter | `330af56825a7697a503a24db14d5b3e4e48f75031b22f5b07b76dfffc25e7f11` |
| ERC5564Announcer | `ad65007727a4e4647797f328fd2e48a1cbb1e1d8722fe5e7def3a3ac92aced0e` |

Deployed runtime code is compared with each artifact (immutable slots masked) before use.

What the six tests verify against real execution:
1. Toolchain/chain/artifact pinning; on-chain `SWEEP_TYPEHASH` equals the test's own type string hash.
2. Payer -> `GhostPayRouter.payERC20` -> S1 (router allowance back to 0), then a 3-leg plan with two relayer hot keys (`rotate`): each leg's calldata decoded from the mined tx; sweep and permit digests rebuilt with viem `hashTypedData` from the contracts' `eip712Domain()` and the signer recovered (= leg owner); permit value = amount, permit deadline = order deadline; nonce = persisted nonce and `nonceUsed` true; `Swept` event exact; from-balance 0, destination delta = amount - fee, fee-address delta = fee; allowance to the sweep relayer back to 0; destinations fresh (balance 0, tx count 0); consecutive legs from different relayer senders; replay of each mined order simulated to `NonceAlreadyUsed`; final balance and preview fees equal the independent oracle exactly (acceptance 5: difference 0 base units); conservation `final + fees = A_0`; relayer quote/submit bodies carry no plan id; persisted plan has no signature fields.
3. Recovery on chain: lost response after the order landed (store left `signing`) -> `resumePlan` confirms via `nonceUsed`; relayer down after persist-before-sign -> resume inside the deadline leaves `signing`, a second run is refused (`ILLEGAL_TRANSITION`), after the deadline it returns to `due` and one fresh order lands; exactly one successful sweep per owner.
4. Negative controls from a real signed leg: tampered destination/feeTo/fee/amount/nonce, wrong signer, other chain id, other verifying contract -> `InvalidSignature`; permit value < amount -> `PermitValueTooLow`; invalid permit -> `ERC20InsufficientAllowance`; past deadline -> `Expired` (snapshot/revert); valid order lands once, replay tx reverts on chain; positive control with the owner key verifies.
5. Pre-sign refusals: 301 bps quote -> `FEE_CAP`, expired quote -> `QUOTE_STALE`, declined session -> no persist, no tx; chain id 1 -> refused; misbound verifying contract -> on-chain revert, funds unchanged, leg stays `submitted` (no false confirmation).

Skip semantics: without anvil the file reports 6 skipped; with `REQUIRE_ANVIL=1` and no anvil the prerequisite test fails (1 failed, 5 skipped). A skip is not a pass. CI does not yet run this file with anvil (see NEXT_STEPS.md).

## Package suite

Command: `cd packages/hops && REQUIRE_ANVIL=1 npx vitest run --coverage` -> 10 files, 67 passed; coverage 100 % statements/branches/functions/lines (thresholds 95/90/95/95 unchanged). `npm run typecheck` and `npm run lint` (now `src test`) clean.

## M-C/D/E regressions and fixes

| Run | Head | Command | Result |
| --- | --- | --- | --- |
| R-0 | `17636a85` + `src/regressions.test.ts`, pre-fix source | `npx vitest run src/regressions.test.ts --coverage=false` | 0 passed, 40 failed (every regression red before the fix, as intended) |
| R-1 | fix commit | `REQUIRE_ANVIL=1 npx vitest run --coverage` | 11 files, 113 passed, 0 failed, 0 skipped; coverage 99.31 / 98.45 / 98.75 / 100 % (thresholds 95/90/95/95 unchanged); lint and typecheck clean |

Existing tests changed only where behaviour changed on purpose (documented in DEVIATIONS 14-15): revert-to-`due` now waits `DEADLINE_SKEW_S` past the deadline (`execute.test.ts`, `recovery.security-stress.test.ts`, anvil recovery test, which now also proves the contract returns `Expired` inside that window), and a stored plan overrides a diverging caller snapshot (`execute.test.ts` resume edge cases).

## M-F mutation controls

Each mutant applied alone in an isolated git worktree (`git worktree add --detach`, never in the shared tree) at `1ed94b06`, then `npx vitest run src --coverage=false` (107 src tests; anvil file not included). Script: lead scratch `mutate.py` (anchors are exact source strings; a mutant whose anchor is missing is reported NOT-APPLIED).

| Mutant | Result | Tests |
|---|---|---|
| M01 ackWeak check removed | KILLED | Tests  1 failed | 106 passed (107) |
| M02 persist-before-sign removed | KILLED | Tests  13 failed | 94 passed (107) |
| M03 presign guard removed | KILLED | Tests  4 failed | 103 passed (107) |
| M04 per-leg fee cap at signing removed | KILLED | Tests  1 failed | 106 passed (107) |
| M05 total fee cap at signing removed | KILLED | Tests  1 failed | 106 passed (107) |
| M06 clock-skew margin removed | KILLED | Tests  2 failed | 105 passed (107) |
| M07 per-plan lock removed | KILLED | Tests  2 failed | 105 passed (107) |
| M08 store-authoritative reload removed | KILLED | Tests  1 failed | 106 passed (107) |
| M09 confirmed revives cancelled successor | KILLED | Tests  1 failed | 106 passed (107) |
| M10 quote feeTo checks removed | KILLED | Tests  4 failed | 103 passed (107) |
| M11 attempts discarded on revert | KILLED | Tests  4 failed | 103 passed (107) |
| M12 ATTEMPT_PENDING guard removed | KILLED | Tests  1 failed | 106 passed (107) |
| M13 parsePlan validatePlan removed | KILLED | Tests  1 failed | 106 passed (107) |
| M14 testnet guard disabled | KILLED | Tests  9 failed | 98 passed (107) |
| M15 confirm without nonceUsed | KILLED | Tests  7 failed | 100 passed (107) |
| M16 floor-division total cap | KILLED | Tests  1 failed | 106 passed (107) |
| M17 external token destination allowed | KILLED | Tests  2 failed | 105 passed (107) |
| M18 quote expiry ignored | KILLED | Tests  1 failed | 106 passed (107) |
| M19 balance read replaced by plan amount | KILLED | Tests  3 failed | 104 passed (107) |
| M20 session gate ignored | KILLED | Tests  5 failed | 102 passed (107) |

Killed 20/20. Spec test-plan item 7 (remove ackWeak check, persist-before-sign, presign guard) is M01-M03.

## Second review fixes (HOPS-E-1..E-9, EXT-2)

| Run | Head | Command | Result |
|---|---|---|---|
| R-2 | `f96cb744` source + `review-e.adversarial.test.ts` | `npx vitest run src/review-e.adversarial.test.ts --coverage=false` (scratch worktree) | 0 passed, 13 failed (every regression red before the fix) |
| R-3 | `6499377c` | `ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1 npx vitest run --coverage.enabled` | 14 files, 141 passed, 0 failed, 0 skipped; coverage 99.13 / 98.07 / 98.95 / 100 % (thresholds unchanged); lint, typecheck, build clean |

## M-F fuzz campaigns (full budgets)

Command: `HOPS_FUZZ=full npx vitest run src/fuzz.campaign.test.ts --coverage=false` at `a476e8e2` sources: 8 passed, wall 3 min 43 s.
Default CI runs the same file at smoke budgets (1.5 %, minimum 20 runs per property).

| Campaign | Seed | Runs | Outcome counts |
|---|---|---|---|
| parser: arbitrary strings | 1213157447 (0x484f5047) | 10,000 | HopError 9,328; parsed and consistent 672 |
| parser: arbitrary JSON | 1213157448 | 10,000 | HopError 10,000 |
| parser: mutated valid plans | 1213157449 | 30,000 | parsed 4,422; HopError 25,578 |
| arithmetic: planHops vs independent fee-ladder oracle | 1213157450 | 50,000 | FEE_CAP 25,490; AMOUNT_TOO_SMALL 13,189; planned 11,321 |
| state machine: reduce vs reference model | 1213157451 | 20,000 sequences | 84,583 accepted / 41,046 illegal events; 972 clock refusals |
| concurrency / recovery (lost responses, store faults, withheld and late orders) | 1213157452 | 10,000 | 1,120 landed before heal, 269 late landings, 531 store faults, 102 lost responses; at most one used nonce per owner, conservation and eventual completion held in every run |

The first full run (at `f96cb744`) failed one property: a malformed relayer txHash made the plan unloadable (HOPS-E-1). After the fix every campaign passes.

## M-G stress (full)

Command: `ANVIL_BIN=... REQUIRE_ANVIL=1 HOPS_STRESS=full npx vitest run test/stress.campaign.test.ts --coverage=false`: 3 passed, wall 18.5 s.

- Model endurance (seed `hops-stress-1`): 10,721 operations in 11.19 s (958 ops/s), 320 plans, 283 completed and 37 cancelled; 1,918 injected crashes and 820 restarts. Heap 27.16 to 28.87 MiB, RSS 139 MiB. Invariants were checked after every plan (persist-before-sign, one landed nonce per owner, conservation, chain/state agreement, exact oracle balances) with zero violations. At `f96cb744` this run failed on the cancel-reconcile defect (HOPS-E-7).
- Real contracts on anvil: 30 plans, 75 legs, 134 transactions (30 mints, 75 sweeps, 29 replays, all 29 replays reverted), with 15 lost responses and 14 relayer-down legs injected and 164 quotes. Final balances matched the exact oracle.

## Mutation controls for the second fixes

Same method as M01-M20 (one mutant at a time in the isolated scratch worktree, `npx vitest run src --coverage=false`). Script: lead scratch `mutate2.py`.

| Mutant | Result |
|---|---|
| M21 relayer txHash stored unvalidated (E-1) | KILLED |
| M22 serialize round-trip removed (E-1/2/5) | KILLED |
| M23 attempt limit removed (E-2) | KILLED |
| M24 total limit ignores landed amounts (E-3/E-6) | KILLED |
| M25 legacy plan re-capped at default (E-4) | KILLED |
| M26 planHops relayer id bound removed (E-5) | KILLED |
| M27 planHops clock not floored (E-5) | KILLED |
| M28 cancelled legs not reconciled on resume (E-7) | KILLED |
| M29 cancelled-then-landed successor started (E-7) | SURVIVED first; KILLED after the R4 assertion added in `6499377c` |
| M30 caller cancels not merged (E-8) | KILLED |
| M31 post-gate history re-check removed (E-9) | KILLED |
| M32 confirmed clock check removed (E-5) | KILLED |
| M33 landed order not recorded on confirm (E-3) | SURVIVED first; KILLED after the landed-order test added in `6499377c` |
| M34 canonical address check removed (EXT-2) | KILLED |

All 14 are killed, and the 20 earlier mutants were killed too, so 34 of 34 in total.

## Final review follow-ups

| Run | Head | Command | Result |
|---|---|---|---|
| R-4a | `2fd85b82` + 2 new regressions | `npx vitest run src/review-e.adversarial.test.ts -t "follow-ups"` | 2 failed (RV-1, RV-3 red before fix) |
| R-4 | follow-up fix commit | `ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1 npx vitest run --coverage.enabled` | 14 files, 143 passed, 0 failed, 0 skipped; coverage 99.13 / 98.08 / 98.95 / 100 %; lint, typecheck clean |

## Final head runs

| Run | Head | Command | Result |
|---|---|---|---|
| F-final | `15405f56` | `HOPS_FUZZ=full npx vitest run src/fuzz.campaign.test.ts --coverage=false` | 8 passed, 3 min 52 s; same seeds and outcome counts as F-full (130,000 cases) |
| G-final | `15405f56` | `HOPS_STRESS=full ... test/stress.campaign.test.ts` | 3 passed, 19.1 s; 10,721 model ops, 30 anvil plans / 134 txs |
| R-5a | `15405f56` + EXT-3 regressions | `npx vitest run src/regressions.test.ts -t HOPS-EXT-3` | 6 failed (red before fix) |
| R-5b | scratch checkout without `packages/contracts/out` | `npx vitest run test` / `REQUIRE_ANVIL=1 npx vitest run test` | before the fix: 2 files failed at collection (ENOENT); after it: 8 tests skipped without the flag, and with REQUIRE_ANVIL=1 the 2 prerequisite tests fail |
| R-5 | EXT-3 fix commit | `ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1 npx vitest run --coverage.enabled` | 14 files, 149 passed, 0 failed, 0 skipped; coverage 99.14 / 98.11 / 98.98 / 100 %; lint, typecheck, build clean |
| M35-M39 | EXT-3 fix | per-mutant `npx vitest run src` | 5/5 killed (store id binding, fatal UTF-8, token/zero leg check, deadline presign check, hasOwn marker); 39/39 overall |

## M-H QA matrix (final)

| Check | Status | Evidence |
|---|---|---|
| hops unit + regression + campaign smoke tests | PASS | R-5: 149/149, 0 skipped |
| hops anvil e2e against real contracts (local, REQUIRE_ANVIL=1) | PASS | R-5, B-1, G-final |
| coverage thresholds (95/90/95/95, unchanged) | PASS | 99.14/98.11/98.98/100 |
| lint, typecheck, build (`packages/hops`) | PASS | R-5 |
| full fuzz campaigns (130k cases) | PASS | F-final |
| stress (>= 10k model ops + bounded real-contract workload) | PASS | G-final |
| mutation controls | PASS | 39/39 killed |
| independent AI reviews (two internal, one external read-only) | PASS (all findings fixed or dispositioned) | FINDINGS.md |
| `bash scripts/scan-secrets.sh`; `node scripts/agent/package-map.mjs --check` | PASS | run at 15405f56 and at this commit |
| dormancy (no app/relayer/contract import or change) | PASS | grep shows only the known comment in `packages/hygiene/src/hop-source.ts`; diff limited to owned paths |
| `forge test` / contract checks | NOT APPLICABLE | no contract source changed; artifacts only built and hashed |
| `bash scripts/check-actions-pinned.sh` | NOT APPLICABLE | no workflow changed |
| hosted CI on the PR head | BLOCKED (pending) | runs on earlier heads were cancelled when newer commits were pushed; the final head is queued |
| hops anvil suites in hosted CI | BLOCKED | needs a `ci.yml` change outside this lane (coordinator) |
| app / relayer / browser acceptance (ACC-6, ACC-7, AT-HOP-RLY-1) | NOT RUN | deferred out of package by design |
| professional security audit | NOT RUN | all reviews here are AI-assisted |
