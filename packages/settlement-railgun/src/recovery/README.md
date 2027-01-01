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
| `nextInventoryFrom` | R2: the next inventory, from the previous one plus the provider's `recoveryBindings()`. Use it for every export after a journal write. |
| `confirmRailgunBackup` / `encodeBackupConfirmation` / `decodeBackupConfirmation` | R1: seed-phrase backup confirmations for the spend gate. A plain object is refused. A confirmation is worth what the adapter and the encrypted store behind it are worth (see "Backup confirmation"). |
| `assertRailgunSpendSafeguards` | The spend gate. It throws unless every condition holds. |
| `restoreRailgunWallet` | Storage-loss state machine: `restore-required -> balances-unverified -> reconciling -> restored`. |
| `applyReconciliation` | R1: applies a restore reconciliation to its journal record through `SettlementGuard.advanceTo`. |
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
- `journalCoverage`: `complete` or `lost`. `lost` lets a restore run, but the spend gate blocks it (see "Lost journal").
- `journalRecordCount` (R1, optional): live journal record count (released ones included) when the inventory was
  written. Journal records are never deleted, so fewer live records means the journal was lost or replaced.
- `journalLossAcceptance` (R2, optional, only with `lost`): `acceptedAt` and the digests of the `intents` that only the
  lost journal held. Each must be final or abandoned after submission. `journalRecordCount` then counts the new journal.
- `chains[]`: `chainId`, `creationBlock | null`, `firstActivityBlock` (R1, optional), `lastFullScanBlock` +
  `lastFullScanAt` (set together), `lastActivityBlock`. `firstActivityBlock` must be at or below `lastActivityBlock`.
