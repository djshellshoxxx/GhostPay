# Incremental branch comparison refresh — 2026-11-29

## Outcome and limits

The immutable recovered **872-ref** map pins the same main as this run: `0934ea094cb1db90293b74d2d1e9d9324e09a883`. **857 branch names and exact heads remain identical** and are preserved as historical identity records in `unchanged-identity-carry-forward.json`. The **14 added refs** already reviewed in this run and **15 changed tips** now have fresh current-main comparison metadata.

This does **not** establish a complete current all-branch semantic comparison. The baseline's source-pinned `CENSUS_RECOVERY.md` explicitly records that the final per-ref semantic ledger, graph and source-comparison bytes were lost. Its retained aggregate claims and SHA-256 digest cannot substitute for those missing bytes. The earlier map is usable for exact branch identity comparison; it is not available proof of every unchanged branch's behavioral disposition. Global semantic unresolved count remains unknown.

No genuinely unowned shared-core candidate was established among these changed tips. Every product or verification path has an existing candidate or a retained owner; the two non-PR refs are the held coordination lock and the authoritative ledger. Unresolved owner identity was kept unresolved and was not treated as permission to take over.

## Fifteen changed-tip comparisons

All comparisons use exact current main. Ahead/behind counts describe ancestry and are not counts of useful features. Commit lists deliberately request one entry and are not complete histories.

| PR / ref | Current head prefix | Ahead / behind main | Reported paths | Disposition |
|---|---|---:|---:|---|
| Lock | `489f8d50b838` | 216 / 1855 | 300 (capped) | coordination-only |
| #720 | `ef515b6e5281` | 14 / 0 | 56 | existing-owned-core-candidate |
| #770 | `0a158a511cdd` | 3 / 0 | 23 | existing-owned-core-candidate |
| #769 | `3880670b0119` | 7 / 0 | 9 | existing-owned-core-candidate |
| #380 | `9bd649af7523` | 75 / 1693 | 116 | authoritative-documentation-ledger |
| #787 | `834c30c57371` | 74 / 0 | 39 | overlapping-verification-and-inconsistent-completion-record |
| #788 | `de2b147aeecf` | 8 / 0 | 3 | documentation-only-existing-pr |
| #636 | `b05addc2fa9e` | 25 / 0 | 49 | owner-stop-mixed-hold |
| #665 | `429dc6e4ae4a` | 45 / 0 | 42 | existing-owned-verification-candidate |
| #643 | `79389e879743` | 9 / 0 | 36 | existing-owned-standalone-package |
| #722 | `fa3134f5bb12` | 8 / 0 | 7 | existing-translation-and-doc-candidate |
| #760 | `14b635d602a6` | 2 / 0 | 1 | documentation-only-existing-pr |
| #786 | `d03885fe8bfb` | 1 / 0 | 3 | documentation-only-existing-pr |
| #753 | `6bb0d3de76d8` | 8 / 0 | 13 | existing-owned-qualification-candidate |
| #773 | `03c13775a488` | 5 / 0 | 17 | existing-owned-core-candidate |

The lock's main comparison reaches GitHub's 300-file cap. Its exact, untruncated tree contains only `integration-lock.json`, blob `027232f52fd8ccc0bb0d768f33eddbc64b79ff5e`. This control ref is not an application integration candidate, and its broad main-relative diff is not evidence that product files should be deleted. The alternate tree evidence is saved in `coordination-tree-proof.json`.

All other changed-ref file lists are below that cap. These path lists and exact blobs aid follow-up review; they do not independently establish behavioral equivalence, successful checks or merge readiness.

## Bounded provenance finding: #787 and #665

At #787 head `834c30c573713f569526714211711520cf68418a`, the first ownership paragraph says its remaining verifier content was merged to main and its personal ownership claim was released. The live PR is open and unmerged.

Direct Git-tree inspection establishes the present source state independently of compare semantics:

- Current main root tree `1ffed94d3568537da2d0d370136b53f3bb116b9d` has **26 root entries**, is explicitly **untruncated**, and has **no `verification` entry**. Therefore all `verification/independent-beta/**` paths remain absent from this exact main.
- #787's independent-beta subtree is `7ac755e1372b542d664da72f6636475abe173ae5`: **37 blobs**, untruncated.
- #665 head `429dc6e4ae4a539c4be5c2c50b97f3e00e2df867` has independent-beta subtree `b648069aa8a8aadd36b6d387bff0a20965007888`: **41 blobs**, untruncated.
- All **37** #787 verifier paths also occur in #665. **36** blobs are exact matches; only `HANDOFF.md` differs. #665 additionally carries four newer payer/seller smoke report files. #787 has no unique verifier implementation path in this comparison.

The completion sentence is therefore unsupported by the pinned current main. Preserve this as a provenance/coordination issue and reconcile the record before future integration. #787's released personal claim does not transfer W5's existing exclusive #665 verifier ownership to this worker. No verifier was executed or modified. Exact root/subtree entries and blob-by-blob comparison are saved in `verifier-direct-tree-proof.json` and `verifier-787-665-source-proof.json`.

## Final live map readback and ledger advance

A second complete nine-page branch readback finished at **2026-11-29 02:17:42 UTC**:

- **886 branches / 847 distinct heads**, with no new or missing branch names relative to this run's initial map.
- **885 branch tips were identical**. Only the authoritative ledger advanced from `0f7c06b636c8c04c0b0ff9ce8dcbcb5d540812ab` to `9bd649af752380714423125b3732898f734d7bf2`.
- That advance is one commit, zero behind its predecessor, changing only `docs/ai/ACTIVE_WORK.md` and new `docs/consolidation/autonomous-20261121/continuation-20261129T0215Z/OWNERSHIP.md`. It records this continuation's bounded evidence ownership. The changed-tip main comparison was refreshed to the newer ledger head.
- Main remains `0934ea094cb1db90293b74d2d1e9d9324e09a883`; lock remains `489f8d50b8382433381b981d00ad9b170197d7e2`, held generation 79. No lock operation occurred.

The initial 174-open-PR full map remains a dated observation, not a second full PR census. A targeted #380 refresh confirms its head is `9bd649af752380714423125b3732898f734d7bf2`. Its API base SHA is historical `eb59d93cffed7848c4aac37d0e9650b87239c6da`; all fresh comparisons here use explicit current main instead.

## Incremental evidence files

`delta-refresh.json` contains the machine-readable scope and findings. `changed-tip-comparisons.json` has all 15 current comparisons; `changed-tip-dispositions.json` and `changed-tip-ownership.json` preserve scoped decisions and source-pinned ownership excerpts. `branch-map-final.json`, `delta-final-readback.json`, and `ledger-advance.json` preserve the final map and publication race. The older unavailable-proof disclosures are copied unchanged into `baseline-source/` with their original Git blob IDs recorded in the delta summary.

No old global census was recreated. No remote ref, source file, PR state, lease, deployment or automation was changed by this inventory task, and no runtime test was performed.

