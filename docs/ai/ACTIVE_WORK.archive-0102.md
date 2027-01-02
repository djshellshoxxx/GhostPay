## GP-0102-INTEROP · 2027-01-02 · shared encrypted vault test

Codex integration on `integration/0102-interop` from `78711f28bfd690dc36f16b86c1e07500aee48686`, prior test head `66caafb5330f5af824c50acb2bf9d2124dff09da`. Recover the two-tab seller vault regression from #914. Check that a second tab starts locked and can unlock the same saved vault after the first wipes its in-memory keys. Keep the current backup acknowledgement and all existing tests. No runtime change. Require lean and full Chromium runs, independent review and exact hosted checks. This addition covers `apps/web/e2e/passphrase-vault.spec.ts`.

## GP-0102-INTEROP · 2027-01-02 · additional checks

Codex integration on `integration/0102-interop` from `78711f28bfd690dc36f16b86c1e07500aee48686`, prior test head `42181a543cc3c01a362bb7351a089a1828d85c35`. Extend this unsubmitted test-only batch with the full-range payment amount properties from #796 and one fresh-to-resumed payment replay check from #942. No customer code, fee rule, scan behavior, approvals or durable records change. Preserve every existing assertion. Repeat targeted tests and independent review, then hosted qualification on the exact combined head. Additional paths are `apps/web/src/lib/reconciliationVault.replay.fuzz.test.ts`, `packages/chain-adapters/src/fees.test.ts`, `packages/chain-adapters/src/fee-callers.regression.test.ts`.

## GP-0102-INTEROP · 2027-01-02

Codex integration on `integration/0102-interop` from `78711f28bfd690dc36f16b86c1e07500aee48686`. Own only the following tests. Check plaintext v1 invoice opening with a required signer pin and no Web Crypto in `packages/invoice-schema/src/errorClasses.test.ts`. Check revoked scan routes before contact and between windows, and cancel one pending request after handshake, in `apps/web/src/lib/scanPrivacy.clients.test.ts`. Check wallet silence for blocked admission and during legacy duplicate migration and reopening in `apps/web/src/lib/duplicateAttemptJournal.policy.test.ts` and `apps/web/src/lib/walletJournal.adversarial.test.ts`. Adapt only the uncovered cases from `f922e3cdf`, `797f75ac8`, `a6244991a` and `4f55f9ba2`. Preserve existing assertions, effective-window policy, capacity rules, disclosure behavior and all production code. Require focused tests, independent review and green hosted CI.

## GP-0102-KEYBOARD · 2027-01-02

Codex integration on `integration/0102-keyboard` from `45e350ce37cd6d26070419dc59905b55fc695f40`. Port the repeated Save focus behavior from `63c628e7ceef3a02a73457d522d9a03d866afbd0`. Own the pending-warning focus request in each direct form in `apps/web/src/views/Settings.tsx`, the Cancel focus effect in `apps/web/src/components/DowngradeConfirm.tsx` and related focus assertions in `apps/web/src/views/Settings.downgrade.test.tsx` and the two direct form cases in `apps/web/e2e/settings-downgrade-confirm.spec.ts`. Verify both keyboard and pointer submission, unchanged consent and storage, Escape boundaries and focus return. Preserve all save, readback, retry, display and RPC behavior. Require independent review and green hosted CI.

## GP-0102-RECOVERY · browser recovery checks · 2027-01-02

Codex integration, `integration/0102-recovery` after `78711f28bfd690dc36f16b86c1e07500aee48686`. Extend the GPA1 test claim with two isolated ports. Own only added imports, description, the first-write transaction hold and an appended case in `apps/web/e2e/crash-midwrite.spec.ts` and a focus-refresh case and the existing fixture’s delayed backup-inspection reopen race in `apps/web/src/components/ReconciliationLedger.revocation.test.tsx`. Kill the first vault write after its record is visible inside the transaction and before commit. Require an empty vault and a successful fresh save on restart. Preserve the original sweep lock through process death before the first mocked RPC reply. Keep delayed payment rows hidden on manual and idle lock and reject stale state after reopening. Leave process management, cleanup, held #1294 and runtime unchanged. Require independent review and fresh hosted CI.

## GP-0102-RECOVERY · 2027-01-02

Codex integration on `integration/0102-recovery` from `77188aad61f1608da73f7224f53f4c8955e5ed20`. Owns `packages/ux-vault/src/tag-archive-portable-memory.test.ts` and this claim. Port only the GPA1 inspection and decode call assertions from #906. Use the existing mock and real round trip. Verify no key derivation on inspection, one decode with header parameters and preserved wipe checks. No production, format, parameter, workflow or dependency change. Require independent review and green hosted CI.

## GP-0102-INTEGRATE-V1 · 2027-01-02

Codex integration on `integration/0102-v1` from `77188aad61f1608da73f7224f53f4c8955e5ed20`. Compose testnet-only V1 donors, repair lint and test failures, verify exclusion from lean. Only integration deltas for #1375, #1374, #1372, #1373, #1369, #1371. Preserve donors. Require independent review and green composed CI.

Paths: `apps/web/src/features/privacypools/BackupSection.tsx`, `apps/web/src/features/privacypools/DepositSection.tsx`, `apps/web/src/features/privacypools/ExitWarnings.tsx`, `apps/web/src/features/privacypools/PoolExitWarnings.test.tsx`, `apps/web/src/features/privacypools/PoolInvoices.test.tsx`, `apps/web/src/features/privacypools/PoolReplace.test.tsx`, `apps/web/src/features/privacypools/PrivacyPoolsView.test.tsx`, `apps/web/src/features/privacypools/PrivacyPoolsView.tsx`, `apps/web/src/features/privacypools/VaultGate.tsx`, `apps/web/src/features/privacypools/artifacts.test.ts`, `apps/web/src/features/privacypools/artifacts.ts`, `apps/web/src/features/privacypools/chain.test.ts`, `apps/web/src/features/privacypools/chain.ts`, `apps/web/src/features/privacypools/invoices.test.ts`, `apps/web/src/features/privacypools/invoices.ts`, `apps/web/src/features/privacypools/prover.test.ts`, `apps/web/src/features/privacypools/proverClient.ts`, `apps/web/src/features/privacypools/runtime.ts`, `apps/web/src/features/privacypools/sender.test.ts`, `apps/web/src/features/privacypools/sender.ts`, `apps/web/src/features/privacypools/vaultStorage.test.ts`, `apps/web/src/features/privacypools/vaultStorage.ts`, `packages/external-pools-privacypools/src/adapter.safety.test.ts`, `packages/external-pools-privacypools/src/adapter.ts`, `packages/external-pools-privacypools/src/asp.test.ts`, `packages/external-pools-privacypools/src/asp.ts`, `packages/external-pools-privacypools/src/chain.test.ts`, `packages/external-pools-privacypools/src/chain.ts`, `packages/external-pools-privacypools/src/exit-flow.ts`, `packages/external-pools-privacypools/src/reconcile.test.ts`, `packages/external-pools-privacypools/src/reconcile.ts`, `packages/external-pools-privacypools/src/recovery.test.ts`, `packages/external-pools-privacypools/src/recovery.ts`, `packages/external-pools-privacypools/src/relayer.outcome.test.ts`, `packages/external-pools-privacypools/src/relayer.ts`, `packages/external-pools-privacypools/src/session.test.ts`, `packages/external-pools-privacypools/src/session.ts`, `packages/external-pools-privacypools/src/tx.ts`, `packages/external-pools/src/hardening.test.ts`, `packages/external-pools/src/planner.ts`, `scripts/privacy-pools/bytecode-match.mjs`, `scripts/privacy-pools/manifest-pins.mjs`, `scripts/privacy-pools/verify-sepolia-deployment.mjs`, `scripts/tests/privacy-pools-deployment.test.mjs`.

## GP-0102-STANDARD - 2027-01-02

Codex integration on `integration/0102-standard` from `77188aad61f1608da73f7224f53f4c8955e5ed20`. Compose the three reviewed lanes below and recover the loopback fixture from `2591a2ee3` in `packages/net-harness/src/harness.test.ts`. Require the full harness suite to pass. Preserve all claims, verify the union of their paths and blobs, exercise synthetic checkout, scanning, recovery and encoding, and require hosted checks before integration.

## GP-0102-INTEGRATE-TESTS · 2027-01-02

Codex integration on `integration/0102-tests` from `77188aad61f1608da73f7224f53f4c8955e5ed20`. Port only unique test assertions from #209 and #906. Verify synthetic recovery and encoding round trips with no runtime or workflow changes.

