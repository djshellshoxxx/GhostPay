# Privacy/core donor consolidation — 2026-12-01

## Source and ownership

Base main: `0934ea094cb1db90293b74d2d1e9d9324e09a883` (fresh GitHub read unchanged during this work). Task branch: `integration/privacy-core-donors-20261201`. Dedicated worktree: `C:/Users/new/Desktop/newghostpay/wt-privacy-core-donors-20261201`. Root recovery checkout and all donor refs were preserved. Concurrent chats were directly messaged with path exclusions; recovery cross-engine and invoice exchange remained separate. No shared integration target or lease was modified.

## Recovered and repaired

| Source | Disposition | Evidence |
| --- | --- | --- |
| #777 `0e31e4a0489fa8ebf02ce0bc4751b3bcfce0fb3d` | Recover unique reconnect clock evidence reset plus exact donor regression | Main and #818 both had baseline runtime blob `18a29c06d6a33d4023759a5236bb07cfe85ffee2`; the regression was absent in both. Before runtime recovery, actual Vitest had3 failing/1 passing cases. Full package after recovery had138/138 passes. |
| New independent reducer finding | Repair a failed retry renewing stale success into healthy state | Both new RPC/relayer regressions failed before the fix. Below the failure threshold, retain effective stale reachability; retain failure timestamp/count, existing threshold and successful recovery. |
| #761 `be1eb6cf0e2b097f6430c83bfcc3dc3ce5045764` | Recover unique test-only quick-hide suite for qualification | New test blob `7425cbe3842903fba5ffb57f446c6d77f1165337`,14 cases. All three production dependencies are byte-identical to main. No new-file overlap in complete #766/#815/#818 inventories; no web runtime edits. The complete four-file local privacy test selection passed43/43 cases, including all14 recovered cases. |
| #726 `e721985ad9258f2e9c6ce7d0cdcc5cf87146db71` | Already represented; do not duplicate runtime/test | Main matches production blob `b0d63dfb4846d61f4c199bc9374932677abbe0e7` and regression `a6fedfa548606b97f4eff9ad190e409208bbc4aa`. Residual donor documentation is preserved. |

The standalone ux-core package has no current app consumer. Its repairs are future library correctness, not new Pages functionality or acceptance. The quick-hide recovery changes tests only and does not integrate #766 tooltip source. All ten stopped products remain dormant; no experimental capability, network probe, hosted service, supported chain, contract, dependency, workflow or deployment was introduced.

## Completed verification

- `node ../../node_modules/vitest/vitest.mjs run --coverage --maxWorkers=1` from `packages/ux-core`: **140/140 passed**,11 files; original thresholds unchanged. Coverage100% statements/functions/lines,97.99% branches.
- `npm run typecheck -w @ghostpay/ux-core`, `npm run lint -w @ghostpay/ux-core`, `npm run build -w @ghostpay/ux-core`: all exited0.
- Independent reviewer: focused32/32 tests over four netstate files passed, plus72 independently derived synthetic sequences covering RPC/relayer, thresholds1/2/3, fresh/stale boundaries, reachable/degraded/unknown/unreachable states, immutability and fresh-success recovery. No blockers; this is AI-assisted review, not a formal GitHub approval.
- `bash scripts/scan-secrets.sh`: exit0, no committed env files/key material found. Final staged whitespace check and the post-staging committed-secret scan both exited0.
- Six preserved JSON evidence files parsed successfully; metadata snapshot contains196 distinct open PR identities (pages100/96/0). This is a complete PR metadata snapshot, not a complete live branch census or all-PR file-overlap clearance.
- Runtime/test source was tested with Node26.13.1, npm12.0.2, Vitest5.0.5, repository-pinned TypeScript5.9.3. Existing same-main dependencies were reused via a worktree-local node_modules junction; package/lock/dependency versions were unchanged.

### Application test donor

Targeted quick-hide and adjacent suites (`PrivacyControls.donor300`, `SensitiveContent`, `privacyMode`, `AppShell.masking`) passed **43/43**, four files, zero skips/retries, using the unchanged owning `vite.config.ts` with coverage disabled for this focused selection. The complete ux-core coverage run above retained all package coverage gates. New-file type-aware ESLint and the full `npm run typecheck -w @ghostpay/web` both exited0. The compiler was slow; an identical direct-compiler diagnostic retry was started, and stopped once the original full check completed successfully. Full repository/browser/Pages/real-wallet acceptance and fresh hosted candidate CI have not been run in this task.

Two command-selection mistakes were corrected before counting results: an initial ux-core invocation supplied a duplicated relative config path; an initial web invocation selected the nocov-only configuration, so it found no matching files. Neither invocation is counted as a behavioral result. The subsequent reducer commands and application command use the owning package configuration. No assertion, timeout, retry or coverage threshold was weakened.

