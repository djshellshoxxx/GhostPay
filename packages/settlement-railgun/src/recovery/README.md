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
| `checkInventoryCompleteness` | Checks journal coverage in both directions and builds a per-chain scan plan (creation block or contract start block). |
| `confirmRailgunBackup` / `encodeBackupConfirmation` / `decodeBackupConfirmation` | R1: seed-phrase backup confirmations in the branded form the spend gate accepts. R2: the brand is not authentication (see the spend gate, step 2). |
| `assertRailgunSpendSafeguards` | The spend gate. It throws unless every condition holds. |
| `restoreRailgunWallet` | Storage-loss state machine: `restore-required -> balances-unverified -> reconciling -> restored`. |
| `applyReconciliation` | R1: applies a restore reconciliation to its journal record through `SettlementGuard.advanceTo`. |
| `nextInventoryFrom` | R2 (REG-4): the next inventory after the provider journal changed, without forgetting what the previous one knew. |
| `planJournalLossAcceptance` / `acceptJournalLoss` | R2 (REG-2): the acknowledged way out of a recorded journal loss. |
| `RECOVERY_REASON_CODES`, `RECOVERY_DETAILS`, `isRecoveryError` | Fixed reason strings mapped onto the closed `SettlementError` codes; R2: a finer `detail` per refusal. |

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
3. Check the intent journal against the inventory (`checkInventoryCompleteness`), in both directions: every journal
   intent in `submitted` / `included` / watched `abandoned` must be in the inventory, and every inventory intent that is
   not final must be in the journal (R1). Otherwise the inventory is incomplete and spend stays blocked.
4. Print the scan plan per chain (start block and whether it came from the creation block or the contract start block).

What it **cannot** do: report a balance, decide whether an intent landed, decide whether a note is spent, produce
spent-POIs, or confirm that a recovered wallet holds funds. A restore that has not finished an online scan and
reconciliation is `balances-unverified`. It is never "recovered with zero balance".

## Inventory record

`RailgunRecoveryInventory` (`backupVersion: 1`):

- `walletFingerprint`: `sha256:` + hex of a tagged digest of the 0zk address. Never the seed words, keys or the address itself.
- `derivationIndex`, `usesMnemonicPassword` (a flag only; the password is never stored).
- `sequence`: increases with each export. A restore session refuses an older sequence (`INVENTORY_ROLLBACK`).
- `journalCoverage`: `complete` or `lost`. `lost` lets a restore run, but the spend gate blocks it (`journal-lost`).
  It is sticky: only `acceptJournalLoss` (R2, below) writes `complete` again.
- `journalRecordCount` (R1, optional): live journal record count (released ones included) when the inventory was
  written. Journal records are never deleted, so fewer live records means the journal was lost or replaced.
- `journalLossAcceptedAt` (R2, optional): Unix seconds when the user accepted a journal loss through
  `acceptJournalLoss`. Carried forward by restore and `nextInventoryFrom`; the gate returns it with its result.
- `chains[]`: `chainId`, `creationBlock | null`, `firstActivityBlock` (R1, optional), `lastFullScanBlock` +
  `lastFullScanAt` (set together), `lastActivityBlock`. `firstActivityBlock` must be at or below `lastActivityBlock`.
