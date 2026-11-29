# GhostPay exact-head qualification refresh — 2026-11-29 UTC

## Actionable result

**The previously outstanding #753 new-head build/browser evidence gap is covered by the current hosted artifacts.** Six current-head ERC-20 jobs succeeded, and independent read-only inspection of their downloaded ZIPs verified the complete six-lane matrix and all 48 required case executions: eight cases per lane, each passed once, no retry, no skip, no global or compiler error. This is inspection of actual hosted evidence, not a new local browser run.

No new demonstrated #753 failure needs repair. Preserve the existing owner's branch and finish ordinary independent approval, draft/promotion, exact-head/current-main and lease coordination. This report does not authorize a competing merge or deployment. #764 remains evidence-only and must not be merged as a product candidate.

The separate specification/scope review of #761 local composition `64ff0ff375a3ce1ca927cfcf28a6bee7038d4873`, tree `e8e52390e112ce80d098765229658e95ad40f566`, found no blocking issue. See `SPEC_REVIEW_761.md`; root execution results and the other review axis remain separate.

## Source and retrieval boundaries

Current-main instructions and the expanded stop directive were read at `0934ea094cb1db90293b74d2d1e9d9324e09a883`. All ten exclusions remain binding; shared-core payment, privacy and recovery protections are preserved. This worker performed no production edits, product tests, GitHub mutations, lease acquisition, deployment or attacks. Only public source, hosted workflow records, owned repair discussions, and sanitized artifacts were inspected.

Generic REST reads began at 2026-11-29 02:25 UTC. Final direct PR/ref reads after artifact validation reconfirmed:

| Ref | Exact head | Observed state |
| --- | --- | --- |
| main | `0934ea094cb1db90293b74d2d1e9d9324e09a883` | unchanged |
| #753 | `6bb0d3de76d863470d66040f184b7f961072f0df` | open, draft, unmerged; base pin equals current main |
| #761 | `c5a4e07ce7129a525f857d7c5a4e35c44b92422e` | open, ready, unmerged; PR metadata's base pin remains `70458ebe3ae4a5502d7c39ae25d37342dbde971b` |

All Actions and check-run collections fit one `per_page=100` page and returned their declared totals. Check-run queries included all runs rather than only the PR wrapper. No pending or failed run was inferred successful. Formal review collections for #753 and #761 were empty; source-review comments and this independent agent review are not misrepresented as formal GitHub approvals.

## #753: new immutable artifact verification

The Git API identifies head `6bb0d3de...` with tree `5385de1faa4fe246615170d2070227be00832dee`. Hosted checkout `7ad43a97fb7ea928071c9c7c20608bd61229acb7` has that identical tree and exactly two parents: current main `0934ea...`, then #753 `6bb0d3de...`. All six report ZIP metadata records and report bodies identify this source. The old `1af4e953...` qualification is not used as evidence for the current head.

