# Independent review assignments

All reviews are read-only against Git objects, with one local Markdown write per reviewer. Pinned base is 713a47beb603a12bf8d5db144301fd0796528328 from main after #1385. No edit to source, to open PRs or to any other worker's task. Checks use synthetic or local data only. Compare the paths and evidence on each pinned source with main before recommending integration. Only the coordinator may integrate. Stay within the owner holds. Record exact SHAs and what remains unverified.

| Assignment | Isolated branch | Owned evidence | Review target and acceptance |
|---|---|---|---|
| GP-0102B-REV-A | review/0102b-review-a | reviews/pay.md | #1392 payment state, privacy, transaction and journal safeguards. Check live claim boundaries and coverage. |
| GP-0102B-REV-B | review/0102b-review-b | reviews/home.md | #1390 and #1391 performance and interoperability test. Verify caller behavior, historical notes and coverage. |
| GP-0102B-REV-C | review/0102b-review-c | reviews/ownership.md | #1384, #1386, #1387 and #1249. Check ownership, conflicts, authority, scope and dependencies. No edits or release operations. |

The coordinator also owns read-only local CI diagnosis in `verification/0102b-1389` at `5512e01a37ca1ad34715f95b2200a854ddb3f758`. Run the submitted tests against their own checkout, record actual results and leave the draft with its author.

The same review branches and base remain in use for the follow-ups. GP-0102B-REV-B checks the composed Home candidate. GP-0102B-REV-A checks the composed payment branch. GP-0102B-REV-C rechecks current ownership and the changed #1384 parent. The additional reviews below extend the record without editing the drafts or held branches.

| Assignment | Isolated review branch | Evidence | Acceptance |
|---|---|---|---|
| GP-0102B-REV-A2 | review/0102b-review-a | 1389-assertion.md | Preserve rejection, cause identity and the submitted approval hash in the suggested test. |
| GP-0102B-REV-B2 | review/0102b-review-b | branch-delta.md | Compare #1385 with the earlier branch inventory, locate unclaimed regressions and check test discovery. |
| GP-0102B-REV-C2 | review/0102b-review-c | 1383-handoff.md | Resolve the draft pin, overlap, package impact and explicit hold before a future handoff. |

GP-0102B-REV-C3 on `review/0102b-review-c` independently checks the test-only provider branch against the named historical source, the exact test discovery paths, the three additional examples and all ownership boundaries. Its only output is `provider-composed.md`.

GP-0102B-VERIFY-1388 · Codex integration · `verification/0102b-1388` at `873266471e59221cf524dd2f63980f8fa340f0e9` on base `713a47beb603a12bf8d5db144301fd0796528328`. Own local test and CI evidence only. Isolate the failed rest-0 step with the affected package and testnet script tests. Leave all V1 implementation and the open draft with GP-0102-DUET-BATCH.

GP-0102B-REV-A3 on `review/0102b-review-a` at base `713a47beb603a12bf8d5db144301fd0796528328` examines the test expectations of draft #1388 and the failed rest-0 job. Its scope is the independent assessment in `1388-ci.md` only.

GP-0102B-PAY also covers read-only payment recovery verification of `5330faf8ecdf263c479c605c5e27d9a8da61ad24`. Run the existing strict 82-case suite in Chromium against disposable loopback Anvil fixtures, one attempt per case. Record any difference from the earlier HD-6 outcomes. No changes to recovery code or its owner decisions.

GP-0102B-VERIFY-1388-HARNESS · Codex integration · `verification/0102b-1388-harness` at base `873266471e59221cf524dd2f63980f8fa340f0e9`. Own only the local generated export in `scripts/tests/network-isolation-native.test.mjs`, its local claim and evidence. Reproduce before and after, retain every assertion and run the node script group on a built lean bundle. Hold the patch for GP-0102-DUET-BATCH with no edits to the draft.

