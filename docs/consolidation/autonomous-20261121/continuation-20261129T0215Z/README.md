# Consolidation continuation — November 28, 2026 Pacific

## Outcome and source

Reviewed main: `0934ea094cb1db90293b74d2d1e9d9324e09a883`, tree `1ffed94d3568537da2d0d370136b53f3bb116b9d`. This checkpoint resolves #616's bounded source-representation review, runs 54 original release-guard tests, and prepares a separately reviewable scanner patch. **No main merge or release completion is claimed.**

The current-main AGENTS, STOP_WORK_20261125, WORKFLOW, HANDOFF and ACTIVE_WORK files were read before assignment. All ten exclusions remain binding. Existing non-EVM source was classified only. [#659](https://github.com/djshellshoxxx/GhostPay/pull/659) is already merged as `67a241c7589fd97b085c83efd4bfca4147a4114d`.

The existing [#380](https://github.com/djshellshoxxx/GhostPay/pull/380) ledger started at `0f7c06b636c8c04c0b0ff9ce8dcbcb5d540812ab`. Before evidence implementation, additive ownership was published at `9bd649af752380714423125b3732898f734d7bf2` by expected-head, non-force update. Only ACTIVE_WORK and this continuation's OWNERSHIP changed in that claim.

## #616: zero source gaps in the 19-path delta

Exact donor `7c4987650faf32322d7ded48ad669130aba7e63b` was compared with #615 parent `70970c3b739dcba51c0fb6cd0b1b75f73f6aae95`, then every incremental non-document path was checked against current main.

| Evidence | Result |
| --- | ---: |
| Full compare | 61 paths; 47/47 commits; uncapped |
| Non-document paths | 19 |
| Entire files byte-identical to main | 18 |
| Local-identifier-only difference | 1 |
| Test files exactly retained | 10/10 |
| Retrieved bodies verified as Git blobs | 38/38 |
| Unrepresented source changes in this delta | **0** |

The sole difference is `nativeType` versus `nativeTypeDescriptor` in ux-presets/seal.ts. Getter invocation and validation are unchanged. Exact amount parsing remains shared core despite F04/F13 exclusions.

Disposition: **already included by exact content or documented identifier equivalence**. #616 remains closed and unmerged by ancestry. Preserve its refs; do not duplicate this recovery. This bounded finding does not resolve every inherited #615 contribution or the global mission.

See [FOLLOWUP_616_REVIEW.md](FOLLOWUP_616_REVIEW.md) and [followup-616-dispositions.json](followup-616-dispositions.json).

## 54 original release-guard tests passed

At the pinned main, the unchanged command was:

```sh
node --test apps/web/scripts/localBuildProfile.test.mjs scripts/tests/release-exclusions.test.mjs
```

Node v24.22.3: **35 profile tests + 19 exclusion tests = 54 passed**, zero failures/skips/cancellations. Six original source/fixture files were blob-verified before and after. Execution finished at 2026-11-29T02:23:22.667223Z under a 30-second bound.

These test stopped-product classification, retained core exemptions, module rejection and report/site-verifier failure behavior. No dependency substitution, network or full build occurred. **They do not prove exclusion from newly emitted release artifacts.**

See [RELEASE_GUARD_TESTS.md](RELEASE_GUARD_TESTS.md) and the original sources, manifest and Node test output in the evidence archive.

## Scanner: prepared patch; ownership still held

Current main and #784 head `3f3e69cb0d21033e149d4a0f56852ca874929408` share runtime blob `3d22991c284bc58ef0abe27671785ef768546259`. The identical donor in #270/#275/#365/#367/#372 has blob `3ad466bae0d7d19187260e0696c0d29fb6a71293`.

The [owner-held patch](scanner-flow/owner-held-extraction.patch) isolates the original delta from mixed commit `2557186cd7547990cc32978639e18162d4a69235`: **5 additions/1 deletion** in scannerCore.ts and **58 added test-source lines preserving three original cases** in scannerCore.test.ts. Read-only `git apply --check` passed on inspected main and #784 snapshots. **The patch was not applied.** SHA-256: `4035d91329eab989beb33927e03b29bd397e480da6cc5a9edea744bf0be7b660`.

Root and an independent reviewer ran the same eight supplemental control-flow cases:

| Source | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| Exact main | 6 | 2 expected call-count assertions | 0 |
| Exact donor | 8 | 0 | 0 |

Main made 258 checker calls instead of 1, and 128 instead of 0 before cancellation. Both preserved matching results, accounting and progress. Six controls cover omitted schemes, memo separation/clearing, malformed metadata, simulated wiping and protocol transitions. Reruns corroborate the same eight cases; do not sum them as distinct tests.

**This harness explicitly substitutes a crypto test double.** It does not qualify real cryptography, secret-container disposal, original Vitest tests, performance, browsers or release artifacts. Unsupported schemes already fail before ECDH; the donor avoids repeated spending-point validation. The current million-log corpus is unchanged and unrun.

Portable invocation from this directory:

```sh
node scanner-flow/run.mjs
```

The comparator succeeds only when main retains its two expected failures and donor passes; raw child failures remain visible. It uses Node built-ins and exact source-text inputs without network or installation. Node type stripping does not typecheck; see [official documentation](https://nodejs.org/docs/latest-v24.x/api/typescript.html#type-stripping).

#270 claims the two files and #784 claims the scan engine. Their existing [#270](https://github.com/djshellshoxxx/GhostPay/pull/270#issuecomment-7244995536) / [#784](https://github.com/djshellshoxxx/GhostPay/pull/784#issuecomment-7244995217) coordination requests have no affirmative response. No source branch or ownership was changed.

See [SCANNER_SOURCE_REVIEW.md](SCANNER_SOURCE_REVIEW.md), [SCANNER_HARNESS_REVIEW.md](SCANNER_HARNESS_REVIEW.md), [comparison.json](scanner-flow/comparison.json), and [patch-check.json](scanner-flow/patch-check.json).

## Inventory and preservation

Complete pagination: **886 branches / 847 heads / 174 open PRs**. All 174 PR source heads match branch tips; 154 are drafts, 95 target main and 79 target other branches.

Relative to the older immutable 872-ref map at the same main, **857 name/SHA identities are unchanged; 14 names were added; 15 tips changed**. Added/changed refs have fresh main comparisons. These are not changes since the immediately preceding count-only checkpoint. The capped lock comparison was replaced by inspection of its complete one-file tree.

**34/34 frozen archive refs match; all 34 original source names remain.** Known #636 source is now `b05addc2fa9e353b34e959f0e1b345d4baaeeaff`; its frozen `57505cb294cf1780036ff004d60e3fcb7b75917a` remains an ancestor. No dashboard promotion is authorized.

The final complete map readback at 02:17:42 UTC found only this task's #380 claim advance; all other 885 tips, main and lock were unchanged. Later publication is recorded separately.

**Global unresolved behavioral count remains unknown (null).** The predecessor [CENSUS_RECOVERY.md](../continuation-20261128T1150Z/CENSUS_RECOVERY.md) records missing final 876-ref semantic/proof bytes. Digests and old totals cannot replace them. Preserve prior records; do not claim exhaustive current semantic classification or disable the mission.

See [INVENTORY.md](INVENTORY.md), [DELTA_REFRESH.md](DELTA_REFRESH.md) and the full maps in the evidence archive.

## #665/#787: preserved source is not main integration

Building on the earlier [#787 review](https://github.com/djshellshoxxx/GhostPay/pull/787#issuecomment-7246845231), direct tree proof confirms current main has no verification directory. All 37 #787 verifier paths occur in #665: 36 blobs match; HANDOFF.md differs; #665 adds four newer reports. #787 supplies no unique verifier implementation. Its personal claim release does not transfer W5 ownership; neither PR is merged.

The original #665 self-test was blocked **before execution**: all 11 local closure files were blob-verified, but viem and @noble/hashes/sha3.js are unavailable. Its 54 declarations are not a new executed count. No filtering/emulation was used. Benign loopback fixtures are not an owner-approval issue. See [VERIFIER_SELFTEST_BLOCKER.md](VERIFIER_SELFTEST_BLOCKER.md).

## Integration gates and next work

Lock `automation/ghostpay-integration-lock` remains `489f8d50b8382433381b981d00ad9b170197d7e2`, **held generation 79** by claude-cloud-lead-ghostpay-6a. Expiry is not release; no lease mutation occurred.

[#790](https://github.com/djshellshoxxx/GhostPay/pull/790) remains an owned draft with **37/37 successful checks** at `c3602a9c4e05cdec54908bf7d472d7a1a25c8b26`. Physical-device, camera, OS-picker, external-wallet and live-Tor acceptance remain separate.

Main's inventory is **57 checks: 54 success, 2 failure, 1 skipped**. Main CI/hosting/dynamic CodeQL push workflows succeeded; existing nightly Mythril and scheduled API-funded development failures remain visible. Protection metadata advertises no required contexts; the dedicated endpoint is 403. No auto-merge was enabled.

1. Carry #616's bounded already-included dispositions forward.
2. Resolve scanner ownership, then qualify the original two-file delta with locked dependencies, original real-crypto tests, current corpus, type/lint/build, browser and hosted gates. Reinspect main/#784 before applying.
3. Preserve #665/#787 provenance and newer W5 evidence; execute the original suite when dependencies are available.
4. Continue later-ref review and restore exhaustive semantic proof before a global completion claim.
5. Integrate only with fresh review, exact-head gates and legitimate lease ownership. #614 remains held; old ordering cannot promote excluded POS work.

No production source, original donor or frozen archive changed. No deployment, release, real-funds operation, feature activation, force push, deletion, new automation or task disablement occurred. Repository mutations are additive evidence on existing #380 and documented coordination comments.

## Durable evidence

The [source and inventory archive](source-and-inventory-evidence.tar.gz) preserves 191 original evidence files, including complete branch/PR maps, donor comparisons and source bodies, ownership reads, original release-guard sources/output, scanner reviewer reruns, and the verifier dependency-resolution result. The archive's decoded members were verified byte-for-byte against [evidence-archive-index.json](evidence-archive-index.json). Its SHA-256 is `597a9dbd580fb0b75c378ddb17d23d767523e218b08180757a22fdf5bc1fe96f`.

[EVIDENCE_MANIFEST.json](EVIDENCE_MANIFEST.json) records the published files' sizes, SHA-256 and Git blob identities. [checkpoint.json](checkpoint.json) contains the bounded dispositions and remaining gates. [remote-status.json](remote-status.json) preserves current-head check/PR metadata. The final independent checkpoint review is in [FINAL_CHECKPOINT_REVIEW.md](FINAL_CHECKPOINT_REVIEW.md). Relative raw-evidence paths mentioned in copied reviewer reports retain their original layout inside the archive.