- `intents[]`: `intentDigest`, `chainId`, `state`, `everSubmitted`, `txHash`, `nullifiers[] {treeNumber, nullifier}`,
  `includedBlock`, and (R1, optional) `txKeccak[]` (keccak256 of each calldata the provider produced for the intent, at
  most 4, the journal payload's `txKeccak`) and `npk` (deposits: the shield note public key; implies no nullifiers).
  `state` and `everSubmitted` follow settlement-provider `lifecycleInvariantViolation`, so `abandoned` with
  `everSubmitted: true` (abandoned after submission, watched) is valid; `includedBlock` needs `everSubmitted`.

- R3, optional, only while the intent is `abandoned` after submission: `possiblyPaid` (AB2-R3-02: the user gave it up knowing that it
  may already be paid; a restore does not ask again) and `neverSeenSubmitted` (C2V2-01: only an accepted journal loss made it
  `abandoned`; no inventory had seen it submitted).

The R1 and R3 fields and `journalLossAcceptance` are written into the canonical body only when they hold a non-default value
(`null` / `[]`). An inventory written before R1 keeps its exact bytes and decodes with the conservative defaults: no first-activity block (the scan
starts at the deployment block), no tx digests (no receipt is ever attributed), no npk, no record count. A default
written explicitly (`"npk":null`) is not canonical and is refused. `encodeInventory` refuses output larger than
`MAX_INVENTORY_BYTES` (R1, RG-INFO-01): it never writes an export that `decodeInventory` would refuse.

Moving from a pre-R1 inventory (R2, REG-1): while the live journal exists, export again with `nextInventoryFrom` before
the next restore. The bindings carry `txKeccak` and `npk`. Without `txKeccak` a payment that did land is reported as
`unresolved`, and spending stays blocked. A spend found by its spent notes has `detail: 'spender-unbindable'`; a deposit,
or a spend without recorded nullifiers, has `detail: 'receipt-unbindable'`.

Byte form (`encodeInventory`): line 1 `ghostpay.railgun-recovery-inventory/v1`, line 2 `sha256:<hex>` over line 1 + `\n` +
body, then canonical JSON. `decodeInventory` re-encodes and requires identical bytes, and only then returns a
`VerifiedRailgunInventory` (a WeakSet brand). The spend gate and restore accept only verified inventories.

The digest detects corruption. It is not authentication: anyone who can write the stored bytes can write a new valid
digest. Confidentiality and authenticity come from the encrypted store the caller uses (next section).

### Exporting the next inventory (R2, REG-4)

After every journal write, call
`nextInventoryFrom(previous, { chainId, ...(await provider.recoveryBindings({ previous })) })`, then encode, store and
decode the result. `previous` is the verified inventory read back from the store. The provider uses it for a record whose
payload cannot be opened any more; a provider whose `recoveryBindings` takes no argument ignores it.

Do not build an inventory from the bindings alone. The bindings describe the live journal only. After a lost or replaced
journal they look complete, and a payment that is still in flight is forgotten. `nextInventoryFrom`:

- keeps every previous intent until the live journal shows it final;
- keeps what only `previous` knows of an intent: hash, block, notes, note key and calldata digests (R2, RV-C2-02). The
  live hash and block win, and calldata digests add up;
- records `journalCoverage: 'lost'` when the journal has fewer records than recorded, lacks a previous intent, or shows a
  submitted intent as never submitted. `lost` stays, and `journalRecordCount` never goes down;
- refuses (`INVENTORY_MALFORMED`) a journal list that is not the whole journal, a record without `everSubmitted`
  (RV-C2-09), intents that do not match the journal, or a submitted intent whose notes or note key differ from
  `previous`. Keep `previous` then;
- keeps a final intent while it shares a nullifier with an abandoned one that is still watched, and every final intent
  passed in `intents`;
- widens the activity blocks, never narrows them. The included blocks of an intent that leaves go into the chain record,
  on every chain (RV-C2-08). Activity below the creation block is recorded as the first activity even when an earlier one is
  possible (C2V2-02), so no later export can trust that creation block again;
- follows a journal that is back when it says that an intent given up with it was never submitted, and no inventory knew
  better (C2V2-01). That is no new loss.

A retry can be submitted and confirmed between two exports, for example when the tab closed after the journal write. A restore
needs that retry to tell who spent the notes of the abandoned payment (RV-C2-06). The provider's `recoveryBindings` list a
confirmed payment while it shares a note with a watched one of this journal or of `previous` (C2V2-04). So export once more
before the restore. This also covers a payment that was given up with a lost journal, which the provider cannot reconcile
because its journal has no record of it. While the journal holds the abandoned payment, the provider's `reconcile` for it works
too: it records the payment as `failed` at the finality depth, and the next export drops it. An adapter that builds the bindings itself
has to pass the confirmed record in `intents`.

Received notes (R2, REG-5): the journal knows only what this wallet sent. Pass the first and last block of the received
notes the engine found as `receivedActivity`, with the block that scan started from. A first block below the recorded first
activity always counts: it proves that activity began earlier. While no first activity is recorded, it counts only when
that scan started at or below the deployment block. A scan from the creation block cannot show that the creation block is
early enough. Set `creationBlock` only for a wallet this app created from a new seed; use `null` for an imported seed.

### Storage: no new backup format

This module does **not** define a backup file or change the shipped backup format. `encodeInventory` returns opaque
bytes, which the caller stores through an existing encrypted port. Examples:

- external-pools `Vault.putCache(id, bytes)` (scrypt + AES-GCM via `SecretBox`), which already round-trips in its export bundle;
- an encrypted payload slot of the settlement-provider journal port.

**Adding these records to the shipped GhostPay backup/export format needs owner approval** (format change, migration,
and #931/#1007 restore-protocol review). Until that approval exists, an exported backup does not include the inventory.
Restoring then falls back to `journalCoverage: 'lost'` semantics plus a scan from the contract start block.

### Backup confirmation

`confirmRailgunBackup` asks the adapter to derive the 0zk address from the re-entered seed phrase and compares
fingerprints. This module never sees the seed phrase, so it relies on the adapter having asked for it again. The byte
form (`encodeBackupConfirmation`) has a digest, not a signature: anyone who can write the stored bytes can write a
confirmation that `decodeBackupConfirmation` accepts. Decode only bytes read back from the encrypted vault that holds the
wallet. Never decode bytes from an imported file, a link or another device; ask for the seed phrase again there.

The spend gate refuses a confirmation older than `maxBackupAgeSeconds`, 90 days unless the policy says otherwise (R2,
FV-01, REG-3, RG-REC-03). The user then re-enters the seed phrase once.

## Restore state machine

`restoreRailgunWallet({ inventory, port, sessions, now, journal?, railgunProxies?, minConfirmations?, ... })`:

- `journal` (R1): every record of the live journal, released ones included (`IntentJournalPort.list()` mapped to
  `{ intentDigest, state, everSubmitted }`). Omit it when it was lost; nothing is then inferred from it.
- `railgunProxies` (R1): the deployment's proxy address per chain id. Without one, no receipt on that chain is attributed.
- `minConfirmations` (R1, W6-10): one number, or the deployment's value per chain id (it must list every inventory
  chain). 1..10000, and at least settlement-provider `MIN_PUBLIC_TESTNET_CONFIRMATIONS` (12) off chain 31337, else
  `INVALID_INPUT` before any scan. Default 12. Success and reverted receipts become final at the same depth.
- `journalLossAcknowledged` (R2): `true` only from the user's own answer. See "Lost journal".
- `possiblyPaidAcknowledged` (R3, AB2-R3-02): digests of payments the user gives up although each may already be made. Only for payments
  whose journal record is gone. See "Lost journal".

1. Requires a verified inventory and a scan start for every chain (`INVENTORY_INCOMPLETE` / `scan-start-unknown`
   otherwise). An intent with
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
   An expired lease can be taken over.
   A session written before R2 (format `v1`) keeps only its rollback and lease protection (R2, REG-INFO-3). Its results
   may predate receipt binding, so they are never replayed. `readRestorePhase` reads it as `restore-required`, and one
   new restore replaces it. Damaged and unknown formats give `SESSION_CORRUPT`.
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
     recommended `abandoned` (or its final state). If the inventory saw it submitted: `conflict` (`journal-conflict`). An
     intent that only an accepted loss turned into a submitted one was never seen (`neverSeenSubmitted`, C2V2-01).
     **The snapshot state alone is never evidence**: without the live record it is `unresolved` (`journal-missing`).
   - Otherwise chain evidence, through bound transactions only. A receipt is bound when `to` is the chain's proxy and
     keccak256(`input`) is one of the intent's `txKeccak`; a success must also carry the effect (proxy `Nullified`
     events covering every recorded nullifier, or a proxy `Shield` commitment with the recorded `npk`). Candidates: the
     recorded `txHash`, the single transaction that spent every recorded nullifier (`nullifierStatus().txHash`), and for
     deposits the optional `port.findShieldTransaction(chainId, npk, planStart)`.
     One more is bound (R3SR-V2-06): the recorded `txHash`, when the inventory holds it with its `includedBlock` and with
     `txKeccak`, and it still succeeds and carries the effect. The provider had judged it to be this payment, for example
     inside a wrapper contract, so its target and calldata may differ.
   - Bound success: `included` / `confirmed` by depth (evidence `receipt-success`, `nullifiers-spent` or `shield-event`).
     A bound transaction with another effect, partially spent nullifiers, or nullifiers spent by an unbound or by
     several transactions: `conflict`. Nullifiers spent by an unknown transaction: `unresolved`.
   - Nullifiers spent by one successful transaction that cannot be bound because an input is missing (R2, REG-1): no
     `txKeccak` in the inventory, no proxy for the chain, or no `to`, `input` or `logs` from the adapter. `unresolved`
     with `detail: 'spender-unbindable'`. Supply the input and restore again. It is a `conflict` when the inventory
     recorded another transaction hash, or when a known input differs.
   - The recorded transaction, or the one the Shield lookup named, succeeded and cannot be bound because an input is
     missing (R2, RV-C2-04): one of the inputs above, or the intent has neither a nullifier nor an `npk` to look for.
     `unresolved` with `detail: 'receipt-unbindable'`, also for an abandoned intent. The payment may have landed.
   - Own reverted spend: `unresolved` (the proof is replayable while its nullifiers are unspent). Own reverted deposit:
     `failed` at the finality depth, unless the Shield lookup names another transaction with its note. An adapter without
     the lookup leaves it `unresolved` with `detail: 'shield-search-missing'` (R3SR-V2-03), except when the live journal says
     `failed`: the same calldata may have landed in a second transaction. Foreign or unbound receipts: `unresolved` (`receipt-unbound`), never `failed`.
   - Abandoned after submission with nothing pointing to an inclusion: `abandoned-watched` (final for restore, no
     move; keep watching it, A's `classifyRecord` policy).
   - Abandoned after submission and one of its notes was spent by another transaction at the finality depth (R2, REG-03):
     `abandoned-watched` with `detail: 'notes-spent-elsewhere'`. The spend can never land. This needs proof: a note of the
     intent is still unspent, two transactions spent its notes, or the one spender is bound to another intent of the
     inventory (the confirmed retry). One unknown transaction that took every note stays a `conflict`: it may be this
     payment.
   - The same unknown transaction, or a deposit whose note is on chain in a transaction that cannot be matched, once it is
     final and the user has said that the payment may already be made (AB2-R3-02): `abandoned-watched` with
     `detail: 'possibly-paid-acknowledged'`. The word comes from the provider's `abandon` or from `possiblyPaidAcknowledged`.
   - An intent that the inventory lists as abandoned while the live journal holds it as submitted is open (C2V2-03): give it up
     there, with evidence.
   - A journal record that may be on chain but is missing from the inventory keeps the phase at `reconciling` and is
     listed in `unresolved`.
   Apply each `recommendedState` with `applyReconciliation(guard, record, reconciliation)` (R1, RG-REC-05). It calls
   `SettlementGuard.advanceTo`, which walks `reconciliationPath` (for example `submitted -> included -> confirmed`) with
   one CAS per step, passes `reconciled: true` for chain outcomes only, never abandons a `submitted` record, and is a
   no-op when the record is already there. This module never writes the journal by itself.
6. Phase `restored`: the lease is released and the report includes `nextInventory` (sequence + 1, new scan heights,
   reconciled states with `everSubmitted` set for chain outcomes). Its `journalCoverage` is `complete` only when the
   inventory was complete, `journal` was given, lists every inventory intent and holds at least the recorded record
   count; it is `lost` otherwise (sticky; "Lost journal" is the only way on). Its `journalRecordCount` is the live count when complete. `canSpend` is
   always `false` in the report; only `assertRailgunSpendSafeguards` can allow a spend.

Re-running is idempotent. A finished session with the same inventory returns the same report, but only while the engine
still holds this wallet over every scanned range from the plan start, the journal names nothing the inventory lacks, and
the journal is neither newly lost nor back (R2, RV-C2-03, RV-C2-11). The session holds a digest of the inventory and of the journal view
(intent, state, `everSubmitted`) its result came from. Any other journal or inventory is reconciled anew (C2V2-03); so is a
session written before R3, once. After a second storage loss, a
re-created engine wallet, or a foreign engine wallet it rescans. Failure paths never set `restored`.

## Spend gate

`assertRailgunSpendSafeguards(input)` throws `RailgunRecoveryError`, checking in this order:

1. `INVENTORY_UNVERIFIED`
2. `BACKUP_UNCONFIRMED`: a verified confirmation (R1, RG-REC-03): from `confirmRailgunBackup` (the adapter re-derives
   the address from the re-entered secret), the restore report's `backupConfirmation`, or `decodeBackupConfirmation`
   of bytes stored in the encrypted vault. A plain object with the same fields is refused. Its age is bounded by
   `policy.maxBackupAgeSeconds`, default 90 days (R2; detail `backup-too-old`).
3. `INVENTORY_INCOMPLETE`: chain not covered, journal lost, no scan start, a journal intent that may be on chain missing
   from the inventory, or (R1, RG-REC-01) an inventory intent that is not final missing from `openJournal`, or a live
   `journalRecordCount` missing or below the recorded one. Pass every journal record (`IntentJournalPort.list()`) as
   `openJournal`, or export a new inventory after releasing records, so released snapshot intents are still listed.
   `detail` names the condition (R2, REG-2).
4. `RESTORE_REQUIRED`: a restore session exists and is not `restored`, or the engine has no wallet.
5. `ENGINE_WALLET_MISMATCH` (R1, RG-REC-03): `local.walletFingerprint` is missing or names another wallet.
6. `UNRECONCILED_INTENTS`: any `submitted` / `included`, unknown or inconsistent (`state` vs `everSubmitted`) intent in
   the journal or inventory. Intents abandoned after submission do not block (settlement-provider policy) and are
   listed in `watchedIntents`.
7. `SCAN_INCOMPLETE`: no scan, the scan is below the last activity, or (R1, RG-REC-04) `local.scannedFromBlock` is
   missing or above the scan plan start (R2, REG-5: detail `scan-starts-too-late`).
8. `SCAN_STALE`: the scan is older than `maxScanAgeSeconds` (default 600), lags the head by more than `maxScanLagBlocks`
   (default 32), or is ahead of the head or in the future.

### Error details (R2)

`RailgunRecoveryError.detail` is set where one reason covers several conditions, or null. The reasons are unchanged.

| Reason | `detail` | Next step |
| --- | --- | --- |
| `BACKUP_UNCONFIRMED` | null | Ask for the seed phrase (`confirmRailgunBackup`). |
| `BACKUP_UNCONFIRMED` | `backup-too-old` | The same; the last confirmation is older than the limit. |
| `INVENTORY_INCOMPLETE` | `journal-lost` | A new scan or a newer copy does not help. See "Lost journal". |
| `INVENTORY_INCOMPLETE` | `journal-behind`, `intents-missing-from-journal` | The gate did not get the whole journal, or it was lost. Pass every record. If it is gone, restore without `journal`; then "Lost journal". |
| `INVENTORY_INCOMPLETE` | `intents-missing-from-inventory` | The inventory is older than the journal. Export with `nextInventoryFrom`. |
| `INVENTORY_INCOMPLETE` | `intent-unreconcilable` | An intent has no hash, nullifier or npk. Export again from the journal. |
| `INVENTORY_INCOMPLETE` | `chain-not-covered`, `scan-start-unknown` | Add the chain, or supply its deployment block (`deploymentBlocks`). Restore gives the second one too, also when a loss is to be accepted. |
| `SCAN_INCOMPLETE` | null | Sync again. |
| `SCAN_INCOMPLETE` | `scan-starts-too-late` | Syncing again never clears it. Run `restoreRailgunWallet`: it asks the adapter to scan from the plan start (the deployment block when no creation block is usable), and the adapter re-creates the engine wallet at that block. A wallet that has only received needs this once. |
| `SCAN_INCOMPLETE` | `journal-loss-too-recent` | Restore once with this inventory and without the acknowledgement, if not done yet; then wait for more blocks (see "Lost journal"). |

After the gate checks it also runs settlement-provider `assertRecoverySafeguards` over the requirement statuses. Stale
local state never authorizes a spend. PPOI/eligibility checks are separate and are not weakened here.

## Lost journal (R2, REG-2)

A lost journal can have held payments that no inventory lists. Nothing on chain names them, and a signed copy may still be
included later. So `lost` blocks spending, and no restore, scan or export clears it. Restore reports
`journalCoverage: 'lost'` with `journalLossAccepted: false`; do not present that as ready to spend.

The way on has two locks. **It is off by default, and turning it on is an owner decision (OD-18, option C).**

1. The user accepts the loss:
   - Run `restoreRailgunWallet`. When a new journal exists, pass it as `journal`, here and in the next step: an intent it
     holds is settled there, not given up here (RV-C2-10). Omit `journal` only when there is none. The session records the
     head of each chain when a restore first finds the loss.
   - Tell the user: "Payments made after your last recovery record are not known here. One of them may still go through.
     If you make the same payment again, it can be paid twice. Check with the recipient first."
   - At least `minConfirmations` blocks later, and only on their explicit answer, run it again with
     `journalLossAcknowledged: true`. Earlier it fails with `SCAN_INCOMPLETE` / `journal-loss-too-recent`.
   - The wait belongs to this loss and this inventory (RV-C2-03). It starts again when the journal was there in between,
     when the inventory was exported later (it may list a newer payment), or when the new journal lost records. The
     `nextInventory` of the restore that found the loss counts as the same one, so storing it costs nothing.
   - Every chain needs a known deployment block, otherwise `INVENTORY_INCOMPLETE` / `scan-start-unknown` and nothing
     changes (RV-C2-07). An acceptance forgets the creation blocks, so nothing could be restored without one. Chain 84532
     has none here: pass `deploymentBlocks`, then and in every later call.
   - Intents whose record is gone and that nothing on chain points to become `abandoned` and stay watched
     (`detail: 'journal-loss-accepted'`). An intent that is included, contradictory, whose notes were spent by a
     transaction that cannot be matched, whose own transaction succeeded but cannot be matched, or (deposits) whose note
     was found on chain, keeps the phase at `reconciling`, and nothing is accepted (RV-C2-04). So does a deposit when the
     adapter has no `findShieldTransaction`: nobody looked for its note (`detail: 'shield-search-missing'`, C2V2-05).
   - For an intent that stays open because a final transaction took its notes, or carries its deposit, and cannot be matched, ask a
     second question: "This payment may already have been made. Check with the recipient before you pay again." On yes, run the
     restore again with its digest in `possiblyPaidAcknowledged` as well (AB2-R3-02). It also works later, for an intent that an
     accepted loss gave up and whose notes were spent since.
   - Store `nextInventory`. Its coverage is still `lost`, with `journalLossAcceptance` set and creation blocks removed.
2. The owner enables it: `SpendSafeguardPolicy.allowAcceptedJournalLoss: true`. Without it the gate still answers
   `journal-lost`. With it every other check applies, now with a full scan from the deployment block. The gate result has
   `journalLossAccepted: true` and lists the abandoned intents in `watchedIntents`; warn before each payment.

After that, pass the new journal to every restore and export with `nextInventoryFrom`. A second loss ends the acceptance,
and the wait starts again: the restore then reports `journalCoverage: 'lost'` with `journalLossAccepted: false`. An
accepted intent that the live journal lists after all leaves the accepted list. If the accepted report is lost before it
is stored, restore again and repeat the steps.

The wait covers what a restore or an export saw. A payment that no restore and no export read before its journal was lost
leaves no trace here (residual). This holds for a new journal, and also for the original one (C2V2-06): after a restore that could
not read the journal, the loss is recorded; when the journal is readable again the gate can pass, and a payment made then
does not start the wait again. So export after every journal write, and whenever a restore ran without the journal, run one
**with** the journal before the next payment.

What stays true after an acceptance: a copy of a payment that only the lost journal knew can still be included. The
contract never lets one note be spent twice, but a repeated payment from other notes can be paid twice.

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
  - `findShieldTransaction` (R1, optional): the proxy transaction whose `Shield` event carries `npk`, from `fromBlock`. An
    adapter without it can never accept a journal loss that includes a deposit (C2V2-05), nor call a reverted deposit
    `failed` (R3SR-V2-03).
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
- `journalCoverage: 'lost'` blocks spend, even after a restore, unless the user accepted the loss and the owner enabled
  `allowAcceptedJournalLoss` ("Lost journal"; default off, OD-18).
- An intent that stays `unresolved` (no receipt, no spent nullifier) blocks spend with no time limit. This module sets no
  dropped-transaction rule. With a live journal the way on is the provider's `abandon` (chain evidence plus user
  consent), then `nextInventoryFrom`. Without one (`not-found`, or `journal-missing` for a snapshot taken before
  submission) it is "Lost journal".
