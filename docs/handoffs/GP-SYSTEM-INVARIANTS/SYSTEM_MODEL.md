# GP-SYSTEM-INVARIANTS Independent System Model (MR-01..MR-16 Applied)

Executable implementation: `apps/web/src/test/system-invariants/model/{types,transitions,invariants,index}.ts` (test-only, zero production imports, derived from authoritative specs under `docs/` and `docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_RESOLUTION.md`).

## 1. Sub-Machine States

| Domain | States | Uncertain States | Terminal States |
|---|---|---|---|
| Session (`ModelSession`) | `empty`, `active`, `suspended` (with monotonic `revision` and split `authority` / `cache` `ModelCustody`) | `suspended` (sole-copy retained; active authority revoked); stale tab cache when `persistedVault` deleted cross-tab (`MR-02`) | `empty` (via `clear_session` or `crash_and_restart`) |
| Encrypted Vault (`persistedVault`) | `absent`, `stored(id, metaAddress, passphraseHash)`, `pendingVaultSave`, `pendingVaultUnlock` (`MR-09`) | Cross-tab deletion during async scrypt unlock (`FABLE-INV-04`, `begin_unlock_vault` .. `finish_unlock_vault`) | Deleted (`absent`) via CAS `delete(expected)` |
| Backup Custody (`ModelCustody`) | `authority` (`external: none \| unverified \| verified`, `vaultStepUpRecordId` L1-02 sticky, `waived`) + tab `cache` (`vaultRecordId`, `vaultStored`) (`MR-02`) | `authority.external: unverified`; `cache.vaultStored: true` while `persistedVault === undefined` | `authority.external: verified` (immutable until session cleared) |
| Invoice (`ModelInvoice`) | `issued(expiresAt)` -> `payable(now < expiresAt)` / `expired(now >= expiresAt)` conserving `25 bps` router split (`MR-11`) | Late payment broadcast near `expiresAt` | `expired` (for new payer sends; seller reconciliation may still observe late confirmation) |
| Wallet Disclosure (`ModelWalletAuth`) | `unmounted`, `mounted(allowed=false\|true)`, `pending(id, revision, clocks)`, `approved(id, revision, clocks)` | Pending wallet prompt (`MR-07` validates clock/abort/revision at `approve_disclosure` and admission) | `revoked` / `expired` (`>= 120s` or clock regression) |
| Durable Payment Attempt (`ModelAttemptRecord`) | `unknown` (`durableStatus`), `submitted(hash, nonce?, replacements[])`, pure `resolveSubmittedModel` classifier (`MR-01`) | `unknown` with `providerInvoked=true` after crash (`MR-05`), `unsavedReturnedHash` (`durableStatus: 'unknown'`), `not-found`, `pending`, `rpc-error` | `confirmed`, `reverted`, `replaced` (canonical mined), `nonce-consumed`, `mismatch`, or explicitly confirmed-cleared |
| Scanner & Checkpoint (`ModelScannerState`) | `checkpointNextBlock`, `checkpointLastHash`, `anchorless`, `persistenceFloor`, `pinnedRetryBlock`, `resumed`, `reconciliationVaultUnreadable`, `dualRpcDisagreement` (`MR-08`) | `dualRpcDisagreement = true`, `reconciliationVaultUnreadable = true` (`LATE-M1`), `anchorless = true` (`INV-C05`), or pinned at `pinnedRetryBlock` | N/A (continuous monotone progress subject to reorg rollback) |
| Settlement Reconciliation (`ModelObservation`) | `pending-at-scan`, `verified-at-scan`, `unverified-at-scan`, `invalidated-after-reorg` | `pending-at-scan`, `unverified-at-scan` (quarantined; invoice remains reserved) | `verified-at-scan` + linked, or `invalidated-after-reorg` tombstone (saturated read-only at `> 2000`) |
| Receipt (`ModelReceiptRecord`) | `unissued`, `bound_signed(observationId, metaAddress, signerPublicKey)` (`MR-10`) | N/A (offline cryptographic artifact; `OD-1` forbids receipts for `lateAccepted` payments) | `bound_signed` (immutable) |
| Sweep Lock (`ModelSweepLock`) | Shared durable `sweepLocks` + tab cache `sweepTabLocks` (`sweepTabMirrorStale`), statuses `submitted`, `unknown-after-handoff`, `included`, `reverted`, `expired`, `refused`, `replaced`, plus `sweepJournalBroken` (`MR-03/04/15/16`) | `submitted`, `unknown-after-handoff`, `sweepTabMirrorStale = true`, `sweepJournalBroken = true` | `included`, `reverted`, `expired`, `refused`, `replaced` (direct only) |
| Recovery Export (`recoveryExports`) | `unexported`, `exported(reauthenticated=true)` | N/A | Immutable offline export artifact |

## 2. Allowed Transitions, Preconditions, Authorization & Durable Evidence

