# `apps/web` Scoped Engineering Guide

Load this file only when working inside `apps/web/`. Global rules and owner directives live in root [AGENTS.md](../../AGENTS.md).

## Build profiles & routes

- **Lean Pages beta (`AppLean.tsx`):** `src/AppLean.tsx` → `src/AppShell.tsx` (`CORE_ORDER`: home, seller, create, pay, scan, sweep, registry, settings, about). **No stopped products, no non-EVM views, no experimental policy view, no embed host.** Built via `scripts/pages/build-pages.sh` and guarded by `apps/web/scripts/{localBuildProfile,stoppedProducts,scan-bundle}.mjs`.
- **Full dev profile (`App.tsx`):** adds `features/{btc,solana,tron,policy}` and dormant panels (`BackupPanel`, gated `MerchantProfilePanel`). Never enable stopped-product activation flags (`VITE_GHOSTID_OFFLINE_REVIEW`, `VITE_EMBED_IFRAME`, `VITE_GHOSTPAY_EXPERIMENTAL_POLICY`, `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN`) in lean/Pages builds.

## Where code lives (`apps/web/src/` — 755 files)

Avoid listing all of `src/lib/` (300+ files) or `src/components/` (120+ files) blindly. Use these domain groupings:
- **Shell & shared state:** `AppLean.tsx`, `AppShell.tsx`, `App.tsx`, `state.tsx`, `main.tsx`, `lib/{appLock,session,privacyMode,frameGuard,clipboardPrivacy,metadataRetention,privacyDowngrade}.ts`
- **Payment & checkout:** `views/Pay.tsx`, `lib/{pay,payExec,txGuard,attemptStatus,duplicateAttemptJournal,attemptJournalGuards,attemptJournalPortable,attemptJournalStorage,transactionOutcome,wallet,walletDisclosure,approvalGeneration}.ts`, `components/{WalletAttempts,WalletAttemptsBackup,TransactionStatusLine,FeeSummary,InvoicePaymentSummary,PrintableBill}.tsx`
- **Invoice creation & QR:** `views/CreateInvoice.tsx`, `lib/{invoiceCreate,invoiceDraft,fragment,qr,qrClassify,qrKinds,qrMultipart,qrPayload}.ts`, `components/{InvoiceSharing,PaymentRequestQr,PaymentRequestDownload,PaymentRequestFileInput,CameraImporter,QrFrame,QrView}.tsx`
- **Scanning & reconciliation:** `views/Scan.tsx`, `lib/{scanClient,scannerCore,scanner.worker,scanPrivacy,scanMatches,scanSpam,scanCursorSlot,privateScanStore,privateScanLifecycle,reconciliationLedger,reconciliationVault,reconciliationMatch,tags,tagArchive}.ts`, `components/{ReconciliationLedger,ReceiptPanel,TagArchive}.tsx`
- **Sweep & relayer client:** `views/Sweep.tsx`, `lib/{sweep,sweepAttemptJournal,sweepAttemptStore,sweepJournalSalvage,relayerClient,destinationReuse}.ts`, `components/DestinationReuseNotice.tsx`
- **Recovery & seller vault:** `views/SellerKeys.tsx`, `lib/{keyVault,keystore,idbStore,backupInventory,recoveryFile,stealthExport,paymentKeyExport,storageHealth}.ts`, `components/{SecretBackup,BackupInventory,BackupChecklist,StealthExportRecovery,StealthExportMaster,StealthExportPayment,StealthExportArchive}.tsx`
- **RPC, settings & manifests:** `views/Settings.tsx`, `lib/{services,manifest,bundledManifests,releaseKeys,settings,settingsExchange,boundedRequest,browserChecks}.ts`, `components/{NeedsRpcNotice,ManifestBanner,BrowserChecks,BrowserStorage,WalletDisclosure,PrivacyControls}.tsx`
- **UI safety & i18n:** `components/{Common,SensitiveContent,SessionPresentationBoundary,DowngradeConfirm,ErrorBoundary}.tsx`, `lib/{sanitize,displayText,errors,format}.ts`, `i18n/securityKeys.ts`, `locales/{en,es,ja,ar}.json` (excluded from default `rg` via `.rgignore`; use `rg --no-ignore <pat> apps/web/locales/`).
- **Dormant / non-beta features:** `features/{btc,solana,tron,policy,registry}` and `features/future/{ghostid,p14-shielded}` (strictly excluded from lean builds).

## Targeted checks (fast path before full workspace suite)

1. Rebuild imported `@ghostpay/*` libs only if you edited a package (`apps/web` imports workspace `dist/`).
2. Single-file unit/component test (no coverage overhead):
   ```bash
   npm exec -w apps/web -- vitest run src/components/NeedsRpcNotice.test.tsx --coverage=false
   ```
3. Locale/i18n edits (all 4 catalogs `en/es/ja/ar` + `src/i18n/securityKeys.ts` must stay in sync):
   ```bash
   node scripts/i18n/check.mjs
   npm exec -w apps/web -- vitest run src/i18n/securityKeys.test.ts src/i18n/claimsWording.test.ts --coverage=false
   ```
4. Pre-sign payment/tx-guard edits: `node scripts/check-tx-review-guard.mjs`.
5. Workspace gates before PR:
   ```bash
   npm run typecheck -w apps/web && npm run lint -w apps/web
   npm test -w apps/web          # full coverage + vitest.nocov.config.ts
   ```
6. Route/flow/Pages changes: `npm run build -w apps/web` (runs `scan-bundle.mjs`) and targeted Playwright spec (`npm exec -w apps/web -- playwright test e2e/<spec>.spec.ts`).