## Future privacy source review and blocked repair

The separate [pipeline source review](../consolidation/privacy-core-20261201/privacy-pipeline-source-review.md) records four reproduced candidates in the testnet proof of concept: missing direct-reconciliation consent outside resume, mutable approved plan across awaits, equivalent decimal spelling bypass, and unsupported privacy choices downgraded on import. These are unintegrated package-level findings, not proof of a deployed vulnerability or a real-driver exploit. They remain open; do not activate the package or promise those protections.

The native managed Deep Scan did not launch because the parent did not provide a managed filesystem permission profile. No native scan ID, report, pass, exhaustive audit or no-findings result exists. Defaults and the exact diagnostic are preserved in the source-review report; no permission rule was weakened. A later CP-5 implementation worker was blocked by cybersecurity safety review before source edits. Its separate branch `fix/privacy-pipeline-reconcile-consent-20261201` remains a clean0934ea0 checkpoint; no pipeline repair is included here and the blocked action was not retried through a different worker.

## Integration and publication

Generation79 integration lease was freshly read as held by `claude-cloud-lead-ghostpay-6a` at `489f8d50b8382433381b981d00ad9b170197d7e2`; expiry is not release. Native app worktree creation/registration could not verify this registered Windows checkout, so an isolated Git worktree was used and preserved.

GitHub connector writes failed with HTTP403 Resource not accessible by integration for both #777 coordination comment and branch creation. No new remote branch/PR or comment is claimed. Verified runtime/test checkpoint: `1e864680942e8dc64239a3d3bbd2b6df5eca44cb`, netstate runtime blob `2f96c8ba095617421fc7b2d6ae5b482073c87d2d`. The later commit changes only this handoff. A bounded25-second noninteractive Git push was terminated without output; the follow-up GitHub candidate-branch read returned404, while main remained0934ea0. The direct GitHub CLI version check also timed out. Publication is blocked; no new remote candidate or PR was created/verified. The local branch and a separately verified recovery bundle preserve the work. No donor PR was closed, branch deleted, source ref overwritten, main merge or deployment performed.

## Research and next owner

The [HTML Standard browser-state definition](https://html.spec.whatwg.org/multipage/system-state.html#browser-state) says an online indication only means the browser might be online. Inference for this reducer: reconnect invalidates old endpoint evidence; it does not prove endpoint health. The new repair also prevents a failed probe from refreshing old success. This research supports the design boundary, while executable tests supply implementation evidence.

Next independent step: publish this locally verified candidate with authorized GitHub write credentials, run required checks on its exact head, refresh all donor/overlap/main heads and reconcile the held integration owner before any main integration. Keep pipeline findings separate and obtain a supported managed audit environment; do not call the failed native launch a completed audit.

## Coordinated qualification toolkit follow-up

The invoice-exchange/toolkit worker supplied content commit `91de072c04e48d6a2dd750b1581f4ace2fd472a4` on `test/feature-qualification-tools-20261201`. Its guide (`docs/testing/feature-qualification/README.md`) and relevant `privacy-composition` registry entry (`tools/feature-qualification/registry.mjs`) were reviewed at that exact commit. The toolkit remains separately owned; no toolkit code or runtime changes were imported into this branch.

The `privacy-composition` entry points to the strict start-path CP-5 oracle in `tools/feature-qualification/campaigns/network/network.qualification.test.ts:101`. Source inspection confirms CP-5 is configured as declined, injected `pay.submit` reconciliation counts any read before CP-5, and the test requires that count to be zero. The toolkit worker reports that assertion remains red. This supports existing PP-1 through an independent synthetic path; it does not establish live network disclosure, complete the native audit, or resolve any pipeline finding. The pipeline remains dormant and PP-1 remains open.

This coordinator did not execute the new toolkit. Its author's 13/13 tool meta-tests on Node 22/26 and type/lint results remain attributed evidence; the reported all-feature stress run was still pending at handoff and is not counted as passing. Future authorized qualification should select `privacy-composition`, record seed/profile and source/tool hashes, retain the failing oracle, and run its owning package and remaining acceptance gates. A green synthetic campaign never establishes feature completion or release readiness. The original publication, integration-lease and managed-audit blockers remain unchanged by this documentation update.

Oracle limitation for the toolkit owner: the current counter checks whether CP-5 has appeared in `confirmer.seen`, rather than whether direct reconciliation remains zero after a declined prompt. A future implementation that displays CP-5 but ignores refusal could satisfy this particular assertion. A separate total-direct-read counter asserted zero under refusal would cover that case. This is static test-review feedback; no new runtime reproduction or toolkit edit was performed here.