| Transition | Preconditions | Authorization Required | Durable Evidence | External Effects |
|---|---|---|---|---|
| `generate_session` / `import_session` | Pairwise distinct spend/view/sign scalars | Local user action | None (in-memory `SecretBox`) | None |
| `suspend_session` | Any mode | Idle timer or manual lock | None; increments `revision`, wipes async copies | None |
| `mark_keystore_downloaded` | Session loaded | Active or backup guard | None (`authority.external` becomes `unverified` unless already `verified`) | `file_download` |
| `verify_downloaded_backup` | Session loaded (active or suspended) | Reopen file + exact key match | Updates `authority.external = verified` | None |
| `begin_save_vault` -> `finish_save_vault` / `save_vault` | Session loaded; `capturedRevision === session.revision`; no existing vault | L1-02 step-up passphrase if `vaultStepUpRecordId` already set | IDB atomic `putIfEmpty` with post-await `stillCurrent` check (`MR-09`) | `idb_commit` |
| `begin_unlock_vault` -> `finish_unlock_vault` / `unlock_vault` | Persisted vault exists & still present at finish (`verifyVaultPresentAtFinish`); passphrase matches; if loaded keys lack verified external backup or matching durable `persistedVault`, requires `replaceUnsavedKeys=true` (`MR-02/09`) | Vault passphrase + sole-copy confirmation if needed | Reads IDB vault; arms `authority.vaultStepUpRecordId` & `cache.vaultStored=true` | None |
| `delete_vault` | Persisted vault equals `expectedVaultId`; `crossTab` simulates external delete leaving Tab 1 cache stale | Vault passphrase if loaded keys match and same-tab | Atomic IDB CAS delete; `authority.vaultStepUpRecordId` stays armed (`L1-02`) | `idb_commit` |
| `create_invoice` | Session `active`; `gross === net + fee`; `fee === expectedRouterFee(gross)`; `minimalMetadata => !hasMemoOrItems` (`MR-11`) | Active session signing key | Signed canonical invoice | None |
| `request_disclosure` -> `approve_disclosure` | Mounted, allowed, no pending prompt, wall & monotonic clocks non-regressed and `< 120s`, revision current (`MR-07`) | User approval on exact frozen request JSON | None (ephemeral revision-bound approval) | `wallet_prompt` |
| `begin_payment_attempt` | Valid unexpired invoice; connected wallet matches chain; valid current approval; unique per `(chainId, account, actionKey)` (`MR-12`); `< 128` records | Current disclosure approval + live wallet check | Durable `unknown` (`durableStatus`) record committed BEFORE provider call (`INV-09`) | `idb_commit`, then `broadcast_tx` |
| `finish_payment_attempt` / `retry_unsaved_attempts` | Attempt exists; if already `submitted`, hash immutable | None | IDB + mirror update (`durableStatus -> 'submitted'`) or in-memory `unsavedReturnedHash` | `idb_commit` |
| `remove_unsent_attempt` | Attempt `status === 'unknown'` AND `!providerInvoked` (even post-crash `MR-05`) | Internal pre-call failure rollback only | Removes exact unsent record | `idb_commit` |
| `clear_attempt` | `confirmed === true` AND `!unsavedReturnedHash` | Explicit user confirmation | Removes record from durable journal | `idb_commit` |
| `resolve_submitted_chain` | Attempt `hash !== undefined`; evaluates pure `resolveSubmittedModel` (`MR-01`) | None (read-only verification) | Updates `observedOutcome` / `reorged` | `rpc_read` |
| `scan_page` / `reload_scanner_cursor` / `reorg_from` | Dual-RPC agreement AND `!reconciliationVaultUnreadable` required; clamps against `persistenceFloor` & `pinnedRetryBlock`; models anchorless reload (`MR-08`) | Viewing key (no network inside worker) | Checkpoint CAS + reconciliation vault CAS | `rpc_read` |
| `confirm_reconciliation_match` | `verified-at-scan` + `viaRouter`; exact chain/asset/net match; invoice unreserved; `acceptLate` if `blockTimestamp >= expiresAt`; tombstones `<= 2000` | Seller action | Encrypted IDB reconciliation vault CAS | `idb_commit` |
| `issue_bound_receipt` | Active session; `verified-at-scan` + `viaRouter`; `!lateAccepted` (`OD-1`, `MR-10`); exact metaAddress/signer/chain/asset/net/tx/stealth match | Active session signing key + user sign consent | Signed receipt JSON | None |
| `begin_sweep` / `resolve_sweep` | Active session; `!sweepJournalBroken` on BOTH begin AND resolve (`MR-16`); direct requires `nonce` (`MR-15`); `< 64` locks (`MR-04`); replaced excluded on relayed | Vault step-up (L1-02) + tx/typed-data review | Durable sweep lock written BEFORE `broadcast_tx` (`INV-09`/`MR-13`) | `storage_write`, `broadcast_tx` |
| `export_stealth_key` | Active session; `targetIsEoa`; `keyMatchesAddress` | Mandatory Spec 18 re-auth | Encrypted stealth export file | `file_download` |
| `crash_and_restart` | Any state (`MR-05/06`) | Simulated abrupt termination | Clears volatile session, async vault ops, disclosures, mirror lag, and uncommitted hashes while retaining `providerInvoked` uncertainty and durable IDB/storage | None |

## 3. Cancellation Semantics

- **Wallet disclosure / connection / signature:** `AbortSignal`, `accountsChanged`, `chainChanged`, `disconnect`, presentation hide, unmount, clock regression, or `120s` timeout increment `walletAuth.revision` and invalidate approval (`MR-07`).
- **Session & async vault operations:** `suspend_session` and `clear_session` increment `session.revision` and abort pending `save_vault` / `unlock_vault` / key operations on post-await `stillCurrent` checks (`MR-09`).
- **Post-handoff non-cancellability:** Once wallet send or sweep submit is invoked, browser cancellation/crash cannot recall the transaction (`providerInvoked: true` survives crash, `MR-05`); durable records remain active until resolved on-chain or explicitly cleared with confirmation.
