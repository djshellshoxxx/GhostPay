# ADR-0026: Local invoice-to-payment reconciliation and encrypted receipt archive

Status: Accepted for the web app, describing the implementation as it stands (documentation of current behaviour, not
a new decision). Audit gap G-04.

Numbering: `docs/adr/ADR-LOG.md` already carries an inline entry titled `ADR-0025` for this same design (audit docs cite
it as ADR-0025). ADR-0025 was taken, so this standalone record uses the next free number. The inline entry remains the
decision record; this file expands it into implementation-level detail. See Open items.

Citations use `path:symbol`. Symbols are functions, classes or constants in the named file.

## Context

On-chain data carries no invoice reference (ADR-0003: no invoice id in any contract call or event). A seller therefore
cannot read from the chain which payment settles which invoice. Two options were considered in COMPLETION_PLAN 2c: an
invoice reference in announcement metadata (links every payment of a seller across invoices for any chain observer) or
local matching (private, less exact). The design chosen is local matching only, run in the seller's browser.

The implementation has three parts:

- `apps/web/src/lib/reconciliationMatch.ts`: pure matching. `proposeInvoiceMatch` returns `exact`, `ambiguous` or `none`
  for one observation against registered invoices. `registrationFromInvoice` builds the minimised registration.
- `apps/web/src/lib/reconciliationVault.ts`: `ReconciliationVault`, the encrypted document (observations, registrations,
  archived receipts, reorg tombstones), its compare-and-swap writes and its import/export.
- `apps/web/src/components/ReconciliationLedger.tsx`: the seller UI (unlock, observations, proposals, registrations,
  `ReceiptArchive`, encrypted backup, and the legacy plaintext section).

The legacy plaintext ledger (`apps/web/src/lib/reconciliationLedger.ts`) is retained only for reading, exporting and
deleting old data.

## Decision

1. **Matching is local and proposal-only.** Nothing is published. `proposeInvoiceMatch` is a pure function over one
   observation, the registered invoices and a context of observations. A result is a hint; only a seller confirmation
   links anything (section "Why matching is proposal plus confirm").
2. **Opt-in registration, minimised.** The invoice-creation form offers a checkbox that is unchecked by default
   (`apps/web/src/views/CreateInvoice.tsx`, `registerForMatching` state). When checked, `registrationFromInvoice` keeps
   only the digest, nonce, chain, asset, expected router net amount, creation and expiry times, and a registration
   timestamp. Fiat-quoted invoices are refused (`registrationFromInvoice` throws `UserFacingError` unless
   `amountPolicy.mode === 'fixed_token'`).
3. **All reconciliation state is one encrypted document per seller and chain scope.** Observations, registrations,
   archived receipts, the reorg cutoff and tombstones live inside a single AES-GCM envelope managed by
   `ReconciliationVault` (see "What is stored locally").