ERC-20 workflow [46138154461](https://github.com/djshellshoxxx/GhostPay/actions/runs/46138154461), attempt 1:

| Lane | Job ID | Immutable artifact ID | Cases passed once |
| --- | --- | --- | ---: |
| plain / Chromium | 140957980605 | 15262023951 | 8 |
| permit / Chromium | 140957980443 | 15262421454 | 8 |
| plain / Firefox | 140957980607 | 15264405156 | 8 |
| permit / Firefox | 140957980650 | 15262872722 | 8 |
| plain / WebKit | 140957980729 | 15264497217 | 8 |
| permit / WebKit | 140957980670 | 15262993339 | 8 |

The independent evidence reader checks downloaded byte size and SHA-256 against GitHub metadata, exact `qualification.json` ZIP membership, source and checkout identity, the expected case-title hashes from the pinned membership module, unique case membership, single passing result with retry zero, error-free runner state, fixed synthetic amounts, authorization method order, distinct nonzero transaction hashes, original-payment recovery assertion, exact lockfile digest/version, and each 17-file inventory's reconstructed checksum-list digest. Exact results and per-artifact hashes are in `ARTIFACT_VERIFICATION.json`; `verify_saved_artifacts.py` makes the read-only check reproducible.

The required cases are the original-payment/recovery journey plus payment-disclosure cancellation, pending-payment reload/cross-tab protection, lost wallet response, account change, network change, RPC outage/recovery, and rejected initial authorization. These are eight cases run in six lanes, not 48 distinct behavioral obligations.

The reports identify managed Chromium `156.0.8078.4`, Firefox `157.0`, WebKit `27.2`, and pinned Playwright `1.64.1`. Each describes a lean, non-release fixture build on disposable local Anvil chain ID 84532 with test token stand-ins and a test-signed manifest. They do not qualify public tokens, physical devices, browser wallet extensions, deployment, release, or anonymity.

### Actual rebuilt Pages bytes and changed HTML

Separately downloaded artifact **15264310826** from Pages run [46138154528](https://github.com/djshellshoxxx/GhostPay/actions/runs/46138154528) is 842,039 bytes and has SHA-256 `2b4e478804dad8106465e6fe4de0b3365845dd8c5cdd2b0229fca9420485519d`. All 17 actual retained site files match `evidence/SHA256SUMS`; checkout identity, lockfile hash, build-info and evidence record agree.

The actual emitted `index.html` has SHA-256 `964466c149ff66d4b7d27330a567861aa7cd09a97e2153e219313bf34e10a56e`. Its body fallback contains both newly incorporated source changes: the skip-to-content link and `tabindex="-1"` on the target main element. `HTML_SOURCE_BINDING.json` records this static inspection.

This ordinary Pages build records `release: true` as its build mode, but no deployment manifest, no payment-enabled chains, and demonstration status. Deployment and post-deployment jobs were skipped. The flag is not a release or deployment qualification. The evidence reader's initial assumption that this ordinary build shared the ERC-20 fixture's `release:false` mode was corrected to the actual workflow mode; that initial local interpretation result remains separately recorded. No product assertion or hosted gate changed.

The six sanitized ERC-20 artifacts retain inventories rather than complete served-site ZIPs. Fourteen file hashes per lane match the ordinary Pages artifact. Their fixture-specific main JavaScript, `build-info.json` and `index.html` differ. These are separate builds; the report does not claim that the ordinary artifact's bytes were the exact six fixture sites. The workflow's pinned collector verifies each fixture site's bytes before emitting its source-bound inventory.

## Exact hosted gate snapshot

| Head | Workflows | Check runs | Interpretation |
| --- | --- | --- | --- |
| #753 `6bb0d3de...` | 6 successful | 43 success, 3 skipped | Mobile, Pages, ERC-20, Beta, CI and dynamic CodeQL are green. The three skips are publishing-only release/deploy/post-deploy jobs. |
| #761 `c5a4e07c...` | 5 successful | 37 success, 3 skipped | Hosting, Pages, Beta, CI and dynamic CodeQL are green on the published source. This is not hosted qualification of newly prepared composition `64ff0ff3...`. |
| main `0934ea...` | 6 successful, 2 failed | 54 success, 2 failure, 1 skipped | Standard CI, Pages, Hosting and Integration plus dynamic CodeQL are green; the two failures below remain explicit. |

Main's scheduled API-funded development run [46169025641](https://github.com/djshellshoxxx/GhostPay/actions/runs/46169025641) failed in **develop job 141053007554**, step `Run API-funded Codex`, with the actual log message `Quota exceeded. Check your plan and billing details.` This is a demonstrated automation quota failure, not evidence of a product regression. Its publishing job was skipped.

Main Nightly run [46141798914](https://github.com/djshellshoxxx/GhostPay/actions/runs/46141798914) failed **contract-analysis / mythril job 140969139385**, step `Execute the unchanged full analyzer runner`. The retained job log shows exit 1; it does not expose enough analyzer output to independently close or reclassify the underlying findings. Preserve this contract/security release blocker and its unchanged gate. Other Nightly jobs (Slither, dependency audit, reproducibility, fuzz and Echidna) succeeded. Green test-only candidate workflows do not resolve this finding or qualify the whole release.

## Other owners: no duplicate repair work

- **#784**, head `3f3e69cb0d21033e149d4a0f56852ca874929408`, has CI run **46139460853** failures in web unit **140981869005**, full E2E **140981868835**, lint **140981868822**, lean E2E **140981868813**, and the dependent summary/type gate **141006179088**. Owner comment **7245405784** provides concrete fixture/finality/lint triage. The repair belongs to its existing child, #792.
- **#792**, head `4c8b0b27d5c0b351bce83b4c664aaead3a6064e1`, is a draft child targeting #784's actual integration branch. Its five returned current-head workflows are successful and its 39 check runs are 36 success/3 publishing skips. No dynamic CodeQL result was returned at that child head. Preserve the child/parent sequence; it does not make the unchanged #784 head green.
- **#790**, head `c3602a9c4e05cdec54908bf7d472d7a1a25c8b26`, has three successful workflows and 37 successful checks, including CodeQL. Its same-head owner comment **7248308189** nevertheless records an unresolved bundled-snapshot consistency issue: a local rebuild between separate captures can invalidate which digest represents the served captured bytes. The reported scratch correction has not been published or independently reviewed. Keep this owner's evidence-consistency finding open; no reproduction or repair was attempted here.

## Remaining integration actions

Use the existing #753 owner and coordinator to accept the newly verified evidence; avoid rebuilding or repairing a now-green lane without a concrete remaining risk. Preserve draft status until its normal approval/promotion requirements are met. Recheck every changed head, applicable current-main composition, ownership and the cooperative lease immediately before integration. Do not acquire a held lease by expiry. Keep #764 evidence-only, #790's same-head finding, the #784/#792 parent sequence, and main's Mythril blocker visible.

Raw API responses, sanitized report ZIPs, ordinary Pages ZIP, exact source copies, verification output and source-review proof are under this evidence directory and also retained in the worker's session store where feasible. Temporary artifact download URLs are not included in the report or evidence manifest. The workspace relocation preserved these files; no browser/product reruns were invented to replace missing older logs.
