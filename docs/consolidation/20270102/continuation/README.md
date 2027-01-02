# GhostPay integration follow-up · January 2, 2027

GitHub snapshot at 2027-01-02T13:16:05Z. The [first census](../README.md) is unchanged. This branch records evidence only and stays separate from main.

Current main [`713a47beb603a12bf8d5db144301fd0796528328`](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) has 35 success across [reported jobs](main-checks.json). The previous consolidation ended at [`8adaf129f9abd1f226d92150bf1d29f470bdf096`](https://github.com/djshellshoxxx/GhostPay/commit/8adaf129f9abd1f226d92150bf1d29f470bdf096). A separate testnet session merged [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385) at [`713a47beb603a12bf8d5db144301fd0796528328`](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328) before this pass. Its disabled review mode grants no release or activation authority.

The [PR ledger](pull-requests.jsonl) covers 73 PRs, including 57 open. The open set has 6 active, 5 deferred, 1 duplicate, 1 externally blocked, 41 held, 3 repairing. The [branch ledger](branches.jsonl) records 1,441 live heads and 6 additional historical tips. The comparison includes the current remote and recorded PR bases. A commit can appear in main through a different PR. Historical checks alone never qualify the current merge.

## Serialized queue

[Assignments](https://github.com/djshellshoxxx/GhostPay/blob/09a8e6c215f3fd76e364afcbaf2dcc075f9c1ba8/claims.json) · [Shared lock](https://github.com/djshellshoxxx/GhostPay/blob/3ab8b3716e41b6fbf601f23339ed22e21c62e025/integration-lock.json) · [Machine-readable queue](queue.json). At this snapshot generation 131 is released.

| Batch | Submitted head or local candidate | Status |
|---|---|---|
| Home and receipts · [#1393](https://github.com/djshellshoxxx/GhostPay/pull/1393) | [`0608556fe937cbe92e83683fb984da2e9ac70942`](https://github.com/djshellshoxxx/GhostPay/commit/0608556fe937cbe92e83683fb984da2e9ac70942) | EXTERNALLY BLOCKED · Waiting for hosted checks on the composed tree and final coordination. |
| Checkout and journal | Local `5330faf8ecdf263c479c605c5e27d9a8da61ad24` | Independent review and qualification in progress. Refresh on current main before submitting. |
| Provider regressions | Local `a7e28e4dff51369e152e06883b35cbe5bb2aa3fe` | Independent review and qualification in progress. Refresh on current main before submitting. |

All original donor refs are read-only in this work. Every submission requires local regression checks, independent AI review, current hosted checks and a matching GitHub merge tree. The coordinator rechecks main and ownership under the lock and verifies the result before the next merge. AI review supplies no human sign-off or external audit.

## Engineering and test evidence

- [#1390](https://github.com/djshellshoxxx/GhostPay/pull/1390) and [#1391](https://github.com/djshellshoxxx/GhostPay/pull/1391) are in [#1393](https://github.com/djshellshoxxx/GhostPay/pull/1393). The [Home review](reviews/home-composed.md) documents the origin check before cache access. Two regressions reproduced before correction. All 60 focused web tests, 1,032 invoice tests with coverage and 19 network checks passed. Thirteen browser tests passed in each build, plus eight remount, retry and reload cases across two viewport sizes. Both documentation link failures also occur on the base in the frozen pool-prover package.
- [Original macOS job](https://github.com/djshellshoxxx/GhostPay/actions/runs/53296675609/job/165052968806) for [#1391](https://github.com/djshellshoxxx/GhostPay/pull/1391) executed no steps. Its annotation records that a hosted runner never took the job. The [single retry](https://github.com/djshellshoxxx/GhostPay/actions/runs/53296675609/job/165063741639) passed on the same SHA.
- [#1392](https://github.com/djshellshoxxx/GhostPay/pull/1392) preserves the warning after a failed write and drops just the stale settings error after repair. [Payment review](reviews/pay-composed.md) and the 453-test checkout and wallet-attempt run cover these changes. Thirteen browser tests passed on each local profile.
- The [branch comparison](reviews/branch-delta.md) found ten synthetic tests outside the testnet glob. Moving the file increased test discovery from 17 to 27, each existing test counted once. Two additional scenarios exercise the provider guard from [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385). The [test-only review](reviews/provider-composed.md) covers duplicate endpoints after a tab change and with a session-only override. The focused web run passed 151 tests.
- [Draft #1389 handoff](HANDOFF-1389.md) contains an independently reviewed, test-only patch. One assertion failed on the submitted head. With rejection, cause and the submitted hash all checked, the two local files passed 17 of 17. The draft remains with its author.
- [Draft #1383 review](reviews/1383-handoff.md) and the [ownership update](reviews/ownership-update.md) record the other sessions’ responsibilities. Local secondary work has 12 active, 17 ready for review [registry entries](assignments.json). They stay with the registered coordinator. A local pin is not a remote branch or permission to integrate.

## Decisions since the first census

| PR | State | Head | Hosted rollup | Action or remaining blocker |
|---|---|---|---|---|
| [#1393](https://github.com/djshellshoxxx/GhostPay/pull/1393) | EXTERNALLY BLOCKED | [`0608556fe937`](https://github.com/djshellshoxxx/GhostPay/commit/0608556fe937cbe92e83683fb984da2e9ac70942) | 5 in progress, 1 neutral, 25 queued, 1 skipped, 8 success | Waiting for hosted checks on the composed tree and final coordination. |
| [#1392](https://github.com/djshellshoxxx/GhostPay/pull/1392) | REPAIRING | [`e6f22ce84144`](https://github.com/djshellshoxxx/GhostPay/commit/e6f22ce84144212a0b1f53a904e22192867abd27) | 3 in progress, 1 neutral, 2 queued, 3 skipped, 28 success | Refresh against the preceding merge and qualify the composed head. |
| [#1391](https://github.com/djshellshoxxx/GhostPay/pull/1391) | REPAIRING | [`25918a960861`](https://github.com/djshellshoxxx/GhostPay/commit/25918a9608615abdf063c3404a4cfcfb51919283) | 2 in progress, 1 neutral, 7 queued, 3 skipped, 29 success | Qualify #1393 on current main. |
| [#1390](https://github.com/djshellshoxxx/GhostPay/pull/1390) | REPAIRING | [`90c328ca2ee3`](https://github.com/djshellshoxxx/GhostPay/commit/90c328ca2ee37dcc96b887e000ba69bb21ee39e2) | 1 in progress, 1 neutral, 9 queued, 3 skipped, 26 success | Qualify #1393 on current main. |
| [#1389](https://github.com/djshellshoxxx/GhostPay/pull/1389) | ACTIVE | [`5512e01a37ca`](https://github.com/djshellshoxxx/GhostPay/commit/5512e01a37ca1ad34715f95b2200a854ddb3f758) | 1 failure, 3 in progress, 1 neutral, 11 queued, 3 skipped, 21 success | Draft owner must review and apply a correction, then submit for full hosted CI. |
| [#1388](https://github.com/djshellshoxxx/GhostPay/pull/1388) | ACTIVE | [`873266471e59`](https://github.com/djshellshoxxx/GhostPay/commit/873266471e59221cf524dd2f63980f8fa340f0e9) | 2 in progress, 1 neutral, 3 skipped, 40 success | Draft in the V1 and testnet workstream. No owner release. |
| [#1387](https://github.com/djshellshoxxx/GhostPay/pull/1387) | ACTIVE | [`92f225d437dd`](https://github.com/djshellshoxxx/GhostPay/commit/92f225d437dd9e4ffa967b17c23eae3537ea579a) | 1 neutral, 30 success | Draft. Synchronize with the final #1384 parent and obtain current review and CI. |
| [#1386](https://github.com/djshellshoxxx/GhostPay/pull/1386) | ACTIVE | [`fd5c21a2ddda`](https://github.com/djshellshoxxx/GhostPay/commit/fd5c21a2ddda7c4c75672475261f5bce5a30692c) | 1 neutral, 32 success | Release readiness belongs to its author. No transfer of integration ownership was recorded. |
| [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385) | MERGED | [`a760ef9562fd`](https://github.com/djshellshoxxx/GhostPay/commit/a760ef9562fd02ff8bdd89a489af00477d7d93b8) | 1 neutral, 3 skipped, 42 success | Merged by the testnet session before resumption. Follow-up tests recorded separately. No activation, lag or finality change. |
| [#1384](https://github.com/djshellshoxxx/GhostPay/pull/1384) | ACTIVE | [`853f2323408c`](https://github.com/djshellshoxxx/GhostPay/commit/853f2323408c985ddb58ecc14c8a556ef2ddf2f3) | 2 in progress, 1 neutral, 19 queued, 3 skipped, 13 success | The named owner controls integration. Resolve review threads and get current checks. Open review threads 2. |
| [#1383](https://github.com/djshellshoxxx/GhostPay/pull/1383) | ACTIVE | [`b958ce817ac5`](https://github.com/djshellshoxxx/GhostPay/commit/b958ce817ac52257ce666b1e34407909476e8c06) | 1 neutral, 3 skipped, 39 success | Author retains an explicit draft. Clean the extra blank line and refresh the documentation citation on the final base. |
| [#1249](https://github.com/djshellshoxxx/GhostPay/pull/1249) | HELD | [`87e377a32630`](https://github.com/djshellshoxxx/GhostPay/commit/87e377a32630947ac2d0992c0fa740ecdd8ea879) | 1 neutral, 28 success | No direct merge. The owner of #1384 controls incorporation and the parent review. Open review threads 3. |
| [#1192](https://github.com/djshellshoxxx/GhostPay/pull/1192) | DEFERRED | [`b0852bbb41d3`](https://github.com/djshellshoxxx/GhostPay/commit/b0852bbb41d393909923aa9a6d115db693179c92) | 1 neutral, 1 success | Keep open. No merge requested. |

## Scope and verification limits

Owner holds on [#1135](https://github.com/djshellshoxxx/GhostPay/pull/1135) and the remaining portions of [#1139](https://github.com/djshellshoxxx/GhostPay/pull/1139) and [#1252](https://github.com/djshellshoxxx/GhostPay/pull/1252) remain intact. The earlier strict recovery run at `8adaf129f9abd1f226d92150bf1d29f470bdf096` had three reorganization failures in R4a, R4b and R5b. The wallet recovered to unknown while checkout still displayed inclusion. Q3 controls that repair. The hosted main result does not resolve these cases. V1 remains testnet-only, off by default and outside lean. No change to deployment, release, credentials, contracts, chain scope or protected settings is authorized here.

The two adjacent JSONL files are complete at the observation time. They record the ledger branch and coordination refs as observed before publishing this checkpoint. Later commits to those administrative refs leave the product and source pins unchanged.
