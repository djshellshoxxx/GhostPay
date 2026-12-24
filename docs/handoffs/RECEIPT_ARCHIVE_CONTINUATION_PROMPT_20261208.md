# Continuation Prompt: Complete Seller Receipt Archive Qualification Gaps

Use this prompt in a fresh worker turn to execute the remaining non-overlapping qualification and review follow-ups recorded in `docs/handoffs/RECEIPT_ARCHIVE_DURABILITY_20261208.md`.

---

Continue hardening the seller receipt archive on branch `p12-durable-receipts` (base main `c421830afb2082118ca07a249b7d805ab302dc95`) in `/home/antigravity/wt-p12`.

## Ownership & Scope Constraints

1. Work strictly in `/home/antigravity/wt-p12` on branch `p12-durable-receipts`. Do not merge into `main` or take the integration lease.
2. Do NOT edit files owned by open PRs (#818, #821, #840, #841):
   - `apps/web/src/components/ReceiptPanel.tsx`
   - `apps/web/src/components/ReceiptPanel.archive.regeneration.test.tsx`
   - `apps/web/src/components/ReconciliationLedger.tsx`
   - `apps/web/src/lib/reconciliationVault.ts`
   - `apps/web/locales/*.json`
3. Do not modify confidential-contract event-log code (#414), dormant P12 selective-disclosure code (#831/#861), or stopped products.
4. Keep PR #873 as a draft.

## Tasks

### Task 1 — Unmocked `ReceiptPanel` + Real `ReconciliationVault` Durability Tests
In a new file `apps/web/src/components/ReceiptPanel.archive.durability.test.tsx`, bind `ReceiptPanel` to a real `ReconciliationVault` instance (overriding only `createCurrentReconciliationVault` with a real vault unlocked from `revealViewingKey()` over an in-memory CAS store):
- Verify that clicking **Archive in encrypted vault** writes encrypted state containing the signed receipt and transitions the button to **Receipt archived**.
- Verify that an archive write failure (`QuotaExceededError` mapped to `error.reconciliationVault.encryptedReconciliationStorageIsFull`) displays an alert, leaves the vault unmodified, keeps the button unarchived (no false success), and allows a subsequent retry to commit cleanly.
- Verify that regenerating a conflicting receipt B for the same payment `(signerPublicKey, txHash, stealthAddress, asset)` is rejected by the real vault (`Duplicate archived receipt.`), keeps only receipt A in storage, and succeeds only after A is deleted (`removeReceipt`).

### Task 2 — Strengthen Browser E2E Durability & Quota/Ephemeral Qualification
In `apps/web/e2e/fixtures/receiptArchiveHarness.ts` and `apps/web/e2e/receipt-archive-durability.spec.ts`:
- Assert that raw IndexedDB ciphertext never contains `txHash`, `stealthAddress`, or `invoiceDigest` hex payloads in addition to `signature`.
- Add a real-browser test using `IdbReconciliationVaultStore` where an IndexedDB write triggers `QuotaExceededError` on the active transaction: assert the localized quota error surfaces, all previously archived receipts remain intact and decryptable, and archiving succeeds once writes succeed again.
- Add an ephemeral-profile test (isolated `browser.newContext()`): confirm receipts persist across page reload and concurrent tabs within the context, vanish when the context closes, and recover cleanly via encrypted backup export/import in a new profile.

### Task 3 — Documentation Sync & Full Verification
- Keep `docs/ai/ACTIVE_WORK.md` owned paths current.
- Reconcile exact test counts and extended fuzz/stress results in `docs/handoffs/RECEIPT_ARCHIVE_DURABILITY_20261208.md`.
- Run and report all exact-head checks: `ux-vault` build + vitest + `tsc --noEmit`, targeted `web` vitest (including the new durability component test), targeted `cli` vitest, Playwright desktop E2E suite, ESLint on changed files, and `scripts/scan-secrets.sh`.
- Push to `origin/p12-durable-receipts` and update PR #873 with exact-head results.