- An intent whose notes were all spent by one transaction that cannot be matched, or whose deposit was found in other calldata,
  and whose journal is lost, needs the user's own answer (`possiblyPaidAcknowledged`, AB2-R3-02). It may have been paid, and this module
  cannot find out. Somebody who shields to the note key of a pending deposit can force the question; the money goes to the
  user.
- An intent whose recorded transaction succeeded although its notes are unspent, or with another effect, stays blocked. That is a
  contradiction in what the adapter reads, not something to acknowledge.
- With a live journal, a confirmed retry that no export ever listed leaves the abandoned payment a `conflict` until one of
  the two steps under "Exporting the next inventory" is taken (RV-C2-06).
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
- **R1-RG-REC-03**: superseded by R2-FV-01 below (confirmations now have a default maximum age).
- **R1-RG-PRIV-03 (residual)**: the session key stays computable from the public 0zk address. A keyed fingerprint
  would need a vault-derived secret in this module's API; it is left to an owner decision. Keep the store encrypted.
- **R1-W6-03**: a deposit's own reverted receipt is final (`failed`) at the deployment depth; a spend's never is
  (replayable proof). A spend whose nullifiers stay unspent after a revert is `unresolved` here (spend blocked).
  The way on is the provider's `abandon` (R1-INT-W6-04 in the package DEVIATIONS.md): it accepts the bound reverted
  receipt at depth, every nullifier unspent, and the user's consent (`RevertedReplayableAbandonEvidence`). The old proof
  stays valid, so a retry of the same payment must spend one of the same notes in the same tree; the contract then lets at
  most one of the two land. The abandoned intent is `abandoned-watched` in the next restore.
