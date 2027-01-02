# GP-0102B-REV-B8 · Updated #1384 inventory links

**Independent AI review** — The revised matcher corrects the [previously reproduced omission](inventory-links.md). GP-INVENTORY-0102 retains integration. Cached thread metadata shows zero unresolved discussions on this revision. Hosted checks were incomplete at review time.

| Object | Pin |
| --- | --- |
| Comparison main | `854a48c6aaa64f5a532252accbb04260eb69c4df` |
| Previous #1384 head | `cb209e24c858b53bf5aad2fe89dfa115fe2be711` |
| Updated #1384 head | `50ba9b32302c34623f9226ff2ac2297119547655` |
| Updated tree | `ae88554d208fe59ee9a4378ef1418f6b9b138d83` |
| Draft #1387 | `92f225d437dd9e4ffa967b17c23eae3537ea579a` |

The new head directly follows the previous one and changes only three files under `scripts/gp/`. In `inventory.mjs` lines 70–83, reconciliation first collects IDs matched by source and test paths. It then selects each unique row once when its own ID, its area or its explicit PR number matches. This handles criteria before their areas and preserves directory boundaries. The tracked data needs only one level of area inheritance.

The existing logs record **7/7 external**, **9/9 inventory** and **18/18 core** passes in `links-2-cases.log`, `links-2-base.log` and `links-2-core.log`. The [same external fixture](../1384-links.mjs) previously passed 3/7. The sibling-prefix and duplicate checks now exercise the corrected path. The sweeps cover all 28 tracker records using the first source and first test of eight mapped areas, 16 distinct paths. The new `inventory.test.mjs` lines 84–104 also check payment and gate separation. These cases use the declared mapping and synthetic PRs. They cannot establish the completeness or currency of navigation metadata.

**Cache scope.** In `cli.mjs` lines 73–100 and 165–172, `links` rejects missing or mismatched report version 2 and retains the snapshot and file-key checks. `maintain` reuses matching per-PR file lists, recomputes links and saves the new version. The `renames-v2` file key is unchanged. This is a static finding. None of the three logs exercises CLI report migration. A useful follow-up is to verify rejection of an otherwise current unversioned report and successful lookup after regeneration with the same valid file lists.

**Draft dependency.** The [#1387 handoff](../HANDOFF-1387.md) remains applicable. Preserve the revised CLI checks when updating the draft. Its `triage.mjs` lines 21–38 use validated file lists and explicit task PRs. The fixture keys and displayed rename counts still need separate attention from GP-PORTABLE-0102. The earlier composed test totals cover the previous parent. Verify the refreshed stack separately.

I compared local objects and recorded evidence from `review/0102b-review-b`. I did not rerun tests, change branches or query GitHub. The logs include case names and outcomes without embedded commit IDs.
