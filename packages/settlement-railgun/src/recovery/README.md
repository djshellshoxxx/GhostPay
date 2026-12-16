# RAILGUN recovery module (`src/recovery`)

Status: dormant. The RAILGUN adapter is off by default, and nothing here talks to a network by itself. All chain and SDK
access goes through ports that the caller implements. Testnets and synthetic data only (31337, 11155111, 84532; mainnet
is refused by `assertChainAllowed`).

This module answers one question: after local storage is lost, what does a RAILGUN wallet need to get back to a state
where spending is safe, and how do we refuse to spend until it is there?

It provides:

| Export | Purpose |
| --- | --- |
| `RAILGUN_RECOVERY_REQUIREMENTS` | What recovery needs, which items are secret, and which can be checked offline. |
| `buildInventory` / `encodeInventory` / `decodeInventory` | A typed recovery inventory, plus its digest-checked, versioned byte form. |
| `checkInventoryCompleteness` | Checks journal coverage and builds a per-chain scan plan (creation block or contract start block). |
| `assertRailgunSpendSafeguards` | The spend gate. It throws unless every condition holds. |
| `restoreRailgunWallet` | Storage-loss state machine: `restore-required -> balances-unverified -> reconciling -> restored`. |
| `RECOVERY_REASON_CODES`, `isRecoveryError` | Fixed reason strings mapped onto the closed `SettlementError` codes. |

## Offline vs online

RAILGUN balances are chain state. They are rebuilt by trial-decrypting every commitment on chain from the wallet's
start block. **No backup, inventory or offline tool can rebuild balances, notes, nullifier status or POI status.** An
offline utility can only check that the user holds the right secret and an intact inventory, and plan the online scan.

| Requirement id | Kind | Offline | What it is |
| --- | --- | --- | --- |
| `wallet-seed-backup` | secret | yes | BIP39 seed words + optional BIP39 password + derivation index. Never stored by this module. |
| `recovery-inventory` | local | yes | This module's inventory (fingerprint, creation blocks, scan heights, intent digests). |
| `intent-journal` | local | yes | The settlement-provider intent journal (write-ahead records). |
| `wallet-creation-blocks` | local | yes | Optional; only speeds up the scan. If missing, the scan starts at the contract start block and the result is flagged. |
| `engine-db-encryption-key` | secret | yes | Optional; only needed to reopen an engine DB that still exists. |
| `utxo-merkletree` | chain-state | no | Commitments, rebuilt from chain events or quick-sync. |
| `wallet-notes` | chain-state | no | Decrypted notes and balances, rebuilt by scanning `utxo-merkletree`. |
| `nullifier-status` | chain-state | no | Contract `nullifiers(treeNumber, nullifier)` and the `Nullified` events. |
| `txid-merkletree` | external-service | no | RAILGUN TXID tree; quick-sync/indexer by default. |
| `poi-status` | external-service | no | POI node status; enforced by the eligibility gate, not here. |

What an offline recovery utility **can** do (no provider, no network):

1. Decode the inventory bytes: header version first (unknown version refused before the body is read), then the
   SHA-256 digest line over the canonical body (any byte change fails closed), then strict shape checks.
2. Re-derive the chain-agnostic 0zk address from the re-entered seed words, BIP39 password and index (upstream engine
   key derivation; it needs no provider), and compare `railgunWalletFingerprint(address)` with the inventory. A mismatch
   means wrong credentials (`WRONG_CREDENTIALS`).
3. Check the intent journal against the inventory (`checkInventoryCompleteness`). Every intent in `submitted` /
   `included` must be present, or the inventory is incomplete and spend stays blocked.
4. Print the scan plan per chain (start block and whether it came from the creation block or the contract start block).

What it **cannot** do: report a balance, decide whether an intent landed, decide whether a note is spent, produce
spent-POIs, or confirm that a recovered wallet holds funds. A restore that has not finished an online scan and
reconciliation is `balances-unverified`. It is never "recovered with zero balance".

