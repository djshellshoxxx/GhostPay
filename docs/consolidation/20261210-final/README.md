# GhostPay consolidation ledger

The tables record the state observed during the capture window in `metrics.json`. A new head, review, or repository decision requires a fresh check before integration. The [live coordinator discussion](https://github.com/djshellshoxxx/GhostPay/pull/380) carries subsequent checkpoints.

| File | Contents |
|---|---|
| `branches.tsv` | One row per remote branch, the exact commit, reachable-history test, associated open PRs, disposition and its basis. |
| `pull-requests.tsv` | Every paginated PR, including drafts and closed-unmerged changes. Records exact head, target, latest known disposition and source links. The CI columns refer to the separately identified preflight SHA. |
| `metrics.json` | Capture times, pagination, repository totals and disposition counts. |

The initial ten-page PR census contained 947 PRs, including 236 open and 304 closed without merge. The two branch enumeration routes agreed on 1,107 names and 1,066 distinct tips at `bc5382a2dcc93f2a1680101774b7a9ba5e687ae0`. The 537 proper ancestors, three strictly ahead, 563 diverged, three disconnected and `main` account for all 1,107 refs. Subsequent totals appear in the refreshed tables. A reachable commit proves ancestry. Current behavior and any later reverts require source or test verification.

All 304 original closed-unmerged heads were available as Git objects at their recorded SHAs. Of these, 166 were reachable from initial main, 13 had only patch-equivalent non-merge commits, 4 had only merge commits beyond main, and 121 had at least one distinct non-merge patch. All 304 had a merge base. The [row-level review](closed-unmerged-review.tsv) records the closure evidence and separates historical owner dispositions from present-day source comparisons. Historical evidence is retained when Git cannot establish the disposition. No result in this ledger authorizes branch deletion.

The initial 236-PR exact-head check returned 143 conflicts and 102 heads with at least one failed check. The combined status endpoint reported success on all 236. Those statuses did not clear the failed checks. The check inventory also records 189 drafts and zero formal current-head approvals. Required checks, recorded independent reviews, and actual runner results are inspected per candidate.

## Executed dispositions

- Thirteen PRs closed as archived or deferred under D-G1a/b/c and D8b. The fourteen-PR archive record includes the separate D7c supersession of #787. All fourteen source refs and all thirty-four frozen archive refs were verified. The records landed through [#962](https://github.com/djshellshoxxx/GhostPay/pull/962) at `f0706d1b2abf710273f16cd1fa333c718a2c1cc3`.
- [#760](https://github.com/djshellshoxxx/GhostPay/pull/760#issuecomment-7579669918) closed after independent verification of its successor #833 and the separate retained QA branch.
- [#87](https://github.com/djshellshoxxx/GhostPay/pull/87#issuecomment-7579871830) closed under D6b after the current major-update group reproduced both earlier compile failures. The source was backed up at `archive/deferred/pr87-majors-20261210`. After Dependabot deleted its own source branch, the coordinator restored that branch at the same SHA.

## Integration and ownership

- [#961](https://github.com/djshellshoxxx/GhostPay/pull/961) carries the original #930 notification hardening commit and preserves its branch. The current-main composition retains the complete ownership ledger. Independent package qualification executed 150 tests including 10,000 seeded cases. Hosted CI and post-merge evidence must correspond to the eventual merge tree.
- [#958](https://github.com/djshellshoxxx/GhostPay/pull/958#issuecomment-7579884902) preserves ten donor heads. The merged tree ran the seven amount-blur router differential tests. The signing-guard handoff and the metrics endpoint trust review remain open.
- [#869](https://github.com/djshellshoxxx/GhostPay/pull/869#issuecomment-7579794122) remains the generator owner's lane. Its original changes landed in #933, but a separate repair still fixes three failing tests. Preserve the current dependency and licensing annotations during adoption.
- [#936](https://github.com/djshellshoxxx/GhostPay/pull/936#issuecomment-7579939242) and #902 share a provenance file. The 245-round receipt verifies on its historical commit and fails the expected-commit check against the composed fixture. Keep current-head and release qualification separate.
- [#959](https://github.com/djshellshoxxx/GhostPay/pull/959#issuecomment-7579702607) remains with its draft owner for a verified README glob correction. #938's reconciliation writer was active during the census. #840 remains sequenced after #906, and #783 after #790. The [dated decisions](https://github.com/djshellshoxxx/GhostPay/blob/d57edadaf8f98a9ea32d4d65333d5501afff0843/docs/engineering/OWNER_DECISIONS_20261203.md) and current handoffs govern.

Current global unique-actionable work and completed behavioral coverage remain unquantified. Duplicate branch pointers, historic patch matches, and mock tests must not be counted as independently qualified features. Payments-enabled beta remains NO-GO under its release tracker.

## Follow-up qualification

On December 10 the independently fetched GitHub merge ref for [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7580195379) passed the package build, typecheck, lint and all 150 tests, including 10,000 deterministic fuzz cases. Its tree `8e098befca8b59cf40b7a6ac7b32cb0ce8ff51bd` matched the PR head and used landed main `f0706d1b2abf710273f16cd1fa333c718a2c1cc3`. Hosted CI remained pending. The [#965 candidate](https://github.com/djshellshoxxx/GhostPay/pull/965) reproduced and fixed emission of an unrelated build value; its combined tree was `9008f317948f5e984487f77b0c032a8677c55776` on the same main. Both candidates require actual CI and a fresh tree check at merge time.

[Subsequent qualification evidence](qualification-followup.md) records the post-merge reference check, hosted Pages build and local OP fee and browser crash results.


## Current-main refresh after C09

Main advanced through [#938](https://github.com/djshellshoxxx/GhostPay/pull/938) to `3cdb8da1f0bd8988d3c6de13e31575b199557095` under integration-lock generation 83, which was released. The landed tree differs from the green PR head only in the two coordination documents reconciled at merge. Main push checks remain pending. [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7581274303) is refreshed onto that main with an exact tested tree; no merge lease has been acquired. #965 remains preserved for serial refresh after #961.


## Current-main refresh after system-invariant qualification

Main advanced through [#925](https://github.com/djshellshoxxx/GhostPay/pull/925) to `7886e1d22ab5ba51174d010c1f02989c06dbafd5`. The exact landed tree matches an independently recomputed merge tree, and the source head's applicable workflows were green. The authoritative integration-lock ref nevertheless remained in released generation 83 and contains no acquisition for #925. Treat this as a coordination-control gap; do not infer lease compliance from the successful checks. Main push checks are pending. [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7582718726) is refreshed again onto this main with an exact independently tested tree.


## Current-main refresh after dormant P13 verification

[#960](https://github.com/djshellshoxxx/GhostPay/pull/960) merged to main at `b4e7ff157efadf82139ae7f6e8b4c522c96f2851` under integration-lock generation 84, which is released at `5811b52bba1a93d5f27bf0c725d5aa3839e7e280`. Its landed tree `6a317bf3859c8544f55d8f6d5bf7987b848ce2bf` exactly matches an independent merge-tree of prior main `7886e1d22ab5ba51174d010c1f02989c06dbafd5` and source head `66baa4a796e583027a24bafb706f92f14a590725`. The source head recorded 42 successes, three conditional Pages/release-gate skips and one neutral queue result. Current-main push evidence has five successes; the CI changes and secrets-and-egress jobs remain queued, so post-merge verification is not complete.

[#961](https://github.com/djshellshoxxx/GhostPay/pull/961) remains at reviewed head `752e52aaa501c66815ceeb436ce34d912772bb1e`. An exact local composition with current main has tree `bed033e651b9362e82f4f245c10204e4f66af0f5`; package build, typecheck, lint and all 150 tests passed, including the 10,000-case deterministic fuzz suite. It has not been published because current-main CI is still queued; no merge lease has been acquired and no merge is claimed. #965 remains serialized behind #961. The separately owned payer-recovery lane at #971 was observed but not touched.


## #961 published current-main candidate

[#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7585749020) advanced non-force to `8c0447aa33823e74991ec6e0e5185dcb571a3c38`, with parents its reviewed head `752e52aaa501c66815ceeb436ce34d912772bb1e` and current main `b4e7ff157efadf82139ae7f6e8b4c522c96f2851`. The head tree and GitHub merge-ref tree are both `bed033e651b9362e82f4f245c10204e4f66af0f5`. Independent build, typecheck, lint and 150/150 tests already passed on that exact tree. Fresh hosted checks are queued; the single observed skip is the PR-only release-gate branch and is not counted as a pass. Current-main CI has eight successes, one job in progress and twenty-one queued, with no observed failure. No integration lease has been acquired and no merge is claimed.


## Hosted progression for #961 candidate

Current-main CI on `b4e7ff157efadf82139ae7f6e8b4c522c96f2851` has 23 successful checks, two in progress and five queued, with no failure. The exact #961 head `8c0447aa33823e74991ec6e0e5185dcb571a3c38` has 15 successful checks, one neutral queue result and three accounted conditional skips; 23 full-CI jobs remain queued. Pages, beta acceptance, hosting-kit, CLI qualification and CodeQL have succeeded. These are progressing external checks, not a merge-ready state. The lock remains released generation 84 and no lease was acquired.


## Current-main refresh after Tor qualification

[#964](https://github.com/djshellshoxxx/GhostPay/pull/964) merged under acquired/released integration-lock generation 85 to main `956256d73c3afe8a15d60fb746b5ec9034836815`. Its landed tree `eb1f4654a502adcc7e3135b26afee55252d0e63e` exactly matches an independent merge-tree of prior main and source head `e06c7f2fc50c07fadf42282847db1d7c708d6978`. Post-merge main has 30 successful checks and one web-test job in progress, with no failure.

[#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7589002000) advanced non-force to `8c50d76b8ad60e82cd5a337368a828bfda4107ea`. Its head and GitHub merge ref `a891a246ec5b265533aae178b5cd79e779169bf5` share exact tree `5632b5f6224228af724ebce93f25c0f8cb046214`. Build, typecheck, lint and all 150 tests passed on that tree, including 10,000 deterministic fuzz cases. Fresh hosted checks are queued; no lease was acquired and no merge is claimed.


## #964 post-merge main gate closed

Post-merge main `956256d73c3afe8a15d60fb746b5ec9034836815` completed 32/32 successful checks with zero failures, skips or pending jobs. This closes the #964 current-main gate. #961 remains at exact refreshed head `8c50d76b8ad60e82cd5a337368a828bfda4107ea` with its new hosted matrix in progress; no lease or merge.


## Current-main transitions through #983 and #984

Main advanced through [#983](https://github.com/djshellshoxxx/GhostPay/pull/983) at `48ae7dc2771a1ffe1722ad19f6194a2891642136` and [#984](https://github.com/djshellshoxxx/GhostPay/pull/984) at `8fd88005739c43f4d2ce7014eb870b8ad556ac81`. Independent merge-tree results exactly match landed trees `7a23251a63fe8efc2ed43cf99051d17ec3c34c14` and `3365bc9b094e475ce52ef1e665600f43af468dc7`. Source checks recorded 31 successes plus one neutral for #983, and 46 successes plus three accounted conditional skips for #984. Resulting main completed 32/32 successful checks with zero failures or skips.

The authoritative integration-lock ref remained released generation 85 throughout both merges and contains no acquisition for #983 or #984. This is a coordination-control gap despite exact trees and green checks. [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7590861689) advanced non-force to `73c1e3810b78d44992d57418f948bd200c31b54e`; head and merge-ref tree are exactly `a7aad21ca341fe1f343080c02beeb32025a931b0`. Build, typecheck, lint and 150/150 tests passed. Fresh hosted checks are running; no lease or merge.


## #961 exact integration

[#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7592563541) completed 40 successful checks, three accounted conditional skips and one neutral queue result on exact head `73c1e3810b78d44992d57418f948bd200c31b54e`. Under normally acquired integration-lock generation 86, all main/head/tree/check assertions passed. The PR merged with expected-head enforcement at `80c884153344ca6041dbe71d01dd9238abe161fd`; its landed tree `a7aad21ca341fe1f343080c02beeb32025a931b0` exactly matches the independently tested head and GitHub merge-ref tree. The lock was released non-force at `a0254b40a4747c800a5f27e787a4975abec68a5f`. Post-merge main checks are running, so #965 remains serialized.


## #961 post-merge main gate closed

Post-merge main `80c884153344ca6041dbe71d01dd9238abe161fd` completed 32/32 successful checks with zero failures, skips or pending jobs. The three push workflows—CI, Hosting kit, and Push on main—completed successfully. This closes the #961 current-main gate. The authoritative integration lock remains normally released at generation 86 on `a0254b40a4747c800a5f27e787a4975abec68a5f`. #965 may now be recomposed against this exact main after ownership and conflict checks; separately owned #971 and #974 remain untouched. Payments-enabled beta remains NO-GO.


## #965 published current-main candidate

[#965](https://github.com/djshellshoxxx/GhostPay/pull/965#issuecomment-7594538453) advanced non-force to `11b213a1566a6cd3ef83801783e399e01552ed52`, with parents its prior reviewed head and verified main `80c884153344ca6041dbe71d01dd9238abe161fd`. Its head and GitHub merge ref share exact tree `bbc777a655955055e415e569239b204ad30fb872`. The delta from main is limited to the two policy-flag files and the additive ownership entry. On the exact composition, the actual Vite emitted-bundle regression passed 3/3, web typecheck passed, focused lint passed and `git diff --check` passed using tool versions matching the current lockfile. A fresh root dependency install exhausted the local runner filesystem and is excluded; no full local workspace build is claimed. Hosted exact-head checks are running, with the PR-only release-gate skip accounted but not counted as a pass. No lease or merge is claimed. Separately owned #971 and #974 remain untouched. Payments-enabled beta remains NO-GO.


## #965 exact integration

[#965](https://github.com/djshellshoxxx/GhostPay/pull/965#issuecomment-7595267476) completed 37 successful checks, three accounted conditional skips and two neutral external/queue results on exact head `11b213a1566a6cd3ef83801783e399e01552ed52`. Independent evidence review found no scope, security or correctness objection. Under normally acquired integration-lock generation 87, all main/head/tree/check/protection assertions passed. The PR merged with expected-head enforcement at `3fca20d7db963753aaff8d9001b7731c336c81cb`; its landed tree `bbc777a655955055e415e569239b204ad30fb872` exactly matches the reviewed head and GitHub merge-ref tree. The lock was released non-force at `5bca32561fa48437c433afee7aada38dd6db579f`. Post-merge main checks are running, so no subsequent queue slot is claimed. Separately owned #971 and #974 remain untouched. Payments-enabled beta remains NO-GO.


## #965 post-merge main gate closed

Post-merge main `3fca20d7db963753aaff8d9001b7731c336c81cb` completed 32/32 successful checks with zero failures, skips or pending jobs. Its landed tree remains `bbc777a655955055e415e569239b204ad30fb872`, exactly matching the reviewed #965 head and GitHub merge-ref tree. The authoritative integration lock remains normally released at generation 87 on `5bca32561fa48437c433afee7aada38dd6db579f`. This closes the #965 current-main gate. Separately owned #971 and #974 require their own current-main refresh and qualification; no ownership transfer is recorded. Payments-enabled beta remains NO-GO.


## Paused after #965 current-main verification

A fresh ledger, #380, open-PR, worker-assignment and integration-lock sweep found no unowned captured handoff for this coordinator. [#974](https://github.com/djshellshoxxx/GhostPay/pull/974) is actively publishing its separately owned, owner-approved scheduled payments-disabled demo lane at head `bd1f3abbde59980645598c0ffb36a9b71377e2a5` on current main. At this snapshot it has 20 successes, 10 in-progress checks, 2 queued checks, two conditional skips and two neutral external/queue results, with no failure. Its independent review, remaining exact-head checks, own normal lease and post-merge verification remain with that lane; this coordinator will not duplicate or take it. [#971](https://github.com/djshellshoxxx/GhostPay/pull/971) remains in the separate GP-PAYMENT-RECOVERY sequence at `2a062eee11c19ce5fa80aed4197a1c612b6d37c3`, based on prior main `80c884153344ca6041dbe71d01dd9238abe161fd`; it now requires its owner to refresh onto current main, re-establish exact merge-tree and current-head qualification, and use its own lease. All other examined captured PRs retain their recorded owners, dependencies, draft/review gates, archive decisions or stopped-scope dispositions. The lock is released generation 87. No deployment or source-ref deletion occurred. Payments-enabled beta remains NO-GO.


<!-- gp-final-965-nightly-mythril -->
## Later scheduled qualification on #965 main

The earlier post-merge push gate remains accurately closed at 32/32 successful checks. A later [scheduled Nightly run](https://github.com/djshellshoxxx/GhostPay/actions/runs/48614665440) on the same exact main commit `3fca20d7db963753aaff8d9001b7731c336c81cb` completed five jobs successfully and failed only [`contract-analysis / mythril`](https://github.com/djshellshoxxx/GhostPay/actions/runs/48614665440/job/149396119521). The analyzer completed normally with exit 1; this was not a runner crash or timeout.

The preserved [artifact 16442832573](https://github.com/djshellshoxxx/GhostPay/actions/runs/48614665440/artifacts/16442832573) contains an untruncated 282,585-byte report with SHA-256 `a799eba4a35e6baed4cb83aa7392724dc8b5491223ea353116ac0125fc67ea20`. It reports 11 findings: three Medium and eight Low across `GhostPaySweepRelayer`, `PolicyAccount` and `PolicyAccountFactory`. Finding-by-finding comparison against draft [#819](https://github.com/djshellshoxxx/GhostPay/pull/819) exactly maps the current report to pending registry records R1–R7, R9–R11 and R13; timeout-dependent R8 and R12 were unused. Every matching `ownerApproval.status` remains `pending`. This is the already-recorded strict-Mythril owner-decision gate, not a newly discovered #965 contract delta, and it must not be suppressed or treated as approved.

Fresh refs remain: main `3fca20d7db963753aaff8d9001b7731c336c81cb`; authoritative integration lock released at generation 87 on `5bca32561fa48437c433afee7aada38dd6db579f`; separately owned #971 at `aecd029908a3fa0d872a086784216afb7698a56f` on current main; separately owned #974 at `bd1f3abbde59980645598c0ffb36a9b71377e2a5` on current main. No unowned captured handoff appeared. No lease was acquired, no source ref was deleted and nothing was deployed. Consolidation pauses on the existing #819 owner decision plus the two separately owned lanes. Payments-enabled beta remains NO-GO.


<!-- gp-final-owned-lanes-green -->
## Separately owned lane check completion

Fresh exact-head check accounting is complete for both separately owned current-main lanes. [#971](https://github.com/djshellshoxxx/GhostPay/pull/971) at `aecd029908a3fa0d872a086784216afb7698a56f` has 35 successful, three skipped and two neutral checks, with zero failures or pending checks. [#974](https://github.com/djshellshoxxx/GhostPay/pull/974) at `bd1f3abbde59980645598c0ffb36a9b71377e2a5` has 34 successful, four skipped and two neutral checks, with zero failures or pending checks. GitHub reports no formal submitted reviews on either PR. Their existing owners retain independent-review, exact-tree, normal lease, merge and post-main duties. Green checks and elapsed time do not authorize ownership or lease takeover. The separate #819 owner-decision gate remains unresolved; no consolidation-owned captured branch became actionable.


<!-- gp-final-main-2dc733-refresh -->
## Current-main verification through #653

Main advanced from the verified #965 merge through five additional merges:

| PR | Landed commit | First parent | Source head | Landed tree | Integration-lock evidence |
|---|---|---|---|---|---|
| [#967](https://github.com/djshellshoxxx/GhostPay/pull/967) | `6417ef9a018f7c6d7d0c9c182756640944cd4282` | `3fca20d7db963753aaff8d9001b7731c336c81cb` | `1bed0cac…` | `9c810212…` | no acquisition recorded |
| [#989](https://github.com/djshellshoxxx/GhostPay/pull/989) | `6951a49d265f79f29b131b883e51898d48e5020b` | `6417ef9a018f7c6d7d0c9c182756640944cd4282` | `4737e1e…` | `6f5d05f…` | no acquisition recorded |
| [#971](https://github.com/djshellshoxxx/GhostPay/pull/971) | `5517b129afdecf709dd45cb4c8855435b1704246` | `6951a49d265f79f29b131b883e51898d48e5020b` | `aecd029908a3fa0d872a086784216afb7698a56f` | `b0f1795e…` | no acquisition recorded |
| [#972](https://github.com/djshellshoxxx/GhostPay/pull/972) | `803cddea11fe54f4c7357660c17f4b9e41b58ca2` | `5517b129afdecf709dd45cb4c8855435b1704246` | `5ae13a963688bd3afe1d675f3dac09036def5de3` | `48fa90d7ba84e4df4f22d653a2749046f33f8fe5` | normally acquired/released generation 88; asserted tree exactly matches |
| [#653](https://github.com/djshellshoxxx/GhostPay/pull/653) | `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4` | `803cddea11fe54f4c7357660c17f4b9e41b58ca2` | `6abad4a…` | `a9e4eb146cf46d269774e0a6a33e857d4b1f5585` | no acquisition recorded |

The authoritative lock is released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`. Its recorded base, head, merge tree and merged commit exactly match #972. No lock acquisition exists between generation 87 and generation 88 for #967, #989 or #971, or after generation 88 for #653. Those four merges therefore remain coordination-control gaps; successful checks do not retroactively establish lease compliance. For them, the landed parent/head identities and commit trees were independently read from Git, but there is no preserved pre-merge lock assertion with which to prove exact merge-tree identity.

Current main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4` completed [CI run 48922277030](https://github.com/djshellshoxxx/GhostPay/actions/runs/48922277030) and [Hosting kit run 48922277103](https://github.com/djshellshoxxx/GhostPay/actions/runs/48922277103) successfully: 41/41 check runs succeeded with zero failures, skips or pending jobs. This closes the current post-merge main verification gate. No local suite is claimed in this continuation because no consolidation-owned code lane was eligible; the bounded hosted results and Git objects were independently re-read rather than inferred from PR prose.

#653 is an explicit owner override of archived D8b. The landed delta is confined to `packages/light-indexer`, its specifications/threat model/ADR, package map, lockfile and CI wiring. Default-branch code search found no `apps/web` import, app default endpoint or deployment; the records continue to label it optional, unaudited, testnet-only and not deployed. It remains dormant from the client application and does not change the payments-enabled release NO-GO.

The fresh inventory contains 1,148 branch refs (1,105 distinct tips) and 986 PR records: 233 open (51 ready and 182 draft), 431 merged and 322 closed without merge. Compared with the pinned ledger snapshot, 36 branches were added, 19 tips moved and none were deleted; 34 PRs were added. No source ref was deleted.

[#991](https://github.com/djshellshoxxx/GhostPay/pull/991) remains an explicitly owned draft batch and is not merge-ready. Its exact head `e03eaa8c7fb2d486300cb25d30770ac7157998a1` has four reconciliation-fee assertion failures, one C12 interrupted direct-sweep recovery browser failure in both full and lean lanes, and a Tor EPIPE/harness-report failure. The owner has already diagnosed and routed the Tor harness defect; the fee and sweep composition failures remain unresolved. [#992](https://github.com/djshellshoxxx/GhostPay/pull/992), [#998](https://github.com/djshellshoxxx/GhostPay/pull/998), [#999](https://github.com/djshellshoxxx/GhostPay/pull/999) and [#1000](https://github.com/djshellshoxxx/GhostPay/pull/1000) are also explicitly claimed scoped lanes and were not touched.

[#974](https://github.com/djshellshoxxx/GhostPay/pull/974) remains separately owned at `0379d66b9913d2418988f7f196d81b9faeee5146`, based on `5517b129afdecf709dd45cb4c8855435b1704246`. Its recorded matrix is 34 successes, four accounted skips and two neutral results with no formal submitted review; its owner retains refresh, exact-tree, independent-review, lease and post-main duties. Draft [#819](https://github.com/djshellshoxxx/GhostPay/pull/819) still requires the already-recorded owner decisions for the 11 current Mythril findings. Main remains unprotected and repository rulesets remain empty.

No unowned captured handoff or eligible consolidation lane was found. No lease was acquired, no branch was modified outside this ledger checkpoint, no source ref was deleted and nothing was deployed. Scheduled workflow pauses and the separate GP sequence remain preserved. Consolidation pauses on the explicitly owned lanes, #991's real failures, #974's stale-base/review/lease gates, #819's owner decisions, the missing branch protections/rulesets and the four recorded lease-compliance gaps. Payments-enabled beta remains NO-GO.


<!-- gp-final-research-run-48926565279 -->
## Scheduled research run is not qualification evidence

Fresh [scheduled run 48926565279](https://github.com/djshellshoxxx/GhostPay/actions/runs/48926565279) on exact current main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4` reports a top-level `success`, but all four research lanes—acceptance tests, security review, documentation/UX and release qualification—failed their Codex invocation with HTTP 401 `expired_secret_key`. The workflow deliberately marks that step `continue-on-error: true`; consequently each lane's report-validation step and verified-publication step was skipped while the job and workflow remained green.

All four preserved evidence artifacts record `codex_status: failure`, `verification_status: skipped`, an unknown actual API cost and an empty `research-agent-log.txt`. No `research-output.md` was verified or published. The run therefore contributes only the two successful workflow-harness validation commands in its `validate` job; it contributes zero research findings, acceptance cases, security review results, release qualification or independent audit evidence. Its four skipped validation steps and four skipped publication steps must not be counted as passes.

The artifact ownership snapshots captured the existing open PR set through #1000 and confirm that #981, #993–#997 and #998–#1000 are already claimed. Fresh exact-head accounting remains green for #981 and #993–#997, but none has a formal submitted GitHub review and each is based on `5517b129…`, behind current main. Green checks and elapsed time do not transfer ownership. #991 remains the owned red batch with five failed checks; #992 remains an owned dirty draft; #974 remains separately owned on the same stale base. No eligible unowned handoff was created by the scheduled run.

Main remains `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`; the authoritative integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`; main is unprotected and repository rulesets remain empty. The new external gate is renewal/rotation of the credential used by `.github/workflows/ghostpay-parallel-review.yml`, followed by an exact-main rerun in which each intended Codex lane succeeds and the report-validation step actually executes. A future workflow-hardening lane should also make aggregate research failure visible at the run level, but this continuation does not modify the preserved scheduled workflow without an explicit owner handoff.

No integration lease was acquired, no source branch was changed, no source ref was deleted and nothing was deployed. Existing #819 owner decisions, #991 composition failures, separately owned stale-base/review/lease gates, branch protection/ruleset absence and the prior four lock-compliance gaps remain. With no actionable unowned lane, consolidation pauses. Payments-enabled beta remains NO-GO.


<!-- gp-final-pr974-local-current-main -->
## PR #974 current-main local qualification narrows, but does not clear, its merge gates

The separately owned [#974](https://github.com/djshellshoxxx/GhostPay/pull/974) lane published a new local qualification checkpoint at 2026-12-12T07:54:34Z. Its head is unchanged at `0379d66b9913d2418988f7f196d81b9faeee5146`; current main remains `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`. The owner reports that `git merge-tree` and a detached local merge both produced tree `6b2504895965a5599921f0f2c00ffd4af5fa77fa`, all seven publish-guard tests passed, PyYAML parsed the twice-daily schedule and manual `deploy: false` default, and the repository pin checker passed 133 action references. The checkpoint used mocks, did not dispatch or deploy, and could not run `actionlint`.

The currently published merge ref `292b884557cc27006cb8c64e93bd925a0b02be45` is still based on prior main `803cddea…`; its hosted results therefore do not qualify the current-main composition. Exact-head check accounting remains 34 successes, four accounted skips and two neutral results, but those jobs predate this current-main composition. GitHub still records no formal submitted review.

No handoff or takeover is authorized. #974 remains owned and ineligible for merge until its owner obtains fresh required hosted CI and Pages validation on the exact current combination, applicable independent review, and verification of GitHub Pages source and publisher protections, then performs the recorded exact-tree assertion, normal non-force lease acquire/assert/release and post-main verification. Elapsed time and this local evidence do not transfer ownership.

Main and released integration-lock generation 88 remain unchanged; no lease was acquired, no source branch was changed, no source ref was deleted and nothing was deployed. Existing #819 decisions, #991 composition failures, other owned lanes, missing branch protections/rulesets, scheduled research credential failure and prior lease-compliance gaps remain. With no actionable unowned lane, consolidation pauses. Payments-enabled beta remains NO-GO.


<!-- gp-final-nightly-49009147316 -->
## Exact-main Nightly: five fresh passes; existing #819 Mythril gate remains red

[Nightly run 49009147316](https://github.com/djshellshoxxx/GhostPay/actions/runs/49009147316) executed on exact current main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`. Five of six jobs passed: Slither, the production/development dependency audit and installed-package provenance check, two byte-identical clean builds, the unchanged Echidna analyzer runner, and Forge fuzzing at 100,000 runs. These are fresh bounded qualification receipts for that commit, not release approval.

The `contract-analysis / mythril` job failed after the unchanged full runner completed. Artifact `contract-analysis-mythril-2dc73377…` (artifact ID `16633013799`, archive digest `sha256:626eed084f555ef00bb9a329fc7eb3dd68a84e5b6b98316e5d584bb9815ea5b9`) records the requested and checked-out commit as exact current main, `runnerExitCode: 1`, a complete non-truncated 283,658-byte report and report digest `sha256:9d0741a4a9f211727b4a41f477e980c12f0e882da48490bf3e2aae980996f5da`.

The report contains the same 11 unique findings already mapped to draft [#819](https://github.com/djshellshoxxx/GhostPay/pull/819): eight low and three medium findings, corresponding to R1–R7, R9–R11 and R13. They include the three low timestamp-dependence findings, the existing low exception-state finding, and the seven PolicyAccountFactory/OpenZeppelin call/state findings. No new finding class or changed owner decision was identified. The failed job therefore remains a real failed gate; it is not converted to a pass by the other five successful jobs.

Skip accounting: the run has six jobs, five successful and one failed. Three individual steps were skipped: the Echidna installer in the Mythril matrix cell, the Mythril installer in the Echidna matrix cell, and the setup-python post step after the failed Mythril runner. These are conditional/cleanup skips, not successful tests.

No #819 owner decision was repeated or inferred. Main remains unprotected with zero repository rulesets; the integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`. No integration lease was acquired, no source branch was changed, no source ref was deleted and nothing was deployed. Existing #991 failures, separately owned lanes, scheduled-research credential failure and prior lease-compliance gaps remain. No actionable unowned handoff exists, so consolidation pauses and the payments-enabled beta remains NO-GO.


<!-- gp-final-integration-49019781505 -->
## Exact-main three-chain integration qualification passed

[Integration run 49019781505](https://github.com/djshellshoxxx/GhostPay/actions/runs/49019781505) completed successfully on exact current main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`. Its single job built and started pinned local Anvil, Bitcoin Core regtest and Solana Agave `solana-test-validator 3.1.14` services, waited for all services to become healthy, executed all three requested suites, collected logs and completed teardown successfully.

The EVM suite passed its named live-chain flows: deployment preflight; seller key generation and four signed invoices; native and three-token payments with router fee parity; announcement scan; fail-closed receipt handling; direct ETH and gas-topped USDT sweeps; relayed USDC and DAI sweeps; nonce-replay refusal; and scrypt/AES-GCM backup restoration followed by a fresh-client rescan that rediscovered all four payments and verified the native receipt. The log also records one test file and five test cases passed.

The Bitcoin regtest suite reports `RESULT btc: PASS (9 steps)`: node/regtest validation, wallet setup and coinbase maturity, funding, silent-payment send and view-key discovery, header/proof-of-work/Merkle/linkage verification, negative receiver scan, transaction construction and confirmed exact-amount sweep. The Solana suite reports `RESULT solana: PASS (10 steps)`: validator health, funding, SPL mint, stealth meta-address round trip, SOL and SPL stealth sends, positive and negative scans, sponsored SOL sweep, SPL sweep and ATA closure.

Artifact `integration-logs` (ID `16636266955`) is preserved with digest `sha256:a14c06e240b488b0a0bab7bc0acfada5e221d26b3c75e5c82b8045e97ea8acf8`. The job has 11 successful steps and one skipped step. The only skip was the failure-only `show container log tails` diagnostic because the preceding work succeeded; it is not counted as a test pass. The uploaded `runner.log` is empty, but the decoded GitHub job log contains the full suite assertions and results and the service logs are preserved in the artifact.

This is bounded integration evidence for exact main, not final-candidate approval. The existing Mythril/#819 owner gate, #991 failures, independently owned lanes, branch-protection/ruleset absence, scheduled-research credential failure and earlier lease-compliance gaps remain. Main and released integration-lock generation 88 are unchanged. No lease was acquired, no source branch was changed, no source ref was deleted and nothing was deployed. No actionable unowned handoff exists, so consolidation pauses and the payments-enabled beta remains NO-GO.


<!-- gp-final-cloud-dev-49045996536 -->
## API-funded cloud development credential gate

[Scheduled run 49045996536](https://github.com/djshellshoxxx/GhostPay/actions/runs/49045996536) ran on exact main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`. The integration job succeeded but produced no main, pull-request or ref change. The development job reached `openai/codex-action` and then failed with HTTP 401 `expired_secret_key`; the configured secret was present but no longer usable. Codex did not execute repository work.

Accurate accounting: three jobs = one success (`integrate`), one failure (`develop`) and one skipped (`publish`). Within `develop`, ten steps succeeded, the Codex step failed and four downstream scope/validation/package steps were skipped. Artifact [16647710813](https://github.com/djshellshoxxx/GhostPay/actions/runs/49045996536/artifacts/16647710813) is a 166-byte ZIP with digest `sha256:149e77675eeadd0c9905f1c26e0106350ab4a8a96750d9fc9a640fd4afb4f3c2`; it contains a zero-byte `ghostpay-codex-report.txt`. No patch artifact or PR was created, so this run supplies zero engineering, test, review or release-qualification evidence.

This extends the already-recorded scheduled-research credential failure to the API-funded cloud-development lane. Recovery requires rotating or renewing the selected repository Actions secret and rerunning on exact current main. The preserved scheduled workflow was not changed or rerun. Main remains `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`; the integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`; branch protection and rulesets remain absent. No lease was acquired, no source ref was changed or deleted and nothing was deployed. Existing #819/#991 and independently owned lane gates remain; payments-enabled beta stays NO-GO.


<!-- gp-final-research-run-49055443405 -->
## Repeated scheduled research credential failure

[Run 49055443405](https://github.com/djshellshoxxx/GhostPay/actions/runs/49055443405) completed green at the workflow level on exact main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`, but all four intended Codex lanes failed internally with HTTP 401 `expired_secret_key`. The action failure is tolerated by the workflow, so all nine top-level jobs report success even though report validation and verified publication were skipped in every research lane. All four publish jobs downloaded the failure evidence but skipped staging and PR creation.

The four evidence artifacts are complete but contain only the ownership snapshot, cost/status JSON and a zero-byte `research-agent-log.txt`; no `research-output.md` exists. Their status JSON records `codex_status: failure` and `verification_status: skipped`. Artifact digests are release qualification `0668b7ae7ce5b386a8b1fa56e249fb8d258960eb4f8d0b3fa11da762644608c3`, documentation/UX `94e079757cd8fbe14be1bcaf5b5355d4d544ada128a63ae8ef5f208d2aa7f1c4`, security review `8c244620b6b35ac0f637c8875d54de04eac0bf767af36e11802d66f1e54853a1`, and acceptance tests `47fcb9bee35b3ffa3af6ee5335daa99b92f95098c2822ed6f16e9b64989d6ba8`.

Count only the two workflow-harness test commands in the separate validate job. Count zero research, acceptance-test design, security review, release qualification, documentation/UX results or published PRs. This is a repeat of the existing external credential gate, not a resolved dependency or new owner handoff. The workflow was not changed or rerun. Main and released lock generation 88 are unchanged; no lease, source-ref deletion or deployment occurred. Consolidation remains paused and payments-enabled beta remains NO-GO.


<!-- gp-final-pr819-owner-a-current-head-audit -->
## #819 owner decision recorded; current authority gate still fails reviewed acceptance

Draft [#819](https://github.com/djshellshoxxx/GhostPay/pull/819) advanced to exact head `e8864ba2309e165179e7cdc73cc089c4401f585d`. It is 11 commits ahead of and zero behind current main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`, with merge base exactly current main. The PR body now explicitly records that the owner chose option A; all 13 registry entries record `approved` by `djshellshoxxx` on 2026-12-13, and the authority patch is applied. This resolves the old pending owner-decision dependency. The lane remains draft-owned and its ACTIVE_WORK entry says the owner merges, so consolidation did not take it over or acquire the integration lease.

Exact-source audit found that the proposed authority checker remains blob `1c897c954eed47eb7cfc08d0da90583aae953d7f`, identical to the source independently shown in #819 comments 7403061492 and 7404316721 to contain two fail-closed defects. First, duplicate successful Forge rows are last-write-wins, so a later qualified result can hide an earlier shallow or missing fuzz count. Second, metadata accepts equal but false/negative retained/full byte counts and any defined `analysisOutcome`, rather than binding retained bytes to the actual report and the outcome to runner results. Test blob `48d320ee087a11c20c3e31a1889ee1ee19b0f2f9` covers failure dominance and missing outcomes but not the reviewed duplicate-success and collector-metadata regressions. The prior independent correction evidence remains 22/22 full-checker tests under Node 22 and 24 plus 30 order permutations, and 14/14 collector-compatibility tests; those fixes are not present in this head. A current-head evidence comment was added to #819 as [comment 7671253537](https://github.com/djshellshoxxx/GhostPay/pull/819#issuecomment-7671253537).

Fresh main CI [49100141416](https://github.com/djshellshoxxx/GhostPay/actions/runs/49100141416) has 27 jobs: 26 successful and one failed. The sole failure, `ghostid-native (default-full)`, occurred before project tests when Playwright dependency installation received HTTP 403 from `packages.microsoft.com`; it is external runner/repository infrastructure evidence, not a product-test failure or pass. Contract-analysis [49100141375](https://github.com/djshellshoxxx/GhostPay/actions/runs/49100141375) has successful Echidna but its Mythril runner and new disposition gate are still in progress, so no hosted authority-gate result is counted yet.

Remaining #819 gates are exact and owner-scoped: integrate both already-reviewed fail-closed corrections and regressions; independently execute the complete checker/workflow suite on the resulting exact tree; complete current Mythril and all hosted checks; obtain an independent approving submitted review; and establish the decision packet's required protected approval boundary. Main remains unprotected with zero repository rulesets. The integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`. No lease was acquired, no merge was attempted, no workflow was dispatched, no source ref was changed or deleted and nothing was deployed. Other owned/stopped lanes remain untouched and the payments-enabled beta remains NO-GO.


<!-- gp-final-pr819-cb1c5364-hosted-pass -->
## #819 owner-authorized gate now passes exact-head hosted qualification

The existing #819 owner resolved the two fail-closed defects recorded in the preceding checkpoint without a force-push or lane takeover. Signed commit `cb1c5364481967e84d82b3670aa67bbc33a5dc93` (parent `e8864ba2309e165179e7cdc73cc089c4401f585d`, tree `66c9efe49a5d2c86c64a6f4cc9448e681e0f073f`) is 12 commits ahead of and zero behind current main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`; the merge base is exactly current main. GitHub merge ref `171eb9c78d83fe79886f0a42439d43ff83f0cf29` has the identical tree `66c9efe49a5d2c86c64a6f4cc9448e681e0f073f`, establishing actual merge-tree identity.

Independent source re-read confirms checker blob `df371d1d28ac4e400640a5cce45bb958d16a7e51` now binds retained bytes to the actual report length, accepts only gate outcome `success`, preserves the weakest duplicate Forge result in either order and retains the lower or unrecorded successful fuzz depth. Test blob `3b51875eb0143ce139c52e72dde5b0408a8442fc` adds both duplicate orders, equal-but-wrong sizes and failure/cancelled/skipped/unknown/null outcomes. A separate bounded semantic reproduction executed 17/17 assertions successfully. This is independent implementation review and bounded test evidence, not a submitted GitHub approval.

All replacement hosted workflows on exact head `cb1c5364` completed green: [CI 49103462522](https://github.com/djshellshoxxx/GhostPay/actions/runs/49103462522) passed 27/27 jobs, [Beta acceptance 49103462509](https://github.com/djshellshoxxx/GhostPay/actions/runs/49103462509) passed, [Pages 49103462476](https://github.com/djshellshoxxx/GhostPay/actions/runs/49103462476) passed, [CLI qualification 49103462554](https://github.com/djshellshoxxx/GhostPay/actions/runs/49103462554) passed on Windows, macOS and Linux, and [Contract analysis 49103462477](https://github.com/djshellshoxxx/GhostPay/actions/runs/49103462477) passed both Echidna and Mythril.

The unchanged Mythril runner still returned exit 1 for findings. The authority-patched analysis step recorded `analysisOutcome: success`; the separate owner-approved gate then passed. Artifact [16674185129](https://github.com/djshellshoxxx/GhostPay/actions/runs/49103462477/artifacts/16674185129), digest `sha256:9aa6b0e7c41cc9f7d15d22c8e024a7d707b70f517d4eb61648b640fae2d265fc`, pins requested and checked-out commit to `cb1c5364`, is complete and non-truncated at 283,654 bytes, and records report SHA-256 `4f9c387a39ca0df0abe30e37a9ee58ffe5255622975c413ae29d11bb8d0fd30a`. Gate result: 5/5 documents, 11 issues, 11 matched, 11 suppressed, zero awaiting owner, zero blocked, zero unlisted; R12/R13 were unused because Mythril search under timeout is nondeterministic. Forge evidence contains 66/66 Success across five suites, with all four fuzz tests at 10,000 runs.

Accurate skip accounting for contract analysis: two successful jobs; the Echidna installer was conditionally skipped in the Mythril cell, the Mythril installer was conditionally skipped in the Echidna cell, and the Mythril-only disposition step was skipped in the Echidna cell. None is counted as a test pass. The superseded `e8864ba2` Mythril job was cancelled by the replacement push and is not counted. Pages' release/deploy/post-deploy jobs were correctly skipped for a pull request; the build, anvil-browser journey and uploaded-artifact verification passed. No deployment occurred.

The implementation and exact-head hosted-check gates are resolved, but #819 is not eligible for coordinator merge. It remains draft and owner-assigned, with no independent approving submitted review. Main remains unprotected, required checks are off and repository rulesets are empty, so the decision packet's protected approval boundary is not established. The authoritative integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`; no lease was acquired and expiration was not treated as authority. Required existing-owner sequence: obtain an independent approving review, establish/enforce the protected approval boundary, mark the PR ready only when the owner accepts that evidence, then acquire/assert/release the normal non-force lease for an eligible merge and verify resulting main. No merge, source-ref change/deletion or deployment was performed. Payments-enabled beta remains NO-GO.

### Checkpoint — 2026-12-13T14:15Z — Owner scope correction: FHE cancelled and frozen (marker: gp-final-owner-scope-fhe-cancelled-20261213)

The owner has explicitly cancelled FHE as a GhostPay feature. This is an authoritative scope correction for GP-CONSOLIDATION-FINAL: FHE implementation, qualification, dependency advancement, activation and release evidence are excluded from current and future consolidation unless the owner later gives a new explicit reversal. Existing FHE work is preserved as source history but remains dormant. Do not merge, close, delete, rewrite, reactivate, qualify further or take ownership of an FHE lane on the basis of age, green CI, an expired assignment or prior roadmap language.

Source-pinned open PRs with unambiguous FHE implementation or qualification content are frozen:
- #936 at `5fc38b0d935162a1328d2c8edb1cd4d129a1e52d` — TFHE soak/qualification;
- #944 at `439803c81de9062e7143798e4da6df94fea393c2` — FHE/TFHE research and arithmetic qualification;
- #963 at `ab7a125f13b4b852d9190b11925ee3634c22c50a` — mixed ZK/FHE client qualification;
- #982 at `546afc5e23cb462254a823fa283402bd1d665769` — `@fhevm/hardhat-plugin` confidential-contract qualification;
- #997 at `2da930813e56565d3d7a0070c000d65e3a7d6a25` — Zama/FHE hardening.

The six extant FHE-named source refs are preserved, not deleted: `feature/zk-fhe-client-qualification-20261210`, `fix/fhe-confidential-hardening`, `fix/p13-fhe-continuation-20261204`, `qual/p13-tfhe-qa-hardening-20261208`, `qual/p13-tfhe-soak-2h-20261209`, and `test/privacy-acceptance-fhe-20261205`. Closed PRs #857, #888 and #858 are historical only and do not authorize continuation. Draft owner-decision PR #866 contains the superseded FHE direction and must remain dormant unless its existing owner revises it to accurately record the cancellation.

Mixed lanes are not automatically discarded: non-FHE ZK or generic confidential-payment work may remain in captured scope, but no mixed PR containing FHE content is eligible to merge as-is. Any future non-FHE extraction must be source-pinned, owner-controlled, isolated from the preserved FHE lane, independently reviewed and fully requalified under the normal consolidation gates. This checkpoint does not split, publish, adopt or take a mixed lane.

Refresh evidence at this checkpoint: main remains `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`; #819 remains at `cb1c5364481967e84d82b3670aa67bbc33a5dc93`, draft and without an independent approving submitted review; main remains unprotected with required checks off and zero rulesets. The authoritative integration lock remains released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`. Repository inventory remains 1,148 branch refs, 1,105 distinct tips, 35 `archive/` refs and 233 open PRs. No lease was acquired, no merge was attempted, no source ref was changed or deleted, and no deployment occurred. Scheduled-workflow pauses, the separate GP sequence, testnet-only client-side scope, all other stopped work and the payments-enabled beta **NO-GO** are unchanged.

### Checkpoint — 2026-12-13T15:15Z — Owned ordinary-payment composition narrowed; no handoff (marker: gp-final-owned-ordinary-composition-20261213)

A later [#380 coordinator checkpoint](https://github.com/djshellshoxxx/GhostPay/pull/380#issuecomment-7674242722) reports a disposable ordinary-payment composition on current main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`, using source-pinned donors #992 `d8e681975c0471c0fb88101d77f82db1a3948499`, #994 `b4ccb13065ff1f4650af130e0971458deb3ed1aa`, #1000 `cb9ad2b820ca49de0dfc65e4fbb139fcca26d461` and ordinary-only selections from #991 `e03eaa8c7fb2d486300cb25d30770ac7157998a1`. The local composition tree is `a5669d88a69818a81bb04a933b72010c02edfa5d`. It reports 69/69 selected regression tests, 459/459 tests across 13 application files after two test corrections, fee boundary 140/140, reconciliation 60/60, 100,000 seeded fee checks plus four invalid controls, and six Sweep stress seeds across two runs. Seed 2026120841 exceeded the 60-second target and required 74.725 seconds on isolated retry; that is preserved as a timeout observation, not counted as meeting the bound. Disposable Chromium, Firefox and WebKit harnesses reportedly passed the named journal and seller-vault restart checkpoints.

This remains local evidence, not exact-candidate qualification. The unconfigured main candidate and browser fixture have only 13 of 20 files byte-identical, so the fixture browser verdict cannot be transferred to the candidate. Accessibility retains 99 incomplete states. Actual Tor, physical-device, #914 idle-lock, exact-candidate hosted CI, independent review and owner acceptance remain open. No source branch was published by that checkpoint.

[#885](https://github.com/djshellshoxxx/GhostPay/pull/885) owns the overlapping C06 `Pay.tsx` guard. Its exact head remains `950112c0c7910e7acc1b1ad1a1e05d53e7b5c2a9`; its merge base is stale `71c839a071dd6d10291ed3cbeb7c11f7413599c1`. An independent API comparison against current main reports it diverged, 14 commits ahead and 429 behind, and GitHub reports the PR dirty. The exact head exposes only four successful CodeQL checks plus one neutral Mergify result; it has no submitted review. The [owner's local composition comment](https://github.com/djshellshoxxx/GhostPay/pull/885#issuecomment-7674439239) reports all three #1000 regressions passing after retaining one unreadable-journal guard. Its 13-file selection initially passed 130/138; the eight failures passed only with extended waits, seven of eight passed on isolated retry under original waits, and `Pay.c06Acceptance.test.tsx:63` timed out again. A proposed test-only enabled-control wait and zero-send assertion passed 10/10 across the two affected files, but the branch was not updated and full final-head CI remains absent. This is an owner handoff candidate only; consolidation did not adopt, rewrite or merge it.

[#991](https://github.com/djshellshoxxx/GhostPay/pull/991) remains at `e03eaa8c7fb2d486300cb25d30770ac7157998a1`. Its [new test-correction evidence](https://github.com/djshellshoxxx/GhostPay/pull/991#issuecomment-7674032624) locally repairs the four fee assertions by checking the public `PortableVaultError` boundary and repairs the C12 browser expectation by acknowledging the existing backup warning before checking the address. The source branch remains unchanged and exact-head hosted accounting remains 44 success, five failure, four skipped and one neutral. The separate Tor failure and cancelled-scope separation remain. It is still an explicitly owned red batch, not an eligible consolidation lane.

Fresh coordination state is otherwise unchanged: 1,148 branch refs, 1,105 distinct tips, 35 `archive/` refs and 233 open PRs. Main remains `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`, unprotected, with required checks off and zero rulesets. The authoritative integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`. #819 remains draft at `cb1c5364481967e84d82b3670aa67bbc33a5dc93`, with exact-head hosted checks green but no independent approving review or protected approval boundary. FHE remains cancelled and all recorded FHE lanes remain dormant.

No unowned actionable handoff or eligible merge exists. No lease was acquired, no source branch was changed or deleted, no merge was attempted and nothing was deployed. Scheduled-workflow pauses, the separate GP sequence, testnet-only client-side scope and the payments-enabled beta **NO-GO** remain.

### Checkpoint — 2026-12-13T19:15Z — Exact-main Nightly repeats existing Mythril gate (marker: gp-final-nightly-49142954033)

[Exact-main Nightly run 49142954033](https://github.com/djshellshoxxx/GhostPay/actions/runs/49142954033) completed on `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4` with five successful jobs and one failed job. Reproducibility produced two byte-identical clean builds; the production/development dependency and installed-package provenance checks passed; Slither passed; the unchanged Echidna runner passed; and Forge fuzzing passed at 100,000 runs. The sole failure was [`contract-analysis / mythril`](https://github.com/djshellshoxxx/GhostPay/actions/runs/49142954033/job/151171880019).

The preserved [Mythril artifact 16690013213](https://github.com/djshellshoxxx/GhostPay/actions/runs/49142954033/artifacts/16690013213) has archive digest `sha256:f7c4f174db997453ffd79e35d994918f211ff2007bd1b4fe18d4838900830ebd`. Its metadata pins both requested and checked-out commit to exact main, records `analysisOutcome: failure`, `runnerExitCode: 1`, full and retained report size 283,658 bytes, `truncated: false`, and report digest `sha256:9d0741a4a9f211727b4a41f477e980c12f0e882da48490bf3e2aae980996f5da`. That report digest and byte count are identical to the previous exact-main Nightly artifact 16633013799, so the analyzer output is byte-for-byte unchanged.

Independent parsing of the complete report again yields exactly 11 findings: eight Low and three Medium. They are the same three timestamp-dependence findings, one exception-state finding, and seven PolicyAccountFactory/OpenZeppelin call/state findings already mapped to #819 records R1–R7, R9–R11 and R13. Contract distribution is one GhostPaySweepRelayer, two PolicyAccount, seven PolicyAccountFactory and one exception-state runtime address. No new finding class, changed severity, new source location, runner crash or truncated output appeared.

Accurate skip accounting: six jobs = five success and one failure. Three API-visible steps were skipped: the Mythril installer in the Echidna cell, the Echidna installer in the Mythril cell, and the setup-python post step after the failed Mythril runner. These are conditional or failure-cleanup skips and are not counted as tests. The failed Mythril runner is not converted to a pass by the five successful jobs.

This fresh run reconfirms the existing main gate and does not reopen an owner decision. Draft [#819](https://github.com/djshellshoxxx/GhostPay/pull/819) remains at `cb1c5364481967e84d82b3670aa67bbc33a5dc93`, exactly based on current main, mergeable, with its separately verified exact-head disposition gate green. It still has no independent approving submitted review; main remains unprotected with required checks off and zero rulesets. Its existing owner must establish the protected approval boundary, obtain the independent approval, mark it ready, and then use the normal non-force lease acquire/assert/release and post-main verification sequence. This coordinator did not take the lane or lease.

Inventory remains 1,148 branch refs, 1,105 distinct tips, 35 `archive/` refs and 233 open PRs. The authoritative integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`. Other owned lanes, scheduled-workflow pauses, the separate GP sequence and the FHE cancellation remain unchanged. No source branch was modified or deleted, no merge was attempted and nothing was deployed. Payments-enabled beta remains **NO-GO**.


### Checkpoint — 2026-12-13T20:15Z — Exact-main Integration succeeds (marker: gp-final-integration-49153413787)

[Exact-main Integration run 49153413787](https://github.com/djshellshoxxx/GhostPay/actions/runs/49153413787) completed successfully on `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`. The checkout log independently prints that exact commit. One job ran and passed: `integration (anvil + bitcoind regtest + solana-test-validator)`.

The actual bounded execution brought up healthy pinned local services and passed all three requested suites: EVM, Bitcoin regtest and Solana. The EVM script emitted 14 explicit PASS milestones covering preflight, four signed invoices, ETH/USDC/USDT/DAI fee parity and payment, scan, fail-closed receipt handling, direct sweeps, relayed sweep replay refusal, and encrypted backup/restore rescan; the separate relayer Vitest completed 5/5. Bitcoin regtest completed 9/9 steps, including silent-payment scan, header/proof-of-work/Merkle/linkage validation and sweep. Solana completed 10/10 steps for SOL and SPL stealth receipt, scan and sponsored-fee sweeps. This is integration evidence only; it does not convert the payments-enabled beta to GO or authorize a deployed service.

Accurate skip accounting: the single job succeeded. The failure-only `show container log tails` step was skipped after success and is not counted as a test or pass. All checkout, cache, compose-up, run-all, log upload, compose-down and post steps completed successfully. Preserved [artifact 16692763485](https://github.com/djshellshoxxx/GhostPay/actions/runs/49153413787/artifacts/16692763485) is 2,187,679 bytes with archive digest `sha256:b81acfb5dd218cda29e88b8d9ede0bc3ebfaaa23e87e1dc756b60b9e646be958`, pinned to exact main.

This fresh run advances exact-main integration evidence but resolves no ownership or merge gate. No open PR besides #380 changed after the prior checkpoint. Draft [#819](https://github.com/djshellshoxxx/GhostPay/pull/819) remains at `cb1c5364481967e84d82b3670aa67bbc33a5dc93`, exactly based on current main and mergeable, with only two COMMENTED reviews and no independent approval. [#885](https://github.com/djshellshoxxx/GhostPay/pull/885) remains dirty at `950112c0c7910e7acc1b1ad1a1e05d53e7b5c2a9`; [#991](https://github.com/djshellshoxxx/GhostPay/pull/991) remains owner-controlled at `e03eaa8c7fb2d486300cb25d30770ac7157998a1` with its recorded red hosted batch.

Main remains unprotected with required checks off and zero rulesets. Inventory remains 1,148 branches, 1,105 distinct tips, 35 `archive/` refs and 233 open PRs. The authoritative integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`. No lease was acquired, no merge was attempted, no source ref was changed or deleted and nothing was deployed. FHE remains cancelled and dormant; scheduled-workflow pauses, the separate GP sequence, testnet-only client-side scope and payments-enabled beta **NO-GO** remain.


### Checkpoint — 2026-12-14T23:15Z — Exact-main suites repeat; protection and mixed-dependency lanes captured (marker: gp-final-20261214-main-ci-protection-deps)

Fresh [Nightly run 49371810140](https://github.com/djshellshoxxx/GhostPay/actions/runs/49371810140) ran on exact main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`: reproducibility, dependency/provenance audit, Slither, Echidna and Forge fuzz at 100,000 succeeded; Mythril failed. Six jobs therefore equal five successes and one failure. The same three API-visible conditional/failure-cleanup steps were skipped and are not counted as tests. [Mythril artifact 16804171766](https://github.com/djshellshoxxx/GhostPay/actions/runs/49371810140/artifacts/16804171766), archive digest `sha256:cd8dc3b36a1f3a89947be5507f677cb8e2291a718e3081bed28d6246108a4d4d`, contains exact-main metadata and a complete 283,658-byte report with digest `sha256:9d0741a4a9f211727b4a41f477e980c12f0e882da48490bf3e2aae980996f5da`. Both metadata and report are byte-identical to the previous exact-main artifact 16690013213. This is the same 11-finding, eight-Low/three-Medium gate already dispositioned by #819; no new finding appeared.

Fresh [Integration run 49397846002](https://github.com/djshellshoxxx/GhostPay/actions/runs/49397846002) independently printed the same exact-main checkout and passed its single job. Actual execution again passed 14 explicit EVM milestones plus the separate relayer Vitest 5/5, Bitcoin regtest 9/9 steps, and Solana 10/10 steps. Only the failure-only container-log-tail step was skipped after success and is not a test. [Artifact 16811768044](https://github.com/djshellshoxxx/GhostPay/actions/runs/49397846002/artifacts/16811768044) is 2,882,605 bytes, digest `sha256:1176c55db41c94248160cf266f460ca32a27fd32b499ea4c4224536f163bf774`, pinned to exact main. These suites extend current-main evidence but do not change release readiness.

Repository inventory is now 1,149 branch refs, 1,106 distinct tips, 35 `archive/` refs and 234 open PRs. Dependabot closed obsolete [#850](https://github.com/djshellshoxxx/GhostPay/pull/850) unmerged, opened [#1001](https://github.com/djshellshoxxx/GhostPay/pull/1001), and refreshed [#870](https://github.com/djshellshoxxx/GhostPay/pull/870); draft owner lane [#1002](https://github.com/djshellshoxxx/GhostPay/pull/1002) was also opened. Main and archive decisions are unchanged.

#1001 is exact-current-main based at `3b6f333077ca1ae8cd7ad2737a08e28a50219dad`, mergeable, but is not eligible. Its 20-package batch mixes allowed upgrades with the explicitly cancelled `@zama-fhe/sdk` 3.7.1 → 3.9.2. Hosted CI demonstrates the coupling: `viem` 2.58.11 produces TypeScript incompatibilities in cancelled FHE file `packages/confidential-amounts/src/backends/zama-sdk.ts`, causing the JavaScript setup/build boundary to fail and downstream tests to skip. The all-in-one batch remains frozen; non-FHE extraction is separately owner-controlled and must not carry the FHE SDK or treat TFHE workflow output as in-scope qualification. This coordinator did not create a competing split.

#1002 is an explicitly claimed owner lane at `a41e7669be02fec49a2f7b122d68f303dce74d0d`, exact-current-main based, mergeable and draft. It adds CODEOWNERS and an owner-run protection script but changes no repository setting. Its CI completed 26/27 jobs successfully; `ghostid-native (opt-in-full)` failed before its scoped test when Playwright dependency installation received `403 Forbidden` from `packages.microsoft.com/ubuntu/24.04/prod`. Twelve API-visible conditional/downstream steps were skipped and are not passes. The lane has no submitted review. Even after the external install failure is rerun, the proposed script is only a bootstrap: main remains unprotected, approvals remain procedurally required, and the owner must establish and verify the actual protected approval boundary before an eligible merge.

Draft #819 remains unchanged at `cb1c5364481967e84d82b3670aa67bbc33a5dc93`, exactly based on current main, mergeable, with no independent approving submitted review. #885 and #991 remain owner-controlled at their recorded heads. Main remains unprotected with required checks off and zero rulesets. The authoritative integration lock remains normally released at generation 88 on `783e8a6630ea5a4b847180daee598cfccff06df3`.

No lease was acquired, no source ref was changed or deleted, no merge was attempted and nothing was deployed. FHE remains cancelled and dormant; scheduled-workflow pauses, the separate GP sequence, testnet-only client-side scope and payments-enabled beta **NO-GO** remain.
