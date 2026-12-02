# Shared-core privacy retention — lean Pages beta release gate

**Scope.** The owner clarification in [AGENTS.md](../../AGENTS.md) (2026-11-25) requires that product exclusions do not
remove independently useful core privacy protections, and that release "document and verify core privacy retention and
excluded-product dormancy separately". Dormancy is already gated by
[verify-release-exclusions.mjs](../../scripts/release/verify-release-exclusions.mjs) (stopped products **absent**).
This document and [verify-core-retention.mjs](../../scripts/release/verify-core-retention.mjs) cover the other half:
owner-retained shared-core mechanisms **present** in the lean site and still guarded by tests.

**What it proves.** For each mechanism: its owning source modules are rendered (non-zero `renderedLength`) into the
lean module report, in the required place (application chunk or scanner Worker), the chunks carrying them are emitted
into the site, and every listed guarding test file still exists and names one of the modules. The table is
source-verified and shares no path with any [stopped-product pattern](../../apps/web/scripts/stoppedProducts.mjs).

**What it does not prove.** Module presence is necessary, not sufficient. It does not prove behaviour (the listed tests
do that in CI), that a component is still mounted on a route (see "Lean route" column and gaps), or any privacy property
of the payment itself. Nothing here is a claim of anonymity or unlinkability: on-chain payer, amount, token, timing
and announcement stay public, and GhostPay reduces address reuse only ([privacy limits](../user/privacy-limits.md)).
Not audited, not deployed; testnets only.

## Evidence

| Item | Value |
|---|---|
| Source commit verified | `5caac1503957911a412ebdc083334efaf17f9696` (branch `claude/modest-tesla-wzgtf3`, base main `0934ea094cb1db90293b74d2d1e9d9324e09a883`) |
| Tree | `1c171b1cf5d33948a02cf1612a7b79ef13bc69e5` |
| Profile | lean (GitHub Pages), release mode (`GHOSTPAY_PAGES_DEV` unset, clean tree), no deployment manifests (DEMO: payments disabled) |
| Toolchain | Node v22.23.5, npm 10.9.9 |
| Lean module report | `ghostpay-lean-build.json`, sha256 `3421fc6b04b495f33c0c4cb6833e1172c15d4c45669c2ad7b8702110ece88bfd`; 383 rendered modules, 17 site files |

The commit that adds this document changes only `docs/`; the verified `apps/web`, `packages` and `scripts` trees are
unchanged from the commit above.

Commands and results (outputs quoted):

```bash
npm ci --ignore-scripts && npm run build:libs
```

```bash
bash scripts/pages/build-pages.sh "$OUT"
```

```text
== build apps/web (lean profile, relative base) at 5caac1503957911a412ebdc083334efaf17f9696
Release exclusions verified: 383 rendered modules and 17 site files contain no F01, F02, F04, F08, F09, F11, F12, F13, F14, P07, FUTURE module.
Pages site verified: 17 files; DEMO: payments disabled on every chain (no deployment manifest)
```

```bash
node scripts/release/verify-release-exclusions.mjs "$OUT/evidence/ghostpay-lean-build.json" "$OUT/site"
```

```text
Release exclusions verified: 383 rendered modules and 17 site files contain no F01, F02, F04, F08, F09, F11, F12, F13, F14, P07, FUTURE module.
```

```bash
node scripts/release/verify-core-retention.mjs "$OUT/evidence/ghostpay-lean-build.json" "$OUT/site"
```

```text
Core privacy retention verified: 22 mechanisms, 69 core modules rendered into the lean site and emitted, 73 guarding test files present.
```

```bash
GHOSTPAY_LEAN_EVIDENCE="$OUT" node --test scripts/tests/release-core-retention.test.mjs scripts/tests/release-exclusions.test.mjs
```

Result: 33 tests, 33 pass (14 core-retention including the real-artifact test, 19 exclusion). Without
`GHOSTPAY_LEAN_EVIDENCE` the real-artifact test is skipped (32 pass, 1 skipped); a skip is not a pass.

The 73 guarding test files themselves, run per workspace with `npx vitest run <files> --coverage=false` (apps/web
`*.nocov.test.ts` with `--config vitest.nocov.config.ts`) and `node --test` for the recovery script:

| Workspace | Files | Tests |
|---|---|---|
| apps/web | 54 + 1 nocov | 995 + 1 passed |
| packages/core-crypto | 3 | 13 passed |
| packages/chain-adapters | 2 | 21 passed |
| packages/secret-box | 1 | 32 passed |
| packages/invoice-schema | 6 | 236 passed |
| packages/ux-vault | 3 | 223 passed |
| packages/qr-exchange | 2 | 77 passed |
| scripts/recovery (node --test) | 1 | 23 passed |

### Red demonstrations

1. **Real rebuild with a core component unmounted** (temporary, development build, reverted): `DestinationReuseNotice`
   removed from `views/Pay.tsx` and `views/Sweep.tsx`. The existing gates stayed green
   (`Release exclusions verified: 382 rendered modules ...`, `Pages site verified`); the new gate failed:

   ```text
   Core privacy retention verification FAILED:
    - C03 Address-reuse warnings: core module not rendered into an application chunk of the lean site: apps/web/src/components/DestinationReuseNotice.tsx
   ```

2. **Real report with modules removed** (`clipboardPrivacy.ts` from the app chunk, `scannerCore.ts` from the Worker):

   ```text
   Core privacy retention verification FAILED:
    - C01 Stealth destinations and local discovery: core module not rendered into the scanner Worker of the lean site: apps/web/src/lib/scannerCore.ts
    - C07 Clipboard cleanup: core module not rendered into an application chunk of the lean site: apps/web/src/lib/clipboardPrivacy.ts
    - C13 Local filtering: core module not rendered into the scanner Worker of the lean site: apps/web/src/lib/scannerCore.ts
   ```

3. **Guarding test deleted** (`apps/web/src/lib/destinationReuse.test.ts`, restored afterwards): the CLI failed with
   `C03 Address-reuse warnings: guarding test missing: apps/web/src/lib/destinationReuse.test.ts`, and
   `node --test scripts/tests/release-core-retention.test.mjs` reported `# pass 11 # fail 2`.

The node test also removes every table module in turn from a synthetic report and asserts a failure naming that
mechanism and module.

## Retention table

Paths are relative to `apps/web/src/` unless they start with `packages/` or `scripts/`. Lean route: views of
`CORE_ORDER` whose source import graph reaches the module (source import tracing at the verified commit); "shell"
means it is loaded by `AppShell`/service bootstrap on every route. Package modules list the routes that import the
package. Placement W = scanner Worker chunk.

