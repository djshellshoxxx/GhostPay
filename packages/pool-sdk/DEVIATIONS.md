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
12. **`RPC_BEHIND` error code.** Not in the spec's error union. `syncPool` reports a head below the resume checkpoint, and
    `assertRootMatches` reports an unknown root while the RPC head is below the mirror's last block, as `RPC_BEHIND`
    (a lagging provider; retry or switch RPC) instead of `ROOT_MISMATCH`. The root is never accepted in either case;
    `ROOT_MISMATCH` stays for an unknown root at or above the mirror head, or when the head cannot be read.
13. **Strict event batch shape.** `SyncedPool.append` validates, before sorting or any mutation, that `toBlock` and every
    `blockNumber` are bigints and every `logIndex` is a safe non-negative integer. Malformed input is therefore
    `INVALID_INPUT`, never a comparator `TypeError`, and a number block cannot slip past the duplicate-position check. It
    also refuses ragequits whose commitment, label or value is not a field element; one such ragequit would otherwise make
    every later change-index check throw.
14. **Partial change-index check.** `prepareWithdrawal` refuses a change index whose nullifier is spent, that matches a
    ragequit or that already holds a deposit (public precommitment). An index used only by a live or zero-value change
    note is not detectable from public events; the caller must still pass `recoverNotes().nextIndex` from a complete scan.
15. **Export-only bounds; import stays v1-compatible (format unchanged).** Earlier v1 exports had no record-count,
    envelope-size or seed-length limit, so import must not add one: `openNotes` and `importSeedEncrypted` check only what
    every v1 export satisfied, which is a 12-byte IV, a 16-byte salt and `logN` 10..20 (the earlier import's own
    range). The salt and IV lengths are checked before scrypt. Import still refuses seeds under 16 bytes; those never
    derived note secrets, so nothing recoverable is lost. New exports are bounded: `sealNotes` refuses more than
    `MAX_NOTE_RECORDS` (65,536) records or any record `openNotes` would reject, and `exportSeedEncrypted` refuses seeds
    over `MAX_SEED_BYTES` (1024). Regression tests open a 65,537-record legacy store and a legacy 2048-byte seed backup.
    Consequence: a legacy store or seed backup above these export bounds **opens but cannot be re-saved or re-exported
    unchanged**. `sealNotes` and `exportSeedEncrypted` refuse it with `INVALID_INPUT` before randomness, and the original
    file remains valid. No data is lost: note secrets re-derive from the seed (`recoverNotes`), and the original backup
    file stays importable.
16. **Per-note derivation step is full HKDF, not HKDF-Expand (GPZK-01, documentation corrected).** The spec, README and
    `deriveNoteSecrets` JSDoc said `nullifier = OS2IP(HKDF-Expand(poolSeed, "n"||u32be(index), 64)) mod P`. The code has
    always computed `HKDF-SHA256(ikm=poolSeed, salt="", info, 64)`, which is Extract (empty salt, so HashLen zero bytes)
    followed by Expand. The two give different scalars (0 of 10,000 sampled inputs agree), so an independent
    implementation built from the text could not recover notes from the seed. The code is kept, because changing it
    would orphan every existing note; the text now states the implemented formula. `notes-derivation.kat.test.ts` pins
    four known answers and checks 200 random inputs against an independent `node:crypto` HKDF.
