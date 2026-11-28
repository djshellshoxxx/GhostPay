# Scanner/recovery acceptance follow-up — 2026-11-28

Owner priority #1, started after recovery/navigation candidate #789. Base: #784 at `3f3e69cb0d21033e149d4a0f56852ca874929408`. Local implementation checkpoint: `29c8395e`. Branch: `integration/owner-scan-followup-20261128`. Original integration and donor refs are unchanged.

## Corrections

- Synthetic IndexedDB now supports the bounded cursor/update/continue operation used by real history invalidation. Regressions cover empty prefixes, ordered inclusive replacement, unrelated records and rollback. Production deletion/error/tombstone behavior is unchanged.
- Lock-notification tests wait for durable-state reload. They preserve sole-copy custody, synchronous automatic-scan disarming, unchanged stored bytes and no late RPC/commit. All four RPC entry points are counted. Notification alone remains distinct from actual idle suspension and recovery authorization.
- Disclosure tests expect receipt/transaction evidence before canonical-block/fresh-head checks for one and two providers. Existing counts, roles, minimization and sanitization assertions remain.
- The late-payment browser journey proves historical replay before accepting an advanced checkpoint, retains no credit before explicit acceptance, repeats resume, restores after reload, interrupts a historical-header read and retries. Request recording proves dispatch order; source awaits and existing finality regressions support completion order.
- The stale-tab fixture narrows JSON as unknown before reading its method; its gate is unchanged.

No production application, contract, chain, fee, dependency or deployment behavior changes.

## Verification

| Check | Result |
| --- | --- |
| Original idle/deletion failures | Seven reproduced. |
| New storage regressions before support | Three failed on missing IDBKeyRange; all passed after support. |
| Affected storage, lifecycle, Scan and SellerKeys suites | Six files, 90 tests passed. |
| Original disclosure assertion | Reproduced: 29 passed, one failed. |
| Revised disclosure and recorder suites | 57 passed. |
| Final all-entry-point counter correction | 19 private-checkpoint tests passed again. |
| Final web TypeScript/full web lint | Passed. |
| Independent review | Both patches approved; request-counter finding fixed and re-reviewed. |
| Initial full web coverage run | 4,870 passed, one failed, 49 skipped (including local Anvil-dependent cases). Failure: the unchanged cancellation test's one-second wait for a read after real vault authorization. |
| Isolated timing diagnosis | The same test passed without coverage and failed under v8 coverage. A bounded 30-second wait, matching adjacent real-crypto waits, preserves cancellation assertions. All eight tests in the file then passed under coverage; one focused file does not meet repository-wide coverage thresholds. |
| Full web coverage/no-coverage suites after correction | Rerunning; no full-suite pass claimed at this checkpoint. |
| Browser journeys | Not run locally: executable unavailable. Full/lean resulting-head CI required. |

Keep draft until resulting-head gates pass. Corrected expectations do not waive coverage or establish external-wallet, public-testnet or device qualification. The held integration lease is a separate merge gate; this work does not acquire it or deploy.