## Inventory record

`RailgunRecoveryInventory` (`backupVersion: 1`):

- `walletFingerprint`: `sha256:` + hex of a tagged digest of the 0zk address. Never the seed words, keys or the address itself.
- `derivationIndex`, `usesMnemonicPassword` (a flag only; the password is never stored).
- `sequence`: increases with each export. A restore session refuses an older sequence (`INVENTORY_ROLLBACK`).
- `journalCoverage`: `complete` or `lost`. `lost` lets a restore run, but the spend gate always blocks it (owner decision below).
- `chains[]`: `chainId`, `creationBlock | null`, `lastFullScanBlock` + `lastFullScanAt` (set together), `lastActivityBlock`.
- `intents[]`: `intentDigest`, `chainId`, `state`, `everSubmitted`, `txHash`, `nullifiers[] {treeNumber, nullifier}`, `includedBlock`.

Byte form (`encodeInventory`): line 1 `ghostpay.railgun-recovery-inventory/v1`, line 2 `sha256:<hex>` over line 1 + `\n` +
body, then canonical JSON. `decodeInventory` re-encodes and requires identical bytes, and only then returns a
`VerifiedRailgunInventory` (a WeakSet brand). The spend gate and restore accept only verified inventories.

The digest detects corruption. It is not authentication: anyone who can write the stored bytes can write a new valid
digest. Confidentiality and authenticity come from the encrypted store the caller uses (next section).

### Storage: no new backup format

This module does **not** define a backup file or change the shipped backup format. `encodeInventory` returns opaque
bytes, which the caller stores through an existing encrypted port. Examples:

- external-pools `Vault.putCache(id, bytes)` (scrypt + AES-GCM via `SecretBox`), which already round-trips in its export bundle;
- an encrypted payload slot of the settlement-provider journal port.