17. **Shadowed notes are not spendable (GPZK-03).** The pool accepts a deposit that reuses a published precommitment,
    so anyone who saw a deposit can add another leaf with the same nullifier (any value, fresh label). Spending the
    smaller sibling burns the shared nullifier and locks the larger one for good (withdraw and ragequit share the spent
    set). `prepareWithdrawal` refuses a note when another deposit with the same precommitment holds a larger value
    (`NOTE_SHADOWED`); spending the largest sibling never loses value, so the planter only donates. `recoverNotes` still
    lists every sibling. A contract-level refusal of reused precommitments (0xbow's `usedPrecommitments`) would turn the
    attack into a deposit denial of service instead; that contract change is an owner decision, not made here.
18. **Recovery extends past `maxIndex` (GPZK-04).** `maxIndex` is now the minimum window. The scan continues until
    `RECOVERY_GAP` (20) unused indices follow the highest used one, inside one seed access, and throws
    `RECOVERY_INCOMPLETE` at `scanLimit` (default 65,536) instead of returning a `nextIndex` that may be in use. Before,
    notes past index 199 were silently omitted and `nextIndex` could point at a used index, so the next deposit would
    share a nullifier with an existing note. Holes larger than the gap (indices allocated out of order) need a larger
    `gap` option.
19. **Relay replies are not settlement (GPZK-05).** `relay()` is unchanged (returns the hash) and documented as
    submission evidence. `relayWithStatus()` keeps the relayer's `confirmed`/`pending` and fails closed on anything
    else. `findSettledWithdrawal(synced, prepared)` returns the synced `Withdrawn` event that matches the prepared
    nullifier, change commitment, value, recipient and fee; only that is settlement evidence.
20. **Seed backup passphrase is NFKC-normalized (GPZK-06).** `exportSeedEncrypted` derives from the NFKC form (as the
    other passphrase KDFs in the repo do). `importSeedEncrypted` tries the NFKC form, then the raw string when it
    differs, so v1 backups made before this change still open. Format unchanged (`v: 1`).
21. **`minCrowd` is validated (GPZK-07).** NaN, negative, fractional, infinite or non-number values made the crowd gate
    pass silently; they are now `INVALID_INPUT`.
22. **SP-PAY announcement asset binding (GPZK-08).** New optional `PrepareWithdrawArgs.asset` (`pool.ASSET()`, zero
    for native) is passed to `validateSpPayAnnounce`, so a proof is not bound to an announcement the contract rejects.
    Optional for compatibility; callers should always pass it.
23. **Crowd estimate excludes impossible sources (GPZK-09).** Labels with a ragequit (the label's note chain ended) and,
    for an ASP withdrawal, labels outside the chosen set no longer count toward the crowd gate.
24. **SP-EXIT self-submitter hygiene (GPZK-10).** A self-submitted SP-EXIT from the note's depositor or a forbidden
    address re-links the exit through `msg.sender`; it is now `BAD_SUBMITTER`. Existing tests that self-submitted from
    the depositor incidentally now use a fresh address.
25. **Change-note ragequit needs an acknowledgement (GPZK-13).** Ragequit publishes the note's commitment; for a change
    note that is the `newCommitment` of the withdrawal that created it, so the earlier SP-EXIT destination or SP-PAY
    payment becomes linked to the depositor. `prepareRagequit(note, { synced })` now refuses a change note unless
    `acknowledgeRelink: true` (`RELINK_UNACKNOWLEDGED`). The guard needs `synced`; calls without it keep the old
    behaviour for compatibility (making `synced` mandatory is an API decision for the owner).
26. **Explicit SP-PAY fee liability (GPZK-14).** The pool pays `net = withdrawnValue - relayerFee`, so a payer who set
    `withdrawnValue` to the invoice amount made the seller bear the fee, unless they grossed up by hand. It was never
    silent: the SP-PAY announcement must state the net, or `prepareWithdrawal` fails with `INVALID_INPUT`. But no API
    stated the liability. `planPaymentAmounts(amount, fee,
    'sender' | 'recipient', maxFeeBps)` returns `withdrawnValue`, `net` and `fee` with the liability explicit and the
    contract's fee cap applied to the withdrawn value. The fee is locked at authorization because `context` binds it
    into the proof. The P13 randomized 900..3199 ppm service fee is not implemented in the ZK pool: the contracts have
    no fee recipient other than the relayer, so adding one is a settlement-authority change for the owner to decide.
27. **Stale-index deposit check (GPZK-15).** `planDeposit` takes an optional `synced` mirror and refuses an index whose
    precommitment is already deposited (a stale cached `nextIndex` or an old backup), because both notes would share one
    nullifier. Two devices planning the same index before either deposit is mined remain undetectable client-side; an
    index-reservation scheme (for example per-device index ranges) is an open design item.
28. **Fuzz-found input validation (FSL-1..5, fuzz-sdk-light seed 20261209).** `inField` now returns false for
    non-bigints (FSL-1). `toCalldataProof` refuses non-array shapes with `INVALID_INPUT` instead of indexing strings or
    throwing `TypeError` (FSL-2). Proof coordinates in `toCalldataProof` and `parseProofWire` are bounded by the BN254
    base field `q` (new export `BN254_BASE_FIELD`), not the scalar field `p`; public signals stay bounded by `p`
    (FSL-3: valid proofs with a coordinate in `[p, q)` were refused; the on-chain precompiles accept them). A malformed
    `expectedAsset` or token is `INVALID_INPUT` instead of a viem error, checked before any elliptic-curve work
    (FSL-4, FSL-5). The `wire.test.ts` bound check moved from `p` to `q` accordingly.
29. **Event addresses are checksummed at ingestion (FSS-1, fuzz-sdk-state seed 20261209).** `SyncedPool.append` now
    normalises `depositor`, `recipient` and `aspPublisher` with `getAddress` (malformed: `INVALID_INPUT`, before the
    mirror changes), and the SP-EXIT guard checksums the depositor again. Before, a custom `PoolRpc` reporting a
    lowercase depositor bypassed SP-SDK-7 (an SP-EXIT to the depositor was prepared without `BAD_RECIPIENT`) and the
    GPZK-10 self-submitter check. The bundled `viemPoolRpc` already checksummed, so only custom transports were exposed.
30. **`restoreNotes` validates records (FSS-2).** It applies the same v1 `NoteRecord` schema as `openNotes` and fails
    closed with `INVALID_INPUT`. Before, non-canonical values (`"0x10"`, `"0123"`) restored silently, out-of-schema
    fields (`spent: "false"`, `leafIndex: -1`, `label >= p`) produced an altered note, and other malformed input threw
    untyped `SyntaxError`/`TypeError`/viem errors. Every record `openNotes` ever returned satisfies the schema, so no
    stored v1 note becomes unrestorable.
31. **N7 and SP-RQ `whoSees` name the change-note link (GP-ZK-FINAL privacy-1, disclosure half of GPZK-13).** Spec N7
    says only that SP-RQ re-links. Ragequitting a change note opens the leaf an earlier withdrawal emitted
    (`Withdrawn.newCommitment`), so the public can join the depositor to that withdrawal's recipient and value. `LIMIT_COPY.N7`
    now says so, and `SP_OPTION_INFO['SP-RQ'].whoSees.public` adds `earlier-withdrawal-from-this-deposit`. The dormant
    `ShieldedPoolDisclosure` carries the same N7 text. The guard half stays opt-in (`RELINK_UNACKNOWLEDGED` when `synced`
    is passed; mandatory `synced` is owner decision D-4).
