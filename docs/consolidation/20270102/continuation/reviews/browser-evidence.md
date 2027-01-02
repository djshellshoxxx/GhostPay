# Independent review of extra Chromium cases

**All 16 rows match the four saved entry bundles.** Each profile covers each combination exactly once. The checks support the navigation, retry and checkout notice claims within the limits below.

GP-0102B-REV-B3 reviewed the harnesses, result files, local Git pins and saved static output from `review/0102b-review-b`. The common base is [713a47beb603a12bf8d5db144301fd0796528328](https://github.com/djshellshoxxx/GhostPay/commit/713a47beb603a12bf8d5db144301fd0796528328). At review time the Home worktree was at [0608556fe937cbe92e83683fb984da2e9ac70942](https://github.com/djshellshoxxx/GhostPay/commit/0608556fe937cbe92e83683fb984da2e9ac70942), tree `9ea50d178aa243df1b94f724eb9cc88be9456bdb`. The payment worktree was at [5330faf8ecdf263c479c605c5e27d9a8da61ad24](https://github.com/djshellshoxxx/GhostPay/commit/5330faf8ecdf263c479c605c5e27d9a8da61ad24), tree `1c8184920265acd7591a51cdb712e60057c19177`. Both descend from the base. This was a read-only evidence check. I did not run the application or the recovery matrix.

## What the cases establish

- **Home** · `webcheck.cjs` lines 22–66 cover eight cases. Lean and full each ran at 1380 × 880 desktop and 375 × 812 with touch emulation, with a successful initial response or an initial HTTP 503. Playwright routed the local build under a project subpath. A failed read displayed the unavailable message and retried on the next visit. All rows required the expected entry digest to be visible on return from three further Settings visits. Before reload the script loaded once, with one hash read on success or two on retry. After reload the totals were two script loads and two or three hash reads. The harness checked GET, absent Referer, zero off-prefix routed requests and zero uncaught page errors. It does not assert the captured fetch mode. Request routing replaces browser HTTP cache behavior. Cache mode and same-origin policy are covered separately by [component assertions](https://github.com/djshellshoxxx/GhostPay/blob/0608556fe937cbe92e83683fb984da2e9ac70942/apps/web/src/views/Home.release.test.tsx#L28-L52).
- **Checkout** · `paycheck.cjs` lines 21–87 cover eight cases. Lean and full each ran at 1280 × 800 desktop and 390 × 844 with touch emulation. The [test helper](https://github.com/djshellshoxxx/GhostPay/blob/5330faf8ecdf263c479c605c5e27d9a8da61ad24/apps/web/e2e/helpers.ts#L37-L64) generated a synthetic Base Sepolia invoice and opened a fresh page. One case starts with unreadable scan privacy settings. The other writes unreadable settings immediately before a scripted click on the existing consent button. Both require one visible warning, neither consent action and disabled Continue. After a second page writes the valid setting, the warning disappears, consent becomes available and Continue remains disabled. The harness checks zero RPC requests and zero unexpected requests through this pre-click checkpoint. It then enables its mock, clicks the consent control and waits for at least one request. All observed methods at that checkpoint were `eth_chainId`. The injected response is HTTP 503. No uncaught page errors or unexpected requests were reported. The notice counts are recorded constants backed by explicit assertions.
- **Limits** · Checkout enables the mock immediately before calling Playwright's click, so the row does not timestamp request dispatch relative to the browser event itself. It does not check successful RPC completion, an exact request total after consent, wallet submission, journal recovery or fund movement. For event-level ordering, record a trusted click on the actual button and the first RPC dispatch in the same page clock. Both harnesses use headless Chromium. Mobile cases use touch and viewport emulation. These totals exclude other suites and supply no physical-device, Tor Browser or live-network evidence.

## Artifact integrity and attribution

Every HTML entry script resolved to a local file with a matching SHA-256 in all four corresponding rows. Both lean reports referenced seven present chunks including the worker. All four standard-error files were empty. The final column is a review-time SHA-256 over sorted relative POSIX paths, one line per file containing its lowercase SHA-256, two spaces, the path and a line feed.

| Build | Cases | Files | Entry SHA-256 | File-list SHA-256 |
|---|---:|---:|---|---|
| Home · lean | 4 | 20 | `12f946291cc77ca28ff0fe7d5e84851932ad448dcdc1bad41aec8bee0878e0df` | `b4a50bd5720d5789475d4c399681c0c169879142f1b148559365a6be1b0700b2` |
| Home · full | 4 | 22 | `467fa196b6c22dd1b1aef05f2ad05a349cf21020230248752fd1da6b71dba120` | `2a464f6652d579412dbe2137ff521d7defc7e7ea615cc142ad4ec8990ad30bc6` |
| Pay · lean | 4 | 20 | `69d2a41ddd0911a18f6ac2027c191634d3331acf8929121d8ce72ebc508553bd` | `a0c81ccfb9aeda823663e983f8581e839e03e26d3262d296bf9d649bbf24b227` |
| Pay · full | 4 | 22 | `ddfb2862ee71bf657f68aa43613ff989701d733e609c3c7292891210fd903828` | `6937ad0950d0a3e7cdba962534930268056f243e6adf084d1f8e802a8343e660` |

Both `build-info.json` and HTML metadata report `unknown` for the source commit on every build, consistent with [the local build configuration](https://github.com/djshellshoxxx/GhostPay/blob/713a47beb603a12bf8d5db144301fd0796528328/apps/web/vite.config.ts#L35-L40). The payment harness checks its worktree head before and after execution and writes the SHA in each row. Home records only the profile, entry path and digest. The hashes associate each result with local output, while the source attribution relies on the build records and worktrees. For independently verifiable future runs, set `GP_COMMIT` to the clean source head at build time and verify it against the saved metadata before loading the site.

| Evidence at review | SHA-256 |
|---|---|
| `webcheck.cjs` | `79d546a4b35691f0edce10b9e194f7d24ef14729a115c85653ef4f5839c8bd78` |
| `paycheck.cjs` | `6b3817ae701b025b4812ba9d2160e59f75b60bd1863d6ec21ef774f755a0e8fb` |
| `home-check-lean.jsonl` | `da6a678802754caf2d1d851e490c3e16001506c71f46718107e244fe9d0562ab` |
| `home-check-full.jsonl` | `379f17a23a0bf9fa231f565b8447278626bb72844c9af77e150f4732e7c417e2` |
| `pay-check-lean.jsonl` | `3be89768a40625c7f2f4929c69f54078a46062bdadff09e0ba305b0f5e818373` |
| `pay-check-full.jsonl` | `4af0bebc4a35c3c8c9b804fd8a388f2a60a5625c233add20ea87662be522cddb` |