Paths: `apps/web/e2e/recovery.spec.ts`, `packages/invoice-schema/src/base64url.test.ts`, `packages/qr-exchange/src/multipart.test.ts`.

## GP-0102-INTEGRATE-CORE · 2027-01-02

Codex integration on `integration/0102-core` from `77188aad61f1608da73f7224f53f4c8955e5ed20`. Integrate released journal, review, sweep and scan changes. Repair CI with focused synthetic tests. Only integration deltas for #1376, #1377. Preserve donors. Require independent review and green composed CI.

Paths: `apps/web/src/lib/backupInventory.sweep.test.ts`, `apps/web/src/lib/backupInventory.ts`, `apps/web/src/lib/manifest.reasons.test.ts`, `apps/web/src/lib/manifest.ts`, `apps/web/src/lib/txGuard.test.ts`, `apps/web/src/lib/txGuard.ts`, `apps/web/src/views/Scan.contactResume.test.tsx`, `apps/web/src/views/Scan.tsx`, `apps/web/src/views/Sweep.recoveryUx.test.tsx`, `apps/web/src/views/Sweep.tsx`, `packages/net-transport/src/ohttp.test.ts`, `packages/net-transport/src/ohttp.ts`.

## GP-0102-INTEGRATE-CHECKOUT · 2027-01-02

Codex integration on `integration/0102-checkout` from `77188aad61f1608da73f7224f53f4c8955e5ed20`. Verify checkout handoff and idle lock cleanup under denied history changes. Only integration deltas for #1352. Preserve donors. Require independent review and green composed CI.

Paths: `apps/web/src/AppShell.idleClock.test.tsx`, `apps/web/src/AppShell.tsx`, `apps/web/src/components/SessionPresentationBoundary.test.tsx`, `apps/web/src/components/SessionPresentationBoundary.tsx`, `apps/web/src/lib/appLock.ts`, `apps/web/src/lib/useWalletPrivacy.test.tsx`, `apps/web/src/lib/useWalletPrivacy.ts`, `apps/web/src/views/Pay.allowance.test.tsx`, `apps/web/src/views/Pay.test.tsx`, `apps/web/src/views/Pay.tsx`.

## GP-0101-CODEX-REVIEWED · Seller guidance and current-main verification (2027-01-01)

- Worker Codex D on `codex/standard-0101-reviewed` from `5b065853d15d8f58344eb7f6f25382cf13e8b55b`.
- Owns only the scan setup and local tags paragraphs of `docs/user/receive-and-scan.md` plus integration of the exact changes claimed under GP-0101-CODEX-RECHECK and GP-0101-CODEX-INDEXER-COPY.
- Verify the lean build's label loss and full build's archive availability, explain why duplicate RPCs give no independent check, and preserve the confirmation and lag guidance. Require focused checks, independent review and fresh CI against main.

## GP-0101-CODEX-RECEIPT-CASE · Receipt memo capitalization (2027-01-01)

- Worker Codex D on `codex/receipt-memo-case-0101` from `6062979c824bdffc45c95ca6a82ce1fb2a7e9291`.
- Owns `packages/ux-receipts/src/secrets.ts` and `packages/ux-receipts/src/receipt.test.ts` for #1192 duet-17ab9f1be2.
- Acceptance: the existing mnemonic heuristic warns and refuses disclosure regardless of ASCII capitalization. Withholding the memo remains possible. Focused tests, independent review and exact-head CI before integration.

## GP-0101-CODEX-STORAGE-HINTS · Require visible recovery guidance (2027-01-01)

- Codex D with Codex B running the browser matrix on `codex/standard-0101-storage-hints` from `2ab60405c2a8b4d93251208e2e5e94603eb0fd98`.
- Owns only C3a, C3b and C4b guidance in `apps/web/e2e/recovery-matrix/storage.matrix.ts`.
- Require Verify backup in the damaged-vault sweep alert and deletion dialog, and the ledger unlock control's name in the failed scan alert. Preserve exact balances, original records, refusal and discard checks. Require focused browser replay, review and exact-head CI.

## GP-0101-CODEX-INDEXER-COPY · Explain repeat requests on resume (2027-01-01)

- Worker Codex D on `codex/standard-0101-D` from `6062979c824bdffc45c95ca6a82ce1fb2a7e9291`.
- Owns the indexer disclosure only in `apps/web/src/lib/scanPrivacy.ts`, `apps/web/locales/{en,es,ar,ja}.json`, `docs/user/privacy-limits.md`, and tests in `apps/web/src/lib/scanPrivacy.test.ts` and `apps/web/src/views/Settings.disclosureRoles.test.tsx`.
- Acceptance: the Settings preview and source-English disclosure explain what repeated requests can reveal about saved payments only for a reachable indexer. No scan, provider or routing change. Focused tests, i18n checks, independent review and exact-head CI before integration.

## GP-0101-CODEX-RECHECK · Approval warning reset (2027-01-01)

- Worker Codex A on `codex/standard-0101-A`, base `6062979c824bdffc45c95ca6a82ce1fb2a7e9291`.
- Exclusive path `apps/web/src/views/Pay.approvalRecheck.test.tsx`.
- Acceptance requires a mismatched approval first observed during Approve-and-send or a later recheck to stay with its own invoice. The next invoice must show its own pending status without the previous warning or a second wallet prompt on recheck.

## GP-0101-CODEX-E4 — verify a restored late payment after scanning (2027-01-01)

- Codex B on `codex/standard-e4-0101` from `6062979c824bdffc45c95ca6a82ce1fb2a7e9291`.
- Own E4 in `apps/web/e2e/recovery-matrix/expiry.matrix.ts` and this entry.
- Require the same transaction to move from imported history to router verification on rescan, with the original decision, exactly one credit and no second sweep.

## GP-1229-S2-VAULT · make #1258 (validate backups before encrypting) green · 2026-12-29

Branch `fix/ux-vault-encode-validation-1228`, base `182e6324cb058956d2f5718afdfa13755dd1fbdb`. Paths: `packages/ux-vault/src/{keystore-portable.ts,recovery-bundle.test.ts,staged-restore.test.ts}`, `apps/web/src/lib/{keystore,session,qrClassify,tagArchive}.test.ts`, `apps/web/src/test/keystoreSeal.ts`.
Acceptance: reused seller keys are refused with the documented keystore error; every refusal test still proves the reader refuses an authenticated bad file; valid fixtures use keys that match their metadata; old files still open.
### 2026-12-28 · GP-1228-S1 · buyer provider fixture and navigation tooling

Session 1 on `integration/session1-buyer-1228` from `b144e5800ef14f574aefa66b11ccb666449a3e4b`, #380 8156170283 and 8148445915. Restore the exact c646ce8e2 Base Sepolia reply in `apps/web/src/components/NeedsRpcNotice.test.tsx` after the S2 network checks. Transfer only the remaining 10c38dfb7 experience routing in `scripts/agent/nav-index.mjs` and `scripts/agent/nav-index.test.mjs` with the identical #1169 fixture now available. Regenerate `docs/ai/NAV_INDEX.json` after joining the buyer sources. Keep production checks, isolated web routing, original lookup counts and manual confirmation.

## GP-1229-S2-SCANID · Confirm the scan network before showing or saving payments · 2026-12-29

Branch `fix/scan-identity-tail-1229` from `e5a162f4c034a0f4c6120ac8356d307fec9fc8ee`. Source: `transfer/s2-scan-identity-1228` `3f2d5dc27` and `transfer/s2-scan-tail-1228` `429e9a6bc`, without the change of #1134.
Paths: `apps/web/src/lib/scanClient.ts`, `apps/web/src/views/Scan.tsx`, the late-check refusal part of `apps/web/src/components/ReconciliationLedger.tsx`, their focused tests, and network replies in the scan test fixtures.
Acceptance: a scan shows and saves nothing from a provider that changed networks, a saved payment that was not seen again stays listed as unverified, and a disputed payment offers no accept or receipt action.
## GP-1229-S2-SWEEPFEE · Direct sweep review: fee cap and one-use, time-limited review · 2026-12-29

- Branch: `fix/sweep-fee-review-1229`, base `e5a162f4c034a0f4c6120ac8356d307fec9fc8ee`.
- Paths: `apps/web/src/lib/sweep.ts` (review lifetime only), `apps/web/src/views/Sweep.tsx`, their tests, new `apps/web/src/lib/sweep.opStackFee.anvil.test.ts`, `apps/web/locales/*.json`, `apps/web/src/i18n/securityKeys.ts`, `docs/user/sweep-and-gas-privacy.md`.
- Acceptance: the direct sweep review shows the gas limit, the price cap, the most to pay and where unused fees stay; a review expires after 120 s on the device clock and on a clock that cannot be set back, counted from its first read, and works for one confirmation only.
- No change to fee math, quote margins, relayer path, sweep journal or the gas shortfall errors.
## GP-1229-S2-JOURNALCHECK · Check a wallet-attempt backup before relying on it or merging it · 2026-12-29

