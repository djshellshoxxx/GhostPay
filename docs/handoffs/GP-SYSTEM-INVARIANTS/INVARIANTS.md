# GP-SYSTEM-INVARIANTS Invariant Catalog (MR-01..MR-16 Applied)

Executable checks live in `apps/web/src/test/system-invariants/model/invariants.ts`.

## Straightforward Invariants (Verified in Model + Critical-Guard Mutation Suite)

| ID | Stage(s) | Invariant Statement | Classification |
|---|---|---|---|
| `INV-01` | 1 | Active session spending, viewing, and signing scalars are pairwise distinct. | `STRAIGHTFORWARD` |
| `INV-02` | 1 | `session.revision` is monotonically non-decreasing across all non-crash transitions. | `STRAIGHTFORWARD` |
| `INV-03` | 1, 4, 11, 12 | While `session.mode === 'suspended'`, active signing, invoice creation, receipt signing, sweep signing, secret export, and backup waiver fail closed. | `STRAIGHTFORWARD` |
| `INV-04` | 2, 3 | Unverified sole-copy seller keys are never overwritten by vault unlock (sync or two-phase `begin_unlock_vault` -> `finish_unlock_vault`) unless verified external backup or matching durable `persistedVault` exists, or `replaceUnsavedKeys=true` (`MR-02`, `MR-09`). | `STRAIGHTFORWARD` |
| `INV-05` | 2 | Deleting a saved vault record never disarms the session's sticky `authority.vaultStepUpRecordId` requirement (`L1-02`, `MR-02`). | `STRAIGHTFORWARD` |
| `INV-06` | 3 | Downloading a keystore file sets `authority.external` to `unverified` (never `verified`) until reopened and cryptographically matched (`GP-PAGES-02`). | `STRAIGHTFORWARD` |
| `INV-07` | 4, 10 | Every signed invoice conserves `gross === net + fee` with positive amounts matching the 25 bps router schedule, matches linked observations, and emits no memo/line-items when `minimalMetadata === true` (`MR-11`). | `STRAIGHTFORWARD` |
| `INV-08` | 5 | Both `approve_disclosure` AND `begin_payment_attempt` require mounted, presentation-allowed, revision-current wallet disclosure state whose wall and monotonic clocks have neither regressed nor reached `120_000 ms` (`MR-07`). | `STRAIGHTFORWARD` |
| `INV-09` | 6, 7, 12 | Every payment `broadcast_tx` is preceded by a durable attempt journal `idb_commit` (durable IDB store `ghostpay.wallet-attempts.idb.v1` + mirror), and every sweep `broadcast_tx` is preceded by a durable sweep lock `storage_write` (`MR-13`). | `STRAIGHTFORWARD` |
| `INV-10` | 6 | At most one active attempt record exists per composite `(chainId, account, actionKey)` tuple and total records never exceed `128` (`MR-12`). | `STRAIGHTFORWARD` |
| `INV-11` | 6, 7 | Once an attempt reaches `status === 'submitted'` with `hash`, its `hash` is immutable and never overwritten or reverted by later callbacks (`P0-HASH`, `REC-P0-02`). | `STRAIGHTFORWARD` |
| `INV-12` | 6, 7 | `removeUnsentAttempt` never deletes a `submitted` attempt or an attempt whose wallet provider was already invoked (`providerInvoked === true`, preserved across crash/restart, `MR-05`). | `STRAIGHTFORWARD` |
| `INV-13` | 6, 8 | Clearing an attempt requires `confirmed === true` and is refused while any returned hash is still unsaved (`JRNL-L4`). | `STRAIGHTFORWARD` |
| `INV-14` | 8 | An attempt's observed `nonce` is set at most once; linked replacements are distinct from the original hash, bound to `(chainId, account, nonce)`, and capped at `8`; pure `resolveSubmittedModel` classifies mined/pending/replaced outcomes cleanly (`MR-01`). | `STRAIGHTFORWARD` |
| `INV-15` | 8 | Non-canonical receipts (block hash mismatch at receipt height) never produce a `confirmed` or `reverted` resolution. | `STRAIGHTFORWARD` |
| `INV-16` | 9 | Scanner checkpoints never advance across dual-RPC disagreement, while `reconciliationVaultUnreadable === true` (`LATE-M1`), below `persistenceFloor`, or past `pinnedRetryBlock` (`MR-08`). | `STRAIGHTFORWARD` |
| `INV-17` | 10 | At most one non-tombstoned live observation may be linked to any registered invoice; quarantined/pending links hold reservation (`LATE-LM1`). | `STRAIGHTFORWARD` |
| `INV-18` | 10, 11 | Every bound signed receipt binds a verified router observation, rejects `lateAccepted` payments (`OD-1`), and matches invoice & observation `chainId`, `asset`, `netMinorUnits`, `txHash`, `stealthAddress`, `metaAddress`, and `signerPublicKey` (`MR-10`). | `STRAIGHTFORWARD` |
| `INV-19` | 12 | When `sweepJournalBroken === true`, neither `begin_sweep` nor `resolve_sweep` may succeed (`MR-16`); total sweep locks never exceed `64` (`MR-04`); direct sweeps require `nonce` (`MR-15`); relayed locks never become `replaced`; `otherHashes <= 3` (`MR-03`). | `STRAIGHTFORWARD` |
| `INV-20` | 1-12 | Crash/restart discards volatile in-memory state (session keys, pending disclosures, pending async vault ops, sweep mirror lag, uncommitted returned hashes) while preserving durable IDB vault, committed attempts, `providerInvoked` uncertainty, reconciliation, and sweep locks (`MR-05`, `MR-06`, `MR-09`). | `STRAIGHTFORWARD` |