GP-0102B-REV-B3 on `review/0102b-review-b` at base `713a47beb603a12bf8d5db144301fd0796528328` independently checks only the additional browser evidence for the Home and payment composition. Review fixture design and results, find unsupported claims and record verification limits in `browser-evidence.md`. Read Git objects and local harnesses only. No rerun or app edits.

GP-0102B-REV-A4 on `review/0102b-review-a` reviews the payment composition `606c4b132d3eb5ffce38b4a84c7b614acf1fa69b` on current base `854a48c6aaa64f5a532252accbb04260eb69c4df`. Own only evidence in `pay-606c4b132d3e.md`. Verify the new tree, semantic conflict resolution, unchanged product scope, #1135 exclusion, journal and consent behavior, and the relationship between strict evidence and the new candidate.

GP-0102B-REV-C4 on `review/0102b-review-c` examines the four files changed since the last ledger entry for #1378. Compare `8adaf129f9abd1f226d92150bf1d29f470bdf096` and the current `854a48c6aaa64f5a532252accbb04260eb69c4df` plus pending checkout `606c4b132d3eb5ffce38b4a84c7b614acf1fa69b` for preservation of previously recovered behavior. Own only `preservation.md` with regression test references and review limits.

GP-0102B-MATRIX-PAY · Codex integration · isolated `verification/0102b-matrix-pay-606c4b132d3e` at `606c4b132d3eb5ffce38b4a84c7b614acf1fa69b` on `854a48c6aaa64f5a532252accbb04260eb69c4df`. Read-only strict 82-case regression qualification of the refreshed checkout. No production or test changes. Reuse the local dependency tree after checking all package manifests. Rebuild the changed chain adapter. Validate the case set and served artifact checksums and preserve every result.

GP-0102B-REV-B4 on `review/0102b-review-b` at local base `713a47beb603a12bf8d5db144301fd0796528328` compares the updated inventory branch `cb209e24c858b53bf5aad2fe89dfa115fe2be711` against current `854a48c6aaa64f5a532252accbb04260eb69c4df` and the #1387 stack. Own only `inventory-update.md`. Confirm the three claim additions survived, the two specific review follow-ups are represented and the outstanding parent dependency is accurate. Leave the implementation with GP-INVENTORY-0102.

GP-0102B-VERIFY-1387 · Codex integration · isolated `verification/0102b-1387` starts at `92f225d437dd9e4ffa967b17c23eae3537ea579a`, target `cb209e24c858b53bf5aad2fe89dfa115fe2be711`. Check the synthetic stack for cache-key mismatch and rename counts. Own only local fixture verification in `scripts/gp/triage.test.mjs`, an isolated test proposal and evidence. No remote or runtime edits to either source. Both parent and child stay with their active owners.

GP-0102B-REV-B5 · `review/0102b-review-b` · Evidence-only verification of the two isolated #1387 test patches on combined tree `71aab70357a074fa760455f16e4b619c32174e5f` after review of the updated parent. Scope is `reviews/triage-fixtures.md`. Confirm the stale key reproduction, working fixture change and independently failing rename-count test.

GP-0102B-VERIFY-1387 also covers `verification/0102b-1387-fixtures` at `2319bc1e578d5889f9c52e3472d016f4d0b711c3` for the isolated full CLI unit group after the fixture-only change. Local evidence only, with no edits to the active runtime or owner branches.

GP-0102B-REV-B6 · `review/0102b-review-b` · Review only `reviews/timing-composed.md` on base `854a48c6aaa64f5a532252accbb04260eb69c4df`, head `a0cd8df42c2b4a73768e7a79a3b59cb03ef974a4`, tree `44fa67bf2c0e48817e9b33d781611d0efaa46e52`. Confirm independent clock evidence, unchanged thresholds, routing, cancellation and absence of product changes.

