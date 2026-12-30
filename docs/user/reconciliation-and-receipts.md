# Local reconciliation and receipt archive

GhostPay can suggest which invoice matches a router-verified scan observation and keep seller-issued receipts in an
encrypted local archive. Both are optional. A local match is an inference, and a signed receipt is a statement signed by
a key; neither independently proves payment or establishes the seller's identity.

## Register and match an invoice

1. Create an invoice with a fixed token amount and explicitly select registration for matching. The checkbox starts off.
2. In **Scan and receive**, scan with the same seller keys and chain, then unlock the encrypted reconciliation vault.
3. Review a proposed invoice digest, chain, asset and router net amount. A unique match offers **Confirm proposed invoice
   match**. Confirming creates a local association; it does not silently mark an invoice paid or publish an invoice reference.
4. When more than one invoice or payment matches, the result is ambiguous. A payment whose verified block time is at or
   after invoice expiry, or a record with no verified block time, is shown for manual review and not proposed as a
   match. While a current scan shows a verified late payment, you can choose **Accept late payment for this invoice**
   if you know it is the one the payer meant to pay. The same choice appears when a payment you already linked turns out
   to be late. It names only the invoice you linked, even if another open invoice has the same amount; otherwise the same
   conditions apply. Until you accept it, GhostPay keeps your link and does not count the payment. There is no choice for
   a part payment or another amount. While a linked payment that this vault has verified keeps an invoice, GhostPay does
   not propose it for a payment you have not linked to it. A link that only a backup holds is covered below.
   A typed invoice digest is only your annotation and is not validated payment evidence.

Matching uses the payment's verified block time, not the time you scanned it, so saving a payment late does not make it
late. A payment from before the invoice was created (beyond a small clock allowance) is not suggested for it.

Only eligible router-verified scan observations participate. Imported history, reorg-invalidated observations, signed
receipt files and QR contents never become payment evidence through this workflow. A scan that changes while saving or
confirming invalidates the pending action; refresh and review the result before retrying.

An invoice link restored from a backup is not payment evidence and is not counted, but it holds its invoice: GhostPay
does not suggest or confirm a different payment for that invoice. Scan the block of the linked payment again to verify
it. A scan that finds the block replaced releases the invoice. You can link another on-time payment to it by hand.
If a different payment arrived at or after the invoice expired, the web app lets you accept it by your own decision only
when no other matching invoice is still open or waiting on a restored link, and no other matching payment is on time,
pending or no longer verified. The command-line tool cannot accept late payments. If both payments are later verified,
the invoice shows as above the expected amount. A link whose payment cannot be verified stays until you delete the saved
observations. The command-line tool does not scan, so it does not release these links.

## Compare linked invoice amounts

Each registered invoice shows the total of observations you explicitly linked, compared with its expected router net
amount. Totals use exact base units and are labelled below, equal to, or above the expected amount. A partial amount
does not generate an automatic match: enter the invoice digest only after checking the association yourself.

The comparison counts distinct transaction logs once and includes only live observations verified as final when
scanned, for the same seller, chain and asset. Imported history, pending/claimed observations and known reorg
invalidations are excluded. Contradictory copies of a transaction log make the comparison unavailable. Multiple
observations prompt a review for possible duplicate payments, including when several partial amounts add up exactly.

No linked observations means there is nothing eligible to compare; it is not an unpaid verdict. These local annotations
do not prove invoice attribution or current settlement. Rescan and inspect the transaction evidence before relying on
an older observation. The comparison does not send requests, link payments automatically, or change the vault format.

## Archive a seller receipt

Issue a receipt from an eligible scan result, review the fields, then explicitly choose its archive action. The archive
stores the signed receipt; it never contributes to invoice matching or chain verification. A signature establishes that
the corresponding private key signed the fields, not the person's identity or independent proof of payment.

Binding a receipt to a signed invoice checks the payment announcement's settled block timestamp against the invoice
time window (with a local clock-skew allowance before the quote timestamp, and strictly before `expiresAt`). Payments
settled on time remain bindable even after wall-clock expiry, while late-settled payments or scans without a verified
block timestamp are refused. Before signing a receipt, GhostPay also checks active encrypted reconciliation vault links
on this device and refuses to bind or sign a payment already linked to another non-invalidated invoice; if the local
vault cannot be opened or read, a notice discloses that the vault uniqueness check could not run (the receipt archive
itself is not checked as a uniqueness conflict at signing time, and this check only sees links stored locally).

