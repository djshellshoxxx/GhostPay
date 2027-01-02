# Inventory links for #1384

**Owner correction verified on [50ba9b32302c](https://github.com/djshellshoxxx/GhostPay/commit/50ba9b32302c34623f9226ff2ac2297119547655).** At this pin, the owner added tracker matching through the area IDs and tagged link reports with version 2. The previous area-link discussion was resolved when checked. Integration remains with GP-INVENTORY-0102.

The isolated checkout `verification/0102b-links-2` used the owner's exact tree `ae88554d208fe59ee9a4378ef1418f6b9b138d83`. Its nine inventory cases and 18 core cases passed. The [same external suite](1384-links.mjs) now passed all seven checks, including all 28 rows through each sampled path type. These checks use local metadata and synthetic PRs. They do not exercise live synchronization or provide release approval.

## Cache transition

The [external CLI fixture](1384-cache.mjs) ran the old and new CLI across one private cache in a disposable clone. The former inventory produced an unversioned report with an area match and no AC-2 or FLOW-3. With the same cache the updated CLI rejected the old report. Maintenance produced a version 2 report, reused the complete file list and linked each of the three IDs once. On changing the synthetic head, maintenance fetched a new file list and removed those links. This is one passing test. The first setup failed before any service calls because the temporary executable used CommonJS in an ES module. The corrected test uses the Node built-in module API.

To reproduce from a checkout with both commits, create a fresh disposable clone on a local path, create branch `verification/0102b-links-cache-before` there at `cb209e24c858b53bf5aad2fe89dfa115fe2be711` and run `node --test /absolute/path/to/1384-cache.mjs` from its root. The test expects Node 24 on Linux. It creates its own second branch, mock service executable and cache. It refuses an existing cache, a linked worktree with a shared Git directory or an unexpected branch. The CLI sees synthetic responses only. The history fixture contains no prior branches.

## Earlier reproduction at cb209e24c858

**GP-INVENTORY-0102 retains integration control.** The [original review](https://github.com/djshellshoxxx/GhostPay/pull/1384#discussion_r5122720624) reproduced on [the reviewed head](https://github.com/djshellshoxxx/GhostPay/commit/cb209e24c858b53bf5aad2fe89dfa115fe2be711) with main `854a48c6aaa64f5a532252accbb04260eb69c4df`. GitHub reported 37 successful checks, three skips and one neutral check. The owner should resolve the missing links and obtain current review and hosted checks on the final head.

The [inventory builder](https://github.com/djshellshoxxx/GhostPay/blob/cb209e24c858b53bf5aad2fe89dfa115fe2be711/scripts/gp/inventory.mjs#L30-L45) assigns an area to each of 12 acceptance criteria, five gates and 11 lifecycle rows. The [matcher](https://github.com/djshellshoxxx/GhostPay/blob/cb209e24c858b53bf5aad2fe89dfa115fe2be711/scripts/gp/inventory.mjs#L70-L84) checks direct PR numbers, paths and tests. The area reference never contributes its files.

Run `node --test scripts/gp/inventory.test.mjs` from the root of the source checkout. For the additional checks, save [the external test](1384-links.mjs) beside that checkout and run `node --test ../1384-links.mjs` from the same root. The fixture reads the checkout's tracked metadata and supplies synthetic PR paths. It never refreshes GitHub or writes a snapshot.

| Observed behavior on cb209e24c858 | Result |
|---|---|
| Existing inventory tests | 8 of 8 passed |
| Payment entry point | The area linked. Both AC-2 and FLOW-3 were missing. |
| First source path for each referenced area | All 28 area-derived links were missing. |
| First test path for each referenced area | All 28 area-derived links were missing. These are the same 28 records. |
| Synthetic criterion before an area with a directory path | Only the area linked. |
| Unrelated near-prefix, direct PR match and combined direct and area match | Three controls passed. |

The additional suite exited 1 with four failures and three passes. The sampled source and test paths cover eight distinct areas. The combined match currently succeeds via the direct PR number alone. Its duplicate check becomes meaningful once area matching works. The synthetic directory test stopped before the final sibling-path assertion. For the owner’s update, preserve existing direct and descendant matches, include the criteria of each linked area independent of row order and list each linked record once. Require all 15 tests to pass. Re-evaluate [the separate draft #1387 findings](HANDOFF-1387.md) after updating its parent. Fresh cache identity and rename counts are separate from the missing links.

The navigation index reported drift. These observations describe the committed metadata and the two sets of synthetic inputs only. The active branch was unchanged. No runtime correction or release credit is implied.
