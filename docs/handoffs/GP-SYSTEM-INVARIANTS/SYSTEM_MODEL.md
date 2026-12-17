# GP-SYSTEM-INVARIANTS Preliminary Independent System Model

Executable implementation: `apps/web/src/test/system-invariants/model/{types,transitions,invariants,index}.ts` (test-only, zero production imports, derived from authoritative specs under `docs/`).

## 1. Sub-Machine States

| Domain | States | Uncertain States | Terminal States |
|---|---|---|---|
| Session (`ModelSession`) | `empty`, `active`, `suspended` (with monotonic `revision` and `ModelCustody`) | `suspended` (sole-copy retained; active authority revoked) | `empty` (via `clear_session` or `crash_and_restart`) |
| Encrypted Vault (`persistedVault`) | `absent`, `stored(id, metaAddress, passphraseHash)` | Cross-tab deletion during async scrypt unlock (`FABLE-INV-04`) | Deleted (`absent`) via CAS `delete(expected)` |
| Backup Custody (`ModelCustody`) | `external: none \| unverified \| verified`; `vaultStored: boolean`; `vaultRecordId` (L1-02 sticky) | `external: unverified` (downloaded, not yet reopened & matched) | `external: verified` (immutable until session cleared) |
| Invoice (`ModelInvoice`) | `issued(expiresAt)` -> `payable(now < expiresAt)` / `expired(now >= expiresAt)` | Late payment broadcast near `expiresAt` | `expired` (for new payer sends; seller reconciliation may still observe late confirmation) |
| Wallet Disclosure (`ModelWalletAuth`) | `unmounted`, `mounted(allowed=false\|true)`, `pending(id, revision, clocks)`, `approved(id, revision, clocks)` | Pending wallet prompt after `eth_sendTransaction` handoff | `revoked` / `expired` (`>= 120s` or clock regression) |
| Durable Payment Attempt (`ModelAttemptRecord`) | `unknown` (pre-broadcast durable claim), `submitted(hash, nonce?, replacements[])` | `unknown` (handoff started, no hash), `unsavedReturnedHash` (hash in memory awaiting IDB/mirror), `not-found`, `pending`, `rpc-error` | `confirmed`, `reverted`, `replaced` (canonical mined), `nonce-consumed`, `mismatch`, or explicitly confirmed-cleared |
| Scanner & Checkpoint (`ModelScannerState`) | `checkpointNextBlock`, `checkpointLastHash`, `persistenceFloor`, `dualRpcDisagreement` | `dualRpcDisagreement = true` (checkpoint frozen) | N/A (continuous monotone progress subject to reorg rollback) |
| Settlement Reconciliation (`ModelObservation`) | `pending-at-scan`, `verified-at-scan`, `unverified-at-scan`, `invalidated-after-reorg` | `pending-at-scan`, `unverified-at-scan` (quarantined; invoice remains reserved) | `verified-at-scan` + linked, or `invalidated-after-reorg` tombstone (saturated read-only at `> 2000`) |
| Receipt (`ModelReceiptRecord`) | `unissued`, `bound_signed` | N/A (offline cryptographic artifact; settlement finality rests on verified scan/chain facts) | `bound_signed` (immutable) |
| Sweep Lock (`ModelSweepLock`) | `submitted`, `unknown-after-handoff`, `included`, `reverted`, `expired`, `refused`, `replaced`, plus `sweepJournalBroken` latch | `submitted`, `unknown-after-handoff`, `sweepJournalBroken = true` | `included`, `reverted`, `expired`, `refused`, `replaced` |
| Recovery Export (`recoveryExports`) | `unexported`, `exported(reauthenticated=true)` | N/A | Immutable offline export artifact |

## 2. Allowed Transitions, Preconditions, Authorization & Durable Evidence