- `intents[]`: `intentDigest`, `chainId`, `state`, `everSubmitted`, `txHash`, `nullifiers[] {treeNumber, nullifier}`,
  `includedBlock`, and (R1, optional) `txKeccak[]` (keccak256 of each calldata the provider produced for the intent, at
  most 4, the journal payload's `txKeccak`) and `npk` (deposits: the shield note public key; implies no nullifiers).
  `state` and `everSubmitted` follow settlement-provider `lifecycleInvariantViolation`, so `abandoned` with
  `everSubmitted: true` (abandoned after submission, watched) is valid; `includedBlock` needs `everSubmitted`.

R1 and R2 fields are written into the canonical body only when they hold a non-default value (`null` / `[]`). An
inventory written before them keeps its exact bytes and decodes with the conservative defaults: no first-activity block
(the scan starts at the deployment block), no tx digests (no receipt is ever bound), no npk, no record count, no
accepted loss. A default written explicitly (`"npk":null`) is not canonical and is refused.

Inventories written before R1 (REG-1): without `txKeccak` no receipt can be bound, so a recorded spend that landed is
reported `unresolved` (`nullifiers-spent`), not `conflict`, and the gate keeps refusing. Re-export the inventory with
`nextInventoryFrom` from the provider's `recoveryBindings()`, whose intents carry `txKeccak` from the sealed journal
payload; the next restore then confirms the spend. `encodeInventory` refuses output larger than
`MAX_INVENTORY_BYTES` (R1, RG-INFO-01): it never writes an export that `decodeInventory` would refuse.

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

`restoreRailgunWallet({ inventory, port, sessions, now, journal?, railgunProxies?, minConfirmations?, ... })`:

- `journal` (R1): every record of the live journal, released ones included (`IntentJournalPort.list()` mapped to
  `{ intentDigest, state, everSubmitted }`). Omit it when it was lost; nothing is then inferred from it.
- `railgunProxies` (R1): the deployment's proxy address per chain id. Without one, no receipt on that chain is attributed.
- `minConfirmations` (R1, W6-10): one number, or the deployment's value per chain id (it must list every inventory
  chain). 1..10000, and at least settlement-provider `MIN_PUBLIC_TESTNET_CONFIRMATIONS` (12) off chain 31337, else
  `INVALID_INPUT` before any scan. Default 12. Success and reverted receipts become final at the same depth.

1. Requires a verified inventory and a scan start for every chain (`INVENTORY_INCOMPLETE` otherwise). An intent with
   no reconcilable evidence no longer refuses the restore (R1, RG-REC-06): the view-only scan runs, the intent stays
   unresolved, and the spend gate keeps refusing.
2. Re-derives the address through `port.deriveRailgunAddress()` and compares fingerprints **before** it writes anything
   (`WRONG_CREDENTIALS`). This matters because upstream silently creates a different, empty wallet on a fresh DB when
   the BIP39 password or index is wrong (see upstream facts). The report then carries a verified `backupConfirmation`.
3. Takes a lease-based session in `RestoreSessionPort` (atomic `putIfAbsent` / `compareAndSet`):
   - another live attempt gives `RESTORE_IN_PROGRESS`;
   - a stale attempt that loses a CAS gives `SESSION_CONFLICT`;
   - an older inventory sequence gives `INVENTORY_ROLLBACK`;
   - a same-sequence session whose plan differs gives `SESSION_CORRUPT`.
   An expired lease can be taken over. R2 (REG-INFO-3): sessions are written as `ghostpay.railgun-restore-session/v2`.
   A v1 session (written before R2) still guards rollback and its live lease, but is never replayed:
   `readRestorePhase` reads it as `restore-required`, a restore re-runs the reconciliation under the current rules
   (keeping scan progress the engine still holds; a different scan plan restarts it), and the takeover rewrites it as
   v2 with phase `restore-required` before anything else. Any other version is `SESSION_CORRUPT`.
4. Phase `balances-unverified`: for each chain, `port.scan(chainId, from, checkpoint)`. `from` is the checkpoint, but
   only if the engine still holds this wallet (R1: `walletFingerprint` matches) from at or below the plan start (R1:
   `scannedFromBlock`) and has scanned at least that far; otherwise it is the plan start.
   - Each checkpoint is written with CAS, so an interrupted sync resumes there.
   - A scan error gives `SCAN_INTERRUPTED`.
   - After the scan, an engine that names another wallet or none gives `ENGINE_WALLET_MISMATCH` (R1, RG-REC-03).
   - A result below the head or the last known activity, not confirmed by `readLocalState`, or (R1, RG-REC-04) whose
     engine lower bound `scannedFromBlock` is missing or above the plan start gives `SCAN_INCOMPLETE`.
