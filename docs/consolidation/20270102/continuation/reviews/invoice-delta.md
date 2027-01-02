# Invoice, manifest and scan contact test review

**No new test port recommended.** None of the historical cases in the four changed tests supplied newly applicable coverage with both a clear owner handoff and approval.

GP-0102B-REV-C5 · independent AI review · `review/0102b-review-c` · 2 January 2027

I compared `8adaf129f9abd1f226d92150bf1d29f470bdf096` through `854a48c6aaa64f5a532252accbb04260eb69c4df`. [#1385](https://github.com/djshellshoxxx/GhostPay/pull/1385) at `713a47beb603a12bf8d5db144301fd0796528328` changed all four tests. #1393 left them unchanged.

I intersected `comparison-854a48c6aaa6.json` (1,440 names, 1,397 tips) with `path-residuals-854a48c6aaa6.json` (667 tips). Of 85 matching tips, one was the coordination lock with no source. The other 84 represented 85 names. I used the five related implementation paths for context only. This review used local Git objects and metadata. I ran no tests.

## Covered

- The 82 historical `manifest.test.ts` tips collapse to six file versions. Earlier readback and wording checks map to current [witness and readback cases](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/lib/manifest.test.ts#L116-L171) and [localized reasons and origin checks](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/lib/manifest.reasons.test.ts#L57-L89).
- No divergent `sepoliaReview.test.ts` appeared. [Build and selection tests](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/lib/sepoliaReview.test.ts#L18-L60) cover the isolated review mode. [Invoice view tests](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/views/CreateInvoice.supported.test.tsx#L52-L89) cover hidden controls and ordinary fixed-token and fiat creation.

## Active or owner-reserved

At registry `3c80e07879c7202ffd7e99656aad711ccd637ddf`, `GP-NIGHT-0102-N2-A` is ready for review on invoice creation. `GP-1228-S3-SCAN`, `P-M3-create-stale-result` and `P-M4-manifest-secondary` remain marked active. The [25-cycle form test](https://github.com/djshellshoxxx/GhostPay/blob/9dfda2453dea95286f193579d66bac7b9e5575f4/apps/web/src/views/CreateInvoice.stale.test.tsx#L108-L131) adds distinct repetition in an unchanged neighboring file. Leave that older case with the stale-result owner. #1385 introduced no new dependency on it.

## Held

The only alternate `CreateInvoice.supported.test.tsx` comes from owner-stop pricing work at `e9025d72f1408ec48e6d1ca29a5361a55175ec31` under two names. Preserve the hold. The adjacent #906 manifest suite also stays outside this approval.

## Excluded

The sole `scanContacts.test.ts` alternative at `e25976ac1a3c365387304e560081a4f8e355efff` retains secondary disclosure with an unusable primary. [Current cases](https://github.com/djshellshoxxx/GhostPay/blob/854a48c6aaa64f5a532252accbb04260eb69c4df/apps/web/src/lib/scanContacts.test.ts#L37-L61) already distinguish no contact, primary only, duplicate effective URLs and distinct paths sharing an origin. Restoring that expectation would conflict with the reviewed behavior.
