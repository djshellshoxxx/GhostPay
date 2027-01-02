# GhostPay integration follow-up · January 2, 2027

GitHub snapshot at 2027-01-02T15:17:53Z. The [first census](../README.md) is unchanged. This branch records evidence only and stays separate from main.

Current main [`66e98d093e542c052b468192f437d0d8bc71789a`](https://github.com/djshellshoxxx/GhostPay/commit/66e98d093e542c052b468192f437d0d8bc71789a) has 5 in progress, 22 success across [reported jobs](main-checks.json). The previous consolidation ended at [`8adaf129f9abd1f226d92150bf1d29f470bdf096`](https://github.com/djshellshoxxx/GhostPay/commit/8adaf129f9abd1f226d92150bf1d29f470bdf096). A separate testnet session merged [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385) at [`713a47beb603a12bf8d5db144301fd0796528328`](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) before this pass. Its disabled review mode grants no release or activation authority.

The [PR ledger](pull-requests.jsonl) covers 74 PRs, including 54 open. The open set has 6 active, 5 deferred, 1 duplicate, 41 held, 1 repairing. The [branch ledger](branches.jsonl) records 1,441 live heads and 8 additional historical tips. The comparison includes the current remote and recorded PR bases. A commit can appear in main through a different PR. Historical checks alone never qualify the current merge.

The [dependency graph](dependencies.json) records every PR head reachable from each other head, changes to dependency manifests, and 410 open PR pairs with shared paths in their own diffs. The separate comparison against every merge base with main found 652 pairs. Both counts exclude the shared claim log. These intersections include held and stacked work. They do not establish implementation conflicts on their own. Each step in the first-parent chain identifies its base, source, tree, result and any additional PR heads incorporated.

[Merge simulations](open-integrations.json) check the 7 newer open heads against their actual targets. The source and target record counts describe the position of the added claims where the original log is intact. A clean simulation is only a file comparison.

## Serialized queue

[Assignments](https://github.com/djshellshoxxx/GhostPay/blob/c7fcb4a53901ce500dd99ed5c958d62feba9a7cd/claims.json) · [Shared lock](https://github.com/djshellshoxxx/GhostPay/blob/d0200b6d78a275a0874d3fc531c4c37b2cf566ad/integration-lock.json) · [Machine-readable queue](queue.json). At this snapshot generation 134 is released.

| Batch | Submitted head or local candidate | Status |
|---|---|---|
| Home and receipts · [#1393](https://github.com/djshellshoxxx/GhostPay/pull/1393) | [`0608556fe937cbe92e83683fb984da2e9ac70942`](https://github.com/djshellshoxxx/GhostPay/commit/0608556fe937cbe92e83683fb984da2e9ac70942) | MERGED at [`854a48c6aaa64f5a532252accbb04260eb69c4df`](https://github.com/djshellshoxxx/GhostPay/commit/854a48c6aaa64f5a532252accbb04260eb69c4df) |
| RPC retry clock · [#1394](https://github.com/djshellshoxxx/GhostPay/pull/1394) | [`b2e25a29b385aef72bccd88b89382de542bf5950`](https://github.com/djshellshoxxx/GhostPay/commit/b2e25a29b385aef72bccd88b89382de542bf5950) | EXTERNALLY BLOCKED at [`66e98d093e542c052b468192f437d0d8bc71789a`](https://github.com/djshellshoxxx/GhostPay/commit/66e98d093e542c052b468192f437d0d8bc71789a) · Reviewed tree merged. Awaiting checks on the resulting main commit. |
| Checkout and journal | Local `6741c18ab387e0859a273729821fe80f16d81b78` | On the current base. Waiting for complete qualification. |
| Provider regressions | Local `a7e28e4dff51369e152e06883b35cbe5bb2aa3fe` | Local review complete. Refresh on current main and requalify before submission. |

The original donor commits and branch tips are preserved. Every submission requires local regression checks, independent AI review, current hosted checks and a matching GitHub merge tree. The coordinator rechecks main and ownership under the lock and verifies the result before the next merge. AI review supplies no human sign-off or external audit.

## Engineering and test evidence

- The [independent browser evidence review](reviews/browser-evidence.md) covers the original local Chromium fixtures. They use simulated requests. Local Playwright builds deliberately display an unknown commit. The recorded hashes identify the exact observed bundles. A later [Home verification](home-browser-0608556fe937.json) checked every file in two fresh builds against the originals. All 20 lean files and 22 full files matched. The eight repeated cases also checked the cache, credentials, origin, redirect and referrer settings at the fetch call.
- [#1390](https://github.com/djshellshoxxx/GhostPay/pull/1390) and [#1391](https://github.com/djshellshoxxx/GhostPay/pull/1391) are in [#1393](https://github.com/djshellshoxxx/GhostPay/pull/1393). The [Home review](reviews/home-composed.md) documents the origin check before cache access. Two regressions reproduced before correction. All 60 focused web tests, 1,032 invoice tests with coverage and 19 network checks passed. Thirteen browser tests passed in each build, plus eight remount, retry and reload cases across two viewport sizes. Both documentation link failures also occur on the base in the frozen pool-prover package.
- [Original macOS job](https://github.com/djshellshoxxx/GhostPay/actions/runs/53296675609/job/165052968806) for [#1391](https://github.com/djshellshoxxx/GhostPay/pull/1391) executed no steps. Its annotation records that a hosted runner never took the job. The [single retry](https://github.com/djshellshoxxx/GhostPay/actions/runs/53296675609/job/165063741639) passed on the same SHA.
- [#1392](https://github.com/djshellshoxxx/GhostPay/pull/1392) preserves the warning after a failed write and drops just the stale settings error after repair. [Payment review](reviews/pay-composed.md) and the 453-test checkout and wallet-attempt run cover these changes. On the initial composition, 13 browser tests passed on each local profile. Eight further desktop and mobile cases verified one warning, no automatic request on repair in a second tab and a chain identity read when the next consent action was exercised.
- The [branch comparison](reviews/branch-delta.md) found ten synthetic tests outside the testnet glob. Moving the file increased test discovery from 17 to 27, each existing test counted once. Two additional scenarios exercise the provider guard from [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385). The [test-only review](reviews/provider-composed.md) covers duplicate endpoints after a tab change and with a session-only override. The focused web run passed 151 tests.
- [Inventory #1384](HANDOFF-1384.md) failed four of seven [external examples](1384-links.mjs) on `cb209e24c858`. The owner corrected the area links at `50ba9b32302c`. All seven external examples and all 27 inventory and core tests then passed. See the [initial review](reviews/inventory-links.md). An [isolated CLI test](1384-cache.mjs) verified migration of an older report. The owner controls integration.
- [Draft #1387 handoff](HANDOFF-1387.md) covers two failures that occur only with the updated inventory parent. The proposed fixture change restored 56 tests, then all 57 on the revised parent. A new test demonstrated a remaining file-count discrepancy on renames.
- [Draft #1388 handoff](HANDOFF-1388.md) contains a one-line test fixture patch. Two worktrees reproduced the missing export. All 19 native tests and all 761 tests in the built script group passed locally with the correction. The draft owner still needs to qualify the next head.
- [Draft #1389 handoff](HANDOFF-1389.md) contains an independently reviewed, test-only patch. One assertion failed on the submitted head. With rejection, cause and the submitted hash all checked, the two local files passed 17 of 17. The draft remains with its author.
- [Draft #1383 review](reviews/1383-handoff.md) and the [ownership update](reviews/ownership-update.md) record the other sessions’ responsibilities. Local secondary work has 11 active, 29 ready for review [registry entries](assignments.json). They stay with the registered coordinator. A local pin is not a remote branch or permission to integrate.

## Decisions since the first census

| PR | State | Head | Hosted rollup | Action or remaining blocker |
|---|---|---|---|---|
| [#1394](https://github.com/djshellshoxxx/GhostPay/pull/1394) | EXTERNALLY BLOCKED | [`b2e25a29b385`](https://github.com/djshellshoxxx/GhostPay/commit/b2e25a29b385aef72bccd88b89382de542bf5950) | 1 neutral, 3 skipped, 34 success | Reviewed tree merged. Awaiting checks on the resulting main commit. |
| [#1393](https://github.com/djshellshoxxx/GhostPay/pull/1393) | MERGED | [`0608556fe937`](https://github.com/djshellshoxxx/GhostPay/commit/0608556fe937cbe92e83683fb984da2e9ac70942) | 1 neutral, 3 skipped, 41 success | Two follow-up release-helper regression tests and a scoped correction. |
| [#1392](https://github.com/djshellshoxxx/GhostPay/pull/1392) | REPAIRING | [`e6f22ce84144`](https://github.com/djshellshoxxx/GhostPay/commit/e6f22ce84144212a0b1f53a904e22192867abd27) | 1 neutral, 3 skipped, 36 success | Qualify browser dispatch timing separately, then refresh against the latest main and verify the composed head. |
| [#1391](https://github.com/djshellshoxxx/GhostPay/pull/1391) | MERGED | [`25918a960861`](https://github.com/djshellshoxxx/GhostPay/commit/25918a9608615abdf063c3404a4cfcfb51919283) | 1 neutral, 3 skipped, 41 success | A single infrastructure retry of macOS Chrome passed on the unchanged head. Included source unchanged in #1393. |
| [#1390](https://github.com/djshellshoxxx/GhostPay/pull/1390) | MERGED | [`90c328ca2ee3`](https://github.com/djshellshoxxx/GhostPay/commit/90c328ca2ee37dcc96b887e000ba69bb21ee39e2) | 1 neutral, 3 skipped, 39 success | Restored validation ahead of warm-cache lookup and added two regression cases in #1393. |
| [#1389](https://github.com/djshellshoxxx/GhostPay/pull/1389) | ACTIVE | [`5512e01a37ca`](https://github.com/djshellshoxxx/GhostPay/commit/5512e01a37ca1ad34715f95b2200a854ddb3f758) | 2 failure, 1 neutral, 4 skipped, 36 success | Draft owner must review and apply a correction, then submit for full hosted CI. |
| [#1388](https://github.com/djshellshoxxx/GhostPay/pull/1388) | ACTIVE | [`873266471e59`](https://github.com/djshellshoxxx/GhostPay/commit/873266471e59221cf524dd2f63980f8fa340f0e9) | 2 failure, 1 neutral, 3 skipped, 41 success | Draft owner must assess the patch and qualify the revised head. |
| [#1387](https://github.com/djshellshoxxx/GhostPay/pull/1387) | ACTIVE | [`92f225d437dd`](https://github.com/djshellshoxxx/GhostPay/commit/92f225d437dd9e4ffa967b17c23eae3537ea579a) | 1 neutral, 30 success | Draft. Have the portability owner synchronize with the revised parent, correct the count and requalify. |
| [#1386](https://github.com/djshellshoxxx/GhostPay/pull/1386) | ACTIVE | [`fd5c21a2ddda`](https://github.com/djshellshoxxx/GhostPay/commit/fd5c21a2ddda7c4c75672475261f5bce5a30692c) | 1 neutral, 32 success | Release readiness belongs to its author. No transfer of integration ownership was recorded. |
| [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385) | MERGED | [`a760ef9562fd`](https://github.com/djshellshoxxx/GhostPay/commit/a760ef9562fd02ff8bdd89a489af00477d7d93b8) | 1 neutral, 3 skipped, 42 success | Merged by the testnet session before resumption. Follow-up tests recorded separately. No activation, lag or finality change. |
| [#1384](https://github.com/djshellshoxxx/GhostPay/pull/1384) | ACTIVE | [`50ba9b32302c`](https://github.com/djshellshoxxx/GhostPay/commit/50ba9b32302c34623f9226ff2ac2297119547655) | 1 in progress, 1 neutral, 3 skipped, 35 success | GP-INVENTORY-0102 retains integration control and will need current CI on its final composition. |
| [#1383](https://github.com/djshellshoxxx/GhostPay/pull/1383) | ACTIVE | [`b958ce817ac5`](https://github.com/djshellshoxxx/GhostPay/commit/b958ce817ac52257ce666b1e34407909476e8c06) | 1 neutral, 3 skipped, 39 success | Author retains an explicit draft. Clean the extra blank line and refresh the documentation citation on the final base. |
| [#1249](https://github.com/djshellshoxxx/GhostPay/pull/1249) | HELD | [`87e377a32630`](https://github.com/djshellshoxxx/GhostPay/commit/87e377a32630947ac2d0992c0fa740ecdd8ea879) | 1 neutral, 28 success | No direct merge. The owner of #1384 controls incorporation and the parent review. Open review threads 3. |
| [#1192](https://github.com/djshellshoxxx/GhostPay/pull/1192) | DEFERRED | [`b0852bbb41d3`](https://github.com/djshellshoxxx/GhostPay/commit/b0852bbb41d393909923aa9a6d115db693179c92) | 1 neutral, 1 success | Keep open. No merge requested. |

## Post-merge verification

[#1393](https://github.com/djshellshoxxx/GhostPay/pull/1393) landed at [`854a48c6aaa64f5a532252accbb04260eb69c4df`](https://github.com/djshellshoxxx/GhostPay/commit/854a48c6aaa64f5a532252accbb04260eb69c4df) under lock generation 133. The first attempt stopped before merging when the assignment registry changed. The second attempt compared the exact GitHub merge tree to the reviewed tree. GitHub retired the two source refs. The coordinator restored both at the original donor SHAs after ancestry verification. The merged PR and both donors have GitHub MERGED status. All 35 jobs across three result workflows passed.

The [source retention check](preservation.json) verified 26 distinct live source branches. It includes 11 complete source PRs and 17 selected contributions. A branch can supply more than one selection. Retired integration refs and changes by other sessions are listed separately.

An earlier snapshot at `97fff567e0b2` showed the initial, pending check rollups for #1390, #1391 and #1393. This update uses their final GitHub records. The job names, conclusions and URLs match all the pre-merge gate records. The three sources had 39, 41 and 41 successful jobs respectively, with three expected skips and a neutral automation check each. The merge gate and the 35 jobs on main were unaffected.

A [test-only selection](selected-invoice-cycle.patch) from the historical #897 source ran at main `854a48c6aaa6` in a separate checkout. The 11 existing cases and the added 25-cycle case passed, along with lint and type checking. [Independent review](reviews/cycles.md) confirms that the older test checks sequential edits. The active P-M3 assignment keeps this handoff separate from the queue.

The [reader check](reviews/reader-builds.md) at `66d8c4a67f0c` verified identical local outputs to its parent. The managed browser rejected both disk reads. Supplemental in-memory checks passed. Only the original tests on a supported runner can verify local file navigation.

The [invoice comparison](reviews/invoice-delta.md) examined 84 source tips after the approved provider changes. The distinct older repeated submit case remains with the named invoice owner.

### RPC timing and payment follow-up

On payment candidate `606c4b132d3eb5ffce38b4a84c7b614acf1fa69b`, 453 checkout tests, 258 tests of earlier payment work and 13 lean browser cases passed. The first full run passed 12 of 13. The failing case measured 30,163 ms between two Playwright callbacks. The minimum is 30,175 ms. No browser dispatch timestamps were captured in that run. Eight [additional checkout checks](pay-browser-606c4b132d3e.json) used the two hash-verified bundles.

The [six local timing controls](timing-controls.json) use a duplicate of the second RPC test with the same full build and simulated endpoints. With a 225 ms delay before the first callback observation, the old assertion failed at 30,032 ms while the browser measured 30,256.2 ms. The revised test sampled dispatch in the page and passed the delayed observation at 30,277.2 ms. A separate control shortened the first backoff only in a throwaway copy. The same minimum rejected the 30,012.1 ms interval. These experiments establish a failure mechanism. They cannot reconstruct the original browser gap.

The [test review](reviews/timing-composed.md) covers both local revisions. The 43 component tests, guard, lint and type check passed on the revised one. A diagnostic preview used port 4194, where the fixture blocked nine payment navigations. A competing preview startup also stopped at the project lock. The six controls ran sequentially on the permitted port. Neither setup failure counts toward qualification.

The unmodified candidate tests on #1394 passed all 13 browser cases in lean and 13 in full. The original checkout suite also passed 13 of 13 when rechecked against the earlier full build at the required loopback origin on port 4173. It used the same 22 files and original test sources. The observed failure and the invalid-port diagnostic remain in the run index.

On `6741c18ab387e0859a273729821fe80f16d81b78`, [independent review](reviews/pay-6741c18ab387.md) verified the composition after #1394. All 453 checkout cases, 258 payment regressions, 13 browser cases in each profile and [eight separate consent examples](pay-browser-6741c18ab387.json) passed. Every file matched across the [two local build pairs](payment-build-comparison.json). The strict results below stay attached to the commits actually tested.

The [CLI cache exercise and updated #1387 stack](reviews/inventory-stack-2.md) used isolated local compositions. [W4 restart tests](HANDOFF-W4.md) reproduced early slow notices on the historical branch. The optional notice remains there.

### Strict recovery matrix

- [Run on 5330faf8ecdf](strict-matrix-pay-5330faf8.json) had 79/82 passes. Failures were R4a, R4b, R5b.
- [Run on 606c4b132d3e](strict-matrix-pay-606c4b13.json) had 79/82 passes. Failures were R4a, R4b, R5b.

The [local run index](qualification-next.json) records separate, overlapping tests, diagnostic failures and log digests. The retained hashes identify the observed local outputs. Production secrets, raw traces and local keys are excluded.

[Browser job summaries](hosted-browser.json) include the reported test skips. They are separate from skipped workflows. [Review status](review-status.json) distinguishes the automated review, any GitHub approvals and the independent local reviews.

## Scope and verification limits

Owner holds on [#1135](https://github.com/djshellshoxxx/GhostPay/pull/1135) and the remaining portions of [#1139](https://github.com/djshellshoxxx/GhostPay/pull/1139) and [#1252](https://github.com/djshellshoxxx/GhostPay/pull/1252) remain intact. The earlier strict recovery run at `8adaf129f9abd1f226d92150bf1d29f470bdf096` had three reorganization failures in R4a, R4b and R5b. The wallet recovered to unknown while checkout still displayed inclusion. Q3 controls that repair. The hosted main result does not resolve these cases. V1 remains testnet-only, off by default and outside lean. No change to deployment, release, credentials, contracts, chain scope or protected settings is authorized here.

The two adjacent JSONL files are complete at the observation time. They record the ledger branch and coordination refs as observed before publishing this checkpoint. Later commits to those administrative refs leave the product and source pins unchanged.