## Ambiguous / High-Complexity Invariants (`FABLE_REVIEW_REQUIRED`)

| ID | Stage(s) | Resolution Status | Summary | Source References |
|---|---|---|---|---|
| `FABLE-INV-01` | 9, 12 | `specified in FABLE_RESOLUTION.md, fix pending WP-1` | Cross-process `localStorage` linearizability gap for synchronous sweep lock journal (`REC-P1-03`) and scan checkpoint CAS (`INV-C08`). | `apps/web/src/lib/sweepAttemptJournal.ts:7-18`, `apps/web/src/lib/scanClient.ts:950-980` |
| `FABLE-INV-02` | 5, 7 | `specified in FABLE_RESOLUTION.md, fix pending WP-2` | Post-disclosure / pre-broadcast TOCTOU window in `sendPayment`: `guardRouterPayment`, `assertBufferStillSufficient`, and `simulateCall` run before the disclosure + lock wait (`INV-C02`). | `apps/web/src/lib/payExec.ts:325-352`, `apps/web/src/lib/wallet.ts:561-609` |
| `FABLE-INV-03` | 10, 11 | `specified in FABLE_RESOLUTION.md, fix pending WP-4` (`OD-1: No` for late-accepted) | Policy/invariant conflict between settlement reconciliation (`blockTimestamp < expiresAt`) and wall-clock receipt binding (`receipts.ts:95`) for on-time payments scanned after expiry (`INV-C01`); late-accepted payments do not receive a bound receipt per owner decision `OD-1`. | `apps/web/src/lib/receipts.ts:90-96`, `apps/web/src/components/ReceiptPanel.tsx:161,192` |
| `FABLE-INV-04` | 2, 3 | `specified in FABLE_RESOLUTION.md, fix pending WP-3` | Async scrypt window in `unlockEncryptedVault` -> `importKeystore` vs concurrent cross-tab vault deletion (`INV-C07`). | `apps/web/src/lib/keyVault.ts:345-362,385-400`, `apps/web/src/lib/session.ts:578-595` |
| `FABLE-INV-05` | 8 | `specified in FABLE_RESOLUTION.md, fix pending WP-5` | `attemptStatus.ts:166` early `pending` return when original tx remains in mempool and `accountNonce <= nonce` masks linked replacement txs (`INV-C03`). | `apps/web/src/lib/attemptStatus.ts:126-175` |
| `FABLE-INV-06` | 9, 10 | `specified in FABLE_RESOLUTION.md, fix pending WP-6` | Interaction between `!resumed` `retryFrom` floor clamp (`scanClient.ts:620,798`) and unreadable reconciliation vault checkpoint blocking (`LATE-M1`). | `apps/web/src/lib/scanClient.ts:613-623,785-800`, `docs/engineering/SECURITY_FINDINGS.md:31` |
