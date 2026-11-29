# Combined 887-ref ledger validity

`COMBINED_REF_DISPOSITIONS_887.json` is a directly usable, source-pinned ledger for the complete **887-ref / 848-head / 175-open-PR** snapshot ending **2026-11-29 03:02:12.877 UTC**. It materializes the final delta onto the initial 886-ref map; readers do not need to reapply the delta. Generated at 03:13:56 UTC from saved evidence and local Git, with **no new remote read, census or polling**.

## Mechanical counts

| Disjoint category | Refs |
| --- | ---: |
| Reachable from main | 492 |
| Frozen archive | 34 |
| Exact open-PR head | 174 |
| Otherwise retained in open-PR ancestry | 31 |
| Coordination ref | 2 |
| Mechanical residual requiring historical/semantic evidence | 154 |
| **Total** | **887** |

All 887 ref names/heads are bound to the final saved snapshot. All 175 PRs and their current heads/bases are included. PR ancestry was re-indexed across **174 distinct PR heads**: 173 local complete-history walks and the saved complete two-commit #795 comparison. There were **zero ancestry errors**. The underlying main relationships are 496 strict ancestors, one equal, 359 diverged, 28 ahead and three unrelated.

Only two existing mechanical rows changed; the other **884 remain identical**. The #795 row is new:

| PR | Head | Tree | Ahead / behind main |
| --- | --- | --- | ---: |
| #380 | `f5cc10cdda59e58b60bc71800e20412220988eb0` | `351c2dfacdb8dbf41fdd74abcddced4a10815809` | 77 / 1,693 |
| #761 | `be1eb6cf0e2b097f6430c83bfcc3dc3ce5045764` | `e8e52390e112ce80d098765229658e95ad40f566` | 5 / 0 |
| #795 | `72a5acf7ac7f91721bcc4d45db59ca22112b7914` | `a8fb2e953776bd128de8c3ce5467e02d9b610899` | 2 / 0 |

Main is pinned to `0934ea094cb1db90293b74d2d1e9d9324e09a883`. Exact head, tree, merge-base, parent and PR-relationship proofs accompany the changed rows.

## Semantic overlays and limits

Mechanical categories remain separate from seven explicit semantic overlays. The guard-pair review at `63994db6…` and `1d28f24d…` is included only after revalidating **27 source/main path-mode-blob rows and four byte-equal code/test blocks** against the pinned Git trees. Those two refs remain mechanical residuals while carrying the independent source-retention conclusion.

#795 is **unique eligible test-only work, hosted checks and integration lease pending**. The whole `371d235c…` recovery checkpoint remains partially reconciled; recovering one test does not dispose of its other 188-path obligations. The broad `2748c9bf…` sweep composition also remains partial. Existing #761 and the incremental #380 evidence retain their scoped statuses.

Older source-pinned semantic dispositions and evidence locators are preserved. Unrelated rows are unchanged; absent new overlays do not imply either completion or a newly unknown status. **Global behavioral/semantic unresolved count remains `null`.** The 154 mechanical residuals are branch refs, not behavioral obligations.

## Integrity

The original 886-ref map, prior delta files and already hashed **47-member bundle** are unchanged. The latter still hashes to `3f7631582fad0555357fda44895a7470b5efe258bb83edbf0149a794a0053a77`.

Combined ledger: **957,214 bytes**, SHA-256 `c9fffb1864b2e4786f48e7aff9269e02c45e36269c7c3ea8045c3b820ed5ba75`.

Optional standalone XZ copy: **84,020 bytes**, SHA-256 `a56121ed5af948b49756837566f9fa72c7966f85f5a396848485522008ff09b1`.

Machine-readable validation, exact source-file hashes and counts are in `COMBINED_LEDGER_VALIDITY.json`. This supplement was not added to or repacked into the frozen 47-member archive.
