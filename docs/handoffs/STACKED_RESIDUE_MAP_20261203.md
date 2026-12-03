# Stacked-PR residue map — 2026-12-03

Worker: Claude cloud session (salvage), branch `salvage/stacked-residue-20261203` from main `09af80e3412f94eda138c331cc270cfe7b6de1aa`.
Scope: map the residue of nine stale stacked PRs, route owned areas, port only unowned core payment/privacy/recovery items.
No PR was merged or closed and the integration lock was not touched.

## Method

For each PR: `git fetch origin pull/N/head`, `git merge-base origin/main`, `git diff --name-status` against that base,
non-doc files only (`docs/`, `*.md` and images excluded). Each file was classified as **absent** (path not on main) or
**differs** (path on main with other content). Absent paths were then searched on main by symbol (`git grep -i`) to
catch renames. For the core items, test titles (`it(`/`test(`) in the PR copies were compared with every test title
on main, and the remaining titles were checked by keyword against main's renamed files.
Limitation: most "differs" files are stale copies, because main moved past these branches. Only the named core files
were reviewed hunk by hunk. The absent-file table below is complete; the "differs" residue is not exhaustive.

| PR | Head | Branch | `git cherry` + | Non-doc files changed | Absent on main | Differs |
|---|---|---|---|---|---|---|
| #386 | `51c019d0` | fix/ghostpay-signer-pin-continue-20261121-r11 | 428 | 599 | 135 | 382 |
| #294 | `172695ef` | fix/ghostpay-qr-conflict-expiry-20261119-c374725a11b7 | 275 | 492 | 89 | 329 |
| #260 | `f3bb7c66` | integration/ghostpay-recovery-reconciled-20261119 | 76 | 290 | 24 | 233 |
| #254 | `2b4b1e91` | chatgpt/btc-spentness-private-scan-20261118 | 10 | 36 | 3 | 27 |
| #270 | `73545f63` | codex/ghostpay-consolidation-followthrough-20261119 | 175 | 452 | 78 | 314 |
| #354 | `8ce7f1db` | repair/ghostpay-privacy-browser-lifecycle-20261121-539818 | 333 | 585 | 123 | 385 |
| #246 | `509a8004` | chatgpt/ghostpay-remaining-work-20261119 | 67 | 403 | 37 | 303 |
| #544 | `4b077d2b` | test/ghostpay-first-sign-after-sleep | 84 | 118 | 14 | 68 |
| #632 | `0036fe16` | automation/20261124T2237Z/qa/disclosure-firefox-reflow | 430 | 604 | 136 | 385 |

## Named core items

| PR | Item | On main? (evidence) | Action |
|---|---|---|---|
| #270 | `scannerCore.ts`: skip `checkAnnouncement` when `schemeId !== 1n` | No. Main calls `checkAnnouncement` for each unsupported-scheme log, and each call decompresses the spending point before it rejects the scheme. The saving is small in practice: the production fetch already filters on the scheme topic, and the windowed client rejects logs outside that filter. The skip guards the worker against any other log source. #307 (W-F) and #278 (W-I) carry the identical hunk; #839 covers it. | **Ported**, with 3 tests. 2 of them fail on main. |
| #246 | `pay.ts` permit `nonce` must be exactly one ABI word | No. On main, `BigInt(await call())` accepts `0x01` and a 31-byte word, and throws a raw `SyntaxError` on `0x`. | **Ported**, with `pay.permitNonce.test.ts`. 4 cases fail on main. |
| #544 | Seeded wake-schedule fuzz in `AppShell.idleClock.test.tsx` | No: the `fc.sample` block is absent. The e2e half of the same commit (the 60 000 ms boundary and unlock after the deadline in `idle-session.spec.ts`) is already on main. | **Ported**: 64 seeded runs, seed 544. Test-only, and it passes on main. |
| #544 | e2e idle-session cases | Yes. All 7 titles are in `e2e/idle-session.spec.ts` or `e2e/backup-ownership.spec.ts`. | None |
| #632 | Firefox reflow `checkVisibility()` filter | Yes: `apps/web/e2e/accessibility.spec.ts:25` | None |
| #632 | Pay.signer test tweak | `views/Pay.signer.test.tsx` is absent because it belongs to the signer-pin stack. | Routed to W-E |
| #260 | Spec 18 atomic restore / export retry (`session.ts`) | Main is ahead. It has `suspendSession`, `subscribeSessionExpiryCheck` and `session.atomicity.test.ts`, and the PR copy is older. Export retry is in `StealthExportArchive.tsx`, BOM rejection in `StealthExportRecovery/Verification.tsx`, and keyboard flows in `e2e/independent-keystore-recovery.spec.ts` and `individual-stealth-export.spec.ts`. | None. One possible gap was routed to W-D: the e2e case where the keys are wiped while the master backup KDF runs. |
| #254 | BTC per-output continuous coverage (`spentCheckedThrough`), out-of-window evidence revalidation, coinbase skip | Partly. Main has a different state-level design (`spendsFromHeight`, commit `d5739cc4`) that keeps spentness unknown unless coverage is continuous. Main does not revalidate evidence outside the reorg window. | Not ported: it changes the persisted checkpoint schema, and BTC is a PoC. Routed to W-J. |

