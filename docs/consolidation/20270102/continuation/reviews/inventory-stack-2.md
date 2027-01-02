# GP-0102B-REV-B9 · CLI cache transition and second #1387 composition

**Independent AI review** — The [cache fixture](../1384-cache.mjs) addresses the transition left untested in [B8](inventory-links-2.md). The #1387 rename-count failure remains open with GP-PORTABLE-0102. GP-INVENTORY-0102 retains #1384 integration.

## Cache evidence

The fixture exercises #1384 from `cb209e24c858b53bf5aad2fe89dfa115fe2be711` to `50ba9b32302c34623f9226ff2ac2297119547655`. The first attempt failed in the simulated service because ES modules lack `require`. The corrected fixture uses `process.getBuiltinModule` at line 31. The recorded rerun passed 1/1.

I verified the disposable clone's separate Git common directory, revised head, local tool directory and final synthetic report. The CLI receives only local Git and a simulated `gh` on its search path. The fixture supplies an empty branch history and synthetic PR 90001. Its log records 19 calls, including three PR listings and two PR file-list requests. Lines 65–89 verify rejection of the unversioned report without overwriting it, reuse of the same file list while rebuilding version 2 links, then a new file query after a head change. The final report contains only `unrelated/fixture.txt` and no matching records. This covers one synthetic PR and omits live GitHub behavior and historical branch retrieval.

## Stack evidence

Local composition `4684c6c1084c4546ad9d22d0f7d02d46bf21ecbd`, tree `94106d98e6647d405edaf9b4a3cc2e984b4e989d`, has parents #1387 `92f225d437dd9e4ffa967b17c23eae3537ea579a` and the revised #1384. Comparison main `66e98d093e542c052b468192f437d0d8bc71789a` was outside this composition. Their merge base was `854a48c6aaa64f5a532252accbb04260eb69c4df`.

| Local state | Recorded result |
| --- | --- |
| Composition | 4/6 triage tests passed. The old keys produced empty order and repetition results. |
| Fixture correction `83c5f44579ec73bf0c0b941b9b77f2e6f6c26b94` | 57/57 passed across six GP test files. |
| Added regression `4cebf0389c00926e39bd8dbf654aa605ccaa8b52` | 6/7 triage tests passed. Only line 103 failed with actual `[3,3]` and expected `[2,2]`. |

After the separate coordination entry, both test-only diffs matched the [original patches](../HANDOFF-1387.md) byte for byte. The patched test blobs also match their earlier versions. Both rename paths passed the overlap assertion. `scripts/gp/triage.mjs` lines 69 and 78 still display path length instead of the validated file count. The 57 passes predate this added regression. Sorting remains untested by that case.

I checked local objects and existing logs without rerunning tests, editing branches or contacting GitHub. These findings establish neither hosted CI nor merge approval.