5. Phase `reconciling` (R1 rules; W6-03, RG-REC-01, RG-REC-06, W6-04). For each inventory intent before submission,
   possibly on chain, or abandoned after submission:
   - The live `journal` still holds it before submission (or final without submission): `not-sent` (write-ahead rule),
     recommended `abandoned` (or its final state). If the inventory saw it submitted: `conflict` (`journal-conflict`).
     **The snapshot state alone is never evidence**: without the live record it is `unresolved` (`journal-missing`).
   - Otherwise chain evidence, through bound transactions only. A receipt is bound when `to` is the chain's proxy and
     keccak256(`input`) is one of the intent's `txKeccak`; a success must also carry the effect (proxy `Nullified`
     events covering every recorded nullifier, or a proxy `Shield` commitment with the recorded `npk`). Candidates: the
     recorded `txHash`, the single transaction that spent every recorded nullifier (`nullifierStatus().txHash`), and for
     deposits the optional `port.findShieldTransaction(chainId, npk, planStart)`.
   - Bound success: `included` / `confirmed` by depth (evidence `receipt-success`, `nullifiers-spent` or `shield-event`).
     A bound transaction with another effect, partially spent nullifiers, or nullifiers spent by an unbound, a reverted
     or several transactions: `conflict`. Nullifiers spent by an unknown transaction: `unresolved`.
   - R2 (REG-1): a receipt is **unbound** only on a positive mismatch (a contract creation, a target other than the
     proxy, calldata whose digest is not recorded). When binding cannot be decided because an input is missing (no
     proxy for the chain, no `to` / `input` / `logs` from the adapter, no recorded `txKeccak`), the receipt is
     **unbindable**: never evidence against the intent. Nullifiers spent by the recorded transaction with an unbindable
     receipt are `unresolved` (`nullifiers-spent`); by an unbindable transaction other than the recorded one,
     `conflict`.
   - Own reverted spend: `unresolved` (the proof is replayable while its nullifiers are unspent; the provider's
     `abandon` handles it as `reverted-replayable`, R1-INT-W6-04). Own bound reverted deposit: `failed` at the finality
     depth. An unbindable reverted receipt: `receipt-reverted` / `unresolved`, never `failed` (R2, REG-1). Foreign or
     unbound receipts: `unresolved` (`receipt-unbound`), never `failed`.
   - Abandoned after submission with nothing pointing to an inclusion: `abandoned-watched` (final for restore, no
     move; keep watching it, A's `classifyRecord` policy).
   - A journal record that may be on chain but is missing from the inventory keeps the phase at `reconciling` and is
     listed in `unresolved`.
   Apply each `recommendedState` with `applyReconciliation(guard, record, reconciliation)` (R1, RG-REC-05). It calls
   `SettlementGuard.advanceTo`, which walks `reconciliationPath` (for example `submitted -> included -> confirmed`) with
   one CAS per step, passes `reconciled: true` for chain outcomes only, never abandons a `submitted` record, and is a
   no-op when the record is already there. This module never writes the journal by itself.
6. Phase `restored`: the lease is released and the report includes `nextInventory` (sequence + 1, new scan heights,
   reconciled states with `everSubmitted` set for chain outcomes). Its `journalCoverage` is `complete` only when the
   inventory was complete, `journal` was given, lists every inventory intent and holds at least the recorded record
   count; it is `lost` otherwise (sticky). Its `journalRecordCount` is the live count when complete. `canSpend` is
   always `false` in the report; only `assertRailgunSpendSafeguards` can allow a spend.

Re-running is idempotent. A finished session with the same inventory returns the same report, but only while the engine
still holds this wallet over every scanned range from the plan start, and the journal names nothing the inventory
lacks. After a second storage loss, a re-created engine wallet, or a foreign engine wallet it rescans. Failure paths
never set `restored`.

## Spend gate

`assertRailgunSpendSafeguards(input)` throws `RailgunRecoveryError`, checking in this order:

1. `INVENTORY_UNVERIFIED`
2. `BACKUP_UNCONFIRMED`: a verified confirmation (R1, RG-REC-03): from `confirmRailgunBackup` (the adapter re-derives
   the address from the re-entered secret), the restore report's `backupConfirmation`, or `decodeBackupConfirmation`
   of bytes stored in the encrypted vault. A plain object with the same fields is refused. R2 (FV-01): the age is
   always bounded, by `policy.maxBackupAgeSeconds` or, when omitted, `DEFAULT_MAX_BACKUP_AGE_SECONDS` (90 days); there
   is no "no limit" setting (ceiling 10 years). R2 (REG-3): `decodeBackupConfirmation` authenticates nothing. Its
   digest is unkeyed and the fingerprint follows from the public 0zk address, so anyone who can write well-formed bytes
   gets a branded confirmation. Pass it only bytes read from the same encrypted vault as the seed material; the age
   bound is the only limit on an old or replayed copy. Confirmations from `confirmRailgunBackup` and restore are as
   true as the adapter's claim that it re-derived the address from a re-entered seed phrase.
3. `INVENTORY_INCOMPLETE`: chain not covered, journal lost, no scan start, a journal intent that may be on chain missing
   from the inventory, or (R1, RG-REC-01) an inventory intent that is not final missing from `openJournal`, or a live
   `journalRecordCount` missing or below the recorded one. Pass every journal record (`IntentJournalPort.list()`) as
   `openJournal`, or export a new inventory after releasing records, so released snapshot intents are still listed.
   R2 (REG-2): the error's `detail` names the cause, most specific first: `chain-not-covered`, `scan-start-unknown`,
   `journal-lost` (recorded loss), `journal-behind` (fewer live records, or an inventory intent the journal lacks),
   `journal-ahead` (the journal holds an intent the inventory lacks: re-export), `unreconcilable`.
4. `RESTORE_REQUIRED`: a restore session exists and is not `restored`, or the engine has no wallet.
5. `ENGINE_WALLET_MISMATCH` (R1, RG-REC-03): `local.walletFingerprint` is missing or names another wallet.
6. `UNRECONCILED_INTENTS`: any `submitted` / `included`, unknown or inconsistent (`state` vs `everSubmitted`) intent in
   the journal or inventory. Intents abandoned after submission do not block (settlement-provider policy) and are
   listed in `watchedIntents`.
7. `SCAN_INCOMPLETE`: no scan (`scan-missing`), (R1, RG-REC-04) `local.scannedFromBlock` missing or above the scan
   plan start (`scan-start-above-plan`), or the scan is below the last activity (`scan-below-activity`). R2 (REG-5):
   `scan-start-above-plan` is not cleared by another sync of the same engine wallet (its creation block is fixed); run
   `restoreRailgunWallet`, which re-creates the engine wallet at the plan start and scans from there.
8. `SCAN_STALE`: the scan is older than `maxScanAgeSeconds` (default 600), lags the head by more than `maxScanLagBlocks`
   (default 32), or is ahead of the head or in the future.

After those checks it also runs settlement-provider `assertRecoverySafeguards` over the requirement statuses. Stale
local state never authorizes a spend. PPOI/eligibility checks are separate and are not weakened here. The result
carries `watchedIntents` and (R2) `journalLossAcceptedAt`. Each input field is read once (R2).

### Where the first-activity block comes from (R2, REG-5)

The scan plan starts at the creation block only when a `firstActivityBlock` is recorded and the creation block is at or
below it; otherwise it starts at the contract start block. `firstActivityBlock` must cover received notes as well as the
wallet's own transactions. Set it only from a source independent of the creation block (for example a full scan from
the contract start block that found the wallet's first note). Own activity (`recoveryBindings().ownActivity`) never
covers received notes, so it may lower a recorded first activity but never sets an unknown one. A receive-only wallet
with a creation block and no recorded first activity therefore gets `SCAN_INCOMPLETE` / `scan-start-above-plan` from an
engine created at its creation block; the way out is a restore (full scan from the contract start block).

## Keeping the inventory current (R2, REG-4)

After every journal change worth exporting, build the next inventory with `nextInventoryFrom(previous, update)`,
where `previous` is the last stored inventory (decoded) and `update` holds the provider's `recoveryBindings()` fields:
`{ chainId, journal, journalRecordCount, intents, ownActivity?, lastFullScan? }`. Do not build a fresh inventory from
the bindings alone: the bindings only know the live journal, so after a journal loss they forget in-flight intents
and the loss itself. R2 integration: the provider bindings are such an update as they are, and
`provider.recoveryBindings({ previous, lastFullScan }).nextInventory` is exactly this function's result.

- Sequence + 1; `journalLossAcceptedAt` carried.
- The result is `lost` when the previous one was, when the live journal holds fewer records than recorded, when it
  misses an intent of the previous inventory that is not final, or when it went backwards (before submission while the
  previous inventory saw a submission). Those previous intents are kept (previous copy wins) and the recorded count
  never goes down while lost.
- Otherwise intents follow the journal: final ones drop out (their activity blocks stay on the chain record), open
  ones take the update's copy.
- `update` must be consistent: its chain is in the inventory, `journalRecordCount >= journal.length`, no digest twice,
  exactly one intent per journal record that is not final with the same state and `everSubmitted`
  (`INVALID_INPUT` otherwise).

The result is built, not verified: encode, store, decode.

## Accepting a lost journal (R2, REG-2)

A journal loss is sticky, so without a way out the gate refuses forever. `acceptJournalLoss({ report, update,
userAcknowledged: true, acknowledgeReplayable?, now })` is that way out, after the user is told what it means:

1. Run `restoreRailgunWallet` with the live journal. The report's `journalCoverage` is `lost`.
2. `planJournalLossAcceptance(report, journal)` sorts every intent of the restored inventory that is not final and that
   the live journal no longer holds (no chain read, no write):
   - `untracked`: its own transaction cannot execute again or no chain evidence is known: no receipt (a signed copy
     may still land), an unbound receipt, a snapshot before submission, some or all nullifiers spent (the contract
     refuses its proof), a bound receipt of its own calldata with an unexpected effect at the finality depth, or a
     deposit reverted at the finality depth (mined: the signed transaction cannot run again).
   - `replayable`: a spend whose own transaction reverted at the finality depth with its nullifiers unspent. The proof
     is public and anyone can send it again (`reverted-replayable`, R1-INT-W6-04). Needs `acknowledgeReplayable: true`
     as well (detail `replayable-unacknowledged`).
   - `blocking`: unsettled or contradictory evidence: included or reverted below the finality depth, a depth this
     report did not read (a replayed `restored` session reads none: restore again with the report's `nextInventory`),
     `journal-conflict`, or a `not-sent` intent the live journal no longer holds. Wait for the depth and restore again,
     or reconcile (`UNRECONCILED_INTENTS` / `unsettled-evidence`).
3. `acceptJournalLoss` accepts only a report object `restoreRailgunWallet` returned in this process
   (`isRestoreReport`; copies give `RESTORE_REQUIRED`), only when coverage is `lost`, only with `userAcknowledged:
   true`, and only with an `update` consistent with the live journal (as for `nextInventoryFrom`). Intents the live
   journal holds stay tracked (from `update.intents`). Use the report of the most recent restore, with the live
   journal as it is now.
4. The result inventory: sequence = report sequence + 2 (newer than the report's `nextInventory`), coverage
   `complete`, intents and record count from `update`, chain records with the restore's scan and every known activity
   block, `journalLossAcceptedAt` = `now`. Encode, store, decode, then restore with it; the gate passes once the rest
   holds.

Show `untracked` and `replayable` to the user. Nothing watches those intents afterwards: an untracked intent with no
receipt may still land, and a replayable spend can be sent by anyone, so paying the same recipient again can pay twice.
The lost journal's retry rule (`RETRY_NOT_EXCLUSIVE`) no longer applies to them.

## Port contracts

- `RailgunRestorePort` (adapter over the upstream SDK and a read-only chain reader). Secrets (seed words, BIP39
  password, engine encryption key) stay in the adapter, for example in a `SecretBox`; this module never receives them.
  - `scan` must call `checkpoint` more often than half the lease (default lease 300 s) and await it. The engine wallet
    it scans with must be created at or below `fromBlock`; a wallet created above it (or for another wallet) must be
    re-created, because the upstream engine cannot widen a creation block in place.
  - `readLocalState` (R1) must report `walletFingerprint` (`railgunWalletFingerprint` of the engine wallet's 0zk
    address) and `scannedFromBlock` (the engine wallet's creation block: the lowest block it decrypted continuously
    from). Without them restore never finishes and the gate refuses.
  - `nullifierStatus` uses contract `nullifiers(treeNumber, nullifier)` plus the `Nullified` event block and (R1) the
    hash of the transaction that emitted it (`txHash`), when known.
  - `receipt` (R1) also returns the transaction's `to`, `input` (calldata, from `eth_getTransactionByHash`) and the
    receipt `logs`. Without them no receipt is attributed.
  - `findShieldTransaction` (R1, optional): the proxy transaction whose `Shield` event carries `npk`, from `fromBlock`.
  - Chain access is read-only (`eth_call`, `eth_getTransactionReceipt`, `eth_getTransactionByHash`, `eth_getLogs`);
    nothing here broadcasts.
- `RestoreSessionPort`: the same atomic contract as `IntentJournalPort`, but in its own object store so
  `SettlementGuard.open()` never lists lock records. `InMemoryRestoreSessionStore` is for tests only.

## Error reasons

| Reason | `SettlementError` code |
| --- | --- |
| `INVENTORY_MALFORMED`, `INVENTORY_INTEGRITY`, `INVENTORY_VERSION_UNSUPPORTED`, `SESSION_CORRUPT` | `INVALID_INPUT` |
| `INVENTORY_INCOMPLETE`, `INVENTORY_UNVERIFIED`, `INVENTORY_ROLLBACK`, `BACKUP_UNCONFIRMED`, `WRONG_CREDENTIALS`, `ENGINE_WALLET_MISMATCH`, `DERIVATION_FAILED`, `RESTORE_REQUIRED`, `SCAN_INCOMPLETE`, `SCAN_INTERRUPTED`, `SCAN_STALE`, `CHAIN_READ_FAILED` | `RECOVERY_SAFEGUARD_UNMET` |
| `RESTORE_IN_PROGRESS`, `SESSION_CONFLICT` | `JOURNAL_CONFLICT` |
| `SESSION_STORE_UNAVAILABLE` | `JOURNAL_UNAVAILABLE` |
| `UNRECONCILED_INTENTS` | `RECONCILIATION_REQUIRED` |
| `DIGEST_UNAVAILABLE` (no WebCrypto) | `RUNTIME_UNSUPPORTED` |

R2 (REG-2, REG-5): `RailgunRecoveryError.detail` gives the finer cause where one is known (`RECOVERY_DETAILS`, each
detail belongs to one reason; `null` otherwise). Callers that only switch on `reason` are unaffected.

| Detail | Reason | Next step |
| --- | --- | --- |
| `chain-not-covered` | `INVENTORY_INCOMPLETE` | Export an inventory that lists the chain. |
| `scan-start-unknown` | `INVENTORY_INCOMPLETE` | Record a creation and first-activity block, or use a chain with a known contract start. |
| `journal-lost` | `INVENTORY_INCOMPLETE` | Restore, then `acceptJournalLoss`. |
| `journal-behind` | `INVENTORY_INCOMPLETE` | Restore (the next inventory records the loss), then `acceptJournalLoss`. |
| `journal-ahead` | `INVENTORY_INCOMPLETE` | Re-export with `nextInventoryFrom`. |
| `unreconcilable` | `INVENTORY_INCOMPLETE` | Re-export with `nextInventoryFrom` (the bindings carry tx hash, nullifiers or npk). |
| `scan-missing` | `SCAN_INCOMPLETE` | Run the scan. |
| `scan-start-above-plan` | `SCAN_INCOMPLETE` | Restore (full scan from the plan start). |
| `scan-below-activity` | `SCAN_INCOMPLETE` | Scan to the head. |
| `unsettled-evidence` | `UNRECONCILED_INTENTS` | Wait for the finality depth and restore again, or reconcile. |
| `replayable-unacknowledged` | `UNRECONCILED_INTENTS` | Tell the user, then accept with `acknowledgeReplayable: true`. |

Messages are fixed strings (R1, RG-PRIV-04). They never contain block numbers, chain ids, counts, addresses, keys, seed
words, payload bytes or upstream error text. Block numbers say when the user transacted; read them from the structured
report or session instead.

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
- `journalCoverage: 'lost'` blocks spend, even after a restore, until the user accepts the loss with
  `acceptJournalLoss` (R2; superseded the R1 "always blocks" decision, see R2 decisions below).
- An intent that stays `unresolved` (no receipt, no spent nullifier) blocks spend with no time limit while the journal
  holds it (owner decision on a dropped-transaction rule; the provider's `abandon` is the way out). After R1 this
  includes a snapshot taken before submission whose live journal record is lost (`journal-missing`): nothing local can
  prove it never left the device. After a journal loss, R2 `acceptJournalLoss` drops such intents with the user's
  acknowledgment.
- An inventory is a snapshot. Intents created after the last export are only found by the journal or on chain.
- The session key (`railgun-restore:<fingerprint hex>`) lets anyone who knows the 0zk address recognise the session
  record. Keep the session store encrypted at rest (residual R1-RG-PRIV-03 below).

### R1 remediation decisions (GP-RAILGUN-01 round 1, work package C)

Conservative defaults chosen where the review asked for an owner decision. Each is fail-closed and can be loosened
only by an owner decision recorded in the package DEVIATIONS.md (outside this module; not edited here).

- **R1-RG-REC-01 (residual)**: a rollback to an older inventory is detected only while the restore session store
  survives (`INVENTORY_ROLLBACK`). If the session store is lost as well, nothing local can tell an old export from the
  latest; that needs a remote or user-held counter. `journalRecordCount` narrows the gap only when the journal survives.
- **R1-RG-REC-01 (gate F1b)**: an empty journal next to an inventory whose intents are all final is detected only through
  `journalRecordCount` (inventories written before R1 have none).
- **R1-RG-REC-03**: backup confirmations have no maximum age by default (`maxBackupAgeSeconds` is optional).
  Superseded by R2-FV-01 below (90 days by default).
- **R1-RG-PRIV-03 (residual)**: the session key stays computable from the public 0zk address. A keyed fingerprint
  would need a vault-derived secret in this module's API; it is left to an owner decision. Keep the store encrypted.
- **R1-W6-03**: a deposit's own reverted receipt is final (`failed`) at the deployment depth; a spend's never is
  (replayable proof). A spend whose nullifiers stay unspent after a revert stays `unresolved` for restore (spend
  blocked while the journal holds it as `submitted`). The way out is the provider's `abandon` with
  `reverted-replayable` evidence at depth (R1-INT-W6-04): the record is then `abandoned` and watched, and a retry must
  spend one of the same notes (`RETRY_NOT_EXCLUSIVE`). After a journal loss, R2 `acceptJournalLoss` needs
  `acknowledgeReplayable` for it.
- **R1-W6-03 (residual)**: restore binds a receipt by target, calldata digest and effect, not by sender: the inventory
  records no authorizing address. A third party replaying the same calldata produces the same effect (for a spend, the
  same nullifiers; for a shield, a note to the same npk funded by the replayer), so it is reported as this intent's
  inclusion. The provider side may add a sender check for self-submission.
- **R1-W6-04**: an intent abandoned after submission is `abandoned-watched` for restore and listed in `watchedIntents`
  by the gate; it does not block (settlement-provider policy), but the UI must keep watching and say so.
- **R1-RG-INFO-01**: the seal/open AAD part of this finding belongs to the provider (`provider.ts`), not this module.
- Not a statement about on-chain confidentiality: recovery reads public chain data and indexers, and those reads can be
  observed.

### R2 remediation decisions (GP-RAILGUN-01 round 2, work package C2)

Conservative defaults where the pass-2 review asked for an owner decision. The package DEVIATIONS.md is outside this
module and is not edited here; the owner records these there.

- **R2-FV-01 (OWNER DECISION)**: the gate bounds backup-confirmation age by default, 90 days
  (`DEFAULT_MAX_BACKUP_AGE_SECONDS`); omitting `maxBackupAgeSeconds` no longer means "no limit". Trade-off: a shorter
  bound asks for the seed phrase more often, which is its own exposure. Callers that set a value keep it (up to 10
  years).
- **R2-REG-3 (ACCEPTED-RESIDUAL)**: `decodeBackupConfirmation` authenticates nothing: a forged recent confirmation in
  well-formed bytes passes. A keyed confirmation would need a vault-derived key in this module's API. Mitigation: read
  the bytes only from the encrypted vault, plus the age bound.
- **R2-REG-1**: an unbindable receipt (missing input, not a positive mismatch) is never evidence against the intent and
  never makes it `failed`. A landed spend from an inventory without `txKeccak` stays `unresolved` until re-exported
  with the bindings.
- **R2-REG-2 (OWNER DECISION)**: a recorded journal loss can be accepted with the user's acknowledgment. Intents with no
  chain evidence are dropped (they may still land: disclosed), replayable spends need a second acknowledgment
  (disclosed: anyone can send the old proof), unsettled or contradictory evidence keeps blocking until the depth is
  reached or it is reconciled. The stricter alternative (never accept while any lost intent could still land) leaves
  the wallet unable to spend forever.
- **R2-REG-2 (residual)**: after acceptance nothing watches the dropped intents; the lost journal's retry rule
  (`RETRY_NOT_EXCLUSIVE`) no longer protects a replayable spend's notes.
- **R2-REG-4**: `nextInventoryFrom` never clears a journal loss and never lowers the recorded record count while lost.
  Integrations that build inventories from the bindings alone still forget both: the adapter README must point to it.
- **R2-REG-5**: `firstActivityBlock` is never inferred from own activity; `scan-start-above-plan` points to a restore.
- **R2-REG-INFO-3**: restore sessions written before R2 (v1) are re-run, never replayed. A v1 session that already
  finished costs one reconciliation pass (no rescan while the engine still holds the scanned range).