| ID | Mechanism (AGENTS.md) | Owning modules (lean artifact) | Guarding tests | Lean route | Status |
|---|---|---|---|---|---|
| C01 | Stealth destinations and local discovery | `packages/core-crypto/src/stealth.ts` (app + W), `packages/chain-adapters/src/adapter.ts` (payer derivation), `lib/scannerCore.ts` (W), `lib/scanner.worker.ts` (W), `lib/scanClient.ts` | core-crypto `vectors.test.ts`; chain-adapters `adapter.test.ts`; `lib/scannerCore.test.ts`; `lib/scanClient.test.ts` | pay (derive), scan (Worker scan), shell | RETAINED |
| C02 | Spending/viewing key separation | `packages/core-crypto/src/keys.ts`, `packages/secret-box/src/secretBox.ts`, `lib/session.ts` | core-crypto `viewing-key-boundary.test.ts`; secret-box `secretBox.test.ts`; `lib/session.test.ts` | shell, seller, scan | RETAINED (key relation caveat pinned by the boundary test: viewing key + one one-time key yields the spending key) |
| C03 | Address-reuse warnings | `lib/destinationReuse.ts`, `components/DestinationReuseNotice.tsx` | `lib/destinationReuse.test.ts`, `lib/destinationReuse.fuzz.test.ts` (browser: `e2e/flows.spec.ts` "destination reuse follows the actual preview") | pay, sweep | RETAINED; component has no unit render test (G3) |
| C04 | Encrypted invoices, storage and history | `packages/invoice-schema/src/passphrase.ts`, `lib/keyVault.ts`, `lib/tags.ts`, `lib/idbStore.ts`, `lib/reconciliationVault.ts`, `packages/ux-vault/src/reconciliation-portable.ts` | invoice-schema `passphrase.test.ts`; `lib/keyVault.test.ts`, `lib/tags.test.ts`, `lib/idbStore.test.ts`, `lib/reconciliationVault.test.ts` | create/pay (passphrase invoices), seller (key vault), scan (tags, ledger), shell (IndexedDB store) | RETAINED |
| C05 | Private links and QR | `lib/fragment.ts`, `packages/invoice-schema/src/envelope.ts`, `lib/qr.ts`, `components/PaymentRequestQr.tsx`, `components/InvoiceSharing.tsx` | `lib/fragment.test.ts`; invoice-schema `envelope.test.ts`; `lib/qr.test.ts`; `components/PaymentRequestQr.test.tsx` | shell (fragment read and clear), create (sharing), pay (QR) | RETAINED; `InvoiceSharing.tsx` has no test that names it (G4) |
| C06 | Masking | `lib/privacyMode.tsx`, `components/SensitiveContent.tsx`, `components/PrivacyControls.tsx` | `lib/privacyMode.test.tsx`, `components/SensitiveContent.test.tsx`, `AppShell.masking.test.tsx` | shell (controls on every route), pay, registry | RETAINED |
| C07 | Clipboard cleanup | `lib/clipboardPrivacy.ts`, `components/SecretBackup.tsx` | `lib/clipboardPrivacy.test.ts`, `components/SecretBackup.test.tsx` | shell (copied-backup notice, lock/hide cleanup) | RETAINED |
| C08 | Vault and session isolation | `lib/session.ts`, `lib/keyVault.ts`, `lib/appLock.ts`, `components/SessionPresentationBoundary.tsx`, `packages/secret-box/src/secretBox.ts` | `lib/session.idleLock.test.ts`, `lib/keyVault.test.ts`, `lib/appLock.test.ts`, `components/SessionPresentationBoundary.test.tsx`; secret-box `secretBox.test.ts` | shell, seller, create, sweep | RETAINED |
| C09 | Retention controls | `lib/metadataRetention.ts`, `components/MetadataRetentionControls.tsx`, `lib/useInvoicePreviewRetention.ts`, `lib/invoiceDraft.ts` | `lib/metadataRetention.test.ts`, `components/MetadataRetentionControls.test.tsx`, `lib/invoiceDraft.retention.test.ts`, `views/Settings.retention.test.tsx` | create, pay, settings | RETAINED |
| C10 | External wallet disclosure | `lib/walletDisclosure.ts`, `components/WalletDisclosure.tsx`, `lib/useWalletPrivacy.ts` | `lib/walletDisclosure.test.ts`, `lib/walletDisclosure.callsites.test.ts`, `components/WalletDisclosure.test.tsx`, `views/WalletPrivacy.lifecycle.test.tsx` | shell (provider), pay, registry | RETAINED |
| C11 | RPC provider disclosure (conversational P14) | `lib/scanPrivacy.ts` (`describeScanDisclosureMessages`: who learns what, incl. the connected wallet's own provider), `lib/settings.ts` (user-supplied RPCs, no default third-party RPC), `views/Settings.tsx` | `lib/scanPrivacy.test.ts`, `lib/scanPrivacy.i18n.test.ts`, `views/Settings.scanPrivacy.test.tsx` | settings, scan, sweep | RETAINED |
| C12 | Consent | `lib/sweep.ts` (fresh balance read and consent), `views/Sweep.tsx`, `components/CameraImporter.tsx` (explicit camera consent), `components/ReceiptPanel.tsx` (invoice/sign consent) | `views/Sweep.privacy.test.tsx`, `components/CameraImporter.i18n.test.tsx`, `components/ReceiptPanel.invoice.test.tsx` | sweep, seller/pay/settings (camera), scan (receipts) | RETAINED |
| C13 | Local filtering | `packages/core-crypto/src/stealth.ts` (`checkAnnouncement` view-tag prefilter, W), `lib/scannerCore.ts` (W, no network API), `lib/scanSpam.ts` | `lib/scannerCore.test.ts`, `lib/scannerCore.spam.nocov.test.ts`, `lib/scanSpam.test.ts` | scan | RETAINED |
| C14 | Tor compatibility and truthful network disclosures | `lib/scanPrivacy.ts` (`direct` / `tor-browser` / `local-proxy` transports; the copy says a page cannot verify Tor), `lib/matchCover.ts` (opt-in cover lookups, off by default), `packages/net-transport/src/fetchTransport.ts` | `lib/scanPrivacy.transport.test.ts`, `lib/scanPrivacy.integrity.test.ts`, `lib/matchCover.test.ts` | settings, scan, sweep | RETAINED (disclosure only; no in-browser Tor routing, by design) |
| C15 | Sweep linkability warnings | `lib/sweep.ts`, `views/Sweep.tsx` | `lib/sweep.test.ts`, `views/Sweep.test.tsx` | sweep | RETAINED |
| C16 | Selective-disclosure evidence | `packages/invoice-schema/src/receipts.ts`, `lib/receipts.ts`, `components/ReceiptPanel.tsx` (per-payment signed receipt: invoice digest, chain, tx, one-time address, asset, amount; no keys), `components/StealthExportPayment.tsx` (one payment's key, not the master) | invoice-schema `receipts.test.ts`; `lib/receipts.test.ts`, `components/ReceiptPanel.test.tsx`, `components/StealthExportPayment.test.tsx` | scan, pay (receipt check), seller | PARTIAL: per-payment evidence retained; field-level selective disclosure / auditor pack MISSING (G2) |
| C17 | Encrypted backups and independent recovery | `lib/keystore.ts`, `packages/ux-vault/src/keystore-portable.ts`, `lib/stealthExport.ts`, `packages/ux-vault/src/stealth-export-portable.ts`, `lib/paymentKeyExport.ts`, `components/StealthExportRecovery.tsx`, `components/StealthExportMaster.tsx`, `views/SellerKeys.tsx`; release tool `scripts/recovery/stealth-export-recover.mjs` (not in the site; source + test only) | `lib/keystore.test.ts`; ux-vault `keystore-portable.vectors.test.ts`, `stealth-export-portable.test.ts`; `lib/paymentKeyExport.recovery.test.ts`, `components/StealthExportRecovery.test.tsx`, `views/SellerKeys.recovery.test.tsx`; `scripts/recovery/stealth-export-recover.test.mjs` | seller (keystore, spec 18 exports, recovery), scan (payment exports, encrypted ledger export) | RETAINED for keys and ledger; encrypted tag-vault archive MISSING in lean (G1) |
| C18 | Qualified privacy settings, no silent downgrade | `lib/scanPrivacy.ts` (`planScan` blocks rather than downgrading; unreadable settings fail closed to `requireProxy`), `lib/privacyMode.tsx` (invalid stored value fails closed to masked), `views/Scan.tsx` | `lib/scanPrivacy.test.ts`, `lib/privacyMode.test.tsx`, `views/Scan.privacy.test.tsx` | scan, settings, shell | RETAINED |
| C19 | Minimal metadata | `lib/invoiceCreate.ts` (omit descriptive fields from the signed payload), `packages/core-crypto/src/metadata.ts` (fixed 57-byte announcement metadata) | `lib/invoiceCreate.minimal.test.ts`, `lib/invoiceCreate.test.ts`; core-crypto `metadata.test.ts` | create, pay | RETAINED |
| C20 | Pseudonymous seller keys, identity separation, cryptographic verification | `packages/invoice-schema/src/sign.ts`, `packages/ux-vault/src/seller-scope.ts` (records scoped per seller key pair) | invoice-schema `sign.test.ts`, `pinnedSigner.test.ts`; ux-vault `portable-parity.test.ts` | create, pay, scan | RETAINED; `seller-scope.ts` has no test that names the file (G5) |
| C21 | Network isolation and chain validation (approved EVM scope) | `packages/chain-adapters/src/config/chains.ts`, `lib/manifest.ts`, `lib/pagesOrigin.ts`, `lib/txGuard.ts` | chain-adapters `config.test.ts`; `lib/manifest.test.ts`, `lib/pagesOrigin.test.ts`, `lib/txGuard.test.ts` | shell, pay, sweep | RETAINED |
| C22 | Secure invoice exchange | `packages/qr-exchange/src/seller.ts`, `packages/qr-exchange/src/multipart.ts`, `packages/invoice-schema/src/requestFile.ts`, `components/PaymentRequestFileInput.tsx` | qr-exchange `seller.test.ts`, `multipart.test.ts`; invoice-schema `requestFile.test.ts`; `components/PaymentRequestFileInput.test.tsx` | pay, seller, create | RETAINED |

C20-C22 cover the further mechanisms the clarification retains from GhostID and multi-chain routing (ordinary
invoice signing and verification, chain validation) and secure invoice exchange from GhostPOS; they are not the
stopped products. `MerchantProfilePanel`, the GhostID offline reviewer and `merchantIdentity.ts` are not in the lean
artifact and are not listed.

Notes from the source review:

- The English constants `FIRST_USE_NOTICE` / `TOR_BROWSER_NOTICE` in `packages/net-transport` are tree-shaken from the
  lean site; the lean UI renders the same disclosure through the i18n keys `scanPrivacy.disclosure.*` in
  `lib/scanPrivacy.ts`. This is expected.
- `lib/idbStore.ts` and the encrypted tag vault are loaded through `lib/defaultServices.ts` at startup; tag labels are
  created on the scan route.

## Gaps and follow-ups (not fixed here)

Each is separate core work under the owner clarification, not work on an archived product branch.

| # | Gap | Evidence | Proposed follow-up |
|---|---|---|---|
| G1 | **MISSING in lean:** encrypted export of the tag vault (private labels). `components/BackupPanel.tsx` and `components/TagArchive.tsx` / `lib/tagArchive.ts` are mounted only by the full profile (`App.tsx`, `sellerArchive={<BackupPanel />}`); lean keeps the encrypted vault but offers no encrypted backup of it, and the reconciliation export does not carry labels. Documented as "Tag archive, full build" in `docs/user/product-guide.md`. | lean report: none of the three modules rendered | Owner decision: mount the tag-archive export in lean, or state in lean copy that labels exist only in this browser. Then add the modules to C17. |
| G2 | **PARTIAL:** selective disclosure is per-payment (signed receipt, single-payment key export). Field-level redaction and an auditor pack ([idea 07](../specs/ideas/07-selective-disclosure-receipts.md)) do not exist. | `ReceiptPayload` in `packages/invoice-schema/src/receipts.ts` has fixed fields | Owner scoping decision; no code assumed. |
| G3 | No unit render test for `components/DestinationReuseNotice.tsx`; it is covered only in the browser (`e2e/flows.spec.ts`). Red demonstration 1 shows unit tests and both earlier gates stay green when it is unmounted. | `grep DestinationReuseNotice` in `*.test.tsx`: none | Add a Pay/Sweep render test that asserts the notice. |
| G4 | No test names `components/InvoiceSharing.tsx` or `components/PrivacyControls.tsx` directly (PrivacyControls is exercised by `AppShell.masking.test.tsx`). | grep | Add focused component tests. |
| G5 | No test names `packages/ux-vault/src/seller-scope.ts`; `checkpointKeyId` is exercised indirectly. | grep | Add a direct unit test. |
| G6 | The gate is not yet wired into CI or the Pages build. | workflows untouched by this change | See below. |

## Proposed CI wiring (not applied: workflows are out of scope)

- `scripts/tests/release-core-retention.test.mjs` already runs under the existing `ci.yml` glob
  `node --test ... scripts/tests/*.test.mjs` and the `release.yml` glob `scripts/tests/release-*.test.mjs`.
- Add to `scripts/pages/build-pages.sh`, right after the release-exclusion line:
  `node scripts/release/verify-core-retention.mjs "$evidence/ghostpay-lean-build.json" "$site" || die "core retention check failed"`.
- Optionally in the Pages workflow, run the node test with `GHOSTPAY_LEAN_EVIDENCE` pointing at the build output so the
  real-artifact test is not skipped.

## Maintenance

When a core module is renamed or moved, update `CORE_MECHANISMS` in `scripts/release/verify-core-retention.mjs` and this
table in the same change. Never satisfy the gate by pointing an entry at an unrelated module, and never add a path
under a stopped product; `checkTable` refuses the latter.
