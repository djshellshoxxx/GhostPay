# Deviations from `docs/remote/privacy-specs/shielded-pool.md`

1. **Package names and locations.** The spec names `@ghostpay/shielded-pool(-prover)` and `apps/pool-relayer`; this swarm builds
   `packages/pool-sdk`, `packages/pool-prover`, `packages/pool-relayer` (relayer is a package, not an app) as assigned.
2. **Zero-nullifier retry.** The spec says "retry if 0"; the retry appends a counter byte to the HKDF `info`. Output for the
   non-retry path is exactly the spec formula.
3. **Tree witness index.** The circuit takes the real leaf index (`INTERFACE.md`); zk-kit's compressed path index is not used.
   Siblings are re-expanded to one slot per level.
4. **Sync order.** The tree is rebuilt from `Deposited` and `Withdrawn` events (deposit leaf, change leaf including value 0)
   in `(block, logIndex)` order. The contract also emits `LeafInserted`; the SDK does not rely on it. A reorg is handled by
   `reorgDepth` (re-fetch from `lastBlock - reorgDepth`); there is no block-hash based detection.
5. **Root check.** `assertRootMatches` uses `isKnownRoot(localRoot)` (64-root window) instead of strict `currentRoot()` equality
   so a pool that advanced between sync and check does not cause a false `ROOT_MISMATCH`.
6. **Crowd estimate.** Events carry no timestamp; the window is converted to blocks with `blockTimeSec` (default 12). Counts
   deposits with `value >= requested`. Label thresholds (0 / <10 / <50 / else) are cosmetic.
7. **`asp-cli` not built.** `buildAspTree` / `verifyAspSet` exist; no CLI binary and no `set.json` writer/publisher.
8. **Cross-language vectors.** `test-vectors/shielded-pool.json` is owned by the circuits agent; this package does not read it. It has the
   three circomlib known-answer vectors, a witness-equality test against the real circuits (`packages/pool-relayer/src/circuit.witness.test.ts`)
   and the anvil e2e.
9. **Seed backup** (scrypt + AES-GCM) and the random pool seed helper are additions for SP-PAY payers without GhostPay keys.
10. **No `depositWithPermit` helper.** Only `deposit`; the sponsor/permit path (SP-CON-8) has no client builder here.
11. **Minimum crowd default 50** is enforced in `prepareWithdrawal` (`CROWD_TOO_SMALL`) unless `crowdConfirmed`.
12. **Import/export bounds (v1 format unchanged).** `openNotes` refuses envelopes over `MAX_NOTE_STORE_CHARS`, IVs other than
    12 bytes and more than `MAX_NOTE_RECORDS` records; `importSeedEncrypted` refuses envelopes over 4096 characters, salts
    other than 16 bytes and IVs other than 12 bytes before scrypt, and seeds over `MAX_SEED_BYTES` (1024). Every v1 export
    already satisfied these. For sole-copy safety the export side refuses anything import would refuse: `sealNotes`
    validates every record and the count, and `exportSeedEncrypted` refuses seeds over 1024 bytes.
13. **Partial change-index check.** `prepareWithdrawal` refuses a change index whose nullifier is spent, that matches a
    ragequit or that already holds a deposit (public precommitment). An index used only by a live or zero-value change
    note is not detectable from public events; the caller must still pass `recoverNotes().nextIndex` from a complete scan.14. **Strict event batch shape.** `SyncedPool.append` refuses, before any mutation, events whose `blockNumber` is not a
    bigint (a number at a duplicate position would otherwise compare unequal) and ragequits whose commitment, label or
    value is not a field element (one would otherwise make every later change-index check throw).
