# Inventory links for #1384

**GP-INVENTORY-0102 retains integration control.** The [open review](https://github.com/djshellshoxxx/GhostPay/pull/1384#discussion_r5122720624) reproduced on [the reviewed head](https://github.com/djshellshoxxx/GhostPay/commit/cb209e24c858b53bf5aad2fe89dfa115fe2be711) with main `854a48c6aaa64f5a532252accbb04260eb69c4df`. GitHub reported 37 successful checks, three skips and one neutral check. The owner should resolve the missing links and obtain current review and hosted checks on the final head.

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