- Branch `fix/journal-backup-check-1229`, base `e5a162f4c034a0f4c6120ac8356d307fec9fc8ee` (#1254 stack). Donor `tor/w2-journal-backup` at `e9552d3d0`.
- Paths: `apps/web/src/components/WalletAttemptsBackup{,.test}.tsx`, `apps/web/src/lib/duplicateAttemptJournal.ts` (read-only open and compare, split of the import only), its new `backupCheck` test, `apps/web/src/i18n/securityKeys.ts` and `apps/web/locales/*.json` (`walletAttempts.backup.*` only), `apps/web/e2e/flows.spec.ts`, `apps/web/e2e/recovery-matrix/{restore,storage,tabs}.matrix.ts`, `docs/guides/getting-started-payers.md`.
- Acceptance: a new backup is reopened in memory before download; a chosen file is compared without writing; a merge needs a second, explicit click after counts are shown and uses the records as they are at that moment. Merge, admission, clear and capacity rules do not change.
- Left out: the donor's payment gate and its stored marker. Both need an owner decision.
## GP-1229-S2-CITIME · Run key-derivation-heavy tests in the pass without coverage · 2026-12-29

Session 2 on `fix/test-time-key-derivation-1229` from main `6deec10b0d` (contains #1254). Own only `apps/web/vite.config.ts` (test settings), `apps/web/vitest.nocov.config.ts`, `apps/web/DEVIATIONS.md` (coverage section), `packages/cli/{package.json,tsconfig.json,vitest.config.ts,vitest.nocov.config.ts}`, `scripts/tests/test-passes.test.mjs` and this claim.

Acceptance: `npm test` still runs every test file, each in exactly one of its two passes; no test, coverage threshold, workflow or key-derivation cost changes; the hosted web test job finishes well inside its 30 minute limit.
## GP-1229-S2-CAMERA · Say when the browser alters pixel reads · 2026-12-29
- Branch fix/camera-readback-notice-1229, base e5a162f4c034a0f4c6120ac8356d307fec9fc8ee (PR 1254 head).
- Paths: packages/qr-exchange/src (readers, errors, test), apps/web CameraImporter, securityKeys, four locales.
- Acceptance: image QR import tells altered or blocked canvas pixels apart from "no QR" and offers PNG or paste.
- No new permission, network or storage. Default decode behaviour unchanged.
## GP-1229-S2-BUNDLEENV · bundle scan rejects an inlined Vite env object · 2026-12-29
Branch fix/bundle-scan-env-object-1229, base e5a162f4c034a0f4c6120ac8356d307fec9fc8ee.
Paths: apps/web/scripts/scan-bundle.mjs, apps/web/scripts/scan-bundle.d.mts, apps/web/src/scanBundle.test.ts.
Acceptance: emitted JS, MJS and HTML containing the whole import.meta.env object fail the scan; the real web build still passes.
### 2026-12-29 · GP-1229-S4-DOCS · docs-only sync against main

S4 UI and lesser features worker on `fix/s4-docs-code-sync-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`, in `/home/antigravity/wt-s4-docs`. Own only `docs/developer/local-setup.md`, `docs/developer/extending.md`, `docs/developer/ci.md`, `docs/user/privacy-limits.md`, and this append to `docs/ai/ACTIVE_WORK.md`. Reconcile Echidna CI/version, `build:libs` workspace discovery, `FEEDS` testnet status and lean checkout exclusion, build-time manifest compile-in (`__GHOSTPAY_MANIFESTS__`), split CI TypeScript jobs (`ts-typecheck`, `ts-lint`, `ts-check` under `typescript`), and local-only sweep destination reuse warnings against source. Verify doc link check, secret scan, and `git diff --check`; skip workspace builds/tests (docs-only).
### 2026-12-29 · GP-1229-S4-SDK-CLI · SDK/CLI type-export, hint, and README parity

Worker S4 UI and lesser features on `fix/s4-sdk-cli-parity-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`, worktree `/home/antigravity/wt-s4-sdk-cli`. Owned paths: `packages/sdk/src/index.ts`, `packages/sdk/src/verify.ts`, `packages/sdk/src/exports.test.ts`, `packages/cli/README.md`, `packages/cli/src/commands/payment.ts`, `packages/cli/src/secrets.ts`, `packages/cli/src/cli-hints.test.ts`, and this append to `docs/ai/ACTIVE_WORK.md`.

Acceptance: re-export `RandomSource`, `ParseOptions`, and `EncodeOptions` from `packages/sdk/src/index.ts`; correct `verification.signerPinned` JSDoc in `packages/sdk/src/verify.ts`; add `packages/sdk/src/exports.test.ts`; document `[--force]` in `payment verify`/`status` usage and `packages/cli/README.md`; include `--<prefix>-env NAME` in `readPassphrase` missing-source hint in `packages/cli/src/secrets.ts`; add `diagnostics tor`, Tor options on all `--online` commands, and accurate Tor bounds wording to `packages/cli/README.md`; add `packages/cli/src/cli-hints.test.ts`. Verify build, typecheck, lint, focused Vitest suites, link check, secret scan, and `git diff --check`.
### 2026-12-29 · GP-1229-S4-LOCAL-CI · local-ci parity

S4 UI/lesser-features on `fix/s4-local-ci-parity-1229` from `77d31166a30320d7f8f7724e7aab4df4a8dd4c10` in `/home/antigravity/wt-s4-local-ci`. Own only `scripts/dev/local-ci.sh`, `scripts/tests/local-ci.test.mjs`, and this appended entry. Add missing core beta packages (`address-safety`, `secret-box`, `tx-review`, `qr-exchange`, `net-transport`, `scan-source`, `light-indexer`, `ux-vault`, `ux-receipts`, `i18n`, `sandbox`) to `PACKAGES` and add `scripts/pages/*.test.mjs` to `scripts_tests()`, with matching fixture and `--list` test coverage.
### 2026-12-29 · GP-1229-S4-REGISTRY · RegistryView UX and accessibility polish

Worker: S4 UI and lesser features. Branch: `fix/s4-registry-ux-a11y-1229`. Base SHA: `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`.
Owned paths: `apps/web/src/features/registry/RegistryView.tsx`, `apps/web/src/features/registry/RegistryView.ux.test.tsx`, `docs/ai/ACTIVE_WORK.md` (append only).
Acceptance: wrap lookup input and submit button in a `.stack` form with `.actions` spacing so Enter submits lookup; add a secondary Seller keys CTA (`home.receive.setup`) in the no-keys state; wrap and disable Clear scanned preview until QR input, preview, or error is present, resetting on clear, chain/session change, and wallet privacy reset; add `aria-busy={busy}` to review, publish/clear, and lookup buttons; focus the transaction review heading (`tabIndex={-1}`) when `reviewed` appears; wrap adjacent action buttons (`CopyButton`, Find wallets, publish/clear submit) in `.actions`; preserve all wallet, RPC, verification, consent, and authority-guard logic verbatim; verify typecheck, lint, RegistryView tests, i18n check, secret scan, and `git diff --check`.
### 2026-12-29 · GP-1229-S4-STEALTH-UI · Stealth export and backup UX/a11y polish

S4 UI worker, branch `fix/s4-stealth-backup-ux-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`, worktree `/home/antigravity/wt-s4-stealth-ui`.
Owned paths: `apps/web/src/components/{StealthExportRecovery,StealthExportMaster,StealthExportArchive,StealthExportVerification,StealthExportPayment,TagArchive,BackupPanel}.tsx`, `apps/web/src/components/stealthBackupUx.test.tsx`, and this append to `docs/ai/ACTIVE_WORK.md`.
Acceptance: wrap action button groups in `.actions`, add `aria-busy` on async submit/export/confirm actions, wire `aria-describedby` selected-file hint in `StealthExportVerification`, apply `.check` touch targets and `role="group"` Escape-to-cancel on `TagArchive` rotate/wipe confirmations, localize timestamp in `BackupPanel` via `(i18n ?? SOURCE_TRANSLATOR).date`, preserve all crypto/key/recovery/session logic verbatim, and pass typecheck, lint, focused and existing component tests, secret scan, and `git diff --check`.
### 2026-12-29 · GP-1229-S4-SHELL-CSS · shell/guide CSS tokens and a11y fixes

Session 4, `fix/s4-guide-tokens-a11y-1229` in `/home/antigravity/wt-s4-shell-css`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`. Own this append, `apps/web/public/help.css`, `apps/web/src/styles/walletDisclosure.css`, `apps/web/src/components/FeeSummary.tsx`, `apps/web/src/components/MetadataRetentionControls.tsx`, `apps/web/src/components/PrivacyControls.tsx`, `apps/web/src/components/InvoiceSharing.tsx`, `apps/web/src/components/QrView.tsx`, and `apps/web/src/components/shellGuideA11y.test.tsx`. Fix guide focus/target CSS, walletDisclosure token usage, table-wrap keyboard region, actions spacing wrappers, InvoiceSharing error reset on link change, and focused regression tests. Verify typecheck, lint, affected + focused vitest suites, secret scan, and diff check. No changes to stopped features, payment, signing, key, scan, sweep, or recovery logic.
### 2026-12-29 · GP-1229-S4-I18N-LANG · WCAG 3.1.2 language attributes for fallback English copy

Worker S4 (UI and lesser features) on `fix/s4-i18n-fallback-lang-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`, worktree `/home/antigravity/wt-s4-i18n-lang`. Owns only `apps/web/src/i18n/translator.ts`, `apps/web/src/i18n/Trans.tsx`, `apps/web/src/components/RichText.tsx`, `apps/web/src/components/Disclosure.tsx`, `apps/web/src/views/About.tsx`, `apps/web/src/i18n/fallbackLang.test.tsx`, and this append.

Acceptance: add `Translator.localeOf` and `languageMismatchAttrs` without altering `onIssue` diagnostics; emit `<span lang dir>` in `<Trans>` and `<RichText>` only when resolved language mismatches active locale (no extra markup when matching); apply `lang`/`dir` attributes on fallback cells in `ObserverTable` and fallback text elements in `About` while keeping `useLimits()` return type `readonly string[]`; add focused regression tests and verify typecheck, lint, affected tests, secret scan, and `git diff --check`.
### 2026-12-29 · GP-1229-S4-STATUS-A11Y · status, error, and control a11y fixes

S4 worker on `fix/s4-status-error-a11y-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`, worktree `/home/antigravity/wt-s4-status-a11y`. Own this append, `apps/web/src/components/{ErrorBoundary,BrowserStorage,BrowserChecks,SetupStatus,PaymentRequestDownload}.tsx`, and `apps/web/src/components/statusErrorA11y.test.tsx`.

Acceptance: ErrorPanel moves focus on mount; BrowserStorage uses `useId()` heading ID, `role="status"` when checking, `aria-busy` and `.actions` on request button; BrowserChecks sets `aria-busy` and loading status while pending; SetupStatus restore button uses `.btn`; PaymentRequestDownload wraps its button in `.actions`. Verify typecheck, lint, targeted vitest tests, secret scan, and `git diff --check`.
### 2026-12-29 · GP-1229-S4-LANGPICKER · LanguagePicker error notice styling

S4 worker on `fix/s4-lang-picker-error-ui-1229` from `77d31166a30320d7f8f7724e7aab4df4a8dd4c10` in `/home/antigravity/wt-s4-langpicker`. Own this append, `apps/web/src/i18n/LanguagePicker.tsx`, and `apps/web/src/i18n/LanguagePicker.error.test.tsx`. Add `.notice.notice-error` styling to the `role="alert"` load-failure notice in `LanguagePicker.tsx` without altering `LanguagePicker.test.tsx`, and verify with focused unit/integration tests, typecheck, lint, lean build, secret scan, and `git diff --check`.
### 2026-12-29 · GP-1229-S4-TOOLS-A11Y · Standalone tools HTML/CSS accessibility polish

Session 4 on `fix/s4-tools-a11y-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`.
Owned paths: `tools/offline-recovery/template.html`, `tools/payment-journal-reader/template.html`, `tools/device-compatibility/web/index.html`, `tools/portable-hosting-kit/src/demo/demo-site.mjs`, `tools/portable-hosting-kit/test/demo/demo-site.test.mjs`.
Acceptance: HTML/CSS accessibility polish only (dark mode `--accent` WCAG AA contrast, `.skip-link` + `#main-content`, mobile `textarea` sizing, `:focus-visible`, `<fieldset><legend>`, demo site skip link + `:focus-visible` + unit test assertions); zero crypto/recovery/journal logic changes; all tool unit/restricted/unittest suites, secret scan, and `git diff --check` pass.
### 2026-12-29 · GP-1229-S4-SECRET-PORTABLE · SecretBackup & PortableSeller UI/a11y polish

S4 worker on `fix/s4-secret-portable-ux-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`. Owned paths: `apps/web/src/components/SecretBackup.tsx`, `apps/web/src/components/PortableSeller.tsx`, `apps/web/src/components/secretPortableUx.test.tsx`. Acceptance: `.actions` wrappers on adjacent buttons in `SecretBackup`/`CopiedBackupNotice`, `aria-busy` on pending copy and active submit buttons, `className="check"` on `PortableSeller` checkbox label, focus preservation on user-triggered button/preview transitions without stealing focus, plus focused Vitest regression tests, typecheck, lint, lean build + bundle scan, and secret scan passing.
### 2026-12-29 · GP-1229-S4-RECEIPT-QR · ReceiptPanel and QrFrame UX and accessibility polish

S4 worker on `fix/s4-receipt-qr-ux-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`. Owned paths: `apps/web/src/components/ReceiptPanel.tsx`, `apps/web/src/components/QrFrame.tsx`, `apps/web/src/components/receiptQrUx.test.tsx`, and this claim entry. Add `.check` consent labels, `aria-busy` on pending validate/sign/archive buttons, and focus restoration on Cancel/Clear binding in `ReceiptPanel`; scope multipart `auto` reset to payload changes (`samePayload`, preserving `safeIndex` clamping per Option B) and restore `.qr-large` modal stepper boundary focus in `QrFrame`. Acceptance: web typecheck, lint, ReceiptPanel/QrFrame/UX vitest suite, lean build + bundle scan, secret scan, and `git diff --check`. No payment, signing, key, scan, sweep, recovery, locale, or stopped-feature changes.
### 2026-12-29 · GP-1229-S4-BACKUP-INV · BackupInventory mobile layout & aria-busy

S4 worker on `fix/s4-backup-inventory-layout-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`. Owned: `apps/web/src/components/BackupInventory.tsx`, `apps/web/src/components/BackupInventory.layout.test.tsx`. Wrap temporary-session checkbox label and hint in `.field` with `.check` on `<label>`, link hint via `useId()`/`aria-describedby`, and set `aria-busy` on submit button while busy. Acceptance: typecheck, lint, BackupInventory layout + unit tests, lean build + scan-bundle, scan-secrets, git diff --check.
### 2026-12-29 · GP-1229-S4-DOCS2 · docs sync wave 2

S4 worker on `fix/s4-docs-sync-wave2-1229`, base `77d31166a30320d7f8f7724e7aab4df4a8dd4c10`. Owned paths: `README.md`, `apps/web/README.md`, `docs/user/sweep-and-gas-privacy.md`, `docs/developer/README.md`, `docs/developer/testing.md`. Code-vs-doc accuracy fixes verified against source and workflows; docs-only verification via check-links, scan-secrets, and git diff --check.
## GP-1229-S2-PREFLIGHT · printable-only output in deploy preflights · 2026-12-29
Branch fix/preflight-terminal-output-1229, base b7fe4e72a.
Paths: packages/contracts/scripts/pre-deploy-check.sh, scripts/testnet/deploy.sh, scripts/tests/pre-deploy-terminal-escape.test.mjs.
Acceptance: env values and RPC answers never reach the terminal raw; verdicts do not depend on locale; deployment commands unchanged.
## GP-1229-S2-RETRYAFTER · Honor Retry-After on RPC reads and say why an RPC test failed · 2026-12-29

- Branch `fix/rpc-retry-after-1229`, base `e5a162f4c034a0f4c6120ac8356d307fec9fc8ee`. Source: `tor/w4-network-ux` at `bcbed9b4d`.
- Paths: `packages/chain-adapters/src/rpc.ts` and tests, the RPC test status in `apps/web/src/views/Settings.tsx`, `torNetwork.failure.*` in the four locales and `securityKeys.ts`.
- Acceptance: reads wait as asked by HTTP 429/503 within their existing time, with no extra attempt; a cancel ends the wait; submissions are never repeated; the status shows no URL, key or response text.
## GP-1229-S2-PAYPORT · Checkout step focus and readable refusals from #1155 · 2026-12-29

Session 2 on `fix/checkout-approval-evidence-1229`, base main `6deec10b0` (contains #1254). Source `e1f7942aa` (#1155, also in held #1252) and the masking test `e6242ffc4`.
Own only `apps/web/src/views/Pay.tsx` (step focus, scrolling, passphrase and RPC wording) and the new `Pay.stepFocus.test.tsx` and `Pay.masking.test.tsx`.
Left out: the held #1135 status callback and dialog focus, #1137, #1139, and the second-RPC consent of #1090.
Accept when the six step cases fail before and pass after, with every existing Pay view test unchanged and passing.
## GP-1229-S2-RPCBLOCK · Refused second RPC stays blocked, settings transfer takes HTTPS RPC only · 2026-12-29

- Branch: `fix/settings-websocket-blocker-1229`. Base: `e5a162f4c034a0f4c6120ac8356d307fec9fc8ee`.
- Paths: `apps/web/src/lib/settings.ts`, `apps/web/src/lib/settings*.test.ts`, `packages/qr-exchange/src/settings-exchange.ts` and its test.
- Sources: `fix/pay-bughunt-20261203-followup` 39fc1c082 and `fix/settings-import-https-only-20261203` 47948e37b.
- Acceptance: a stored second RPC that is unreadable or holds credentials or a fragment stays blocked after reload without its text; the transfer library refuses WebSocket RPC entries in both maps. Held PR #1139 lines are untouched.
## GP-1229-S2-CRASHTEST · Crash-in-the-middle-of-a-write tests and truthful anvil fixtures · 2026-12-29
- Branch test/crash-midwrite-1229, base e5a162f4c034a0f4c6120ac8356d307fec9fc8ee (PR 1254 head).
- Paths: apps/web/e2e/crash-midwrite.spec.ts, apps/web/src/lib/erc20Anvil.testutil.ts, scripts/beta/browser-devnet.sh.
- Acceptance: browser SIGKILL during and after the first vault write is covered; the anvil fixture charges no L1 fee it claims to be zero.
- Tests and test fixtures only, no product change.
## GP-1230-S2-APPROVALCHECK · The payer can check a slow token approval again · 2026-12-30

Session 2 on `fix/approval-recheck-1230` from `43937dc76`. Takes over GP-1229-S6-APPROVALRESUME (`claude/s6-pay-resume-1229` `23b0b61c0`) after 24 hours without a push or post. Owns `followBroadcast` and `recheckApproval` in `apps/web/src/lib/payExec.ts`, the submitted-approval panel in `apps/web/src/views/Pay.tsx`, their two test files, three `pay.approval.recheck*` strings and one paragraph in `docs/user/review-and-pay-an-invoice.md`.

Acceptance: after an approval whose receipt took too long, the payer can read its result again without any wallet request. Only a compared transaction, a success receipt and the allowance read back lead to the payment step, and the payer still has to press Send. Focus stays on the button while it checks and moves to the payment step when it is confirmed.
Acceptance: after TB-IDLE the stored idle lock is 15 minutes again, or TB-IDLE says that it is not. A keystore import that takes longer than 60 seconds at the Safer level then finishes in TB-OFFLINE.

## GP-1230-S2-TORREASON · Tor check says why a control was blocked · 2026-12-30

Session 2 on `fix/tor-control-reason-1230`, on top of #1313 (`d1b8236c6`). Owns a new `controls.mjs` section at the end of `scripts/qa/tor-driver-probe.patch`.

Acceptance: a blocked control prints its error in the job log. What passes, blocks or fails does not change.
## GP-1230-S7-FUNDS · Payer affordability checks before wallet requests · 2026-12-30

Worker S7 on `nodata/magical-davinci-lcdekq` from `6deec10b0d89909f70e57fc72a2728a711217a92`. Own this append and only `apps/web/src/lib/payFunds*.ts`, the funds call sites in `apps/web/src/lib/payExec.ts`, the retry map in `apps/web/src/views/Pay.tsx`, `apps/web/src/views/Pay.funds.test.tsx`, `apps/web/e2e/pay-funds.spec.ts`, `erc20Funds.anvil.test.ts`, the locale keys `error.pay.funds*`, `transaction.status.{fundsUnverified,feesUnverified,feesShortUnlessSponsored}` and `transaction.detail.insufficientFunds`.

Acceptance requires a read-only lower-bound check through the selected RPC before each permit, approval, revocation and payment request, and again after disclosure. A refusal makes no wallet sign, approve or send request. Unreadable balances or fees are reported as unverified, never guessed upward. Preserve journal locks, transaction identity, consent, duplicate-payment refusal and the wallet's final fee authority. No contracts, backend, dependency, mainnet or release-gate changes.
## GP-1229-S2-CONSENT · Direct checkout consent keeps the second RPC cross-check · 2026-12-30
- Branch `fix/direct-consent-cross-check-1229`, base main `43937dc76`. Checkout part of #1090.
- Paths: `apps/web/src/views/Pay{,.privacy.test}.tsx`, `apps/web/src/lib/scanPrivacy.ts`, `apps/web/src/i18n/securityKeys.ts`, `apps/web/locales/*.json`.
- Acceptance: after the click, both named providers must agree; a route the warning did not describe is never contacted; a required local proxy still never contacts the second RPC.
- Not here: the same rule in Sweep (after the sweep fee review PR); refusal of one RPC in both fields (needs held #1139).

## GP-1230-S2-SWEEPSECOND · Sweep keeps the second RPC cross-check behind a required private path · 2026-12-30
- Branch `fix/sweep-second-rpc-1230`, on top of #1298 and #1299 (main `43937dc76`). Sweep part of #1090.
- Paths: `apps/web/src/views/Sweep{,.revocation.test}.tsx`, `apps/web/src/i18n/securityKeys.ts`, `apps/web/locales/*.json` (`sweep.secondRpc.warning` only).
- Acceptance: with Direct transport the second RPC is named on the page, then must agree before a quote, review or signature; beside a required local proxy it is never contacted.
## GP-1230-S2-FLAKYWEB · Two web tests that fail at random in CI · 2026-12-30

Session 2 on `fix/slow-and-random-web-tests-1230` from `43937dc76`. Owns the `keyDerivationTests` list in `apps/web/vite.config.ts`, its description in `apps/web/DEVIATIONS.md` and one test in `apps/web/src/lib/walletJournal.durable.test.ts`.

Acceptance: the sweep record file tests and the other listed key derivation tests run in the pass without coverage, with the same cases, limits and key derivation cost, so that the web job fits its 30 minute limit on a slow runner. Coverage limits stay the same, and every source file stays covered by other tests. The journal test looks for calldata that random ids and digests cannot contain by chance.
## GP-1229-S2-SCANSTART · Start a first scan at the router deployment block · 2026-12-29

Branch `fix/first-scan-start-1229` from `aed7640a7` (scan identity branch on main `43937dc76`). Source: `334dcd2fb`, the port of #1084 inside #1252.
Paths: `apps/web/src/lib/scanStart.ts`, `apps/web/src/views/Scan.tsx` (default start block), the Scan RPC row in `apps/web/src/lib/scanPrivacy.ts`, `scan.start*` texts in four locales and `securityKeys.ts`, the scan view tests, and two end-to-end expectations of the empty field.
Acceptance: a typed start and a saved position always win, an unusable or disputed deployment receipt starts at block 0, the page says where the scan starts, and the extra RPC read goes only to the providers the user already chose.

## GP-1230-S2-VAULTCAP · Vault import cost cap and hidden character check · 2026-12-30
- Branch `fix/vault-import-cost-bidi-1230`, base main `43937dc76`. Leftovers from the Session 8 backlog.
- Paths: `packages/ux-vault/src/envelope{,.iterations.test}.ts`, `packages/ux-vault/src/fixtures/backup-ca30bf82-pr24.txt`, `packages/i18n/src/format.ts`, `apps/web/src/i18n/message.ts`, `scripts/tests/bidi-hygiene.test.mjs`.
- Acceptance: a header above 1,000,000 PBKDF2 iterations is refused before key derivation; the oldest real backup still opens; no shipped source file holds a raw bidirectional control character.
## GP-1230-S2-LEAVEGUARD · Ask before unsaved Settings edits are lost · 2026-12-29

- Branch `fix/settings-leave-guard-1230`, base main `43937dc76`. Idea and wording from #780 (`66813814a`).
- Paths: `apps/web/src/views/{SettingsDraft,Settings}.tsx`, `apps/web/src/AppShell.tsx`, `apps/web/src/lib/useViewHistory.ts`, their tests, `apps/web/src/i18n/securityKeys.ts`, `apps/web/src/styles/app.css`, `apps/web/locales/*.json`, one case in `apps/web/e2e/settings-downgrade-confirm.spec.ts`.
- Acceptance: with unsaved edits, another view, Back/Forward, an invoice link or closing the tab asks first; a refused save or a confirm step stays; a lock, wipe or expiry closes the question and saves nothing; without edits nothing is registered.
## GP-1230-S2-REPLAYCHECK · A saved block whose network check gets no answer does not stop the scan · 2026-12-30

Session 2 on `fix/scan-replay-network-check-1230` from #1297 (`641ce7efa`). Owns `confirmNetwork` and its callers in `apps/web/src/lib/scanClient.ts` and new cases in `apps/web/src/lib/scanClient.savedTail.test.ts`.

Acceptance: a failed `eth_chainId` read on the page of a saved block leaves that block unchecked and the scan goes on. A provider that reports another network still stops the scan, also when the other provider gives no answer.
## GP-1230-S2-HTTPSONLY · RPC URLs are HTTPS only: last script and docs · 2026-12-30

Session 2 on `fix/https-only-rpc-leftovers-1230` from `43937dc76`. Owns one URL in `packages/qr-exchange/qualification/stress-input-qa.mjs`, the RPC URL lines in `docs/operators/{hosting,local-scanner-and-rpc,mirror-hosting}.md` and `docs/qr/DEVELOPER_REFERENCE.md`, item 19 of `packages/chain-adapters/DEVIATIONS.md` and item 20 of `apps/web/DEVIATIONS.md`.

Acceptance: the input QA script runs to the end, and no current guide tells a user to enter a `wss://` RPC URL.

## GP-1230-S2-EXPCLEAN · Browser experience suite passes again in Chromium · 2026-12-30

Session 2 on `fix/experience-checks-1230` from #1304 (`783c825a4`). Owns `apps/web/e2e/experience/{a11y.exp,states.exp,known-defects}.ts`, the group name in `apps/web/src/components/{PortableSeller,BackupInventory}.tsx` with one test in `BackupInventory.layout.test.tsx`, and one list rule in `apps/web/src/styles/app.css`.

Acceptance: a defect that is fixed is checked without the `heldDefect()` wrapper. In Arabic the About page does not scroll sideways at 320 and 390 px. The two "Clear selection" buttons in Seller keys belong to groups with different names.
## GP-1230-S2-TORLOCK · Tor Browser check leaves the idle lock at 1 minute · 2026-12-30

Session 2 on `fix/tor-check-idle-lock-1230` from `43937dc76`. Owns `scripts/qa/tor-driver-probe.patch`, which the Tor Browser workflow applies to its pinned harness.

Acceptance: after TB-IDLE the stored idle lock is 15 minutes again, or TB-IDLE says that it is not. A keystore import that takes longer than 60 seconds at the Safer level then finishes in TB-OFFLINE.

## GP-1230-S2-RECHECKNOTES (Session 2, 2026-12-30)

- Follow-up to #1316, from the merge session's two notes: a new approval check drops the error of the last one, and the waiting button keeps a full-strength focus ring.
- Branch `fix/approval-recheck-notes-1230`. Paths: `Pay.tsx` (approval recheck only), `Pay.approvalRecheck.test.tsx`, `app.css` (`.btn[aria-disabled]`), `tokens.contrast.test.ts`.
## GP-1230-S2-SWEEPROUTETEST · Sweep stops when only the second RPC changed · 2026-12-30

Session 2 on `test/sweep-second-rpc-change-1230` from `6a70ba65e`. Tests only, follow-up to #1302. Owns one test in `apps/web/src/views/Sweep.privacy.test.tsx` and one in `apps/web/src/views/Sweep.c01.test.tsx`.

Acceptance: both tests fail when `savedRoute` in `Sweep.tsx` no longer compares the second RPC.

## GP-1230-S2-CLIKEYTEST · CLI key generation tests run without coverage · 2026-12-30

Session 2 on `fix/cli-key-test-time-1230` from `6a70ba65e`. Follow-up to #1300. Owns one entry in the `keyDerivationTests` list of `packages/cli/vitest.config.ts`.

Acceptance: `backup-generate.test.ts` runs once, in the pass without coverage. Coverage limits and test time limits do not change.

## GP-1230-S2-TYPEDSTARTTEST · Typed scan start block test · 2026-12-30

Session 2 on `test/typed-start-block-1230` from `8b0e0c462`. Test only, ported from #1084 (`a5d5163a0`). Owns one new test in `apps/web/src/views/Scan.privateCheckpoint.test.tsx` and step 2 of `docs/user/receive-and-scan.md`.

Acceptance: a start block that the user typed stays through Deep scan, an RPC change and a visit to Settings, is not used for another chain, and is the block the scan starts from.

## GP-1231-S2-REVOKEWARN · A revoke keeps the payment warning · 2026-12-31

Session 2 on `claude/s2-checkout-unknown-warning`. Owns `onRevoke` and its notice and the failed check in `onRecheckApproval` in `apps/web/src/views/Pay.tsx`, `apps/web/src/views/Pay.{revokeWarning,consentRetry,approvalRecheck}.test.tsx` and the rows C5R2-PAY-1 and C5-NET-3 of `docs/engineering/SECURITY_FINDINGS.md`.

Acceptance: after a payment request with an unknown outcome, the warning stays on screen while a revoke is asked for, after it is refused and after it worked, and never says that the approval is still in place once it is gone. A chain request is not sent again after another tab ended the consent. The warning that a sent approval differs from the preview stays when a later check of it fails.

## GP-1231-S2-NEWERLINK · A link from a newer version is named, not dropped · 2026-12-31

Session 2 on `claude/s2-newer-link-message`. Owns `isNewerInvoiceFragment` in `packages/invoice-schema/src/envelope.ts`, `extractInvoiceFragment` in `packages/sdk/src/builder.ts`, the link input of `packages/cli/src/commands/invoice.ts`, `apps/web/src/lib/fragment.ts` and the tests beside them. Finishes the "`#gpi=v2.` link" item left over from batch 9.

Acceptance: an opened or pasted `#gpi=v2.` link shows the newer-version message in Pay and is cleared from the address bar like a v1 link; the SDK and the CLI report `NEWER_VERSION`; the page rules for links are unchanged.

## GP-1231-S2-SCANTIMEOUT · The private scan transport says why a request failed · 2026-12-31

Session 2 on `claude/s2-scan-transport-failure`. Owns the failure kinds in `packages/net-transport/src/fetchTransport.ts`, the export of `RpcFailureError` in `packages/chain-adapters/src/rpc.ts` and the tests in `fetchIsolation.test.ts` and `apps/web/src/lib/errors.test.ts`. Finishes the "private scan transport" item that `93a093152` left open.

Acceptance: a timeout and a lost connection on this transport read like the same failures on the default RPC transport. Codes, messages, retries and redaction are unchanged.

## GP-1231-S2-NEWERIMPORT · Every import names a newer invoice link · 2026-12-31

Session 2 on `claude/s2-newer-link-import`, on top of batch 11 (#1345). Owns `invoiceQrFragment` in `apps/web/src/views/Pay.tsx`, `receiptInvoiceFragment` in `apps/web/src/lib/receipts.ts`, the error key in `apps/web/src/components/PaymentRequestFileInput.tsx`, the error code in `packages/invoice-schema/src/requestFile.ts` and the tests beside them, plus one test in `Pay.approvalRecheck.test.tsx`.

Acceptance: a scanned, imported or pasted `#gpi=v2.` invoice is refused with the newer-version message. Links to another page are refused as before, without naming a version. A mismatch warning does not carry over to the next invoice.

## GP-1231-AG-RECON-REPLAY · Two-decision late backup/revalidation guard and scanClient replayedIds Set · 2026-12-31

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/reconciliation-two-decision-and-scan-replay-20261231` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `packages/ux-vault/src/reconciliation-portable.ts` (`lateDecisionConflict`, `revalidated`, `mergeImportResult`, `priorLateConflicts` in `observeInvoicePayments`, optional `withheldLateDecisionCount` on `ReconciliationImportPreview`)
  - `packages/ux-vault/src/reconciliation-overflow-link.test.ts`
  - `apps/web/src/components/ReconciliationLedger.tsx`, `apps/web/src/i18n/securityKeys.ts`, `apps/web/locales/{en,es,ar,ja}.json` (`ledger.import.withheldLateDecisions`)
  - `apps/web/src/lib/scanClient.ts` (`replayedIds` Set replacing `replayedInAll` only; zero overlap with held PR #1134 `maxSecondaryLagBlocks` hunks)
  - `apps/web/src/lib/scanClient.test.ts`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: held PR #1134 (`maxSecondaryLagBlocks`, lines 77-80 and 462), all workflows, contracts, and stopped/paused/frozen/canceled scopes.
- Acceptance: restoring a two-decision backup into an empty vault (or importing an unlinked second decision beside a local decision) strips conflicting `lateAcceptedAt` order-independently and discloses `withheldLateDecisionCount` in preview/UI; legacy conflicting `imported-history` records cannot both be promoted by `observeInvoicePayments`; `replayedIds` shrinks when a reorg drops replayed matches so `maxMatchesPerScan` is strictly enforced on subsequent pages.

## GP-1231-AG-TOR-INVOICEERR · Non-frozen .onion guards and FORBIDDEN_CHARACTER error clarity · 2026-12-31

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/tor-onion-guards-and-invoice-error-20261231` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `packages/chain-evm-extra/src/{cli-lib.ts,cli-lib.test.ts}`
  - `scripts/testnet/deploy.sh`, `packages/contracts/scripts/pre-deploy-check.sh`
  - `scripts/privacy-pools/{verify-sepolia-deployment.mjs,fork-e2e/anvil.mjs}`
  - `scripts/tests/{onion-guards.test.mjs,privacy-pools-deployment.test.mjs}`
  - `docs/operators/tor-compatibility.md` (section 4)
  - `apps/web/src/lib/{errors.ts,errors.test.ts}`, `apps/web/src/i18n/securityKeys.ts`, `apps/web/locales/{en,es,ar,ja}.json` (`error.invoice.forbiddenCharacter`)
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: frozen/canceled `.onion` paths (`pool-sdk`, `pool-prover`, `pool-relayer`, `confidential-amounts`), `HIDDEN_AT_ISSUE_RE`/`displayText.ts` visible prepended marks (per #1346/#1347 review decisions), all workflows, contracts, and held PRs.
- Acceptance: `deploy.sh`, `pre-deploy-check.sh` (with and without `node`), `verify-sepolia-deployment.mjs`, and `fork-e2e/anvil.mjs` refuse `.onion` URLs before invoking Foundry/viem without echoing hostnames (`verify-sepolia-deployment.mjs` also passes `redirect: 'error'`); `chain-evm-extra` `runCli` refuses `.onion` with `globalThis.fetch` or omitted fetch while allowing injected custom `fetchImpl` for `https://*.onion`; `FORBIDDEN_CHARACTER` renders a clear fixed non-echoing message in `apps/web`.

## GP-1231-AG-DOCS-MATRIX · HD-12 damaged-vault alert hint, E4/T2b matrix assertions, stale record & P13 link reconciliation · 2026-12-31

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/hd12-recovery-matrix-and-stale-records-20261231` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `apps/web/src/views/{Sweep.tsx,Sweep.test.tsx}`, `apps/web/src/i18n/securityKeys.ts`, `apps/web/locales/{en,es,ar,ja}.json` (`sweep.vaultDamagedHint`, `sellerKeys.deleteUnreadable`)
  - `apps/web/e2e/recovery-matrix/{expiry,tabs,storage}.matrix.ts` (E4, T2b, HD-12 assertions)
  - `docs/handoffs/P13_TFHE_QA_20261208.md` (7 broken `../` -> `../../` links)
  - `docs/beta/CORE_BETA_COMPLETION_TRACKER.md`, `docs/threat-model/{THREAT_MODEL,PRIVACY_THREAT_MODEL}.md`, `docs/audits/{08-completion-gates,fund-recovery-register-20261203}.md`, `tools/payment-journal-reader/README.md`, `apps/web/deployments/README.md`, `README.md`, `docs/user/privacy-limits.md`, `docs/consolidation/session8-20261230/LEDGER.md`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: `packages/pool-prover/` (missing historical target `SHIELDED_SOURCE_COMPLETION_20261201.md` does not exist on `main`), all workflows, contracts, held PRs, and stopped/paused/frozen/canceled runtime code.
- Acceptance: `Sweep.tsx` shows `sweep.vaultDamagedHint` inside the error alert on damaged/unreadable saved vault errors; `sellerKeys.deleteUnreadable` points to `Verify backup` before deleting; E4/T2b/HD-12 matrix assertions match `main` (runtime re-run pending Foundry); `docs/tools/check-links.mjs` drops from 9 broken links to 2; stale records reconciled without erasing history.

## GP-1231-AG-PPV1-RESTORE · Avoid redundant scratch restore on empty Privacy Pools V1 vault (6x -> 3x scrypt) · 2026-12-31

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/ppv1-restore-scrypt-20261231` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `apps/web/src/features/privacypools/{vaultStorage.ts,vaultStorage.test.ts}`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: held PRs #1138 and #1294 (`packages/external-pools/src/vault.ts`), `backup.ts`, non-empty replace path, and all workflows/contracts.
- Acceptance: restoring into an empty pool vault calls `Vault.importBundle` 3 times instead of 6 (skipping the redundant discarded scratch `restoreBackup`), still writes nothing on bad passphrase/corrupt file, and still fails closed if `storage.keys()` throws; non-empty replacement behavior is unchanged.

## GP-1231-AG-INVOICE-HYGIENE · Block 3,743 non-variation default-ignorable code points at issue time · 2026-12-31

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/invoice-hidden-at-issue-defaults-20261231` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `packages/invoice-schema/src/{schema.ts,issue-hygiene.test.ts}`
  - `packages/invoice-schema/{README.md,DEVIATIONS.md}`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: `FORBIDDEN_RE` (all existing signed links stay readable), variation selectors (`U+180B..180D`, `U+180F`, `U+FE00..FE0F`, `U+E0100..E01EF`), Khmer vowels (`U+17B4..17B5`), visible prepended marks, and all other PRs.
- Acceptance: `createInvoice`, `signInvoice`, and `signMerchantProfile` reject the 8 non-variation default-ignorable ranges (3,743 code points); reading paths accept them; variation selectors, Khmer vowels, and visible prepended marks remain issuable.

## GP-1231-AG-MIRROR-A11Y · Mirror notice (English) label, Japanese never-emphasis, and unused a11y helper params · 2026-12-31

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/mirror-notice-label-ja-and-a11y-20261231` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `apps/web/src/i18n/{MirrorNoticeLanguage.tsx,MirrorNoticeLanguage.test.tsx}`
  - `apps/web/locales/ja.json` (`pagesMirror.shared` only)
  - `apps/web/e2e/experience/a11y.exp.ts` (`type KnownDefect` import, `press`, `announced` only)
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Acceptance: `[data-mirror-language]` stays visible with `(${t('pagesMirror.english')})` for any non-English locale (including reviewed locales), matching `AppShell.tsx:177`; `ja.json` `pagesMirror.shared` restores `絶対に` ("never"); unused `held?: KnownDefect` parameters and `type KnownDefect` import are removed from `a11y.exp.ts`.

## GP-0101-AG-PPV1-TOCTOU · Prevent PPV1 restoreBackup from wiping concurrent writers' keys · 2027-01-01

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/ppv1-restore-toctou-20270101` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `packages/external-pools-privacypools/src/{backup.ts,backup.test.ts}`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately disjoint from PRs #1352–#1358 (including #1356, which edits only `apps/web/src/features/privacypools/vaultStorage*`).
- Acceptance: `restoreBackup` re-checks emptiness after `scratchRestore`, tracks values it writes via a temporary storage wrapper (dropping superseded values after successful overwrite and clearing state in `finally`), checks before returning that no foreign key appeared and every written key still matches its latest value, and on rollback makes a best-effort pass deleting only keys still holding values written by that call. Because `VaultStorage` lacks atomic CAS or cross-tab locks, this narrows rather than eliminates races (including identical-ciphertext restores of the same backup).

## GP-0101-AG-BATCH13A · Consolidation Batch 13A (#1353–#1359 + review polish; #1352 isolated) · 2027-01-01

- Worker: Antigravity (integration lock gen 120)
- Branch: `integration/batch-13a-20270101` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Integrated PRs: #1353 (`ffd059ce`), #1354 (`8ef1c2fc`), #1355 (`1a4195ee`), #1356 (`0287d555`), #1357 (`453ba882`), #1358 (`f0ccb531`), #1359 (`991719fe`).
- Held separately: PR #1352 (`d3c12b2d`) and combined Batch 13 PR #1360 (`80989867`) hit `ts-test-web (2)` exit code 1 with CI log blobs blocked from this VM. Batch 13A isolates whether the failure originates solely in #1352 while unblocking the other 7 reviewed PRs.
- Additional polish: `Sweep.tsx:801` (3 keystore keys), `Sweep.test.tsx:1338` (`30_000` timeout), `vaultStorage.test.ts:157` (`120_000` timeout), `pre-deploy-check.sh:126` & `deploy.sh:146` (fail closed when `node` exits with code != 1), `PRIVACY_THREAT_MODEL.md:17`, `tools/payment-journal-reader/README.md:12`, `LEDGER.md`.
- Acceptance: full hosted CI green on Batch 13A exact head before merge; all source branches preserved intact on `origin`.

## GP-0101-AG-BATCH13B · PPV1 vaultStorage/VaultGate hardening & ux-vault overflowCutoffAt now fix · 2027-01-01

- Worker: Antigravity (autonomous continuation)
- Branch: `integration/batch-13b-20270101` (base `origin/main` `a861004c076152fadf5bf176fb56075e10d0f386`)
- Owned paths:
  - `apps/web/src/features/privacypools/{vaultStorage.ts,vaultStorage.test.ts,VaultGate.tsx,PoolReplace.test.tsx}`
  - `apps/web/DEVIATIONS.md` (line 319 aside DB name placeholder)
  - `packages/ux-vault/src/{reconciliation-portable.ts,reconciliation-overflow-link.test.ts}`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately disjoint from held PR #1352 and `packages/contracts/` (so `mythril` is not triggered). Companion `fix/onion-exit-and-ipv6-20270101` (`4289511f`, touches `pre-deploy-check.sh`) is queued separately.
- Acceptance: full hosted CI green (including `ts-lint`, `ts-typecheck`, `ts-test-web (1/2)`, `ts-test-web-coverage`, `ts-test`, `Privacy Pools V1 qualification`, `e2e`) on exact Batch 13B head before merge; PPV1 remains Sepolia-only, disabled by default, outside lean beta.

## GP-0101-AG-ONION-EXIT10 · Distinct Node exit code 10 and IPv4-mapped IPv6 in is_onion_url · 2027-01-01

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/onion-exit-and-ipv6-20270101` (base `origin/main` `6062979c824bdffc45c95ca6a82ce1fb2a7e9291`)
- Owned paths:
  - `packages/contracts/scripts/pre-deploy-check.sh`
  - `scripts/testnet/deploy.sh`
  - `scripts/tests/onion-guards.test.mjs`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Addresses Graphify P2 #1 & #2 from PR #1361 (`exit 10` so Node startup/syntax error exit `1` fails closed; accept bracketed IPv4-mapped IPv6 literals like `[::ffff:127.0.0.1]:8545`). No `.sol` changes.
- Acceptance: `onion-guards` / `testnet-deploy` / `pre-deploy-terminal-escape` green (local 41/41 on pre-rebase commit, 6/6 `onion-guards` after rebase) + hosted CI green including `Contract analysis` before merge.

## GP-1231-AG-CHECKOUT-REVOKE · Checkout buffer-failure Revoke retention, S3-19 exact-allowance Revoke, idle lock on public outcomes · 2026-12-31

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/checkout-revoke-s3-19-idle-lock-20261231` (base `origin/main` `8251266dbf7251e26bdcaec156121003e7afa4e8`)
- Owned paths:
  - `apps/web/src/AppShell.tsx` (idle lock fragment/announcement guard when neither seller session nor tag vault is active)
  - `apps/web/src/lib/useWalletPrivacy.ts` (optional `onIdleLock` callback, no breaking type change)
  - `apps/web/src/views/Pay.tsx` (`refreshContext` lines 796/810 `keepContext` guard + `ctxRefreshFailed` check on `onSend`; `FinalPreview` line 2470 S3-19 `have > 0n`; `invalidateCheckout` preserving completed/submitted public outcome on idle lock without seller keys)
  - `apps/web/src/views/Pay.test.tsx`, `apps/web/src/views/Pay.allowance.test.tsx`, `apps/web/src/AppShell.idleClock.test.tsx`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: held PR #1135 (`Pay.tsx` finished-payment-status hunks, `Pay.attemptReorg.test.tsx`, `WalletAttempts.tsx`, `WalletDisclosure.tsx`), `Pay.tsx:2419` reverted-approval text (overlaps #1135 hunk), all workflows, contracts, and stopped/paused/frozen/canceled scopes.
- Acceptance: failed `Continue` (both RPC error and `checked.status !== 'loaded'`) after an expired buffer quote keeps amounts and `Revoke approval` visible and revocable while forcing read-back if `onSend` ever runs after a failed refresh; a reopened invoice with `allowance === amount due` offers `Revoke approval` (S3-19); idle timeout with no seller session and no unlocked tag vault keeps a completed/submitted public payment hash and proof while still disconnecting the wallet, revoking temporary reveals, clearing private invoices/QR/file previews, and skipping the false `app.idle.tagsLocked` announcement.

## GP-0101-AG-PPV1-HARDEN · Privacy Pools V1 vaultStorage/VaultGate, historyLocator & artifactProvider hardening · 2027-01-01

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/ppv1-hardening-20270101` (base `origin/main` `42886c6fefa90595715ea669b83e2cc840832c6c`)
- Scope: `OWNER_SCOPE_20261230_PPV1.md` (0xbow Privacy Pools V1 only; testnet-only, disabled by default, outside lean beta).
- Owned paths:
  - `apps/web/src/features/privacypools/{vaultStorage.ts,vaultStorage.test.ts,VaultGate.tsx,PoolReplace.test.tsx,artifacts.ts,artifacts.test.ts}`
  - `packages/external-pools-privacypools/src/{recovery.ts,recovery.test.ts}`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: held PR `#1138` (`packages/external-pools/src/vault.ts`), Codex PR `#1368` and `storage.matrix.ts`, PR `#1352`, lean beta bundles, workflows, contracts, and stopped/paused/frozen/canceled scopes.
- Acceptance: headerless non-empty storage blocks `createPoolVault` and forces replace confirmation in `VaultGate`; late-created vault blocks unconfirmed restore without calling `aside()`; `historyLocator.find` falls back to `usedPrecommitments` + `newestFirst` when `getTransactionLogs` rejects or contains a malformed `Deposited` log from an ASP-pointed tx (keeping strict decoding in log scans); `artifactProvider` enforces bounded streaming reads (`DEFAULT_MAX_ARTIFACT_BYTES`, `Content-Length` early reject, non-stream fallback) before SHA-256 verification.

## GP-0101-AG-PPV1-FLOWS · Privacy Pools V1 sender receipt finality, prover lock cancellation, DepositSection linkInvoice & BackupSection size cap · 2027-01-01

- Worker: Antigravity (autonomous continuation)
- Branch: `fix/ppv1-sender-prover-ui-20270101` (base `origin/main` `42886c6fefa90595715ea669b83e2cc840832c6c`)
- Scope: `OWNER_SCOPE_20261230_PPV1.md` (0xbow Privacy Pools V1 only; testnet-only, disabled by default, outside lean beta).
- Owned paths:
  - `apps/web/src/features/privacypools/{sender.ts,sender.test.ts,proverClient.ts,prover.test.ts,runtime.ts,PrivacyPoolsView.tsx,DepositSection.tsx,PoolInvoices.test.tsx,BackupSection.tsx,PrivacyPoolsView.test.tsx}`
  - `docs/ai/ACTIVE_WORK.md` (this additive entry only)
- Deliberately untouched: PR `#1369` (`vaultStorage.ts`, `VaultGate.tsx`, `artifacts.ts`, `recovery.ts`), PR `#1352`, PR `#1370`, Codex PR `#1368` and `storage.matrix.ts`, held PR `#1138`, lean beta bundles, workflows, contracts, and stopped/paused/frozen/canceled scopes.
- Acceptance: `receiptFor` requires `'0x0'|'0x1'` status and `CONFIRMATIONS` for reverted receipts and retries transient `eth_blockNumber` errors; `webCrypto` aborts artifact-fetch spawns and terminates running workers on vault lock/unmount (`VAULT_LOCKED`), rotating a fresh `AbortController` per unlock; `DepositSection.sign()` fails cleanly with `planStale` when `payment()` is undefined and defers `linkInvoice` until `ws.session.deposit()` succeeds; `BackupSection.verify()` refuses files > 16 MiB before calling `file.text()`.
