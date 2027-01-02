# GP-0102B-REV-B5 · #1387 tests after the #1384 update

**Verdict** — Both patches are suitable for handoff to GP-PORTABLE-0102. The first restores the existing fixtures. The second reproduces an outstanding error in both displayed file counts. It deliberately leaves the new regression failing for the owner to fix.

## What I checked

From `review/0102b-review-b`, I compared local Git objects, both patch files and the recorded test output. I did not rerun tests, execute branch code or change the implementation, claims or remotes. The logs show test names, totals and failure locations. They do not embed commit IDs, so the attribution below uses the supplied commit sequence and matching source lines.

The local composition `3275da5fce27da1fe106af4424f13a9726b50374` has tree `71aab70357a074fa760455f16e4b619c32174e5f`. Its parents are #1387 at `92f225d437dd9e4ffa967b17c23eae3537ea579a` and #1384 at `cb209e24c858b53bf5aad2fe89dfa115fe2be711`. The combined tree retains the first parent's exact `scripts/gp/triage.mjs` and `triage.test.mjs` blobs and the second parent's exact `inventory.mjs` and `pr-files.mjs` blobs.

Each patch matches its commit's `git -c diff.suppressBlankEmpty=true diff -U2` output byte for byte. Both changes pass `git diff --check` and affect only `scripts/gp/triage.test.mjs`.

| Patch in application order | Commit | Lines added / removed | SHA-256 of patch |
| --- | --- | --- | --- |
| [Fixtures](../1387-fixtures.patch) | `2319bc1e578d5889f9c52e3472d016f4d0b711c3` | 3 / 2 | `c2a9aad642beaab6fd9e23611fe91f5d0ff5e8a42f02f3f779a50a830d060e99` |
| [Rename regression](../1387-rename-regression.patch) | `efc52fbe963063f455a48bb3267b4bb2d31a1443` | 19 / 0 | `64930b8747043da159a9ce4657887ba49323767c8602b1d3a25c86a70b3d615a` |

All six original test names and all 27 assertion lines survive in their original order, including the stale-key rejection. The regression adds one test with four assertions. The first patch imports `fileCacheKey`, creates keys from each PR and snapshot, and supplies the corresponding file counts. It changes no expected result.

## Recorded outcomes

| Local log | Passed | Evidence |
| --- | ---: | --- |
| `1387-original.log` | 6/6 | Original draft triage suite |
| `1387-combined.log` | 4/6 | Empty review order at line 44 and empty repetition result at line 82 |
| `1387-fixtures.log` | 6/6 | Both existing expectations restored |
| `1387-parent-and-child.log` | 14/14 | Includes the parent inventory rename test and six original triage tests |
| `1387-count.log` | 6/7 | Only the added test fails at line 103 with actual `[3,3]` and expected `[2,2]` |

The original fixtures at lines 23 and 80 use a five-part key. The parent's `inventory.mjs` line 58 adds `renames-v2`. The key check in `triage.mjs` line 37 therefore treats both original records as missing. The two empty results follow from that check. The runtime reads only the key and paths, so the added count fields cannot explain the restored assertions.

The new test at lines 88–104 passes two mocked API entries through the parent's actual `reviewPaths` helper. It checks the two-file count and three review paths, then confirms both the old and new names overlap with another PR. Those three assertions precede the sole failure. In `triage.mjs` lines 36–37 and 56–57, the queue keeps the paths and drops the validated file count. Lines 69 and 78 use path length for both counts returned by `consolidate` at lines 164–166.

**Owner follow-up** — Carry the validated file count through both outputs while keeping old and new paths for overlap checks. The test selects PR 1 alone for consolidation. It does not settle how multiple PRs should be sorted at line 75, and it uses mocked API data. The runtime fix and verification remain with the active #1387 owner.
