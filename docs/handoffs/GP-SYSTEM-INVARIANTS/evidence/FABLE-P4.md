# Evidence Bundle: FABLE-P4 (`FABLE-INV-03` / `INV-C01`)

- **Priority:** 4 (Cross-stage model/policy disagreement between settlement reconciliation and receipt issuance)
- **Risk class:** Model vs production disagreement & underspecified policy boundary (`P1-LATE` ↔ `C10`)
- **Base SHA:** `b40f2eca49318539a3c118d5a5bc797d7bd08f25` (`origin/main`)
- **Active owners:** PR `#898` / `#900` (C10 signed receipts), PR `#907` lane B (`REC-P1-04` late-payment reconciliation)
- **Source lines:**
  - `apps/web/src/lib/receipts.ts:90-117` (`receiptBindingForInvoice`, line 95 `checkExpiry(invoice, nowSeconds).invoiceExpired`)
  - `apps/web/src/components/ReceiptPanel.tsx:161,192` (passes `Math.floor(Date.now() / 1000)`)
  - `packages/ux-vault/src/reconciliation-portable.ts:357-420` (`proposeInvoiceMatch` uses `blockTimestamp < expiresAt` + explicit `acceptLate`)

## Approved Requirement
- `ESSENTIAL_FEATURE_MATRIX.md` (`P1-LATE`): Payments broadcast before expiry and confirmed on-time (or late-accepted by the seller) must reconcile truthfully and never lose payment evidence.
- `receipts.ts`: Signed receipts bind verified router settlement facts to a signed invoice without allowing stale/unintended bindings.

## Minimized Counterexample
1. Seller creates a valid signed fixed-token invoice expiring at `expiresAt = NOW + 86_400`.
2. Payer pays **on time**; transaction confirms at canonical `blockTimestamp = expiresAt - 60`.
3. Seller scans 2 minutes after expiry (`nowSeconds = expiresAt + 120`):
   - `proposeInvoiceMatch(onTimeObs, [reg], [onTimeObs])` returns `{ kind: 'exact', invoice: reg }` (recognizing the invoice as paid on time!).
   - `receiptBindingForInvoice(parsed, match, pub.signerPublicKey, keys, expiresAt + 120)` **throws** `receipt.validation.invoiceExpired` solely because seller wall-clock `nowSeconds >= invoice.expiresAt`.
4. The exact same refusal blocks issuing a bound signed receipt for any explicitly accepted late payment (`lateAcceptedAt`).

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C01"
```

## Expected vs Actual
- **Independent model expectation:** Receipt eligibility for an already-settled verified payment should compare canonical settlement time (`blockTimestamp`) against `invoice.expiresAt` (or explicit seller `lateAccepted` consent), not the seller's arbitrary later wall clock when opening `ReceiptPanel`.
- **Actual (`origin/main` `b40f2eca`):** `receiptBindingForInvoice` rejects with `receipt.validation.invoiceExpired` whenever `Date.now()/1000 >= invoice.expiresAt`, permanently blocking bound receipt issuance once `expiresAt` passes — even for on-time payments.

## Approaches Attempted / Why Blocked Without Fable
- Simply deleting `checkExpiry` at `receipts.ts:95` would allow binding a receipt to an expired invoice without proving canonical `blockTimestamp < expiresAt` or explicit seller late-acceptance consent (`ScanMatch` currently carries `announcement.blockNumber`/`blockHash`, not `blockTimestamp`).

## Specific Questions for Fable
1. Should `receiptBindingForInvoice` validate canonical `blockTimestamp < invoice.expiresAt` (passed from verified block header / reconciliation record) rather than seller wall-clock `nowSeconds`?
2. For an explicitly late-accepted payment (`lateAcceptedAt` in `ReconciliationRecord`), should bound receipt issuance be permitted with an explicit `lateAccepted` flag/acknowledgment, or remain forbidden by policy?

## Proposed Acceptance Test
Cross-stage regression verifying: (a) on-time payment (`blockTimestamp < expiresAt`) scanned after `expiresAt` succeeds in both `proposeInvoiceMatch` and `receiptBindingForInvoice`; (b) unaccepted late payment (`blockTimestamp >= expiresAt`) is rejected by `receiptBindingForInvoice`; (c) explicitly late-accepted payment matches chosen owner/Fable policy.