**Adding these records to the shipped GhostPay backup/export format needs owner approval** (format change, migration,
and #931/#1007 restore-protocol review). Until that approval exists, an exported backup does not include the inventory.
Restoring then falls back to `journalCoverage: 'lost'` semantics plus a scan from the contract start block.

## Restore state machine

`restoreRailgunWallet({ inventory, port, sessions, now, ... })`:

1. Requires a verified inventory and a complete scan plan (`INVENTORY_INCOMPLETE` otherwise).
2. Re-derives the address through `port.deriveRailgunAddress()` and compares fingerprints **before** it writes anything
   (`WRONG_CREDENTIALS`). This matters because upstream silently creates a different, empty wallet on a fresh DB when
   the BIP39 password or index is wrong (see upstream facts).
3. Takes a lease-based session in `RestoreSessionPort` (atomic `putIfAbsent` / `compareAndSet`):
   - another live attempt gives `RESTORE_IN_PROGRESS`;
   - a stale attempt that loses a CAS gives `SESSION_CONFLICT`;
   - an older inventory sequence gives `INVENTORY_ROLLBACK`;
   - a same-sequence session whose plan differs gives `SESSION_CORRUPT`.
   An expired lease can be taken over.
4. Phase `balances-unverified`: for each chain, `port.scan(chainId, from, checkpoint)`. `from` is the checkpoint, but
   only if the engine still holds the wallet and has scanned at least that far; otherwise it is the plan start.
   - Each checkpoint is written with CAS, so an interrupted sync resumes there.
   - A scan error gives `SCAN_INTERRUPTED`.
   - A result below the head, below the last known activity, or not confirmed by `readLocalState` gives `SCAN_INCOMPLETE`.
5. Phase `reconciling`: for each journal intent that left the device, check the receipt and then the contract nullifier
   status. Outcomes are `confirmed`, `included`, `failed`, `not-sent`, `unresolved` or `conflict`. For each one, the
   report gives a `recommendedState` that the caller applies with `SettlementGuard.advance(..., { reconciled: true })`.
   This module never writes the journal.
6. Phase `restored`: the lease is released and the report includes `nextInventory` (sequence + 1, new scan heights).
   `canSpend` is always `false` in the report; only `assertRailgunSpendSafeguards` can allow a spend.

Re-running is idempotent. A finished session with the same inventory returns the same report, but only while the engine
still holds every scanned range. After a second storage loss it rescans. Failure paths never set `restored`.

## Spend gate

`assertRailgunSpendSafeguards(input)` throws `RailgunRecoveryError`, checking in this order:

1. `INVENTORY_UNVERIFIED`
2. `BACKUP_UNCONFIRMED`: the seed words must have been re-entered and matched against the fingerprint.
3. `INVENTORY_INCOMPLETE`: chain not covered, journal lost, intents missing, or no scan start.
4. `RESTORE_REQUIRED`: a restore session exists and is not `restored`, or the engine has no wallet.
5. `UNRECONCILED_INTENTS`: any `submitted` / `included` in the journal or inventory, or an inventory intent unknown to the journal.
6. `SCAN_INCOMPLETE`: no scan, or the scan is below the last activity.
7. `SCAN_STALE`: the scan is older than `maxScanAgeSeconds` (default 600), lags the head by more than `maxScanLagBlocks`
   (default 32), or is ahead of the head or in the future.

After those checks it also runs settlement-provider `assertRecoverySafeguards` over the requirement statuses. Stale
local state never authorizes a spend. PPOI/eligibility checks are separate and are not weakened here.

## Port contracts

- `RailgunRestorePort` (adapter over the upstream SDK and a read-only chain reader). Secrets (seed words, BIP39
  password, engine encryption key) stay in the adapter, for example in a `SecretBox`; this module never receives them.
  - `scan` must call `checkpoint` more often than half the lease (default lease 300 s) and await it.
  - `nullifierStatus` uses contract `nullifiers(treeNumber, nullifier)` plus the `Nullified` event block.
  - Chain access is read-only (`eth_call`, `eth_getTransactionReceipt`, `eth_getLogs`); nothing here broadcasts.
- `RestoreSessionPort`: the same atomic contract as `IntentJournalPort`, but in its own object store so
  `SettlementGuard.open()` never lists lock records. `InMemoryRestoreSessionStore` is for tests only.

## Error reasons

| Reason | `SettlementError` code |
| --- | --- |
| `INVENTORY_MALFORMED`, `INVENTORY_INTEGRITY`, `INVENTORY_VERSION_UNSUPPORTED`, `SESSION_CORRUPT` | `INVALID_INPUT` |
| `INVENTORY_INCOMPLETE`, `INVENTORY_UNVERIFIED`, `INVENTORY_ROLLBACK`, `BACKUP_UNCONFIRMED`, `WRONG_CREDENTIALS`, `DERIVATION_FAILED`, `RESTORE_REQUIRED`, `SCAN_INCOMPLETE`, `SCAN_INTERRUPTED`, `SCAN_STALE`, `CHAIN_READ_FAILED` | `RECOVERY_SAFEGUARD_UNMET` |
| `RESTORE_IN_PROGRESS`, `SESSION_CONFLICT` | `JOURNAL_CONFLICT` |
| `SESSION_STORE_UNAVAILABLE` | `JOURNAL_UNAVAILABLE` |
| `UNRECONCILED_INTENTS` | `RECONCILIATION_REQUIRED` |
| `DIGEST_UNAVAILABLE` (no WebCrypto) | `RUNTIME_UNSUPPORTED` |

Messages are fixed strings. They never contain addresses, keys, seed words or payload bytes.

## Upstream facts this design relies on

All of the following were read from the installed package sources; nothing here was run against a live engine
(see Limitations). Versions: `@railgun-community/wallet` 11.3.5, `@railgun-community/engine` 9.9.1,
`@railgun-community/shared-models` 8.2.3.

- **Wallet ID and credentials** (`engine/dist/wallet/railgun-wallet.js`: `fromMnemonic`, `fromMnemonicWithPassword`,
  `loadExisting`):
  - The wallet ID is derived from the BIP39 seed (seed words + password) and the index.
  - The BIP39 password is never persisted and must be given again on load.
  - On a fresh DB, a wrong password or index silently creates a different, empty wallet. Hence the fingerprint check
    before restore.
- **Engine DB encryption** (`engine/dist/wallet/abstract-wallet.js`, `db.putEncrypted` / `getEncrypted`):
  - Only the `wallet/<id>` record (seed words, index, `creationBlockNumbers`) is AES-GCM encrypted with the engine
    encryption key.
  - Decrypted received/sent commitments, wallet details (`treeScannedHeights`, creation tree) and POI data are stored
    as unencrypted msgpack in whatever LevelDB backend the app passes (for example level-js over IndexedDB in a
    browser).
- **Creation blocks** (`abstract-wallet.js`, scan loop around `creationBlockNumbers` / `treeScannedHeights`): they only
  move the trial-decryption start forward. A creation block later than the wallet's first activity skips notes. Hence
  `creation-block-after-activity` falls back to the contract start block.
- **Address** (`engine/dist/key-derivation/bech32.js`): bech32m `0zk1...`, `ADDRESS_LENGTH_LIMIT = 127`,
  chain-agnostic by default (`ALL_CHAINS_NETWORK_ID`).
- **TXID tree** (`wallet/dist/services/railgun/railgun-txids/railgun-txid-sync-graph-v2.js`,
  `engine/dist/contracts/railgun-smart-wallet/V2/V2-action-events.js`): synced from the quick-sync indexer by default.
- **POI** (`wallet/dist/services/poi/poi-status-info.js`: `generatePOIsForWallet`,
  `generatePOIsForWalletAndRailgunTxid`, `refreshReceivePOIsForWallet`; `abstract-wallet.js`:
  `generatePOIsAllSentCommitmentsAndUnshieldEvents`):
  - Spent-POIs are regenerated from rescanned sent commitments and the TXID tree, using the viewing-derived nullifying
    key (no spending key).
  - Receive-POIs are fetched from POI nodes.
- **Proof cache** (`wallet/dist/services/transactions/proof-cache.js`): lives in module memory and is lost on reload.
- **Ephemeral key index** (`engine/dist/wallet/ephemeral-key-manager.js`): stored in the engine DB and rebuilt by a
  history scan.
- **Contract start blocks** (`shared-models/dist/models/network-config.js`): Sepolia `5784866`, Hardhat `0`. The POI
  launch block on Sepolia is `5944700`. Base Sepolia has no entry, so a missing creation block there means
  `scan-start-unknown` and spend stays blocked.

What is lost if the DB is lost mid-submission: the proved-transaction cache, unsent POI proofs for that transaction, the
POI status cache, and the ephemeral index (rebuilt by the history scan). A transaction that was already broadcast is
found again only through its receipt or its nullifiers. That is why the journal write-ahead record (with `txHash` and
nullifiers) must exist before broadcast.

## Limitations and owner decisions

- No real SDK run backs this module yet. The tests use a fake port. The real-SDK checks are listed in the W4 report
  and must run in the qualification harness before any claim about live behaviour.
- `journalCoverage: 'lost'` always blocks spend, even after a restore (owner decision: any override needs a reviewed
  UX and policy).
- An intent that stays `unresolved` (no receipt, no spent nullifier) blocks spend with no time limit (owner decision on
  a dropped-transaction rule).
- An inventory is a snapshot. Intents created after the last export are only found by the journal or on chain.
- The session key (`railgun-restore:<fingerprint hex>`) lets anyone who knows the 0zk address recognise the session
  record. Keep the session store encrypted at rest.
- Not a statement about on-chain confidentiality: recovery reads public chain data and indexers, and those reads can be
  observed.
