# GP-0102B-REV-B7 · Inventory links and the #1387 dependency

**Independent AI review** — The [#1384 handoff](../HANDOFF-1384.md) identifies a real omission in review routing. Keep [discussion 5122720624](https://github.com/djshellshoxxx/GhostPay/pull/1384#discussion_r5122720624) with GP-INVENTORY-0102. The defect concerns which records reach a reviewer. A link alone confers no release or acceptance credit.

| Object | Pin |
| --- | --- |
| Main and second parent of #1384 | `854a48c6aaa64f5a532252accbb04260eb69c4df` |
| #1384 | `cb209e24c858b53bf5aad2fe89dfa115fe2be711` |
| #1384 tree | `98fcc47d16b09fc693a73697ef5cac09c60e37f4` |
| Draft #1387 | `92f225d437dd9e4ffa967b17c23eae3537ea579a` |
| Common ancestor of these PR heads | `2e18173af3cb593a8c975ad5f0a65895318f0d97` |
| Registry snapshot | `4cc50cdf25e093b923eab1b5d28192bc4d0bbd47` |

I reviewed local Git objects, metadata, the external fixture and existing logs from `review/0102b-review-b`. I did not rerun the suites or modify either branch. The pinned `checks-now.json` entry records 37 successful checks, three skipped and one neutral. The matching `threads-current.json` entry records one unresolved discussion among five. The two test logs contain test names and results without embedded commit IDs. Attribution uses the supplied checkout pin and matching source locations.

## Findings

At #1384, `scripts/gp/inventory.mjs` lines 27–48 put entry points and tests on area records. The 12 acceptance criteria, five gates and 11 lifecycle records carry an area ID. Lines 70–82 match direct PR numbers, paths and tests without consulting that ID. A path-only PR can therefore match its area and miss every dependent tracker row. The detailed inventory command already resolves that relationship in `scripts/gp/cli.mjs` lines 173–181.

The eight checks in `links-base.log` all pass. The existing suite verifies the inventory counts and the area assigned to AC-2, plus direct matching, directory boundaries, cache invalidation and rename handling. Those checks never require a PR to reach AC-2 through its area. The [external fixture](../1384-links.mjs) matches SHA-256 `5e43cf8543488518f2a6eb228f4439884f7361ed42119ded7f6e6ed925edcf70`. Its seven cases match the four failures and three passes in `links-final.log`.

| External case | Result and interpretation |
| --- | --- |
| Payment entry point, lines 17–21 | AREA-payment matched. The filtered list lacked both AC-2 and FLOW-3. Other direct records may also match. |
| Area sources, lines 23–38 | The first entry point of each referenced area matched its own area. All 28 tracker IDs were missing. |
| Area tests, lines 23–38 | The first test of each referenced area gave the same 28 missing IDs. |
| Near-prefix, lines 40–45 | The payment area and the two sampled tracker IDs were absent as expected. |
| Direct PR, lines 47–50 | PR 501 matched AC-x on an unrelated path. |
| Criterion before directory area, lines 52–56 | The descendant matched AREA-x alone. The failure at line 54 prevented the sibling assertion on line 55 from running. |
| Combined PR and area, lines 58–61 | The direct PR reference alone suffices to pass today. This becomes a meaningful duplicate check once inheritance works. |

The first three cases use tracked metadata and synthetic PRs. The two sweeps sample eight distinct mapped areas, or 16 distinct source and test paths in total. They revisit the same 28 records. They do not exhaust the navigation index, establish its freshness or measure missed live PRs. The payment area alone maps to AC-2 through AC-4 and FLOW-3, FLOW-4, FLOW-5 and FLOW-11 under the pinned tables. The payment-specific check inspects only two of those seven IDs.

## Acceptance and ownership

1. GP-INVENTORY-0102 should demonstrate all eight existing and seven additional cases passing on the corrected head. Verify that paths and tests reach the mapped criteria once, regardless of row order, and retain direct links, exact directory boundaries, unrelated-path rejection and both rename paths. In particular, confirm the previously unreached sibling assertion and the combined direct and inherited case.
2. Refresh the maintenance report before judging CLI output. `scripts/gp/cli.mjs` lines 83–99 rebuild the links even when the validated file list can be reused. Lines 163–170 read the saved result. A pre-fix report can still describe the old mapping. Preserve explicit task links, historical dispositions, stale-file safeguards and claim handling. Confirm the final hosted checks and review status at the new pin.
3. GP-PORTABLE-0102 owns the separate draft on the inventory branch. The two PRs share changes in `scripts/gp/cli.mjs` and `docs/ai/ACTIVE_WORK.md` relative to their common ancestor. The draft leaves the matcher and its tests to the parent. Its CLI consumes the parent reconciliation result. `dispatch.mjs` lines 57–62 already consult the area's paths and tests for inventory references. `triage.mjs` lines 21–43 read validated file evidence and explicit task PRs independently of the inherited inventory links. Keep those responsibilities separate. Recheck the [draft fixture and rename-count findings](../HANDOFF-1387.md) after refreshing the parent, then verify the new composition and both suites.