GP-0102B-REV-B6a · `review/0102b-review-b` · Extend `reviews/timing-composed.md` to exact candidate `b2e25a29b385aef72bccd88b89382de542bf5950`, tree `d7a85ca77ab6701e80258bd71324526c4801b0a9` on the same base after binding fetch to its receiver for lint.

GP-0102B-REV-C5 · `review/0102b-review-c` · Base `854a48c6aaa64f5a532252accbb04260eb69c4df`. Follow changes since `8adaf129f9abd1f226d92150bf1d29f470bdf096` in invoice creation, manifest and contact test files across active, abandoned and historical heads. Separate newly applicable coverage from covered, active and held cases. Own only `reviews/invoice-delta.md`.

GP-0102B-VERIFY-LINKS · Codex integration on isolated `verification/0102b-links` at `cb209e24c858b53bf5aad2fe89dfa115fe2be711` (main `854a48c6aaa64f5a532252accbb04260eb69c4df`). Verify the #1384 area-link review using synthetic paths and existing metadata. Own only the external evidence in `HANDOFF-1384.md` and `1384-links.test.mjs`. No edits to GP-INVENTORY-0102 code, fixture files or review threads. Compare expected criterion links and reject unrelated paths.

GP-0102B-VERIFY-LINKS · Publish the test fixture under `1384-links.mjs` so that it can be selected explicitly. No test discovery rule in the product is modified.

GP-0102B-REV-B7 · `review/0102b-review-b` · Compare the seven external #1384 test checks, logs and conclusion against the same pinned source and main as GP-0102B-VERIFY-LINKS. Also review the #1387 owner guidance for any inventory-link dependency. Own `reviews/inventory-links.md` only.

GP-0102B-VERIFY-CYCLES · Codex integration · `verification/0102b-cycles` on `854a48c6aaa64f5a532252accbb04260eb69c4df`. Check the existing historical 25-step form test in isolation after #1385. Own only the local copy of `apps/web/src/views/CreateInvoice.stale.test.tsx`, its local claim and external evidence. Verify the exact test blob, applicability and assertions for the original owner. No product changes, competing implementation, author branch edits, hosted runs or integration.

GP-0102B-VERIFY-READERS · Codex independent verification on `verification/0102b-readers` at `66d8c4a67f0cfeed7b49c7b07bfcdca1b4204549`, tree `2325914d0e4fbe5384fc8c4a34284fd1398a1299`, main `854a48c6aaa64f5a532252accbb04260eb69c4df`. Own verification evidence only in `reviews/reader-builds.md`. Check existing synthetic guard tests and both reader builds on a clean checkout. No changes to the source, integration transfer, packaging, workflow, deployment or release. Q17 and the other holds remain intact.

GP-0102B-VERIFY-READERS · Parent comparison on `verification/0102b-readers-parent` at `854a48c6aaa64f5a532252accbb04260eb69c4df`. Reuse the isolated offline dependency installation after verifying identical lock, packages and application trees. Compare both temporary build outputs byte for byte.

GP-0102B-REV-C6 · `review/0102b-review-c` · Review isolation, applicability, original intent, provenance and limits of the counterfactual invoice test at `96556d84f3d0c7bd922000d41a8e3d1d2a7f3ee0`, tree `816106ba385563c7de513798d8729b83eccbb453`, against `854a48c6aaa64f5a532252accbb04260eb69c4df`. Own only `reviews/cycles.md`. No changes to original sources, other active work or claim registry. Determine whether the change is appropriate for a future owner handoff.

GP-0102B-VERIFY-LINKS-2 on `verification/0102b-links-2` at `50ba9b32302c34623f9226ff2ac2297119547655` (tree `ae88554d208fe59ee9a4378ef1418f6b9b138d83`, comparison main `854a48c6aaa64f5a532252accbb04260eb69c4df`) verifies the updated #1384 criteria against the previous external cases and the source suite. Own only the HANDOFF-1384.md verification update. GP-INVENTORY-0102 retains integration.