4. **Matching rules** (`proposeInvoiceMatch`, constants in `reconciliationMatch.ts`):
   - Only an *eligible* observation takes part: `evidenceStatus === 'verified-at-scan'`, `evidenceSource ===
     'verified-router-scan'`, no `invoiceDigest` annotation, and `provenance` absent or `'live-scan'` (`eligible`).
     Imported history and reorg-invalidated observations never take part: neither is proposed, confirmed or counted as
     paid. An imported link does hold its invoice provisionally (see "Links restored from a backup"). The one linked
     record that gets a proposal is a verified payment that proved late and still lacks the late decision (see
     "Confirmation and late payments").
   - A registered invoice is a *candidate* for an observation when chain id and asset match, the invoice's
     `expectedNetMinorUnits` equals the observation's `amountMinorUnits`, and the canonical block timestamp is at
     least `createdAt - 300` seconds (`candidate`). The timestamp comes from the same canonical header whose number
     and hash were checked against the announcement.
   - Invoices held by a link are removed from the open set before matching (`proposeInvoiceMatch`, `claimed`,
     `reservesInvoice`): every linked observation that is not invalidated holds its invoice, whether it is verified,
     pending, quarantined or restored from a backup (also a restored one invalidated only as a precaution, see below).
     When nothing else is open and only restored links hold the matching invoices, the result is `ambiguous`, reason
     `restored-link`, which cannot be confirmed. If the payment is late for the single invoice so held, the reason is
     `restored-link-late`: it still cannot be confirmed, but the seller may accept it by the explicit late decision.
   - More than one candidate invoice: `ambiguous`, reason `multiple-invoices`.
   - For the single candidate invoice, another eligible observation that is also a candidate: `ambiguous`, reason
     `multiple-payments` (`competing`). When this observation is verified and late, and every competing one is late and
     either verified or a claim that a scan could not verify (a router call through a smart wallet), the reason is
     `late-observation` instead, because only the late acceptance action can link any of them.
   - A canonical block timestamp at or after `expiresAt`: `ambiguous`, reason `late-observation`.
   - Otherwise `exact`. The exact window is `[createdAt - 5 min, expiresAt)`, measured by canonical block timestamp.
     Late scans can still match when their verified payment block is before expiry.
   - A record without `blockTimestamp` remains review-only, with reason `missing-block-time`, when chain, asset and
     amount otherwise match. `recordedAt` remains audit and reorg-cutoff metadata; it never establishes invoice timing.
     `blockTimestamp` is optional in version 1 records, so old encrypted vaults and backups remain readable. Import
     never fills a missing block timestamp from local time.
5. **Amount is the router net amount.** `registrationFromInvoice` computes it as `routerNet(grossForNet(wanted))` for
   `feePolicy === 'payer_pays'` and `routerNet(wanted)` otherwise, both from `@ghostpay/chain-adapters`. Observations
   carry `metadata.netAmount` through `recordFromVerifiedMatch` (`apps/web/src/lib/reconciliationLedger.ts`).
6. **Confirmation re-runs matching inside the write.** `ReconciliationVault.confirmProposal` applies `withSaved` and
   then `proposeInvoiceMatch` on the current decrypted document and supplied unsaved scan observations inside `change()`.
   Context records are bounded (20,000, the most one scan session holds) and validated for this seller and chain; stored provenance/invalidation takes precedence
   on duplicates. It links only when the result is `exact` and names the requested digest; anything else throws the
   "no longer has a single exact invoice match" message.