## Absent-file routing (all 153 non-doc paths absent on main)

Owners: W-E privacy TM/CSP/frameGuard/signer pins; W-I network authorization/selection/boundedRequest; W-J relayer/BTC/clipboard;
W-F Tor/hosting/lean exclusions; W-D scanner/recovery store. Each owner received one list and decides.
The symbol search found only partial equivalents on main: `lib/destinationReuse.ts` (address reuse), `lib/clipboardPrivacy.ts`
and `components/PrivacyControls.tsx` (clipboard), and `WalletDisclosure.quickHide.test.tsx` (quick hide). No other absent symbol was found.

| PR(s) | File | On main? (evidence) | Area | Owner | Action |
|---|---|---|---|---|---|
| 386,632 | `.github/workflows/native-browser-qualification.yml` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 386,544,632 | `.github/workflows/tor-static.yml` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 246,270,294,354 | `apps/relayer/src/hardening.test.ts` | no (path absent; symbol grep none or partial) | relayer | W-J | route (relayer not shipped in Pages beta) |
| 246 | `apps/relayer/src/opFees.test.ts` | no (path absent; symbol grep none or partial) | relayer | W-J | route (relayer not shipped in Pages beta) |
| 246 | `apps/relayer/src/opFees.ts` | no (path absent; symbol grep none or partial) | relayer | W-J | route (relayer not shipped in Pages beta) |
| 246,260,270,294,354 | `apps/relayer/src/privacy.test.ts` | no (path absent; symbol grep none or partial) | relayer | W-J | route (relayer not shipped in Pages beta) |
| 254,270,294,354,386,632 | `apps/web/e2e/btc-spentness.spec.ts` | no (path absent; symbol grep none or partial) | BTC spentness | W-J | route (main has state-level spendsFromHeight design) |
| 354,386,632 | `apps/web/e2e/clipboard-privacy.spec.ts` | no (path absent; symbol grep none or partial) | clipboard privacy | W-J | route (main has lib/clipboardPrivacy.ts; compare) |
| 246,260,270,294,354,386,632 | `apps/web/e2e/devnet/invoiceTamper.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 386,632 | `apps/web/e2e/httpRedirectFixture.d.mts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 386,632 | `apps/web/e2e/httpRedirectFixture.mjs` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/e2e/invoice-signer.spec.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/e2e/network-authorization.spec.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/e2e/privacy-settings.spec.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/e2e/private-scan-checkpoints.spec.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 246,260,270,294,354,386,632 | `apps/web/e2e/stealth-export.spec.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 354,386,632 | `apps/web/e2e/wallet-disclosure.spec.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 632 | `apps/web/e2e/wallet-token-disclosure.spec.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/e2e/walletFixture.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 386,632 | `apps/web/playwright.native.config.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246,260,270,294,354,386,632 | `apps/web/scripts/apply-csp.d.mts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 246,260,270,294,354,386,632 | `apps/web/scripts/apply-csp.mjs` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 246,260,270,294,354,386,632 | `apps/web/src/AppShell.beforeUnload.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 246,260,270,294,354,386,632 | `apps/web/src/AppShell.frameGuard.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/AppShell.network.test.tsx` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 354,386,632 | `apps/web/src/AppShell.privacy.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/AppShell.quickHide.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/AddressReuseNotice.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/AddressReuseNotice.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/ClipboardPrivacyControls.tsx` | no (path absent; symbol grep none or partial) | clipboard privacy | W-J | route (main has lib/clipboardPrivacy.ts; compare) |
| 354,386,632 | `apps/web/src/components/ClipboardPrivacySync.tsx` | no (path absent; symbol grep none or partial) | clipboard privacy | W-J | route (main has lib/clipboardPrivacy.ts; compare) |
| 354,386,632 | `apps/web/src/components/Common.clipboardPrivacy.test.tsx` | no (path absent; symbol grep none or partial) | clipboard privacy | W-J | route (main has lib/clipboardPrivacy.ts; compare) |
| 294,354,386,632 | `apps/web/src/components/Disclosure.manifest.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/components/InvoiceSignerVerification.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/components/InvoiceSignerVerification.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/MerchantTemplateIssuer.metadata.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/MerchantTemplateIssuer.retention.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/PrivacyQuickHide.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/PrivacyQuickHide.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/PrivateHistory.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 386,544,632 | `apps/web/src/components/ReceiptPanel.archive.rejection.test.tsx` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 354,386,632 | `apps/web/src/components/ReconciliationLedger.privacy.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/components/SecretBackup.clipboardPrivacy.test.tsx` | no (path absent; symbol grep none or partial) | clipboard privacy | W-J | route (main has lib/clipboardPrivacy.ts; compare) |
| 386,632 | `apps/web/src/features/btc/BtcView.endpointConsent.test.tsx` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 254,270,294,354,386,632 | `apps/web/src/features/btc/BtcView.spentness.test.tsx` | no (path absent; symbol grep none or partial) | BTC spentness | W-J | route (main has state-level spendsFromHeight design) |
| 270,294,354,386,632 | `apps/web/src/features/btc/esplora.isolation.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246,260,270,294,354,386,632 | `apps/web/src/features/btc/scan.localSpends.test.ts` | no (path absent; symbol grep none or partial) | BTC spentness | W-J | route (main has state-level spendsFromHeight design) |
| 254,270,294,354,386,632 | `apps/web/src/features/btc/scan.spentness-completion.test.ts` | no (path absent; symbol grep none or partial) | BTC spentness | W-J | route (main has state-level spendsFromHeight design) |
| 270,294,354,386,632 | `apps/web/src/features/policy/PolicyView.network.test.tsx` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246,270,294,354,386,632 | `apps/web/src/features/policy/pay.selfcheck.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/features/registry/RegistryView.network.test.tsx` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/features/tron/TronView.privacy.test.tsx` | no (path absent; symbol grep none or partial) | Tron PoC | W-J | route |
| 354,386,632 | `apps/web/src/lib/addressReuse.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/addressReuse.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/lib/boundedRequest.browser.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/boundedRequest.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/boundedRequest.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/defaultServices.authorization.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246,260,270,294,354,386,632 | `apps/web/src/lib/defaultServices.networkGuard.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/defaultServices.privacySelection.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 354,386,632 | `apps/web/src/lib/executionSettings.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/executionSettings.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 246,260,270,294,354,386,632 | `apps/web/src/lib/frameGuard.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 246,260,270,294,354,386,632 | `apps/web/src/lib/frameGuard.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/invoiceCreate.metadata.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/invoiceMetadata.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/invoiceMetadata.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/lib/invoiceSignerPins.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/lib/invoiceSignerPins.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/lib/invoiceVerification.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/lib/invoiceVerification.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/merchantTemplate.metadata.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/lib/networkAuthorization.adapters.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/networkAuthorization.profileConsistency.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/networkAuthorization.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/networkAuthorization.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/networkOperation.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/networkOperation.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/networkSelection.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246 | `apps/web/src/lib/pay.permitNonce.test.ts` | no (path absent; symbol grep none or partial) | core payment | unowned | PORTED on salvage branch |
| 246 | `apps/web/src/lib/pay.quoteAge.test.ts` | no (path absent; symbol grep none or partial) | fiat reference-rate quote | held #592 | skip: reference-rate checkout held (#592); not F13 but not beta |
| 294,354,386,632 | `apps/web/src/lib/paymentExportRpc.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 294,354,386,632 | `apps/web/src/lib/paymentExportRpc.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/privateScanLifecycle.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `apps/web/src/lib/privateScanLifecycle.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `apps/web/src/lib/privateScanPerformance.nocov.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `apps/web/src/lib/privateScanStore.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `apps/web/src/lib/privateScanStore.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 386,632 | `apps/web/src/lib/scanClient.bulkEvidence.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `apps/web/src/lib/scanPrivacy.authorization.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246,260,270,294,354,386,632 | `apps/web/src/lib/scanPrivacy.bulkEvidence.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `apps/web/src/lib/scanPrivacy.scheduler.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-E | in #836 (W-E), together with the windowed-client cancellation fix and the 4096-window bound |
| 270,294,354,386,632 | `apps/web/src/lib/settings.loopback.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 354,386,632 | `apps/web/src/lib/settings.uiPrivacy.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/lib/settingsPrivacy.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | in #836 (W-E) |
| 246,260,270,294,354,386,632 | `apps/web/src/lib/sweep.destinations.privacy.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 294,354,386,632 | `apps/web/src/lib/sweep.nativeReview.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `apps/web/src/lib/transportCancellation.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 270,294,354,386,632 | `apps/web/src/lib/transportNative.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 354,386,632 | `apps/web/src/lib/useAddressReuse.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/useAddressReuse.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/lib/wallet.lifecycle.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 246,260,270,294,354,386,632 | `apps/web/src/test/pagesInvoiceTamper.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/views/CreateInvoice.metadata.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/views/CreateInvoice.privacy.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/views/Home.authorization.test.tsx` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 354,386,632 | `apps/web/src/views/Pay.addressReuse.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 354,386,632 | `apps/web/src/views/Pay.masking.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 294,354,386,632 | `apps/web/src/views/Pay.network.test.tsx` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 354,386,632 | `apps/web/src/views/Pay.preflightCompletion.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/views/Pay.signer.test.tsx` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `apps/web/src/views/Scan.privateCheckpoint.test.tsx` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 294,354,386,632 | `apps/web/src/views/Scan.stealthExport.authorization.test.tsx` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 386,544,632 | `apps/web/src/views/SellerKeys.ownership.test.tsx` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 354,386,632 | `apps/web/src/views/Settings.clipboardPrivacy.test.tsx` | no (path absent; symbol grep none or partial) | clipboard privacy | W-J | route (main has lib/clipboardPrivacy.ts; compare) |
| 386,632 | `apps/web/src/views/Settings.savedReconciliation.test.tsx` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 294,354,386,632 | `apps/web/src/views/Sweep.nativeReview.test.tsx` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 270,294,354,386,632 | `deploy/nginx/render-security-headers.mjs` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 386,544,632 | `deploy/tor-static/.dockerignore` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 386,544,632 | `deploy/tor-static/Dockerfile` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 386,544,632 | `deploy/tor-static/host.example.json` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 386,544,632 | `deploy/tor-static/prepare.mjs` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 386,544,632 | `deploy/tor-static/runtime-check.sh` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 386,544,632 | `deploy/tor-static/tor-start.sh` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 246,260,270,294,354,386,632 | `packages/chain-adapters/src/payments.bulkCancellation.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 246 | `packages/chain-adapters/src/quote.heartbeat.test.ts` | no (path absent; symbol grep none or partial) | fiat reference-rate quote | held #592 | skip: reference-rate checkout held (#592); not F13 but not beta |
| 246 | `packages/chain-tron/src/compatibility.regression.test.ts` | no (path absent; symbol grep none or partial) | Tron PoC | W-J | route |
| 246,270,294,354 | `packages/cli/src/observation-input.test.ts` | no (path absent; symbol grep none or partial) | CLI | unowned | skip: CLI not in Pages beta |
| 294,354 | `packages/contracts/scripts/capture-mythril-evidence.py` | no (path absent; symbol grep none or partial) | contract analysis tooling | owner (#819) | OWNER DECISION, same as #819 (this file is not in #819) |
| 270,294,354,386,632 | `packages/invoice-schema/src/verificationStatus.test.ts` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 246,260,270,294,354,386,632 | `packages/net-transport/src/selection.test.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246,260,270,294,354,386,632 | `packages/net-transport/src/selection.ts` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246 | `packages/pool-sdk/src/seed-backup-interop.test.ts` | no (path absent; symbol grep none or partial) | pool (experimental) | W-B | route to W-B (pool stack): seed-backup recovery tests |
| 246 | `packages/pool-sdk/src/seed-backup-security.test.ts` | no (path absent; symbol grep none or partial) | pool (experimental) | W-B | route to W-B (pool stack): seed-backup recovery tests |
| 246,270,294,354 | `packages/relayer-guard/src/limiter.abuse.test.ts` | no (path absent; symbol grep none or partial) | relayer | W-J | route (relayer not shipped in Pages beta) |
| 246,260,270,294,354,386,632 | `packages/scan-source/src/padded.test.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 246,260,270,294,354,386,632 | `packages/scan-source/src/padded.ts` | no (path absent; symbol grep none or partial) | scanner/recovery store | W-D | route |
| 294,354,386,544,632 | `scripts/automation/integration-lock.mjs` | no (path absent; symbol grep none or partial) | automation lock | lead | skip: lead-only lock tooling; do not touch |
| 246,260,270,294,354 | `scripts/contract-analysis/mythril-disposition-check.mjs` | no (path absent; symbol grep none or partial) | contract analysis tooling | owner (#819) | OWNER DECISION via #819 (Mythril): do not port or skip until the owner decides |
| 386,544,632 | `scripts/pages/build-pages-artifact-gate.test.mjs` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 246,260,270,294,354,386,632 | `scripts/pages/lean-exclusions.d.mts` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 246,260,270,294,354,386,632 | `scripts/pages/lean-exclusions.mjs` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 246,260,270,294,354,386,632 | `scripts/pages/pages-hosting.test.mjs` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 294,354,386,544,632 | `scripts/tests/integration-lock.test.mjs` | no (path absent; symbol grep none or partial) | automation lock | lead | skip: lead-only lock tooling; do not touch |
| 294,354 | `scripts/tests/mythril-completeness.test.mjs` | no (path absent; symbol grep none or partial) | contract analysis tooling | owner (#819) | OWNER DECISION, same as #819 (this file is not in #819) |
| 246,260,270,294,354 | `scripts/tests/mythril-disposition-check.test.mjs` | no (path absent; symbol grep none or partial) | contract analysis tooling | owner (#819) | OWNER DECISION via #819 (Mythril): do not port or skip until the owner decides |
| 386,632 | `scripts/tests/native-crypto-probe.test.mjs` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 386,632 | `scripts/tests/native-http-redirect-fixture.test.mjs` | no (path absent; symbol grep none or partial) | network authorization/selection | W-I | route |
| 246,270,294,354 | `scripts/tests/policy-predeploy.test.mjs` | no (path absent; symbol grep none or partial) | contract analysis tooling | unowned | skip: contract tooling, not Pages beta |
| 270,294,354,386,632 | `scripts/tests/privacy-csp-bundle.test.mjs` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 270,294,354,386,632 | `scripts/tests/privacy-csp.test.mjs` | no (path absent; symbol grep none or partial) | privacy TM/CSP/signer pins | W-E | route |
| 386,544,632 | `scripts/tor/browser-acceptance.mjs` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |
| 386,544,632 | `scripts/tor/hosting-config.test.mjs` | no (path absent; symbol grep none or partial) | Tor/hosting/lean exclusions | W-F | route |

## PRs with no unique residue after this branch merges

- **#544**: every absent file is also in #386. The e2e and Firefox residue is already on main, and this branch ports the seeded fuzz.
  The remaining title-level differences have equivalents on main: L2-F3 is in `lib/payExec.ts`, the conversion-hook tests are in `qrKinds.test.ts`,
  `SellerKeys.operation.test.tsx` has 7 cases on main against 5 in the PR, and the TagArchive idle-lock tests are in `TagArchive{,.retry}.test.tsx`.
  The `tools/portable-hosting-kit` onion test titles were routed to W-F. Once W-F confirms, the lead can close #544.
- **#632**: #632 and #386 come from the same stack. #632 has 10 commits that are not in #386, and #386 has 8 that are not in #632. Its only extra absent file is `e2e/wallet-token-disclosure.spec.ts` (routed to W-E),
  and its Firefox fix is on main. The lead can close it once W-E takes that spec.
- **#254**: every absent file is also in #386 or in the W-J routing. Its source change is a divergent design, routed to W-J.
  Keep the PR open as the donor until W-J decides.

## Recorded, not ported

- Relayer: `opFees.ts`, `hardening.test.ts`, `privacy.test.ts`, `relayer-guard` limiter test. The relayer does not ship in the Pages beta. Routed to W-J.
- `pay.quoteAge.test.ts` and `chain-adapters quote.heartbeat.test.ts`: reference-rate freshness. That checkout is held in #592. It is not F13, but it is not beta scope.
- Mythril scripts: OWNER DECISION via [#819](https://github.com/djshellshoxxx/GhostPay/pull/819). Do not port or skip them until the owner decides.
- `policy-predeploy` script (contract tooling) and the `packages/cli` observation test (CLI): recorded only.
- `pool-sdk` seed-backup recovery tests: routed to W-B (pool stack).
- `scripts/automation/integration-lock.mjs` and its test: lead-only lock tooling, not touched.
- No item touches a stopped product (F01 F02 F04 F08 F09 F11 F12 F13 F14 P07).

## Owner replies

- **W-D**, 2026-12-03. #818 (local head `cef92237`) already contains the private scan store set: `privateScanStore`, `privateScanLifecycle`,
  `privateScanPerformance`, `Scan.privateCheckpoint` and `e2e/private-scan-checkpoints`. Those are not ported here.
  W-D declined `scanPrivacy.bulkEvidence.test`, `scanClient.bulkEvidence.test`,
  `packages/scan-source/src/padded.ts` (+test), `payments.bulkCancellation.test` and `e2e/stealth-export.spec.ts`.
  These are **unowned and not ported**. `scanPrivacy.scheduler.test` is in #836 (W-E). `padded.ts` adds scan-range padding, a new privacy capability wired through
  `scanPrivacy.ts`, settings and i18n. Porting it is scoped core work, not residue salvage, and the lead must assign it.
  W-D also notes that #818 changes `scanClient.ts` replay (`ScanParams.replayExpected`), so scanClient tests should be
  rebased onto #818 after it lands. #818 does not touch `scannerCore.ts`, so the #270 port here has no textual collision.
- **W-E**, 2026-12-03. Draft PR #836 already carries `frameGuard.ts` (+test) and `AppShell.frameGuard.test` (from #209 `595da5e5`), plus strict
  origin validation in `csp.mjs` (from #249). W-E declined these:
  - `apply-csp.mjs`: its scan-bundle exemption relaxes the scan, so it must not be ported as is.
  - Signer pins (#243 family): needs a design.
  - `addressReuse`: main has `destinationReuse`.
  - The remaining TM/UI privacy items.

  All are **unowned and not ported**. The lead must route them.
  #836 also carries `scanPrivacy.scheduler.test` and `settingsPrivacy.test`. It does not port `scan-source/padded.ts`, because
  main's web scanner does not use `packages/scan-source`.

## Lead follow-up: unowned test residue

The lead assigned the unowned test residue to this branch, but only where a test exercises behaviour main already has.

| Item | Source | Result |
|---|---|---|
| `scanPrivacy.scheduler.test.ts` | #386 `221cfa0d` | Not ported here: it duplicates #836 (W-E). That PR already carries the test, the windowed scan client's cancellation `signal` and the `MAX_SCAN_WINDOW_REQUESTS` bound. I first ported a signal-only fix (8 cases failed on main and passed after), then dropped it before pushing to avoid conflicting with #836. |
| `scanPrivacy.bulkEvidence.test.ts` | #386 | Not ported. It imports `MAX_BULK_EVIDENCE`, `clampBulkEvidence` and `clampPadBlocks`, none of which main has; they belong to the TM15/bulk-evidence feature. Backlog. |
| `scanClient.bulkEvidence.test.ts` | #386 `055d33e0` | Not ported. It needs the bulk-evidence settings, which main does not have (2 cases fail on missing behaviour, not on a bug). Backlog, together with `padded.ts`. |
| `payments.bulkCancellation.test.ts` | #386 `3295a9dd` | Not ported. `fetchRouterEvidence` is not exported on main. Backlog. |
| `e2e/stealth-export.spec.ts` | #386 `d81264b4` | Not ported. It needs 10 fixture helpers that main's refactored `stealthExportFixtures.ts` lacks (`holdNext`, `installCryptoProbe`, `downloadKeystore` and others). Main covers the cases in `individual-stealth-export`, `independent-keystore-recovery` and `stealth-archive-recovery`. One case remains uncovered: wiping the keys while the master backup KDF runs. That needs a new hold/probe fixture. Backlog. |
| `e2e/wallet-token-disclosure.spec.ts` | #632 `697cb731` | Not ported. It needs `e2e/walletFixture.ts` (`injectWallet`), which W-E declined, and `helpers.approveWalletDisclosure`; main has `walletDisclosure.approveWalletDisclosures`. Unowned. |
| `packages/scan-source/src/padded.ts` (TM15 `padBlocks`) | #386 | A new privacy capability. Not now; backlog for an owner. |
| #254 BTC per-output coverage | #254 | A schema redesign. Recorded for an owner or a design decision. |

Finding: on main, `createWindowedScanClient` allocates its window list without a bound. In a local run, a `MAX_SAFE_INTEGER` range ran out of memory. Cancellation is also missing on main. #836 (W-E) fixes both.
