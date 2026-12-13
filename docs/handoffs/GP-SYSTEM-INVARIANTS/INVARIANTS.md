# GP-SYSTEM-INVARIANTS Invariant Catalog

Executable checks live in `apps/web/src/test/system-invariants/model/invariants.ts`.

## Straightforward Invariants (Implemented & Verified)

| ID | Stage(s) | Invariant Statement | Classification |
|---|---|---|---|
| `INV-01` | 1 | Active session spending, viewing, and signing scalars are pairwise distinct. | `STRAIGHTFORWARD` |
| `INV-02` | 1 | `session.revision` is monotonically non-decreasing across all non-crash transitions. | `STRAIGHTFORWARD` |
| `INV-03` | 1, 4, 11, 12 | While `session.mode === 'suspended'`, active signing, invoice creation, receipt signing, sweep signing, secret export, and backup waiver fail closed. | `STRAIGHTFORWARD` |
| `INV-04` | 2, 3 | Unverified sole-copy seller keys (`verified === false`) are never overwritten by vault unlock without explicit `replaceUnsavedKeys=true`. | `STRAIGHTFORWARD` |
| `INV-05` | 2 | Deleting a saved vault record never disarms the session's `vaultRecordId` step-up requirement (L1-02). | `STRAIGHTFORWARD` |
| `INV-06` | 3 | Downloading a keystore file sets custody to `unverified` (never `verified`) until reopened and cryptographically matched (`GP-PAGES-02`). | `STRAIGHTFORWARD` |
| `INV-07` | 4 | Every signed invoice conserves `gross === net + fee` in exact integer minor units and emits no memo/line-items when `minimalMetadata === true`. | `STRAIGHTFORWARD` |
| `INV-08` | 5 | Payment admission requires a mounted, presentation-allowed, revision-current wallet disclosure approval whose wall and monotonic clocks have neither regressed nor reached `120_000 ms`. | `STRAIGHTFORWARD` |
| `INV-09` | 6, 7 | Every payment `broadcast_tx` is preceded by a durable attempt journal `idb_commit` in strict order. | `STRAIGHTFORWARD` |
| `INV-10` | 6 | At most one active attempt record exists per `(chainId, account, actionKey)` and total records never exceed `128`. | `STRAIGHTFORWARD` |
| `INV-11` | 6, 7 | Once an attempt reaches `status === 'submitted'` with `hash`, its `hash` is immutable and never overwritten or reverted by later callbacks (`P0-HASH`, `REC-P0-02`). | `STRAIGHTFORWARD` |
| `INV-12` | 6, 7 | `removeUnsentAttempt` never deletes an attempt whose wallet provider was already invoked or whose status is `submitted` (`QA-5`, `REV-I5`). | `STRAIGHTFORWARD` |
| `INV-13` | 6, 8 | Clearing an attempt requires `confirmed === true` and is refused while any returned hash is still unsaved (`JRNL-L4`). | `STRAIGHTFORWARD` |
| `INV-14` | 8 | An attempt's observed `nonce` is set at most once; linked replacements are distinct from the original hash, bound to `(chainId, account, nonce)`, and capped at `8`. | `STRAIGHTFORWARD` |
| `INV-15` | 8 | Non-canonical receipts (block hash mismatch at receipt height) never produce a `confirmed` or `reverted` resolution. | `STRAIGHTFORWARD` |
| `INV-16` | 9 | Scanner checkpoints never advance across a dual-RPC disagreement. | `STRAIGHTFORWARD` |
| `INV-17` | 10 | At most one non-tombstoned live observation may be linked to any registered invoice; quarantined/pending links hold reservation (`LATE-LM1`). | `STRAIGHTFORWARD` |
| `INV-18` | 11 | Every bound signed receipt matches its invoice's `chainId`, `asset`, `netMinorUnits`, and `signerPublicKey` identically. | `STRAIGHTFORWARD` |
| `INV-19` | 12 | When `sweepJournalBroken === true`, no new sweep may begin; direct sweep same-nonce replacements never exceed `MAX_OTHER_HASHES = 3`. | `STRAIGHTFORWARD` |
| `INV-20` | 1-12 | Crash/restart discards all volatile in-memory state (session keys, pending disclosures, unsaved in-memory hashes) while preserving durable IDB vault, committed attempts, reconciliation, and sweep locks. | `STRAIGHTFORWARD` |

## Ambiguous / High-Complexity Invariants (`FABLE_REVIEW_REQUIRED`)

| ID | Stage(s) | Summary & Why Fable Review May Be Required | Source References |
|---|---|---|---|
| `FABLE-INV-01` | 9, 12 | Cross-process `localStorage` linearizability gap for synchronous sweep lock journal (`REC-P1-03`) and scan checkpoint CAS: subtle crash/multi-process durability vs synchronous UI design trade-off. | `apps/web/src/lib/sweepAttemptJournal.ts:7-18`, `apps/web/src/lib/scanClient.ts:950-980` |
| `FABLE-INV-02` | 5, 7 | Post-disclosure / pre-broadcast TOCTOU window in `sendPayment`: `guardRouterPayment`, `assertBufferStillSufficient`, and `simulateCall` run before the up-to-120s disclosure + 20s lock wait and are not re-run inside `invoke()`. | `apps/web/src/lib/payExec.ts:325-352`, `apps/web/src/lib/wallet.ts:561-609` |
| `FABLE-INV-03` | 10, 11 | Policy/invariant conflict between settlement reconciliation (`blockTimestamp < expiresAt` + explicit `acceptLate`) and receipt binding (`receipts.ts:95` wall-clock `nowSeconds < expiresAt`), blocking signed receipts for on-time payments scanned after expiry and for late-accepted payments. | `apps/web/src/lib/receipts.ts:90-96`, `apps/web/src/components/ReceiptPanel.tsx:161,192` |
| `FABLE-INV-04` | 2, 3 | Async scrypt window in `unlockEncryptedVault` -> `importKeystore` vs concurrent cross-tab vault deletion: Tab 1 can mark keys `vaultStored=true, verified=true` after the vault was already deleted in Tab 2 until a subsequent `loadedKeysRecoverable` read. | `apps/web/src/lib/keyVault.ts:345-362,385-400`, `apps/web/src/lib/session.ts:578-595` |
| `FABLE-INV-05` | 8 | `attemptStatus.ts:166` early `pending` return when original tx remains in mempool and `accountNonce <= nonce` masks an already-linked pending replacement tx (`resolveReplacements` unreachable while original is pending). | `apps/web/src/lib/attemptStatus.ts:126-175` |
| `FABLE-INV-06` | 9, 10 | Interaction between `!resumed` `retryFrom` floor clamp (`scanClient.ts:620,798`) and unreadable reconciliation vault checkpoint blocking (`LATE-M1`): liveness vs missed-payment-safety under interrupted rescans and reorgs. | `apps/web/src/lib/scanClient.ts:613-623,785-800`, `docs/engineering/SECURITY_FINDINGS.md:31` |
