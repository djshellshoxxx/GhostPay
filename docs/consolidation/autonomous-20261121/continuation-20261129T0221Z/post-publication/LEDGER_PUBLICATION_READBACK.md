# Independent ledger publication readback

**PASS.** Exact fetched commit `a796a624712c06f8b752314a2a9352f4b5eb3043` has tree `34d6cad128b8036a210830a59c6221d4c01ddf88` and sole parent `f5cc10cdda59e58b60bc71800e20412220988eb0`. The raw commit object's Git hash and ordered metadata were independently checked.

The complete local Git tree comparison contains **22 additions and two modifications, with zero deletions**. All additions are under the owned `docs/consolidation/autonomous-20261121/continuation-20261129T0221Z/` prefix. The only modifications are `docs/ai/ACTIVE_WORK.md` and `docs/handoffs/GHOSTPAY_MASTER_COMPLETION_LEDGER.md`. All 24 paths, modes, object types and blob IDs match `PUBLICATION_EXPECTED.json` and the independently recomputed local staging identities.

The parent has **4,130 leaves** and the published tree **4,152**. All **4,128 other existing leaves** retain their exact paths, modes, types and blob IDs. This includes all **three OWNERSHIP.md records** and all **35 files** under the preceding `continuation-20261129T0215Z/` checkpoint. Existing owned-prefix ownership content also remains unchanged.

| Global document | Verified additive preservation |
| --- | --- |
| `ACTIVE_WORK.md` | The original **85,357 bytes** remain an exact prefix; **3,442 bytes** are appended. Original blob `c064949975a2b618cce385b228085570aad8e33c`; new blob `2ad4b58bf2e914972226f509a11aff7a5554abb8`. |
| Master completion ledger | The original **33,509 bytes** remain an exact suffix; **1,920 bytes** are prepended. Original blob `74a9a2a66d41f88c5bc28ac70c83d14a989c2aae`; new blob `4fc1ef3ad90e9fa4352bfbd77b3d16f1c17fb652`. |

I read both additions. They preserve the source/test qualification limits, held lease, unknown semantic count, unchanged main/no-main-merge claim and owner exclusions. The relative link to the new evidence prefix resolves correctly within the repository.

**Method limitation:** the partial clone contains the complete fetched commit/tree graph but omits the new payload blobs and old global-document blobs. This review recomputed each staging file's Git blob ID and matched the fetched tree. It also recomputed the preserved old prefix/suffix IDs and matched the exact parent leaves. These are content-addressed preservation proofs, not claims of separately downloading or directly reading uncached payload objects. The publishing coordinator's authenticated blob-upload and CAS/readback records remain separately attributed.

No source, evidence, ref or worktree was changed by this review; no network, product tests, merge, lease action or deployment occurred. Full changed-leaf identities, global-document digests/additions and preservation records are in `LEDGER_PUBLICATION_READBACK_PROOF.json`.
