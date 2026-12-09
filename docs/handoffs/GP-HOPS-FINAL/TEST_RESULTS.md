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
