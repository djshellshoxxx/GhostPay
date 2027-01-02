# GP-0102B-REV-B4 · Inventory update and portable CLI dependency

**Disposition** — #1384 preserves #1393 and contains both requested follow-ups. Keep #1384 with GP-INVENTORY-0102 and leave draft #1387 with GP-PORTABLE-0102. Two issues need attention on the portable CLI when its owner updates the stack.

## Source and ownership

Read-only comparison from `review/0102b-review-b` at `713a47beb603a12bf8d5db144301fd0796528328`. I inspected local objects and cached metadata only. I did not run branch code, fetch, merge, change claims or contact GitHub.

| Role | Commit |
| --- | --- |
| Current main, including #1393 | `854a48c6aaa64f5a532252accbb04260eb69c4df` |
| [Earlier #1384 review](ownership-update.md) | `853f2323408c985ddb58ecc14c8a556ef2ddf2f3` |
| Review fixes on #1384 | `3dfd060e5d63806ec695c0bf91b568a81b2f9aec` |
| Updated #1384 | `cb209e24c858b53bf5aad2fe89dfa115fe2be711` |
| Draft #1387 | `92f225d437dd9e4ffa967b17c23eae3537ea579a` |
| Common ancestor of these two PR heads | `2e18173af3cb593a8c975ad5f0a65895318f0d97` |

Updated #1384 has the review fixes as its first parent and current main as its second parent. Registry snapshot `2fd494cb67bf17577f202be742b39bf40dab2b19` lists GP-INVENTORY-0102 as ready for review at that head with serialized integration in scope. GP-PORTABLE-0102 remains active on a separate branch. Cached PR metadata identifies #1387 as a draft targeting `engineering/gp-inventory-0102`. Its head comes from the earlier common ancestor and does not yet contain the parent fixes.

## Preservation of #1393

I compared zero-context additions to `docs/ai/ACTIVE_WORK.md` in `713a47beb..854a48c6a` against `3dfd060e5..cb209e24c`. Each diff adds 28 lines and deletes zero. The two added hunks match byte for byte, including line endings. The SHA-256 of the 28 added lines, excluding patch prefixes, is `c70ee71a50915b7beade48e920edd3df9c3f6bf1437bd68cc63f51852a1c395f`. Using the [original additions](home-composed.md) in order, including each section's separator, gives matching digests.

| Claim | Lines | SHA-256 on both sides |
| --- | ---: | --- |
| GP-0102B-HOME | 5 | `12a4b29ba27e2058d16eed2663dc5e4aa4a56309bf0b11c61cc740303ac76566` |
| GP-0102-AG-RELEASE-HASH-ONCE | 11 | `f2d2a73563c378f4c8a7037f08abd01bd107e85d2606e421c2882d4f7bf95ee0` |
| GP-0102-AG-RECEIPT-DOCS | 12 | `6665482f5d9d4b4702baa339f87d9ed8c8095254fd24c91bc834bf6fd67c1593` |

For all seven other #1393 paths, `git ls-tree` reports identical blob IDs and modes on main and #1384. The prior #1384 archive is unchanged since `853f23234`.

## Review follow-ups in #1384

- [Symlinked entry points](https://github.com/djshellshoxxx/GhostPay/pull/1384#discussion_r5122497458) now use `scripts/lib/is-main.mjs` lines 7–13, which compares both real paths. The guards are at `scripts/agent/context-budget.mjs` line 218, `current-state.mjs` line 355 and `negative-knowledge.mjs` line 534. The test at `negative-knowledge.test.mjs` lines 174–188 runs all three through a linked checkout and checks their help output.
- [Rename source paths](https://github.com/djshellshoxxx/GhostPay/pull/1384#discussion_r5122497462) now flow through `scripts/gp/cli.mjs` lines 86–90 and `pr-files.mjs` lines 4–14. The helper validates the number of API entries before deduplicating old and new paths. `inventory.mjs` line 58 changes the cache key to include `renames-v2`, and `cli.mjs` lines 163–168 reject older link reports. `inventory.test.mjs` lines 64–82 cover two entries, three linked paths, cache invalidation and an incomplete result.

The cached `threads-current.json` entry for this #1384 head records four threads, zero unresolved and zero pending. The eight-file follow-up diff passes `git diff --check`. These are static checks and cached thread counts. They do not establish CI success or merge approval.

## Stacked #1387 follow-up

Relative to the common ancestor, the old #1384 and #1387 only shared `docs/ai/ACTIVE_WORK.md`. Updated #1384 and #1387 now also share `scripts/gp/cli.mjs`. Their zero-context CLI edits occupy separate locations. Preserve the parent's import, maintenance and cache checks alongside the child's executable mode, entry point, argument handling and extension dispatch. The functional dependency extends beyond those shared files.

1. **Update cache fixtures.** At #1387, `scripts/gp/triage.test.mjs` line 23 constructs the old five-part key and line 80 derives the second fixture from it. After the parent update, `triage.mjs` line 37 rejects these keys. The positive expectations on lines 44 and 82–83 would see missing paths. Generate both keys using `fileCacheKey(pr,s)` for the corresponding PR. Keep a separate stale-key case.
2. **Keep file counts separate from review paths.** At #1387, `scripts/gp/triage.mjs` lines 36–37 and 56–57 retain only the path array. Lines 69 and 78 label its length as `changedFiles`. With the parent's rename example, the CLI would report three changed files for two API entries. Carry the validated record's `changedFiles` separately, keep the expanded path list for matching and verify what line 75 should sort by. Add a stacked test that reports two files and still finds the source path in overlap checks.

The #1387 owner should refresh against the approved parent, rerun inventory and triage tests together and verify a fresh maintenance report before advancing the draft. No integration or ownership change is proposed here.