GP-0102B-REV-B8 on `review/0102b-review-b` at `713a47beb603a12bf8d5db144301fd0796528328` reviews the external test results and three-path change from #1384 at `cb209e24c858b53bf5aad2fe89dfa115fe2be711` to `50ba9b32302c34623f9226ff2ac2297119547655` on comparison main `854a48c6aaa64f5a532252accbb04260eb69c4df`. Own only `inventory-links-2.md`. Confirm tracker mapping and cache invalidation scope, note any remaining functional limits and #1387 interactions. No take-over of owner assignments.

GP-0102B-REV-A5 on `review/0102b-review-a` independently reviews `6741c18ab387e0859a273729821fe80f16d81b78`, tree `03e88fe2a2dc3b0d34ccd0f16b4fad359fe4d424`, on main `66e98d093e542c052b468192f437d0d8bc71789a`. Own only `pay-6741c18ab387.md`. Verify both parents, conflict resolution, and all changes since the previous review. Review the preservation of #1392, journal failure handling, scan consent, #1394 retry assertions and the exclusion of held #1135. Report any blocking change and review limits.

GP-0102B-VERIFY-LINKS-CACHE · Verify the unchanged CLI from #1384 at `cb209e24c858b53bf5aad2fe89dfa115fe2be711` and `50ba9b32302c34623f9226ff2ac2297119547655` on isolated local verification branches `verification/0102b-links-cache-before` and `verification/0102b-links-cache-after` with a private Git common directory. Comparison main `66e98d093e542c052b468192f437d0d8bc71789a`. Own only the `1384-cache.mjs` external synthetic fixture and HANDOFF-1384 update. Require rejection of a stale link report, cache reuse on a matching file key and invalidation on a new head. No shared cache, workflow or owner branch edits.

GP-0102B-VERIFY-1387-2 · Codex integration compares #1387 at `92f225d437dd9e4ffa967b17c23eae3537ea579a` with #1384 at `50ba9b32302c34623f9226ff2ac2297119547655` on `verification/0102b-1387-2` against main `66e98d093e542c052b468192f437d0d8bc71789a`. Recheck parent compatibility, fixture-only proposal and the rename regression. Own only the local copies of scripts/gp/triage.test.mjs, the local coordination entry and external handoff evidence. Both owners retain all integration rights.

GP-0102B-REV-B9 · Independent verification on `review/0102b-review-b` base `713a47beb603a12bf8d5db144301fd0796528328`. Review the isolated cache transition at `50ba9b32302c34623f9226ff2ac2297119547655` and the #1387 second composition `4684c6c1084c4546ad9d22d0f7d02d46bf21ecbd` against comparison main `66e98d093e542c052b468192f437d0d8bc71789a`. Own only `inventory-stack-2.md`. Check that the CLI test only simulates remote data, both prior patches remain identical and the 57 passing checks and separate count failure are properly delimited.

GP-0102B-VERIFY-W4 · Codex integration on local `verification/0102b-w4` at `bcbed9b4d14f7efd555b10878ae27f284c185e30`, comparison main `66e98d093e542c052b468192f437d0d8bc71789a`. Own only a historical test proposal at apps/web/src/views/Settings.torNetwork.test.tsx, its coordination entry and HANDOFF-W4.md. Check same-slot restart timing with synthetic RPCs and fake timers against the original notice. Respect the active #1388 and GP-NIGHT locale work and do not change any runtime or owner file.

GP-0102B-REV-C7 on `review/0102b-review-c` at `713a47beb603a12bf8d5db144301fd0796528328` examines the historical Settings trial from `bcbed9b4d14f7efd555b10878ae27f284c185e30` to local `a3046d92107f593a8dec0ca46656e15584bdd326` against current main `66e98d093e542c052b468192f437d0d8bc71789a`. Own only `w4-restart.md`. Verify historical source equivalence, tests, clock semantics, any remaining authorized scope or reason to wait, and limits of the evidence. No new implementation.
