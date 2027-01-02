# W4 Settings restart timing · independent AI review

**Keep the evidence for the owner. No integration candidate.** The historical notice carries over between pending tests on the same chain. Current main has no such notice.

GP-0102B-REV-C7 · `review/0102b-review-c` · 2 January 2027

| Object | Pin |
|---|---|
| Historical `tor/w4-network-ux` | `bcbed9b4d14f7efd555b10878ae27f284c185e30` |
| Local verification head | `a3046d92107f593a8dec0ca46656e15584bdd326` |
| Verification tree | `b038b4c9d64cccc979c9a086e011c3d42419723f` |
| Comparison main | `66e98d093e542c052b468192f437d0d8bc71789a` |

## Evidence and limits

Parent `1eecf1c94be4f18254bfe1c97cf167aa1cd20f3b` adds only four local coordination lines. The head adds 29 lines to `Settings.torNetwork.test.tsx`. Its test diff matches `evidence/w4-restart.patch` byte for byte. Runtime and original test cases are unchanged.

The two suites passed 19/19 in `w4-original.log`. In `w4-restart.log`, those 19 passed again. Both new cases failed at line 151 with “Still working” visible one millisecond after the second click.

- At 7,999 ms the original timer had one millisecond left. Its deadline arrived during the new request.
- At 8,000 ms the original notice was already visible and persisted through the restart.

[Historical Settings](https://github.com/djshellshoxxx/GhostPay/blob/bcbed9b4d14f7efd555b10878ae27f284c185e30/apps/web/src/views/Settings.tsx#L143-L158) increments a result revision on every click. [SlowHint](https://github.com/djshellshoxxx/GhostPay/blob/bcbed9b4d14f7efd555b10878ae27f284c185e30/apps/web/src/components/SlowHint.tsx#L14-L24) observes only checking state and delay. Both remain unchanged. The [old timer test](https://github.com/djshellshoxxx/GhostPay/blob/bcbed9b4d14f7efd555b10878ae27f284c185e30/apps/web/src/components/SlowHint.test.tsx#L33-L41) explicitly deactivates between operations.

The proposal assumes eight seconds per attempt. It samples combined status text with one active row, synthetic requests and fake timers. Later deadline and completion assertions never ran. These logs establish early copy only. They establish neither stale results nor real network timing. I reviewed sources and logs without reruns.

## Eligibility and overlap

[Main](https://github.com/djshellshoxxx/GhostPay/blob/66e98d093e542c052b468192f437d0d8bc71789a/apps/web/src/views/Settings.tsx#L322-L352) aborts superseded requests per slot and renders separately named primary and secondary statuses. The historical button and notice assumptions do not apply. The branch ledger records partial recovery and leaves the notice optional.

Draft #1388 at `873266471e59221cf524dd2f63980f8fa340f0e9` shares the four web catalogs, `securityKeys.ts` and the coordination ledger with W4. Its catalog changes concern privacy pools. Registry `c7fcb4a53901ce500dd99ed5c958d62feba9a7cd` marks `GP-NIGHT-0102-SEARCH` active for `ledger.noSearchResults` in those catalogs and key list, and `GP-NIGHT-0102-NOTICE` active for `scan.checkpoint.notRechecked` in the catalogs. These file overlaps leave `torNetwork.slow.hint` distinct. The isolated patch touches none of those product files. It fails on its historical target and cannot run unchanged on main. No approval for a new notice was identified.
