# Independent review of the saved Pages archive proof

**Result: PASS within the bounded evidence-review scope. No blocking finding.** Reviewer: `census_ownership`. The review checks the actual retained artifact bytes and source identities against the saved execution records; it does not rerun the controls or extend #762 ownership.

## Artifact identity and provenance

Both immutable ZIPs match their saved GitHub API sizes and SHA-256 digests. Both belong to workflow run `46140248213`, source commit `0934ea094cb1db90293b74d2d1e9d9324e09a883`.

| Artifact | Bytes | SHA-256 |
| --- | ---: | --- |
| Deployment `15264362977` | 818,091 | `22cd29dfe7634d9217fdc7a62730118238e363afc701342edb012751d8ed2ae7` |
| Separate evidence `15263814541` | 842,041 | `cdf2903b248fc2cf5318a8a2f3aa591175a5a23a3b2e9ca13a7acf8a0ec1f68d` |

The retained 2,846,720-byte tar equals the deployment ZIP's sole `artifact.tar` member byte for byte; its SHA-256 is `52f1869abb8e0660b46cbd0e1d6cc24bed2077606d4572815db8a68ffb79d0cd`. All 17 regular files match the extracted site, the separate evidence ZIP's site copies, and its independently retained `SHA256SUMS`. The sums are absent from the deployment site. The archive inventory contains no links or special entries.

## Verifier and controls

The saved verifier recomputes to Git blob `56a1753d5181a6c5f9738ab62fd5f32911b6b516`, exactly the pinned main source. All four saved source files match their Git blobs and SHA-256 pins. Source review confirms the full-commit validation and the recorded success/error exit behavior.

| Control | Full expected commit | Recorded result |
| --- | --- | --- |
| Positive | `0934ea094cb1db90293b74d2d1e9d9324e09a883` | Exit **0**; 17 files verified; empty stderr |
| Negative | `70458ebe3ae4a5502d7c39ae25d37342dbde971b` | Exit **1**; only `build-info.json: unexpected source commit`; empty stdout |

Both values are existing Git commits; the negative value is #762's merge commit and an ancestor of the source main. Commands differ only in their final expected-commit argument. Every saved log matches its recorded bytes and digest. The common before/after input digest inventory matches the retained ZIPs, tar, checksum file, verifier and all 17 site files; both execution records assert unchanged inputs.

## Integrity and limits

All **43** manifest entries verify, covering **44** original files when the manifest itself is included. Those originals and the separately added `ROOT_REVIEW.json` remained byte-identical during this review. The companion review was recorded separately and is not a substitute for the original proof.

The saved job records show the **historical November 28 deployment and smoke run** succeeded. The November 29 local controls and this review perform no deployment. #762's older artifact pair is distinct from this pair. The local recorded Node **24.22.3** differs from hosted Node **22**; this is an archive-identity control, not environment-equivalence or broader release qualification. Historical exits and filesystem events were not independently witnessed; preserved execution evidence and current retained bytes were checked without rerunning controls, downloading artifacts, or changing source/remote state.

Detailed assertions and digests: `ARCHIVE_INDEPENDENT_REVIEW_PROOF.json`. Reproducible read-only review procedure: `review_archive_proof.py`.