- **R1-W6-03 (residual)**: restore binds a receipt by target, calldata digest and effect, not by sender: the inventory
  records no authorizing address. A third party replaying the same calldata produces the same effect (for a spend, the
  same nullifiers; for a shield, a note to the same npk funded by the replayer), so it is reported as this intent's
  inclusion. The provider side may add a sender check for self-submission.
- **R1-W6-04**: an intent abandoned after submission is `abandoned-watched` for restore and listed in `watchedIntents`
  by the gate; it does not block (settlement-provider policy), but the UI must keep watching and say so.
- **R1-RG-INFO-01**: the seal/open AAD part of this finding belongs to the provider (`provider.ts`), not this module.

### R2 remediation decisions (GP-RAILGUN-01 round 2, work package C2)

- **R2-FV-01** (FV-01, REG-3, RG-REC-03): backup confirmations expire after 90 days by default. The owner can ratify
  another limit; there is always one. A confirmation stays an assertion by the adapter and its encrypted store. No keyed
  tag was added: it would not stop an adapter that never asked for the seed phrase.
- **R2-REG-1**: missing binding inputs are `unresolved`, not `conflict`. Nothing is attributed that was not before.
- **R2-REG-2**: the acknowledged way out of a lost journal exists, and the gate honours it only when the owner enables it.
- **R2-REG-4**: `nextInventoryFrom` carries the loss forward. The integration must use it; this module cannot see an export
  built from the bindings alone. An export refused as inconsistent leaves the previous inventory in place.
- **R2-REG-5**: the scan start rule of RG-REC-04 is unchanged. Using the creation block of a wallet with no known activity
  would accept a creation block that is too late.
- **R2-REG-INFO-3**: restore sessions are format `v2`. Whoever restored before needs one more restore.
- **R2-REG-03** (restore side): an abandoned spend ends when one of its notes was provably spent elsewhere.
- **R2-RV-C2** (independent review of this lane): the tests are named `RV-C2-01` to `RV-C2-13`. The wait before accepting a
  loss is bound to the content of the inventory, not to its sequence number, because two exports can carry the same
  number. The session record of a loss changed inside format `v2`; no earlier `v2` was released.

This document makes no statement about on-chain confidentiality: recovery reads public chain data and indexers, and those
reads can be observed.
