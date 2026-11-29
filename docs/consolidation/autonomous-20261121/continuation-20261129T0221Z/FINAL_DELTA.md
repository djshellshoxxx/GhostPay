# Final branch and PR delta — November 29, 2026

Complete branch/open-PR collection: **03:02:11.833–03:02:12.877 UTC**. Associated source, gate and ownership reads: **03:01:59.871–03:03:35.011 UTC**. The frozen baseline remains the 02:27 census; this is an additive snapshot, not an atomic GitHub transaction.

## Complete inventory

| Metric | 02:27 baseline | Final snapshot | Change |
| --- | ---: | ---: | ---: |
| Branch refs | 886 | **887** | +1 |
| Distinct branch heads | 847 | **848** | +1 |
| Open PRs | 174 | **175** | +1 |

Branch pages contain `100,100,100,100,100,100,100,100,87,0` rows. Open-PR pages contain `100,75,0`. All terminal empty pages and all full payloads are retained. **Zero branch refs disappeared and zero prior open PRs closed.**

All **34 frozen archive refs still match the owner manifest**. All 34 original source branches remain present; 33 remain at their archived head. The previously recorded F04 source advance is unchanged, and its frozen archive remains exact. The original recovery donor `codex/ghostpay-recovered-lean-checkpoint-20261028` remains `371d235c3e5926014c00e027196b6aa567ea1b82`.

## Every new or advanced ref

| Ref / PR | Before | Snapshot head | Verified disposition |
| --- | --- | --- | --- |
| `test/permit-postsign-expiry-donor-371d235-20261129`, #795 | New | `72a5acf7ac7f91721bcc4d45db59ca22112b7914` | Unique eligible test-only extraction; hosted checks and legitimate integration lease pending |
| `test/quick-hide-donor-300-20261127`, #761 | `c5a4e07ce7129a525f857d7c5a4e35c44b92422e` | `be1eb6cf0e2b097f6430c83bfcc3dc3ce5045764` | Existing test-only candidate recomposed on current main; fast-forward preserves prior head |
| `integration/ghostpay-autonomous-ledger-20261121-5ceb`, #380 | `9bd649af752380714423125b3732898f734d7bf2` | `f5cc10cdda59e58b60bc71800e20412220988eb0` | Two evidence commits, fast-forward; all 38 changed paths under `docs/`, with no application/package/workflow changes |

Only #795 is newly open. Existing PR metadata changes are limited to #761 and #380. The two advanced refs are ahead of their old heads with zero commits behind; all comparison commits were returned without truncation. No force update is inferred or performed.

#795's head tree is `a8fb2e953776bd128de8c3ce5467e02d9b610899`, parent `b2aa38a29fb13fab9c9a7a02c55c2f6c4aa5f754`, whose parent is current main. Its exact main-relative paths are `apps/web/src/lib/payExec.test.ts`, additive `docs/ai/ACTIVE_WORK.md`, and `docs/handoffs/PERMIT_POSTSIGN_EXPIRY_DONOR_20261129.md`. The source diff contains the bounded held-simulation fixture hook and post-sign expiry regression; it changes no runtime implementation or stopped feature. Eligibility describes scope and unique test intent, **not completed merge qualification**.

#761's tree remains the reviewed `e8e52390e112ce80d098765229658e95ad40f566`. Its parents are the old candidate and current main. Its main-relative diff retains exactly the original donor test blob, handoff blob and additive registry. The source identities remain consistent with the earlier independent review.

## Hosted qualification and ownership

Main remains **`0934ea094cb1db90293b74d2d1e9d9324e09a883`**.

| PR | Generic Actions workflows | All exact-head check runs | Snyk status |
| --- | --- | --- | --- |
| #761, `be1eb6cf…` | **5 queued**, including dynamic CodeQL | 35 total: **29 queued, 4 success, 1 neutral, 1 skipped** | Success |
| #795, `72a5acf7…` | **6 queued**, including dynamic CodeQL and CLI qualification | 14 total: **13 queued, 1 skipped** | Success |

Both workflow/check-run listings reached empty second pages. Successful external status checks do not establish hosted gate success. Neither candidate is ready for main integration from this snapshot.

The integration ref remains **`489f8d50b8382433381b981d00ad9b170197d7e2`**. Its unchanged record still says **held generation 79**, owner `claude-cloud-lead-ghostpay-6a`; expiry is not release authority. #760's issue and combined review timeline still contain only the consolidation worker's coordination request `7249603087`. **No owner reply or explicit lease release was observed.**

## Limits and continuity

The global semantic/behavioral unresolved count remains **unknown (`null`)**. This complete delta preserves prior branch dispositions; it does not reclassify historical residuals from code-size or ancestry counts. All ten owner exclusions remain binding.

The #380 evidence append planned after this snapshot will naturally advance that ledger ref again; record its new commit as publication metadata rather than rewriting the captured ref set. Earlier census, hygiene reports and evidence packages were left unchanged. This worker made no remote mutation, lease change, merge or runtime-test claim and did not poll indefinitely.
