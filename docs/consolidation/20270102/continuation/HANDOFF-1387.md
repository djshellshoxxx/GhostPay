# Draft #1387 on the updated #1384 parent

GP-PORTABLE-0102 owns the draft and GP-INVENTORY-0102 owns the parent. The coordinator used two local verification checkouts and left both owner branches untouched. The proposed patches affect only `scripts/gp/triage.test.mjs`.

## Recheck on the parent that fixed tracker linking

At 15:07 UTC the API still reported the earlier preview below. GP-PORTABLE-0102 and GP-INVENTORY-0102 retained their assignments. A local merge of the unmodified draft with [50ba9b32302c](https://github.com/djshellshoxxx/GhostPay/commit/50ba9b32302c34623f9226ff2ac2297119547655) produced tree `94106d98e6647d405edaf9b4a3cc2e984b4e989d`. Only the three files changed by that parent differed from the previous local composition. The same two fixtures failed, and the same proposed patch restored all the existing checks. The count discrepancy still needs the owner's correction.

| Local pin | Verification |
|---|---|
| `4684c6c1084c4546ad9d22d0f7d02d46bf21ecbd` | Four of six triage tests passed as composed. Two lacked current file-list keys. |
| `84f1f6834f1a06829acc08ed27b84ad1d3d76c7b` | Recorded the verification claim before applying either test proposal. |
| `83c5f44579ec73bf0c0b941b9b77f2e6f6c26b94` | All 57 CLI tests passed after the fixture patch. This includes the new inventory case. |
| `4cebf0389c00926e39bd8dbf654aa605ccaa8b52` | Six of seven triage cases passed after the additional regression. The count pair was `[3, 3]` instead of `[2, 2]`. |

The recorded comparison main was `66e98d093e542c052b468192f437d0d8bc71789a`. The local stack tests use the two actual PR heads as parents. Both test patches match the earlier versions byte for byte. These local pins are part of the verification record only.

## Why the green preview missed it

The [draft](https://github.com/djshellshoxxx/GhostPay/pull/1387) pointed at `92f225d437dd9e4ffa967b17c23eae3537ea579a`. At 14:12 UTC, GitHub still reported preview `6c8782f35bb903d252d495129cae9545c3ddcd73` against `2e18173af3cb593a8c975ad5f0a65895318f0d97`. That preview has tree `744f3d727079ea8b24a38dd1b2fda211d3569ba8`, identical to the draft alone. The [actual parent](https://github.com/djshellshoxxx/GhostPay/commit/cb209e24c858b53bf5aad2fe89dfa115fe2be711) had already advanced. A conflict-free local merge of those two live heads produced a different tree, `71aab70357a074fa760455f16e4b619c32174e5f`. Git's separate merge simulation agreed with it.

## What to change and what to verify

1. **Build test metadata with the current helper.** The [fixture patch](1387-fixtures.patch) uses the shared `fileCacheKey` for each fixture and records its file count. The old key lacked the new rename marker. Six triage tests passed on the historical child. Only four passed on the current composition, which treated the fixture evidence as stale. The patch restored all six. Inventory and triage passed 14 of 14 together. A fresh run of `node --test --test-concurrency=1 scripts/gp/*.test.mjs` passed 56 of 56 across six files with exit code 0. An earlier shell invocation printed all 56 passes but returned 1, so the direct runner result was confirmed separately.
2. **Keep a renamed file's old name for overlap checks.** The [second patch](1387-rename-regression.patch) is a failing regression for the owner. Apply it after the fixture patch. One rename and one ordinary file yield two API entries and three distinct paths. The inventory reader correctly reports two files. Both paths for the rename match another PR. The draft's summary and review order each display three files. All six existing cases still pass. The new assertion alone fails.
3. **Preserve the validated count.** After confirming the cache key, carry the inventory's `changedFiles` through to the displayed count. Keep the complete path set for ownership and overlap. A stale record must still leave the PR blocked. Review ordering by change size separately. The new test checks the two count fields and the overlap. It does not exercise tie breaking.

The fixture change was tested at local `2319bc1e578d5889f9c52e3472d016f4d0b711c3`. The separate regression is at `efc52fbe963063f455a48bb3267b4bb2d31a1443`. The [fixture review](reviews/triage-fixtures.md) and [parent comparison](reviews/inventory-update.md) document the limits of the independent AI checks. Recompare pins before applying. The owner should run both suites and refresh hosted verification on the updated stack.

| Patch | SHA-256 |
|---|---|
| Fixture correction | `c2a9aad642beaab6fd9e23611fe91f5d0ff5e8a42f02f3f779a50a830d060e99` |
| Failing rename-count test | `64930b8747043da159a9ce4657887ba49323767c8602b1d3a25c86a70b3d615a` |

**Coordination note.** The coordinator recorded the local verification assignment in the [assignment list](reviews/assignments.md) before testing. The local verification branch received its matching active-work entry after the two test patches. The owner branches and the shared product claims were unchanged.
