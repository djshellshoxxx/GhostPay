# R2 candidate items found by docs workers (not W6 pass 2)

1. rg:src/provider.ts:357 — descriptor provenance names only @36bcf5ed; Sepolia impl is @4beb117f (W6S-01 follow-up).
2. rg:src/deployment.ts:205-209 — feeAsOfBlock read after the fee reads (race: fee could change between reads; label may cite a later block than the fee value).
3. rg:src/disclosures.ts:51 — RPC structured disclosure omits the R1 eth_estimateGas pre-submission read (and the pre-submission root/nullifier reads, PRIVACY note).
4. Recipient visibleTo for self-submitted private transfer lists only amount/asset/timing; payee can likely read payer's public 0x (msg.sender of the Transact tx carrying the note) [inference, untested] — disclosure should say so.
5. R1-F-* UI decisions live only in a comment at rg:src/ui-model.ts:10-23; record them in DEVIATIONS.md.
6. rec-readme:296-298 predates R1-INT-W6-04 (reverted-replayable abandon) — update text.
7. W6S-06/W6-CRYPTO-06: package still ACCEPTED-RESIDUAL (port-attested digests); harness fixed. Keep wording precise.
8. CI "Release gates (typecheck, lint, unit, mocked lean browser suite)" job is skipped on every PR head (not ours; note only).
