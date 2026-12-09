# Handoff: seller receipt archive durability and recovery, 2026-12-08

Branch `p12-durable-receipts`, base main `c421830afb2082118ca07a249b7d805ab302dc95`. Worker: Antigravity, isolated
worktree. Draft PR only. No merge, deploy or integration lease.

## Scope and naming

The mission was titled "P12 durable payment receipt history". In this repository, P12 is the dormant
selective-disclosure proof provider (`packages/selective-disclosure`, #831, test PR #861). Neither of those stores
receipt history. The receipt-history subsystem that already ships is the **seller receipt archive** in the encrypted
reconciliation vault:

- the archive engine: `packages/ux-vault/src/reconciliation-portable.ts`
- the IndexedDB compare-and-swap adapter: `apps/web/src/lib/reconciliationVault.ts`
- the opt-in archive button: `ReceiptPanel.tsx`
- the list, export and delete UI: `ReconciliationLedger.tsx`
- the CLI: `ghostpay reconcile archive-receipt`

This work hardens that subsystem. It does not touch P12 selective disclosure, #861, the confidential-contract event-log
work (#414) or any stopped product. Nothing new is activated.

## Inventory before this change (main `c421830a`)

Already implemented and reused:

- AES-GCM ciphertext at rest, scoped by seller key hash and chain.
- Optimistic compare-and-swap, with 4 bounded retries, inside one IndexedDB readwrite transaction.
- Session and revision guards before and around the commit.
- Quota errors reported as such.
- Strict document validation and a 500-receipt cap.
- Signature verification when a receipt is archived.
- Plaintext export only on explicit request, with every receipt re-verified.
- Encrypted backup preview and activation.
- Cross-tab invalidation signal that carries no private data.
- The archive is never consulted as payment evidence.

Defects found (each reproduced by a failing test first, in `reconciliation-receipts.test.ts`):

| ID | Defect | Invariant |
| --- | --- | --- |
| R1 | Re-archiving an already archived receipt rewrote the vault. A full or failing store then reported failure for a receipt that was already durable. It also caused needless cross-tab write conflicts. | 2 |
| R2 | A second, different signed receipt for the same payment (re-signed later, other invoice digest, other amount) was archived as another authoritative receipt. This happened locally, across tabs and through backup import. | 5, 6 |
| R3 | Receipts inside an imported backup were never signature-verified. The backup is authenticated only by the viewing key. Forged, altered or high-s malleated receipts could enter the archive. A later plaintext export would then fail for the whole archive. | 9, 10 |
| R4 | The default archive time used `Date.now()` instead of the vault's injected clock. | Test determinism |
| R5 | Found in review: the backup preview did not report how many backup receipts activation would not add. | 10 |
| R6 | Found in follow-up audit: payment identity omitted `signerPublicKey`, so an imported backup containing a valid receipt signed by another key could squat on a payment slot and block the seller from archiving their own receipt for that transfer. | 5, 7, 10 |

## Changes

All engine changes are in `packages/ux-vault/src/reconciliation-portable.ts`. They are receipt-archive hunks only.

- **`receiptPayment` identity:** `signerPublicKey:txHash:stealthAddress:asset`. Chain is fixed by the vault scope, and all
  four fields are lowercase-canonical, so case variants cannot bypass it and foreign-signer backup receipts cannot
  squat on the seller's own payment slot.
- **`archiveReceipt`:**
  - The identical receipt is a no-op with no write (`skipUnchanged`), even when the vault is read-only.
  - A different receipt for a payment that is already archived for that signer is refused with the existing
    `error.reconciliationVault.duplicateArchivedReceipt` key. Locales already contain it.
  - The default time is `this.now()`.
- **`mergeImport`:**
  - A payment that already has a local receipt keeps the local one.
  - Receipts within one backup are not compared with each other. A vault written before this rule, with two receipts
    for one payment, therefore restores whole into a fresh profile.
  - Stored vaults with such pairs still open. `validateDocument` is unchanged.
- **`previewImport`/`activateImport`:**
  - Every imported receipt must pass `verifyReceipt` (low-s ECDSA). If one fails, the whole backup is refused before
    any write.
  - The preview adds an optional `receiptSkippedCount`, computed from the same merge that activation uses.

Test changes and additions:

- `apps/web/src/lib/reconciliationVault.invoices.test.ts`: the capacity fillers now use distinct payments, so the test
  still exercises the 500-receipt bound.
- `apps/web/src/lib/reconciliationVault.test.ts`: one exact preview assertion now includes `receiptSkippedCount: 0`.
- `apps/web/src/components/ReceiptPanel.archive.durability.test.tsx`: new component integration suite binding the real
  `ReceiptPanel` to an unmocked `ReconciliationVault` (commit, quota failure without false success + retry, and
  same-payment regeneration conflict + replacement after removal).
- `docs/handoffs/RECEIPT_ARCHIVE_CONTINUATION_PROMPT_20261208.md`: continuation prompt covering the audit and remaining
  non-overlapping qualification follow-ups executed on this branch.

## Evidence

All unit, component, CLI, static and browser counts below were measured on the current code immediately before this
documentation commit (see the PR for the final commit SHA). Extended 1,000-run fuzz and full `RECEIPT_STRESS_FULL=1`
stress were run on prior head `74bc4977`; the default fuzz and stress suites re-ran after the R6 `receiptPayment` update
as part of `packages/ux-vault`.

Toolchain: Node 22, vitest 5.0.5, fast-check 4.10.2, Playwright 1.64.1, Google Chrome 158.0.8127.36.

**Unit, component, fuzz and stress tests:**

- `packages/ux-vault`, `npx vitest run`: 21 files, 434 tests passed, 0 failed, 0 skipped. This includes 30 tests
  across the three new receipt-archive files (27 unit tests in `reconciliation-receipts.test.ts`, 1 model-based fuzz
  test, and 2 stress tests).
  - Before this change the same suite had one failing file. `portable-parity.test.ts` could not resolve
    `@ghostpay/secret-box` until `npm run build:libs` had run. That is an environment issue, not a code issue.
- `apps/web`, `npx vitest run src/lib/reconciliation src/lib/receipts src/components/ReceiptPanel src/components/ReconciliationLedger`:
  19 files, 215 passed, 0 failed (including `ReceiptPanel.archive.durability.test.tsx`).
- `packages/cli`, `npx vitest run src/reconcile src/b0-receipt src/backup`: 8 files, 82 passed, 0 failed.

**Fuzz** (`reconciliation-receipts.fuzz.test.ts`): model-based, with two tabs sharing one store.

- Operations: archive, remove, import of random backups (including legacy pairs and hostile high-s receipts) and
  reload.
- Injected failures: quota, abort, compare-and-swap conflict, and commit followed by a lost acknowledgement.
- After every step, a fresh reload must equal the model and every stored receipt must verify.
- Default: seed `0x5eed12` (6221074), 120 runs, at most 14 steps each (passed on current code inside `ux-vault`).
- Extended (`RECEIPT_FUZZ_SEED=20261208 RECEIPT_FUZZ_RUNS=1000`): 1 test passed, 1,000 runs, 0 counterexamples, 94.5 s
  on prior head `74bc4977`.

**Stress** (`reconciliation-receipts.stress.test.ts`), seed `0x12f00d` (1241101):

- The test fills the archive to the 500-receipt capacity from three tabs.
- It mixes in duplicates, reissues, quota or abort failures and capacity refusals.
- It then runs reloads, chained backup/restore cycles into fresh profiles (each restore imported twice) and 60 lock or
  session-switch races.
- Default run: 420 receipts are preloaded through one encrypted import. It then makes 120 attempts, runs 5 reloads and
  2 chained restores, plus 60 lock/session-switch races (passed on current code inside `ux-vault`).
- `RECEIPT_STRESS_FULL=1`: archives all 500 receipts one by one, with 2,000 attempts, 25 reloads and 10 restores —
  2 tests passed (303.6 s capacity run + 0.8 s lock/session race), 0 failed on prior head `74bc4977`.

**Browser** (`apps/web/e2e/receipt-archive-durability.spec.ts` + `e2e/reconciliation.spec.ts`): the shipped IndexedDB
adapter and engine run in real Chromium with synthetic keys (6 passed total: 5 receipt-archive tests + 1 ledger spec).

- Archived receipts survive a page reload and a full browser process restart on a persistent profile, and stay
  ciphertext in IndexedDB (`signature`, `txHash`, `stealthAddress`, and `invoiceDigest` verified absent from raw storage).
- Concurrent tabs each commit distinct receipts once. A contended write is reported, never lost. Two tabs racing
  conflicting receipts for one payment end with exactly one stored.
- An encrypted backup restores into a fresh profile. A repeated import adds nothing, and a tampered backup is refused.
- An IndexedDB `QuotaExceededError` during `put` maps cleanly to `encryptedReconciliationStorageIsFull`, leaves prior
  receipts intact across reload, and allows subsequent archival on retry.
- An ephemeral context retains archived receipts across page reloads and tabs, wipes storage when the context closes,
  and recovers cleanly via encrypted backup import in a new profile.
- Command: `GHOSTPAY_CHROMIUM=/usr/bin/google-chrome npx playwright test e2e/receipt-archive-durability.spec.ts e2e/reconciliation.spec.ts --project=desktop`.

**Static checks:**

- `packages/ux-vault`: `tsc --noEmit` and `npm run build` pass.
- ESLint passes on every new or changed source and test file.
- `scripts/scan-secrets.sh` passes.
- The web production build that the Playwright server runs (`tsc --noEmit && vite build`, bundle scan) passed.

## Security and privacy review

Checked and unchanged:

- No new plaintext persistence, console output, telemetry, network access or dependency.
- Receipts remain AES-GCM ciphertext at rest; the browser test asserts that signatures, transaction hashes, stealth
  addresses and invoice digests do not appear in raw IndexedDB storage.
- Session and lock guards still stop stale commits (unit, component, stress and browser tests).
- Tampered, truncated or foreign-scope storage and backups are refused, and the stored ciphertext is never
  overwritten.
- Archive state is never read as settlement evidence: no proposal or status path reads `receipts`.
- Follow-up audit checked ECDSA twin-signature reuse (refuted: `signerPublicKey` is committed inside the domain-separated
  receipt digest, preventing public-key substitution without a Keccak-256 second preimage), high-s malleability, case
  canonicalization, `skipUnchanged` notification semantics, and `decrypt()` error forwarding.

## Independent review

A separate read-only reviewer agent (same model family, separate context) reviewed the initial diff. Its confirmed
findings and what was done:

- **C1:** an existing web test failed. Fixed.
- **C2:** restore could silently drop a legacy receipt pair and the preview overstated the count. Fixed by the merge
  rule and `receiptSkippedCount`.
- **C3:** the message for a refused reissue does not say "remove the existing receipt first". Deferred; see below.
- **C4:** one test was misnamed. Renamed.

Speculative items addressed:

- **S4:** the browser harness now uses the site build's source aliases instead of `dist/`.
- **S5:** contention losers are retried, and exactly one receipt per payment is asserted.
- **S6:** the cross-tab test asserts that a real compare-and-swap conflict occurred.
- **S7:** the restart test is skipped outside Chromium.

Speculative items left open:

- **S1:** a whole backup is refused if one receipt is invalid.
- **S2:** payment identity has no log index.
- **S3:** verifying up to 500 receipts at preview and again at activation costs main-thread time.

This is not an external audit.

## Remaining gaps and follow-ups (not done)

- **UI, owned elsewhere:**
  - Show `receiptSkippedCount` in `ReconciliationLedger.tsx` (owned by #840 and #841).
  - Give the refused reissue a dedicated message ("a receipt for this payment is already archived; delete it to archive
    a replacement") in `ReceiptPanel.tsx` (owned by #818) and the locales.
  - `ReceiptPanel.archive.regeneration.test.tsx` (owned by #818) still mocks the vault; unmocked `ReceiptPanel` + real
    `ReconciliationVault` commit, quota failure/retry, and same-payment regeneration/deletion recovery are now covered
    separately in `apps/web/src/components/ReceiptPanel.archive.durability.test.tsx`.
- **Not qualified in a browser:**
  - Firefox and WebKit: neither is installed here. Run the new spec in the native lane from #843.
  - Natural OS/browser-triggered background storage eviction and private-browsing storage caps under real low-disk
    conditions (deterministic browser tests cover injected `QuotaExceededError` on IndexedDB `put` and ephemeral
    browser-context wipe + backup recovery).
- **Rollback:** local storage alone cannot detect that a whole vault was replaced by an older valid ciphertext.
  Compare-and-swap only prevents concurrent lost updates. Detecting a rollback would need an independent trusted
  reference. None is claimed.
- **Performance:** each read validates every receipt, including a point decompression per receipt. This is noticeable
  at the 500-receipt cap and is why the default stress run preloads receipts.
- **Integration:** #840 edits other hunks of `reconciliation-portable.ts`. Reconcile it at integration.
