# Qualification follow-up

## Merged archival record

Main `f0706d1b2abf710273f16cd1fa333c718a2c1cc3` has the exact reviewed tree `6fa049d572b58c644d8223e6913b376ca84f1a55` from [#962](https://github.com/djshellshoxxx/GhostPay/pull/962). After the merge, GitHub still reported all fourteen historical PRs closed without merge. A fresh remote Git read matched all fourteen original source refs and all thirty-four frozen archive refs. Both the original Dependabot branch for #87 and its preservation ref pointed to `1ef810954e9537064c6250e7f2f5a00953f17495`. At this checkpoint the [post-merge main workflow](https://github.com/djshellshoxxx/GhostPay/actions/runs/48504828747) still had pending jobs.

## Current PRs

| PR | Verified evidence | Remaining gate |
|---|---|---|
| [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7580195379) | Actual GitHub merge `e83e290f66b49f0fb4f22f871efaebd05d189605`, tree `8e098befca8b59cf40b7a6ac7b32cb0ce8ff51bd`. Local package build, typecheck, lint and all 150 tests passed on that checkout, including 10,000 seeded cases. [Hosted beta acceptance](https://github.com/djshellshoxxx/GhostPay/actions/runs/48505037773/job/149008666742) passed three browser cases. | Complete the remaining hosted checks and revalidate the tree and ownership before merge. |
| [#965](https://github.com/djshellshoxxx/GhostPay/pull/965#issuecomment-7580297973) | Actual GitHub merge `b05a15804cadd62a0b5af1b78d726cc219c89ce7`, tree `9008f317948f5e984487f77b0c032a8677c55776`. The [canonical lean build](https://github.com/djshellshoxxx/GhostPay/actions/runs/48505518568/job/149010274160) passed typecheck, bundle and site verification. The exclusion check covered 384 rendered modules and 18 site files; the demo artifact disabled payments on every chain. Three [browser acceptance cases](https://github.com/djshellshoxxx/GhostPay/actions/runs/48505518510/job/149010274123) passed. | Complete the remaining hosted checks and revalidate the tree and ownership before merge. |

## Fee and browser crash donor

The existing two-test donor `af949058e6449e837c19b47fb4d4afd518f434d8` staged cleanly on `bc5382a2dcc93f2a1680101774b7a9ba5e687ae0` as tree `d3ed7aee2f6587693f6e31348b7c5a0e18f53899`. This is a staged Git tree. It has no published merge commit. The production files are unchanged.

- Row 9 used the repository-pinned Foundry v1.8.5 (`51a52c59cffd940f76eddd0b4bb1791aa4b5ac7f`) and solc 0.8.28. Both were verified against published checksums; the 117-file contract build ran offline. The sweep test passed 5/5 with `REQUIRE_ANVIL=1`. The same-node control included positive and negative L1 fee cases. Anvil charged the measured L1 fee; the operator fee was quoted by a fixture. Public OP testnet and real operator-fee coverage remain open. The existing [C12 owner was contacted](https://github.com/djshellshoxxx/GhostPay/pull/920#issuecomment-7580373232) before selecting the shared tracker or integration lane.
- Row 10 on local Chromium 158.0.8127.0 remains unqualified. The saved-vault and mid-write cases each passed three isolated repeats; the latest combined run passed **0/3**. Two tests reported a crashed target without an established cause. For the third test, the persistent Chromium process reported repeated GPU-process exits and terminated with SIGTRAP. The sandbox required a temporary alternative loopback port and the direct-sweep case mocked the transaction network with nonce zero. Re-run the unchanged combined suite in a stable native Chromium environment on its supported port. A pending real-node replacement with nonce one remains separately unqualified. No changes were made to the candidate branch or the shared tracker.


## Current-main refresh after #938

- [#938](https://github.com/djshellshoxxx/GhostPay/pull/938#issuecomment-7580999212) merged at `3cdb8da1f0bd8988d3c6de13e31575b199557095` under lock generation 83, which is released at `ff87733e439a2250d3bdd9117df957c1e454217c`. The landed tree is `b46a86dde22f150832d5f5d33ef73b353791142e`. Independent Git comparison found only `docs/ai/ACTIVE_WORK.md` and `docs/ai/STOP_WORK_20261125.md` differ from its green head `aaf77098e5a91cb2964c8d20029922f512df995c`; the first parent is the #962 main commit. Its [main push checks](https://github.com/djshellshoxxx/GhostPay/actions/runs/48511821499) are pending.
- The original [#962 post-merge main workflow](https://github.com/djshellshoxxx/GhostPay/actions/runs/48504828747) is complete: all **30/30** checks succeeded, with zero failures, skips or pending jobs. This closes the requested exact-main post-merge CI gate for `f0706d1b2abf710273f16cd1fa333c718a2c1cc3`; the later #938 main still has its own separate push checks pending.
- [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7581274303) was advanced non-force to `c20ff99b8e7a64ef3e8ed8b3de209c02fa6c1528`, with parents its previously reviewed head and current main. GitHub merge ref `66941cd5f06ecb734ff7fa9e0082cdb0fb81ed12` has the exact independently built and tested tree `ccf410686bdfce5a4a42ded55a09997ee934d0e6`. Package build, typecheck, lint and 150/150 tests passed, including the 10,000-case deterministic fuzz suite. Fresh hosted checks are pending. No integration lease has been acquired and no merge is claimed.
- #965 remains at `90ec56093956fcbc04b6e44ba2533726280d6b18`. A local `git merge-tree` against current main is conflict-free, but it will be refreshed and requalified only after #961 is integrated and resulting main is verified.


## Current-main refresh after #925

- [#925](https://github.com/djshellshoxxx/GhostPay/pull/925) merged at `7886e1d22ab5ba51174d010c1f02989c06dbafd5` with parents prior main `3cdb8da1f0bd8988d3c6de13e31575b199557095` and head `dce9fc3829cb1a077ce9e43ceb8a1bc99e2fd3b8`. Its landed tree `21c59d3e305a980576a0d754732d4946ff38095f` exactly matches an independent `git merge-tree` result. The exact PR head completed 37 successful checks, one neutral check and three accounted conditional skips (Pages deploy, post-deploy smoke and the pull-request release-gate branch); its canonical Pages, beta acceptance, hosting-kit and CI workflows succeeded.
- The authoritative lock ref remained `ff87733e439a2250d3bdd9117df957c1e454217c`, status released, generation 83, before and after #925. It contains no acquire/assert/release record for this merge. This is a coordination-control gap even though the tree and source-head checks verify. Branch protection and rulesets also remain absent. Do not take or infer a lease from elapsed time or the queue merge.
- [Current-main post-merge checks](https://github.com/djshellshoxxx/GhostPay/actions/runs/48521601927) are pending and have no observed failure at this checkpoint.
- [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7582718726) was advanced non-force to `752e52aaa501c66815ceeb436ce34d912772bb1e`. GitHub merge ref `0034cd9aa0a4c8665fca71568360752afe6c18c8` and the independently tested local candidate share tree `45bd2e5ac030d82c38a97388813e52887d237e19`. Package build, typecheck, lint and 150/150 tests passed, including the 10,000-case deterministic fuzz suite. Fresh exact-head workflows are pending; no lease was acquired and no merge is claimed.
- #965 remains preserved. Against this main its only merge conflict is the additive `docs/ai/ACTIVE_WORK.md` record. It stays serialized behind #961 and will not be refreshed until #961 and resulting main are verified.


## Current-main exactness after #960

- The authoritative lock record at `5811b52bba1a93d5f27bf0c725d5aa3839e7e280` is released generation 84, owner `codex-p13-verifier-960`; it records acquisition at base `7886e1d22ab5ba51174d010c1f02989c06dbafd5` and release after the merge.
- Independent `git merge-tree --write-tree 7886e1d22ab5ba51174d010c1f02989c06dbafd5 66baa4a796e583027a24bafb706f92f14a590725` returned `6a317bf3859c8544f55d8f6d5bf7987b848ce2bf`, identical to main commit `b4e7ff157efadf82139ae7f6e8b4c522c96f2851`. The source-head check accounting is 42 success, three conditional skips and one neutral queue result.
- Main has five completed successful checks. CI jobs `changes` and `secrets-and-egress` remain queued in run 48527867911; this is a pending external check, not a reported failure.
- The not-yet-published #961/current-main composition is `bed033e651b9362e82f4f245c10204e4f66af0f5`. On that exact tree, npm workspace build, typecheck, lint and 150/150 tests passed across 13 files. Coverage was 97.40% statements, 96.85% branches, 98.05% functions and 98.82% lines. The first pnpm invocation executed no test because it rejected the reused symlinked task-state directory; it is not counted as a test failure or pass.


## #961 exact published head

- Branch head: `8c0447aa33823e74991ec6e0e5185dcb571a3c38`; parents: prior reviewed head `752e52aaa501c66815ceeb436ce34d912772bb1e` and main `b4e7ff157efadf82139ae7f6e8b4c522c96f2851`.
- Head tree: `bed033e651b9362e82f4f245c10204e4f66af0f5`. GitHub merge ref `2c9cf9c4bc74d3c556bd5a8122959f291c82f18e` has the same tree.
- Local exact-tree qualification: build, typecheck and lint passed; 13/13 files and 150/150 tests passed, including 10,000 deterministic fuzz cases. Coverage remained 97.40% statements, 96.85% branches, 98.05% functions and 98.82% lines.
- Initial hosted accounting: one conditional PR-only release-gate skip, eleven queued checks and one queue check in progress. Merge remains gated on complete hosted evidence, complete current-main CI, a fresh ref/tree assertion, and normal non-force integration-lock acquire/assert/release.


## Hosted CI progression after #961 publication

- Current main: 23 success, two in progress, five queued, zero observed failures in [run 48527867911](https://github.com/djshellshoxxx/GhostPay/actions/runs/48527867911).
- #961 exact head: 15 success, one neutral Mergify queue result, three conditional skips and 23 queued full-CI jobs. The skips are PR-only release gates plus Pages deploy and post-deploy smoke; canonical Pages build and verification, beta acceptance, hosting-kit, CLI qualification, CodeQL, secrets-and-egress and changes succeeded.
- Merge remains blocked on both complete matrices, fresh ref/tree assertions, and normal non-force lock acquire/assert/release. Main is unprotected and no repository rulesets are present, so the coordination lock remains the authoritative integration control.


## #964 transition and #961 exact refresh

- Lock generation 85 was acquired and released by `codex-tor-browser-964`; authoritative lock ref is `63ea1670eed8ed04061520fda88bb87215e11259`.
- Main `956256d73c3afe8a15d60fb746b5ec9034836815` has parents prior main `b4e7ff157efadf82139ae7f6e8b4c522c96f2851` and #964 head `e06c7f2fc50c07fadf42282847db1d7c708d6978`. Independent merge-tree and landed tree are both `eb1f4654a502adcc7e3135b26afee55252d0e63e`.
- #964 does not touch `packages/ux-notify/**`. #961's only composition conflict was the additive `docs/ai/ACTIVE_WORK.md` record; both ownership entries were preserved.
- #961 current head `8c50d76b8ad60e82cd5a337368a828bfda4107ea` and merge ref `a891a246ec5b265533aae178b5cd79e779169bf5` have exact tree `5632b5f6224228af724ebce93f25c0f8cb046214`. Exact-tree build, typecheck, lint and 150/150 tests passed; coverage stayed 97.40% statements, 96.85% branches, 98.05% functions and 98.82% lines.
- Current-main CI is 30/31 successful with only `ts-test (web)` running. Fresh #961 hosted checks are queued. No #961 lease or merge.


## #964 main CI completion

[Main workflow 48563328681](https://github.com/djshellshoxxx/GhostPay/actions/runs/48563328681) and the hosting-kit workflow completed successfully. Combined post-merge accounting for `956256d73c3afe8a15d60fb746b5ec9034836815` is 32 successes, zero failures, zero skips and zero pending checks. #961's new exact-head matrix remains the only immediate integration gate.


## #983/#984 transition and #961 exact refresh

- #983: main `48ae7dc2771a1ffe1722ad19f6194a2891642136`, source head `c13f29af04b93186746277f4386ab8145be8d456`, exact landed/merge-tree `7a23251a63fe8efc2ed43cf99051d17ec3c34c14`; 31 source-head successes and one neutral.
- #984: main `8fd88005739c43f4d2ce7014eb870b8ad556ac81`, source head `2d7130fbc05e91b8b3db9e575cfb82592b313636`, exact landed/merge-tree `3365bc9b094e475ce52ef1e665600f43af468dc7`; 46 source-head successes and three conditional skips (Pages deploy, post-deploy smoke and the PR-only release-gate branch).
- Post-merge main: 32/32 successful checks, zero failures, skips or pending jobs in [run 48573613450](https://github.com/djshellshoxxx/GhostPay/actions/runs/48573613450) plus successful hosting-kit.
- Lock ref stayed `63ea1670eed8ed04061520fda88bb87215e11259`, released generation 85, with no #983/#984 acquire/assert/release record. Main remains unprotected and has no rulesets.
- #961 current head `73c1e3810b78d44992d57418f948bd200c31b54e` and merge ref `4e9a24a0aeaa5300e5b36af61f58555936f576ae` have exact tree `a7aad21ca341fe1f343080c02beeb32025a931b0`. Exact-tree build, typecheck, lint and 150/150 tests passed; fresh hosted checks are running. No #961 lease or merge.


## #961 lock, merge and resulting-main gate

- Acquired lock generation 86 at `e49df156c8a65af7977898dee2c2ff4462f76565`, owner `codex-gp-consolidation-final-961`, base `8fd88005739c43f4d2ce7014eb870b8ad556ac81`, head `73c1e3810b78d44992d57418f948bd200c31b54e`, asserted tree `a7aad21ca341fe1f343080c02beeb32025a931b0`.
- Under lease: main/head refs unchanged; PR mergeable; GitHub merge ref `4e9a24a0aeaa5300e5b36af61f58555936f576ae` had the asserted tree; checks were 40 success, three skips, one neutral, zero failures or pending; main was unprotected and rulesets were absent.
- Merged with expected head at `80c884153344ca6041dbe71d01dd9238abe161fd`. Parents are the asserted main and head; landed tree is exactly `a7aad21ca341fe1f343080c02beeb32025a931b0`.
- Released generation 86 non-force at `a0254b40a4747c800a5f27e787a4975abec68a5f`. Initial post-merge main accounting is one success, two in progress and 27 queued, with no observed failure. #965 remains held until resulting main is fully verified.
