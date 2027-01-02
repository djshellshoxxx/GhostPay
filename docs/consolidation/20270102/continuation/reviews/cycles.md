# Repeated invoice submission · independent review

**Suitable evidence for the P-M3 owner. Keep the verification branch local and unmerged.** The historical case runs on the reviewed main and adds distinct repeated link checks. I found an earlier qualification handoff and no current transfer of ownership.

GP-0102B-REV-C6 · independent AI review · `review/0102b-review-c` · 2 January 2027

| Object | Pin |
|---|---|
| Main | `854a48c6aaa64f5a532252accbb04260eb69c4df` |
| Local verification head | `96556d84f3d0c7bd922000d41a8e3d1d2a7f3ee0` |
| Verification tree | `816106ba385563c7de513798d8729b83eccbb453` |
| Historical source | `492f1641fc4f58cdd6b107a67cf39d39b8fdd4bc` |
| Historical and verification test blob | `b400152c9057684c9fcf73de837520818489998e` |

## Isolation and results

Parent `a00b55dbbf5288ab8b0fd6a908f4d553a28e8271` adds five local claim lines to main. The head adds 26 lines to `apps/web/src/views/CreateInvoice.stale.test.tsx` only. The historical commit also edited the view. Its implementation stayed out of this verification.

I reviewed Git objects and the verifier’s logs. `cycles-main.log` reports 11/11 on the claim-only parent. `cycles-historical.log` reports 12/12 on the verification head. `cycles-run.log` records exit 0 and `cycles-checked.log` records lint and typecheck exit 0. These were single-file Vitest runs with coverage disabled. I did not rerun them.

## What the extra case proves

The [original loop](https://github.com/djshellshoxxx/GhostPay/blob/492f1641fc4f58cdd6b107a67cf39d39b8fdd4bc/apps/web/src/views/CreateInvoice.stale.test.tsx#L108-L132) submits 25 forms in one mounted view. It checks that the link, QR and two downloads are absent after each pair of edits. The first check starts empty. The remaining 24 follow a completed submission. Each parsed link must match the alternating fee policy and fixed-token amount from 1.25 through 25.25 in 18-decimal units.

The loop awaits each link. It cannot establish overlapping submission behavior, continuous absence of transient results, or which individual edit cleared an old result. [Existing tests](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/views/CreateInvoice.stale.test.tsx#L39-L105) separately cover individual edits and pending completion. This case exercises one jsdom configuration.

## Handoff and limits

The [#897 handoff](https://github.com/djshellshoxxx/GhostPay/blob/9dfda2453dea95286f193579d66bac7b9e5575f4/docs/handoffs/C05_SIGNED_INVOICES_FEES_20261208.md#L14-L38) records G03-D1 verification and local merge readiness, with integration and full qualification outstanding. #991 retained the exact blob. [Main’s disposition](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/docs/beta/dispositions/README.md#L79) holds that composition and allows pinned source-only QA. Main’s integration `229ca88e841602403f783e71aecca189f13b45ae` included the shorter file. I found no documented decision specifically rejecting the loop.

The [registry](https://github.com/djshellshoxxx/GhostPay/blob/64731ab1fe229490639480d7ca6fdb2197d7c06f/claims.json#L53-L65) still marks `P-M3-create-stale-result` active for `CreateInvoice*.test.tsx`. The owner can use these results to decide whether to retain the additional case.