The vault deduplicates receipt signatures and keeps at most 500 receipts and 500 invoice registrations per seller and
chain. The archive offers individual deletion, deletion of all archived receipts, and a plaintext receipt export after
confirmation. That export reveals payment details; keep it out of shared locations unless you intend to share them.

## Storage, backup and deletion

Reconciliation data is stored in this browser's IndexedDB and encrypted using a key derived from the seller's viewing key.
Stored invoice registrations contain only digest, nonce, chain, asset, expected net amount and timestamps. They omit
line items, memo, customer labels and full invoice links. Observations include transaction, block and recipient data.
Receipts retain their signed fields. Private seller keys are not saved in this document.

The public seller-scope identifier, chain and ciphertext size remain visible in the browser profile. Unlocked content is
visible to the page. There is no automatic retention deadline: entries stay until you delete them or clear this site's data.
Locking the vault clears access from the current component; it does not erase stored data.

- **Export encrypted reconciliation backup** saves ciphertext. Restoring it needs the same seller viewing key, so retain
  your encrypted seller keystore separately. A public seller-configuration QR cannot restore this archive.
- Backup import first previews the merged counts, then requires activation. Imported observations are historical and
  untrusted until rescanned; known reorg invalidation is retained.
- One vault holds at most 2,000 observations. The preview counts what the vault would hold after the import, so an
  observation already stored here is not counted twice. If that total is over the limit, the preview says so and offers no
  activation, and nothing is imported. Export what this device holds if you want to keep it, delete the observations here,
  then preview the backup again. If another tab adds observations after the preview and the total is then over the limit,
  activation refuses with the same message and changes nothing.
- Deleting observations keeps invoice registrations, receipts and reorg invalidation history. Delete registrations and
  archived receipts separately in their sections. Removing a registration does not remove an existing observation link.
- Clearing this site's data in browser settings removes the vault and other GhostPay site data. Back up what you need
  first. External files you previously exported remain until you delete those files separately.

If invalidation history reaches capacity, the vault becomes read-only; export and deletion still work. It retains that
safety state so an old backup cannot revive invalidated observations. See [ADR-0026](../adr/ADR-0026-local-reconciliation-and-receipt-archive.md)
for the exact format, limits and lifecycle.

## If the stored data cannot be opened

If the encrypted data stored for a seller and chain cannot be decrypted, or fails its checks (for example after storage
corruption), the ledger does not read, export or change it. It shows a recovery view instead of the observations, and
nothing is deleted until you choose to. While the data cannot be opened a scan cannot record observations in it, so that
scan's saved checkpoint stops advancing.

1. Choose **Export the stored text unchanged** and save `ghostpay-reconciliation-unreadable.json` in a private place.
   The file may contain sensitive data. This vault cannot import it. Keep it in case the cause is fixed later.
2. Under **Check the saved copy**, select the downloaded file. GhostPay checks the file on this device against the
   exported data. If the download was canceled, export it again. If the stored text cannot be saved unchanged as UTF-8,
   leave this browser's data intact.
3. **Discard the unreadable data** becomes available only after the file matches. You must confirm again on the page.
   GhostPay replaces the stored text with an empty encrypted ledger only if it still matches the export and still cannot
   be opened. If another tab changed it first, nothing is discarded.

Discarding loses the recorded observations, registered invoices, archived receipts and reorg invalidation history that the
unreadable data held. The **Scan and receive** screen resumes from its saved checkpoint by default, and that checkpoint is
already past the payments that were lost, so a plain rescan does not record them again. To record earlier payments, untick
**Resume from checkpoint** (or choose **Clear checkpoint**) on that screen and scan from the block of your first payment.
Because that invalidation history is gone, the empty ledger treats every observation in a backup made before the discard
as invalidated when you restore it. To record such a payment again, scan its block and choose **Add verified payment to
ledger**. An observation that carries an invoice link holds its invoice in the meantime, and a scan of its block verifies
it without that step. The marking uses this device's clock, so a device whose clock was set back after that backup was
made may not mark all of its observations.