7. **Archive is opt-in and never evidence.** The receipt panel offers an archive action (`ReceiptPanel.tsx`,
   `archiveReceipt`). Archived receipts are not read by matching (see "Why a seller-signed receipt is never payment
   evidence").

## Privacy and data lifecycle

### What is stored locally

Storage location and keys:

- IndexedDB database `ghostpay-reconciliation-encrypted`, object store `vaults`, key `${sellerKeyId}:${chainId}`
  (`apps/web/src/lib/reconciliationVault.ts:IdbReconciliationVaultStore.db`, `ReconciliationVault.snapshot`, `scopeKey`).
- `sellerKeyId` is `checkpointKeyId(spendingPublicKey, viewingPublicKey)`, a SHA-256 of the public key pair
  (`apps/web/src/lib/scanClient.ts:checkpointKeyId`). It is a public identifier of the seller scope, not a key.

Persisted envelope (plaintext on disk): `format`, `version` (1), `sellerKeyId`, `chainId`, `salt` (32 random bytes,
new per write), `iv` (12 random bytes, new per write), `ciphertext` (`ReconciliationVault.encrypt`, `parseEnvelope`).
`parseEnvelope` also caps the text at `MAX_VAULT_BYTES` (8,000,000).

Encryption (`ReconciliationVault.aes`, `aad`, `encrypt`, `decrypt`):

- Base key: the 32-byte viewing key from `revealViewingKey` (`apps/web/src/lib/session.ts`), imported as HKDF key
  material in `ReconciliationVault.unlock`. The caller's key buffer and the local copy are zero-filled in `unlock`'s
  `finally`.
- Per-write AES-GCM-256 key: HKDF-SHA-256 with the envelope salt and info `GhostPay/reconciliation/v1/aes-gcm|<sellerKeyId>:<chainId>`.
- AES-GCM with 128-bit tag. AAD is the JSON of the envelope header (`format`, `version`, scope, `salt`, `iv`).
- Plaintext document is JSON of `Document`, which contains:
  - `records`: `VaultRecord` items. Fields are those of `ReconciliationRecord` in `reconciliationLedger.ts`: `id`,
    `sellerKeyId`, `chainId`, `transactionHash`, `blockNumber`, `blockHash`, `logIndex`, `stealthAddress`, `asset`,
    `amountMinorUnits`, `viewTagMatched`, optional `invoiceDigest`, optional canonical `blockTimestamp` (Unix seconds),
    `recordedAt`, `evidenceStatus`, `evidenceSource`,
    plus `provenance` (`'live-scan' | 'imported-history'`).
  - `invoices`: `RegisteredInvoice` items (digest, nonce, chain, asset, expected net, `createdAt`, `expiresAt`,
    `registeredAt`; see `reconciliationMatch.ts:RegisteredInvoice`).
  - `receipts`: `ArchivedReceipt` items (`SignedReceipt` plus `archivedAt`).
  - `invalidatedFrom`, `invalidatedAt`, `tombstones`, `saturated`.
- The module's own comment states that only ciphertext and public scope identifiers are persisted and that no plaintext
  document is cached (`reconciliationVault.ts`, comment above `ReconciliationScope`).

Bounds, enforced on write, decrypt and import (`validateDocument`, `encrypt`, `mergeImport`):

| Bound | Value | Symbol |
| --- | --- | --- |
| Vault ciphertext text | 8,000,000 characters | `MAX_VAULT_BYTES` |
| Decrypted plaintext | 4,000,000 bytes | `MAX_VAULT_BYTES / 2` in `decrypt` |
| Observations and tombstones | 2,000 each | `MAX_RECONCILIATION_RECORDS` |
| Registered invoices | 500 | `MAX_REGISTERED_INVOICES` |
| Archived receipts | 500 | `MAX_ARCHIVED_RECEIPTS` |

Never stored (`registrationFromInvoice` and its comment on `RegisteredInvoice`): invoice line items, memo, fiat totals,
meta-address, signer public key. Never stored in any form: spending or viewing private keys. The viewing-key buffer is
zero-filled in `ReconciliationVault.unlock` after it is imported with `crypto.subtle.importKey('raw', …, 'HKDF', false, ['deriveKey'])`; while unlocked the vault holds only that non-extractable WebCrypto base key (`this.base`), in memory, from which per-write AES-GCM keys are derived. Plaintext observations are never written to
`localStorage`: the legacy write path is disabled (see below).

### Retention

No time-based expiry, pruning or automatic deletion exists in `reconciliationVault.ts` or `reconciliationLedger.ts`.
Observations, registrations and receipts persist until the seller deletes them, or until the browser clears the site's
IndexedDB. Locking or changing session does not delete anything; it only clears memory (see below). Reorg tombstones
and the cutoff persist across "delete observations" (`clearRecords` keeps them).

### Lock, session change and stale actions

- `ReconciliationVault.lock` drops the base key and bumps `revision`, so in-flight operations fail with the stale guard.
- `ReconciliationLedger.tsx:reset` (the Lock button, a change of chain or seller key, and any session change via
  `subscribeSession`) locks the vault and clears all component state. Unmounting locks the vault through the cleanup of
  the mount effect in `ReconciliationLedger`.
- `ReconciliationLedger.tsx:run` checks mounted state, revision, chain and seller scope, and session identity before and
  after each action. Writes go through `ReconciliationVaultStore.compareAndSwap` (the interface documents an exact
  previous-ciphertext comparison inside one transaction), with up to four attempts in `ReconciliationVault.change`, so a
  concurrent tab cannot be overwritten blindly.
- Live observation saves and match confirmations pass `scanActionGuard` through `ReconciliationVault.change` to the
  storage transaction. Changing the scan result array or its current-scope flag while encryption is pending invalidates
  the action before the write. The guard is also checked after the commit; an error at that point does not undo a committed
  write, so callers must refresh the vault instead of assuming every error means nothing was saved.

### Export and delete

Encrypted backup:

- "Export encrypted reconciliation backup" (`ReconciliationLedger.tsx`) calls `ReconciliationVault.exportEncrypted`,
  which returns the stored envelope text, and downloads `ghostpay-reconciliation-encrypted.json`. The file is readable
  only with the same seller's viewing key.
- Import is a preview then activate (`previewImport`, `activateImport`). Activation decrypts the backup again against
  the current database and merges with `mergeImport`. Plaintext legacy ledgers and seller receipts are not accepted as
  backups (UI hint in `ReconciliationLedger.tsx`).
- An observation the vault already holds stays local, but takes over the backup's invoice link and late decision when it
  has no link of its own, or the late decision alone when both carry the same link and only the backup has one. Either
  way the copies must state the same transfer, neither may be invalidated for a confirmed replaced block, and no
  payment that only this vault linked may hold that invoice. A backup's decision, with its link, is not taken over when
  this vault already holds a decision for that invoice. It also takes the backup's block time if it has none. Unless
  another payment was linked to the invoice here, the order of restoring and scanning therefore does not change which
  invoice a payment belongs to. One further exception: a link without a late decision is not taken over when the invoice is registered here (or in
  the backup) and the payment is late for it, so the seller can still accept it.
- A link that arrives only in a backup is untrusted history until a scan verifies its payment (see "Links restored
  from a backup").
- The merge is bounded by `MAX_RECONCILIATION_RECORDS` as well. `mergeImport` keeps every backup observation the vault
  does not hold yet (invalidated ones included), so the merged count can pass the limit although the backup and the vault
  each fit. `previewImport` reports that count (`mergedRecordCount`, from the same `mergeImport` call), the limit
  (`recordLimit`) and `overRecordLimit`. `activateImport` repeats the check on the merge of the vault as it is then, after
  the invoice and receipt checks and before the document is encrypted, and throws
  `error.reconciliationVault.thisBackupWouldExceedTheReconciliationRecordLimit` with `count` and `limit` values, so
  nothing is written and the stored ciphertext is unchanged. Before this check the same merge failed later in
  `validateDocument` with the generic `invalidReconciliationDocumentOrRecordLimit`, after a preview that had looked
  fine. The ledger shows the key's message in place of the activation controls, and clears a preview that activation
  refused for this reason, since it described an older vault. The preview fields are additive and no stored format changes.
  Only the ledger reads the new preview fields so far. The CLI `reconcile import --dry-run` and the combined tag and history
  import in `TagArchive` do not yet act on `overRecordLimit`; activation refuses there too, with the generic backup error in the CLI
  and after the tags are committed in `TagArchive`. Both are tracked as follow-ups in `docs/ai/ACTIVE_WORK.md`.

Encrypted vault deletion:

- "Delete encrypted observations" calls `clearRecords`. Confirmed by `window.confirm`. It empties `records` and keeps
  `invalidatedFrom`, `invalidatedAt`, `tombstones`, `invoices`, `receipts` and `saturated`, so old backups cannot revive
  invalidated observations.
- Registrations: `removeInvoice` (one) and `clearInvoices` (all). Removing a registration never changes observations or
  their annotations (`removeInvoice` doc comment; UI text "Saved observations and links are kept").
- Receipts: `removeReceipt` (one, by signature) and `clearReceipts` (all), both confirmed in `ReceiptArchive`.
- Deletions are allowed while the vault is saturated (read-only). Writes that add data are refused.

Unreadable stored vault (BL-01): read, export and clear stay fail closed when the stored text cannot be decrypted or
fails `validateDocument`. Three handle methods give an explicit way out without changing `ReconciliationVaultStore`:

- `inspectStored` reports `absent`, `readable` or `unreadable`. A guard failure is rethrown, never reported as unreadable.
- `exportRaw` returns the stored text exactly as held, with no decryption or parsing (download
  `ghostpay-reconciliation-unreadable.json`).
- `discardUnreadable(expectedText)` runs one `compareAndSwap` of exactly `expectedText` for an encrypted empty document.
  It refuses, leaving the stored text untouched, when the text is not what the caller exported, when it can be opened, when
  the compare-and-swap loses a race, or when a guard fails. The first three each have their own error key and a guard
  failure surfaces the session guard's own error. The empty document sets `invalidatedFrom = "0"` and
  `invalidatedAt` to the discard time, so `mergeImport` marks every observation of a backup recorded before the discard as
  invalidated: the tombstones and cutoff the old vault held are gone, and without this an older backup could revive an
  observation a reorg had replaced. It uses the device clock, as `invalidateFrom` does. No stored format changes.
- The ledger shows this only in the unreadable state: export first, then a confirmation step on the page (not a browser
  dialog) that states which data is lost and how to rescan. The Scan and receive page resumes from its saved checkpoint
  by default and the checkpoint only advanced while the vault was readable, so it is past the lost observations: the
  text tells the owner to untick Resume from checkpoint (or clear the checkpoint) and scan from the first payment block.

Plaintext exports (deliberately unencrypted, each behind a confirmation):

- Archived receipts: `ReconciliationVault.exportReceipts` returns `[` + `receiptJson` of each entry + `]`.
  `receiptJson` re-verifies every signature. Downloaded as `ghostpay-receipts.json`. The UI warns the file reveals payment
  details.
- Legacy records: `exportUntrustedLegacyReconciliation` returns the raw stored bytes, up to 2,000,000 bytes
  (`MAX_LEDGER_BYTES`). Downloaded as `ghostpay-untrusted-legacy-ledger.txt`.

### Legacy plaintext ledger

- Key names: `ghostpay.reconciliation.records.v1` (data) and `ghostpay.reconciliation.enabled.v1` (flag).
- Writing is disabled: `isReconciliationLedgerEnabled` returns `false`; `setReconciliationLedgerEnabled(true)` and
  `saveReconciliationRecord` throw ("The legacy ledger is read-only").
- Reading: `readReconciliationRecords` (the UI's "Read untrusted legacy records" button). Results are shown as untrusted.
- Deleting: `clearReconciliationRecords` removes the data key (and `setReconciliationLedgerEnabled(false)` removes both
  keys).
- Legacy data is never imported as payment proof or copied into the encrypted vault (UI text in `ReconciliationLedger.tsx`).

### Reorg invalidation

- The scanner reports a reorg through `onQuarantine` and `onReorg` (`apps/web/src/lib/scanClient.ts`, calls near lines
  278 and 303). `apps/web/src/views/Scan.tsx` (`onReorg`) collects observations of the current run at or above the
  rolled-back block, then calls `ReconciliationVault.invalidateFrom(block, observed, canonicalHash)`.
- `invalidateFrom` reads the canonical block hash for each affected height (at most 8 reads in flight,
  `CANONICAL_READS_IN_FLIGHT`). If any read fails, nothing is written, and the error is surfaced by `Scan.tsx`.
- Only observations whose stored `blockHash` differs from the canonical hash are invalidated
  (`evidenceStatus: 'invalidated-after-reorg'`) and tombstoned. Unchanged history is untouched, so a shallow or overstated
  rollback cannot invalidate it.
- The cutoff (`invalidatedFrom`, `invalidatedAt`) is merged with any earlier cutoff (`mergeCutoffs`). It applies to
  later imports of observations the vault did not hold.
- A tombstoned observation id is refused for good by `withSaved` ("This historical observation was invalidated by a
  reorg").
- If tombstones exceed `MAX_RECONCILIATION_RECORDS`, the vault becomes `saturated` (read-only) and the cutoff is widened
  to cover the tombstones that no longer fit. `invalidateFrom` then
  throws a `UserFacingError` telling the seller to export the history.
- A tombstoned observation no longer counts as `claimed`, so an invoice linked only to it reopens for matching
  (`proposeInvoiceMatch`, `claimed` filter).

### Links restored from a backup

An imported observation keeps `provenance: 'imported-history'`. It is never payment evidence, and archived receipts are
not involved.

- Provisional reservation. An imported link holds its invoice unless its inclusion is tombstoned, so a different
  payment of the same amount is not offered or confirmed for it. That includes a copy invalidated only as a precaution,
  by a reorg cutoff (for example after `discardUnreadable`). The seller can still link another on-time payment by hand,
  as with a link this vault made itself (partial and top-up payments stay possible), and can accept a late one by the
  explicit late decision. That decision is offered only when no other matching invoice is open, exactly one matching
  invoice is held by restored links, and no other matching payment is on time, pending, or has lost its
  verification.
- Revalidation. Only a fresh verified observation of the same inclusion (same transaction, recipient, block hash and log
  index) replaces the imported record, using the live facts (`observeInvoicePayments` in the web scan, `save` and
  `confirmProposal` elsewhere). The link and late decision survive when the live facts agree with the restored copy:
  same block number, asset and amount, and agreeing block times. Otherwise the record becomes an ordinary unlinked live
  observation. A payment that proves late keeps its link: it is the seller's annotation and counts nothing until the
  late decision (see "Confirmation and late payments"). An imported block time is never used when the live observation
  has none: a scan then writes nothing for an imported link that has a block time, and `save` is refused. During a scan,
  a pending or unverified observation leaves an imported link as it is, and a read-only vault promotes nothing. Conflicting copies of one transaction are disputed as live observations are.
- Release. A web scan checks the block hash of imported linked observations in its range, and so does a confirmed
  rollback. A confirmed replaced block invalidates and tombstones the observation, which frees the invoice. A missing
  log, an unchanged block or an unreadable block hash changes nothing; after an unreadable hash the scan is asked to
  read that block again. A sighting that could not be verified asks for no replay of its own: rescan from the block. `readState` reports the tombstones so that a caller of `proposeInvoiceMatch`
  releases the same links the vault does.

Accepted residual: if the seller links another payment to an invoice (by hand or by a late decision) while the original
payment's restored link is still unverified, or before restoring a backup while this device does not yet hold the
original payment, both links are kept after verification and the invoice shows an amount above the expected one. If the
original payment is already saved here without a link, and the backup does not also link the other payment to that
invoice, the backup's link is not taken and the other payment keeps the invoice.

Known limits:

- A restored link whose payment can never be verified keeps its invoice. A different payment can still be linked by
  hand when on time, or accepted late under the conditions above. "Delete encrypted observations" (`clearRecords`; CLI
  `reconcile clear-records`) releases the link, together with every other stored observation. No action removes a single
  link. When restored links hold several matching invoices, a late payment gets no decision until the other
  registrations are removed.
- A late link that the seller does not accept, or cannot because it is a part payment, keeps holding its invoice.
- A saturated (read-only) vault cannot store another tombstone, so it keeps holding a restored link after a replaced
  block.
- The CLI has no scan, so it never releases a restored link after a reorg, and it has no late acceptance.

## Why a seller-signed receipt is never payment evidence

- A receipt is signed by the seller's signer key with domain `RECEIPT_DOMAIN` (`apps/web/src/lib/receipts.ts`).
  `verifyReceipt` checks the signature only and does not read the chain. A valid signature shows only that the holder of the
  private key for the receipt's embedded `signerPublicKey` signed these fields. It identifies the seller only after that
  key is compared with the invoice's signer (`bindReceiptToInvoice`), and it never shows that a payment arrived.
- Matching has no receipt input. `proposeInvoiceMatch` takes only an observation, `RegisteredInvoice` values and
  observations. `ReconciliationVault.proposals` and `confirmProposal` read `records` and `invoices` only.
  `reconciliationMatch.ts` states this at the top of the module.
- `ReceiptArchive` says the same to the seller ("never counts as payment evidence; archived receipts do not affect
  matching or verification").
- Archiving only stores the receipt after `verifyReceipt` (`ReconciliationVault.archiveReceipt`). Validity of the
  signature is not payment evidence.
- Practical consequence: any receipt the seller issued, even one for a transaction that never settled, verifies. The
  design therefore keeps receipts out of every decision path.

## Confirmation and late payments

- The invoice reference is absent from the chain. Each association is an inference from seller receipt evidence,
  chain, asset, amount and canonical block time. Identical amounts and competing observations can remain ambiguous.
- A transfer is late when the canonical block timestamp is at or after `expiresAt`. A late scan of an earlier
  transfer still uses the earlier block time. A transaction that reverted after its bounded router deadline
  contributes no payment evidence.
- Pending and unverified router observations that could match a registration are retained in the encrypted ledger.
  They cannot establish a paid state. A verified late transfer with a single compatible registration can be accepted
  explicitly after a complete scan and an independent recheck against the configured RPC sources. The encrypted
  vault repeats the match at commit and records the seller's decision time. The decision establishes a local
  association. Expiry does not reverse a transfer. If the payer paid the expired invoice more than once, the seller
  accepts one of the late transfers. That reserves the invoice, and the others stay in the ledger without a link.
- Confirmed reorgs invalidate the affected inclusion and retain its evidence and decision history. Conflicting or
  incomplete RPC evidence is shown as unresolved while fresh verification is pending.
- A completed scan retains the earliest unresolved seller-linked block in its checkpoint, including on-time and
  partial transfers. A missing log with an unchanged or unavailable header removes that inclusion from the
  invoice total until a clean rescan. A verified replacement block permanently invalidates the old inclusion.
  A lower agreed chain tip also withholds credit for a payment that lost confirmation depth, even behind a
  still-canonical checkpoint. Its original decision survives and a resumed scan can restore credit once final again.
  A vault at its invalidation-capacity limit can still withdraw credit and retain a decision. It remains read-only
  for new and revived payments. Other verified partials continue to count. An interrupted reconciliation write leaves the prior snapshot and
  checkpoint intact. Contradictory deliveries of one inclusion withhold its credit and require a clean page.
- A direct router call by another wallet can be eligible. Unsupported bare transfers and forged or unsupported
  announcements have no automatic invoice attribution through this scanner. Completing a scan or waiting for a
  timeout is insufficient evidence for reissuance.
- Manual links are seller annotations. They cannot substitute for the late acceptance action on a registered
  invoice. Lateness is judged by the named invoice when the payment does not predate it (within the matching
  clock-skew allowance), so an older expired invoice with the same amount does not block a link to a registered
  invoice the payment is on time for. A payment that predates the named invoice, such as a reissue created after a
  late payment, is judged like an unregistered digest: the link is refused while a compatible registered invoice that
  no other payment holds had expired by the payment's block time. The check uses the block time that will be stored.
- A link can prove late after it was made: the invoice was registered afterwards, the record had no block time yet, or
  the link came from a backup. The payment is not counted. `proposeInvoiceMatch` offers the late decision for the linked
  invoice only, under the conditions that would apply to the payment without the link, so an on-time or unverified
  rival, or another live or saved link on the invoice, withholds it. Several late links to one invoice that all lack
  the decision are rivals of each other, not holders: the seller accepts one. A link that only a backup holds leaves
  the decision on offer, as it does for an unlinked late payment.

## Consequences

- Matching is best-effort and local. It misses payments made by other clients with a different gross, and it leaves
  identical amounts ambiguous. The configured chain-specific finality and page scan bounds still apply.
- Anyone who can read the browser profile sees that a vault exists, its scope identifier (`sellerKeyId`), the chain
  id and the ciphertext size. Observations, registrations and receipts are encrypted. Only the envelope header is
  stored in clear (`reconciliationVault.ts:ReconciliationVault.encrypt`, and the comment above
  `ReconciliationScope`). Plaintext is visible to the page only while the vault is unlocked. Because `sellerKeyId` is a
  hash of the public key pair, it links the device to the seller's public meta-address. Audit 24 records this as Info
  (`docs/audits/24-ai-assisted-security-audit-2026-10-28.md`, finding L3-F9), and ADR-LOG's ADR-0025 entry accepts it.
- Plaintext exports of receipts and legacy records leak payment details if mishandled. They sit behind confirmations
  only.
- The format and bounds are part of the encrypted-data contract. This build reads version 1, 2 and 3 documents
  (`validateDocument`) and writes version 3. Any other build must accept version 3 before it can read a backup
  written by this one.
- The reorg path depends on the scanner reporting canonical hashes. If they cannot be read, nothing is written and the
  seller is warned to stop relying on historical records.
- The feature is web-only, experimental, and not audited on its own.

## Evidence (tests in the repository)

These tests exercise the described behaviour. They are listed, not re-run for this document.

- `apps/web/src/lib/reconciliationMatch.test.ts`: exact pairing, `none` cases (chain, asset, amount, early observation,
  no invoices), invalidated, annotated and imported observations never proposed, `multiple-invoices`, `multiple-payments`,
  claimed invoices not re-offered, `late-observation`, net amount for both fee policies, fiat refusal, strict validation.
- `apps/web/src/lib/reconciliationVault.test.ts`, `apps/web/src/lib/reconciliationVault.invoices.test.ts`: vault
  encryption, scope and envelope checks, CAS, invoices and receipts in the vault, import and reorg behaviour.
- `apps/web/src/components/ReconciliationLedger.test.tsx`, `ReconciliationLedger.invoices.test.tsx`: UI actions,
  confirmations, read-only state.

## Open items

1. **Version drift in ADR-LOG (resolved).** The inline ADR-0025 entry said "Document version 2"; it now records that
   the code writes version 3 (`Document.version: 3`, adding `invalidatedAt`) and reads versions 1, 2 and 3.
2. **Numbering.** This file is ADR-0026 because ADR-0025 is taken by the inline ADR-LOG entry. Decide whether to renumber
   the inline entry to a standalone file, or to keep this as an expansion.
3. **No retention policy.** Observations and receipts live until deleted. Decide whether a retention limit or an
   automatic prune is wanted.
4. **Forget local scan data.** Audit 24 (L3-F9) suggests a confirmed "forget this seller's local scan data" action and
   listing the identifiers in the browser-profile row of the threat model. Neither exists yet.
5. **Manual annotations are unchecked.** A typed digest that is not a registered invoice is stored and counted as a link
   (`MatchLedgerAction`, `save`). Decide whether to require registration.
6. **Expiry timing resolved (2026-11-16).** Matching uses timestamp from the verified canonical block header. A scan
   after expiry can still match a pre-expiry block. A post-expiry block or a legacy record without block time stays
   ambiguous for manual review.
7. **Plaintext exports rely on a confirmation only.** Consider a warning that the file must not be stored in shared
   locations.
8. **Legacy block-time migration (2026-11-16).** No data migration is needed. Version 1 record field `blockTimestamp`
   is optional. Old records remain readable and can be reviewed manually, but wall-clock timestamps never make them
   exact. New scans populate it only from a canonical header validated against the announcement's block number/hash.