| Transition | Preconditions | Authorization Required | Durable Evidence | External Effects |
|---|---|---|---|---|
| `generate_session` / `import_session` | Pairwise distinct spend/view/sign scalars | Local user action | None (in-memory `SecretBox`) | None |
| `suspend_session` | Any mode | Idle timer or manual lock | None; increments `revision`, wipes async copies | None |
| `mark_keystore_downloaded` | Session loaded | Active or backup guard | None (`external` becomes `unverified` unless already `verified`) | `file_download` |
| `verify_downloaded_backup` | Session loaded (active or suspended) | Reopen file + exact key match | Updates `external = verified` | None |
| `save_vault` | Session loaded; `capturedRevision === session.revision`; no existing vault | L1-02 step-up passphrase if `vaultRecordId` already set | IDB atomic `putIfEmpty` with `stillCurrent` abort | `idb_commit` |
| `unlock_vault` | Persisted vault exists; passphrase matches; if loaded keys unverified, requires `replaceUnsavedKeys=true` | Vault passphrase + sole-copy confirmation if needed | Reads IDB vault; arms `vaultRecordId` & `vaultStored=true` | None |
| `delete_vault` | Persisted vault equals `expectedVaultId` | Vault passphrase if vault matches loaded `metaAddress` | Atomic IDB CAS delete; `vaultStored=false`, step-up stays armed | `idb_commit` |
| `create_invoice` | Session `active`; `gross === net + fee`; `minimalMetadata => !hasMemoOrItems` | Active session signing key | Signed canonical invoice | None |
| `request_disclosure` -> `approve_disclosure` | Mounted, allowed, no pending prompt, wall & monotonic clocks non-regressed and `< 120s` | User approval on exact frozen request JSON | None (ephemeral revision-bound approval) | `wallet_prompt` |
| `begin_payment_attempt` | Valid unexpired invoice; connected wallet matches chain; valid current approval; no existing attempt for `actionKey`; `< 128` records | Current disclosure approval + live wallet check | Durable IDB `unknown` record committed BEFORE provider call | `idb_commit`, then `broadcast_tx` |
| `finish_payment_attempt` | Attempt exists; if already `submitted`, hash must equal existing hash | None (returned wallet evidence never blocked by session change) | IDB + mirror update (or in-memory `unsavedReturnedHash` + `beforeunload` guard if storage fails) | `idb_commit` (when storage succeeds) |
| `remove_unsent_attempt` | Attempt `status === 'unknown'` AND `!providerInvoked` | Internal pre-call failure rollback only | Removes exact unsent record | `idb_commit` |
| `clear_attempt` | `confirmed === true` AND `!unsavedReturnedHash` | Explicit user confirmation | Removes record from durable journal | `idb_commit` |
| `scan_page` / `reorg_from` | Dual-RPC agreement required to advance checkpoint; reorg lowers `persistenceFloor` & tombstones affected records | Viewing key (no network inside worker) | Checkpoint CAS + reconciliation vault CAS | `rpc_read` |
| `confirm_reconciliation_match` | `verified-at-scan` + `viaRouter`; exact chain/asset/net match; invoice unreserved; `acceptLate` if `blockTimestamp >= expiresAt`; tombstones `<= 2000` | Seller action (explicit `acceptLate` for late payments) | Encrypted IDB reconciliation vault CAS | `idb_commit` |
| `issue_bound_receipt` | Active session; verified router observation; exact signer/metaAddress/chain/asset/net match; expiry policy (`FABLE-INV-03`) | Active session signing key + user sign consent | Signed receipt JSON | None |
| `begin_sweep` | Active session; `!sweepJournalBroken`; safe destination; no unresolved lock (except direct `unknown-after-handoff` same-nonce replacement `< 3` `otherHashes`) | Vault step-up (L1-02) + tx/typed-data review | Durable `localStorage` sweep lock written before handoff | `storage_write`, `broadcast_tx` |
| `export_stealth_key` | Active session; `targetIsEoa` (`eth_getCode === '0x'`); `keyMatchesAddress` | Mandatory Spec 18 credential re-authentication | Encrypted stealth export file | `file_download` |
| `crash_and_restart` | Any state | Simulated abrupt termination | Clears volatile memory (session, pending disclosures, unsaved in-memory hashes); retains committed IDB vault/journal/reconciliation and durable `localStorage` sweep locks | None |

## 3. Cancellation Semantics

- **Wallet disclosure / connection / signature:** `AbortSignal`, `accountsChanged`, `chainChanged`, `disconnect`, presentation hide, unmount, or `120s` timeout increment `walletAuth.revision`, clean timers/listeners, and reject pending work immediately.
- **Session operations:** `suspend_session` and `clear_session` increment `session.revision` and wipe tracked async secret buffers; any in-flight `save_vault`, `importKeystore`, `verifyDownloadedBackup`, or `export_stealth_key` fails closed on its post-await guard.
- **Post-handoff non-cancellability:** Once `eth_sendTransaction` or `eth_sendRawTransaction` / relayer submit is invoked, browser cancellation cannot recall the transaction; the durable attempt/sweep lock remains active until resolved on-chain or explicitly confirmed-cleared.
