# Evidence Bundle: FABLE-P4 (`FABLE-INV-03` / `INV-C01`)

- **Priority:** 4 (Cross-stage model/policy disagreement between settlement reconciliation and receipt issuance)
- **Risk class:** Model vs production disagreement & underspecified policy boundary (`P1-LATE` ↔ `C10`)
- **Base SHA:** `e0ddf7598fdadd266a674d96f9126107174cbea1` (`origin/main`)
- **Peer PR Reconciliation:** Neither `#898` (`1c2d56f4`), `#900` (`56c4b242`), nor `#928` (`0daf1433`) modifies `apps/web/src/lib/receipts.ts` or `apps/web/src/components/ReceiptPanel.tsx`. PR `#873` (merged into `origin/main` `e0ddf759`) hardened seller receipt archive durability in `packages/ux-vault/src/reconciliation-portable.ts` without touching `receipts.ts` or `ReceiptPanel.tsx`.
- **Source lines & verbatim check (`receipts.ts:90-97`):**
  ```ts
  export function receiptBindingForInvoice(parsed: ParsedInvoice, match: ScanMatch, signerPublicKey: string, keys: StealthKeySet, nowSeconds: number): ReceiptInvoiceBinding {
    const invoice = parsed.invoice;
    if (!parsed.verification.signatureValid || !verifyInvoiceSignature(parsed)) throw new LocalizedTypeError({ key: 'receipt.validation.invoiceSignature' });
    if (invoice.signer !== signerPublicKey) throw new LocalizedTypeError({ key: 'receipt.validation.invoiceSignerMismatch' });
    if (invoice.metaAddress.toLowerCase() !== encodeMetaAddress(keys).toLowerCase()) throw new LocalizedTypeError({ key: 'receipt.validation.invoiceRecipientMismatch' });
    if (checkExpiry(invoice, nowSeconds).invoiceExpired) throw new LocalizedTypeError({ key: 'receipt.validation.invoiceExpired' });
    if (match.receipt !== 'verified' || !match.viaRouter || match.metadata === undefined || match.announcement.transactionHash === undefined) throw new LocalizedTypeError({ key: 'receipt.validation.completePayment' });
  ```
- **Call sites & existing timestamp evidence (Pre-Audited):**
  - `apps/web/src/components/ReceiptPanel.tsx:161,192` — passes `Math.floor(Date.now() / 1000)` as `nowSeconds`.
  - `apps/web/src/views/Scan.tsx:404-417,676` — `match.announcement.blockTimestamp` (`string | undefined`) **ALREADY EXISTS** on `ScannedAnnouncement` and is verified against canonical block headers (`block.timestamp?.toString() === announcement.blockTimestamp`) during late-review verification; `<ReceiptPanel match={m} ... />` receives that exact `match`.
  - `apps/web/src/components/ReconciliationLedger.tsx:513,743-744` & `packages/ux-vault/src/reconciliation-portable.ts:357-420` — `proposeInvoiceMatch` compares `BigInt(record.blockTimestamp) < BigInt(invoice.expiresAt)` and allows explicit `acceptLate` (`record.lateAcceptedAt`).

## Minimized Counterexample
1. Seller creates a valid signed fixed-token invoice expiring at `expiresAt = NOW + 86_400`.
2. Payer pays **on time**; transaction confirms at canonical `blockTimestamp = expiresAt - 60`.
3. Seller scans 2 minutes after expiry (`nowSeconds = expiresAt + 120`):
   - `proposeInvoiceMatch(onTimeObs, [reg], [onTimeObs])` returns `{ kind: 'exact', invoice: reg }`.
   - `receiptBindingForInvoice(parsed, match, pub.signerPublicKey, keys, expiresAt + 120)` **throws** `receipt.validation.invoiceExpired` solely because wall-clock `nowSeconds >= invoice.expiresAt`.
4. The exact same refusal blocks issuing a bound signed receipt for any explicitly late-accepted payment (`lateAcceptedAt`).

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C01"
```

## Specific Questions for Fable
1. Should `receiptBindingForInvoice` validate canonical `match.announcement.blockTimestamp < invoice.expiresAt` (failing closed if `blockTimestamp` is absent or `>= expiresAt`) rather than seller wall-clock `nowSeconds`?
2. For an explicitly late-accepted payment (`lateAcceptedAt` in `ReconciliationRecord`), should bound receipt issuance be permitted with an explicit `lateAccepted` opt-in parameter, or remain forbidden by policy?

## Proposed Acceptance Test
Cross-stage regression verifying: (a) on-time payment (`blockTimestamp < expiresAt`) scanned after `expiresAt` succeeds in both `proposeInvoiceMatch` and `receiptBindingForInvoice`; (b) unaccepted late payment (`blockTimestamp >= expiresAt`) is rejected; (c) explicitly late-accepted payment matches Fable/owner policy.
