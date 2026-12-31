# Stopped-product dormancy inventory (lean GitHub Pages beta)

Owner scope: [AGENTS.md](../../AGENTS.md) stop-work directive and shared-core clarification, and
[STOP_WORK_20261125](../ai/STOP_WORK_20261125.md). Base: main `0934ea094cb1db90293b74d2d1e9d9324e09a883`, reviewed
2026-12-02. **AI-assisted source review plus real lean builds. Not an audit.** Run evidence:
[handoff](https://github.com/djshellshoxxx/GhostPay/blob/c6500b61646f5115230a8d1de3b2b76ee001b14b/docs/handoffs/CORE_PRIVACY_RETENTION_20261202.md). Shared-core retention is recorded separately in
[CORE_PRIVACY_RETENTION.md](CORE_PRIVACY_RETENTION.md).

Classes: **shared-core-retained** (a mechanism AGENTS.md keeps), **dormant-and-gated** (named gate), **user-reachable
defect** (reachable in the lean app, or shipped lean text advertising a stopped product).

## Result

- No stopped-product route, navigation entry or control is reachable in the lean app (`AppLean.tsx`), with or without
  activation flags. Proven by `apps/web/src/stoppedProductRoutes.test.tsx` (5 tests) and the lean module guard.
- **Finding DORM-1 (Low, fixed here by containment).** The lean Pages build shipped the GhostID (F08) offline-reviewer
  copy: 14 `ghostId.review.*` messages in each of the four locale chunks (`apps/web/locales/{en,ar,es,ja}.json:2385-2398`,
  en bundled statically through `apps/web/src/i18n/sourceCatalog.ts:1`). Nothing rendered it (its only renderer,
  `apps/web/src/features/future/ghostid/OfflineProfileReview.tsx`, is gated and excluded from lean), so it was not
  user-reachable, but it was stopped-product text in a shipped artifact. The existing module-provenance verifier could
  not see it. Fix: the lean build strips message keys under `LEAN_STRIPPED_MESSAGE_PREFIXES`
  (`apps/web/scripts/stoppedProducts.mjs`) from the shipped catalogs; source catalogs and the full profile are unchanged.
  Regression: the emitted-content scan fails the unfixed build (`assets/{index,ar,es,ja}-*.js: F08 GhostID name
  "ghostId" emitted into the site`) and passes the fixed build.
- **Finding DORM-2 (Low, fixed here by containment).** A truthy stopped-product activation flag in an `apps/web/.env*`
  file was silently accepted by the lean Pages build. `build-pages.sh` clears the process environment (`env -i`) but
  Vite still loads env files. Shown on main's build scripts: `VITE_GHOSTID_OFFLINE_REVIEW=1` in
  `apps/web/.env.production.local` built and verified with exit 0. Today the flag has no lean effect, because lean never
  imports `MerchantProfilePanel`, so this is defence in depth. Fix: the lean entry plugin refuses any truthy flag in
  `STOPPED_ACTIVATION_FLAGS` from Vite's resolved env or the process env. With the fix the same build fails:
  `lean build refuses stopped-product activation flag(s): VITE_GHOSTID_OFFLINE_REVIEW (F08 GhostID)`.
  One exception exists. The CI exclusion scenario `ghostid-native (lean-with-flag)` proves that a flagged lean build
  still omits the picker, so it sets the test-only override `GHOSTPAY_LEAN_EXCLUSION_TEST_ALLOW_FLAGS=1`. The override:
  - is read from the process environment only, never from env files;
  - logs "Not a release artifact";
  - is stripped by `build-pages.sh` (`env -i`), and a test pins that the script never names it.
- No other user-reachable defect was found. The informational items I1-I5 below are recorded, not changed.

## Activation flags (lean build refuses each when truthy)

| Flag | Source | Activates | Default | Lean effect before this change |
|---|---|---|---|---|
| `VITE_GHOSTID_OFFLINE_REVIEW` | `apps/web/src/components/MerchantProfilePanel.tsx:136` | F08 GhostID offline profile reviewer | unset (off) | none: panel is full-profile only |
| `VITE_EMBED_IFRAME` | `apps/web/src/components/MerchantProfilePanel.tsx:49` | iframe embed host (lean-excluded capability; not one of the ten by name) | unset (off) | none: panel is full-profile only |
| `VITE_GHOSTPAY_EXPERIMENTAL_POLICY` | `apps/web/src/features/policy/flag.ts:5` | experimental policy accounts (lean-excluded, not one of the ten) | unset (off) | none: policy view is full-profile only and lean guard rejects `features/policy` |
| `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN` | `apps/web/src/App.tsx` (`railgunView`) | experimental RAILGUN view (lean-excluded, not one of the ten; added 2026-12-30) | unset (off) | none: full profile only; the lean build refuses the flag and rejects `features/railgun`, `settlement-*` and the RAILGUN SDK |
| `VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256` | `apps/web/src/features/railgun/flow/deps.ts` (`createRailgunDeps`) | nothing alone: it pins the SHA-256 of the RAILGUN runtime that the experimental view may load (added 2026-12-30) | unset (no runtime) | none: full profile only; the lean build refuses the variable |

`VITE_GHOSTPAY_PAGES_ORIGIN` (hosting origin) and `GHOSTPAY_LOCAL_BUILD_PROFILE` (profile selector) activate no product.
Truthy means any value other than unset, empty, `0` or `false`. The full profile keeps honouring the flags for development.

## Emitted-site content scan

`scripts/release/emitted-content-scan.mjs`, run by `verify-release-exclusions.mjs` on the final Pages site, scans every
emitted HTML, JS, JSON, CSS, SVG and text file for stopped-product names, hash/view routes and any surviving `VITE_*`
switch. Reviewed allowlist (each entry anchored to its exact text and file, with a reason):

| Rule | File | Text | Reason |
|---|---|---|---|
| F04 name | `help.html` | "Aggregate merchant dashboard … Unsupported beta and v1.0" | disclosure: product not available |
| F09 name | `help.html` | "Point-of-sale terminal and NFC … Unsupported beta and v1.0" | disclosure: product not available |
| P07 name | `assets/*.js` | "Downloads, backups and device sync may keep a copy." | retention warning about OS/cloud sync, not P07 |
| F08 name | `assets/index-*.js` | the whole `ghostIdOfflineReview:[...]` array of quoted `ghostId.review.*` key names in the security-key list | identifiers, not copy; no message text ships |

The F08 entry covers only that array literal (every element a quoted `ghostId.review.<Word>`, nothing else). The same
key at a `t(...)` call site, as a `"key":"copy"` pair or in any other array is outside it and fails. The array is admitted
only when it occurs exactly once in the file: a second `ghostIdOfflineReview:[...]` literal in the same asset (appended,
planted or duplicated) admits neither copy, and the scan reports every hit in the file plus a line naming the number of
region matches. The built Pages site has exactly one such literal in `assets/index-*.js`. The limit is per file: a second
`assets/index-*.js` file carrying its own single literal would still pass; the lean module report and the release
evidence checksums are what show an unexpected extra asset.

Names match in camelCase and minified identifiers (`useGhostId`, `merchantDashboardView`), not only in prose, and in
their plural or possessive form (`GhostIDs`, `Storefronts`, `off-ramps`, `tip jars`, `merchant dashboards`); `GhostIdentity`
also matches. Before matching, each file is normalised in memory: HTML numeric references (`Ghost&#73;D`) and `&nbsp;`,
`&shy;`, `&zwnj;`, `&zwj;` are decoded, zero-width characters and soft hyphens are removed, and the text is NFKC-folded.
An empty site or one without `index.html` fails. The scan is a pattern match, not a proof. It does not see a name written
with `\u` or `\x` escapes, split across concatenated strings or HTML tags, written with homoglyphs of another script, or
stored in UTF-16. A file outside the named text types (an image, a font) is read only when its bytes are valid UTF-8
text, so a text payload under a binary name is scanned and a real binary is not. Module provenance remains the primary proof.

The F08 identifier entry is the one allowlisted item that is not disclosure copy. Removing the identifiers would
change the shared translation-safety table in `apps/web/src/i18n/securityKeys.ts`, which is out of scope here.

## Informational items (not defects; owner judgement where noted)

| Id | Item | Reach | Disposition |
|---|---|---|---|
| I1 | The full profile (default for `npm run dev` and source builds) renders `MerchantProfilePanel` (merchant profile load, signer pin, template invoice) without a flag, and offers reference-rate (`fiat_quote`) pricing when a verified feed is configured (`apps/web/src/App.tsx:26`, `views/CreateInvoice.tsx:292-306`). | Full profile only; not the Pages beta | STOP_WORK treats the panel as core and only the offline reviewer as F08; reference-rate pricing is explicitly not F13. Owner decision if the panel should be gated. |
| I2 | `merchantProfile.*` (51 keys) and reference-rate strings ship in lean catalogs, unrendered. | Not reachable | Not a stopped product's copy under STOP_WORK; left as is. |
| I3 | `fiat_quote` execution code (`apps/web/src/lib/pay.ts:187-201`) is bundled in lean and blocked by `supportsInvoice` (`apps/web/src/views/Pay.tsx:155`). | Rejected before use | Retained-core compatibility (persisted reference-currency); documented in STOP_WORK. |
| I4 | `apps/web/public/_headers:26-37` still names the embed SDK files. | Removed from the Pages site by `build-pages.sh` (`rm -f _headers`) | No action. |
| I5 | Settings "Move settings to your other devices" (`apps/web/src/views/Settings.tsx:253`, `lib/settingsExchange.ts`) is manual plaintext QR or text exchange, reviewed before apply. | Lean | Shared-core manual export/import, **not** P07 sync. |

## Source inventory (helper-agent draft, lead-reviewed; source inspection only)

Method: case-insensitive grep over 219 non-test files of apps/web/src, apps/web/locales/*.json, apps/web/*.html, apps/web/public, packages/ux-*/src, docs/user. Lean entry: main.tsx imports './App'; vite plugin ghostpay-local-lean-entry swaps it for AppLean.tsx -> `<AppShell profile="lean" order={CORE_ORDER}>` (CORE_ORDER = home, seller, create, pay, scan, sweep, registry, settings, about). Full App.tsx adds btc/solana/tron/policy views, BackupPanel and MerchantProfilePanel (mainPrelude). apps/web imports from ux-* only `@ghostpay/ux-vault/portable` (no ux-fiat, ux-links, merchant-hooks, ux-flow...). Importers verified by grep.

Lean build guard: localBuildProfile.mjs collectLeanChunks throws if stoppedProductForModule matches any rendered module id (module ids only; before this change locale JSON and public text were not content-scanned, now covered by scripts/release/emitted-content-scan.mjs). scripts/release/verify-release-exclusions.mjs re-checks report module ids, publicCopied and emitted file names only.

### False-positive classes (not listed below)
- store = IndexedDB/localStorage/object store/CheckpointStore/vault store (duplicateAttemptJournal, keyVault, tags, idbStore, scanClient, privacyMode, reconciliationVault, wallet...), `cache: 'no-store'`. ~370 hits, 0 real.
- catalog = i18n message catalog (i18n/catalog.ts, sourceCatalog.ts, "catalog key/-backed" comments). 0 storefront/ghoststore/catalog-product hits anywhere in src.
- tip = Bitcoin/chain tip (btc/scan.ts, headers, esplora, oracleSource, BtcView, scanClient), EIP-1559 priority tip (lib/opStackFee.ts:45-49), Tron TIP-474 spec (tron/network.ts:13-14). 0 GhostTips/tip-link hits.
- pos = Merkle position (btc/esplora.ts:287,370-377), log position (lib/scanPrivacy.ts:517-518). 0 GhostPOS/pos-terminal hits.
- bridge = BTC scan-worker/oracle main-thread bridge (btc/scanWorkerClient/Source/Protocol, scan.ts:58, oracleBridge.ts). 0 GhostBridge/offramp hits.
- route/router = GhostPay router contract, sweep route, relayer route (sweep.routeChanged), React views. 0 routing-product hits.
- device sync = only prose "Downloads, backups and device sync may keep..." (locales requestFile.downloadHint, SecretBackup.tsx:19 comment): disclosure that OS/cloud sync copies files. Not a sync feature.
- teams, dashboard, analytics: 0 hits in src (only "No analytics" disclaimers: locales app.shell.footer, about.intro; privacy.html/help.html "no analytics"). multi-chain / cross-chain: 0 hits in src or locales (only compare-and-swap "cross-document" comments).
- "swap" = compare-and-swap. "sync" = synchronous.

### F01 GhostTips
No real hits in apps/web (src, locales, public, html). packages/ux-links/src/tip.ts (+handle.ts, uri.ts mentions) exists; not imported by apps/web (package.json has no ux-links). Class: dormant-and-gated (not imported anywhere in apps/web; also stopped-table pattern `ux-links/(src|dist)/tip.*`).
| file:line | snippet | class | gate/reason |
|---|---|---|---|
| packages/ux-links/src/tip.ts | tip link helper | dormant-and-gated | not in apps/web deps; grep for ux-links in apps/web/src: 0 |
| packages/ux-links/src/handle.ts, uri.ts (1 hit each) | tip mention | dormant-and-gated | same |

### F02 GhostStore
0 real hits (no storefront/ghoststore/catalog product text or code in apps/web). Nothing to list. docs/user: none.

### F04 Merchant dashboard / analytics
0 real hits in apps/web src/locales/public. Scan ledger is core.
| file:line | snippet | class | gate/reason |
|---|---|---|---|
| components/ReconciliationLedger.tsx, InvoicePaymentSummary.tsx (imports ux-vault/portable createInvoicePaymentSummarizer) | per-invoice payment summary | shared-core-retained | "individual invoice status, reconciliation, encrypted local payment history" (STOP_WORK table); help.html:313 says "not an accounts dashboard" |
| help.html:317 | "Aggregate merchant dashboard ... Unsupported beta and v1.0" | shared-core-retained (truthful exclusion text) | wording consistent with directive |
| packages/ux-core/src/palette.ts:213 | keywords: ['start','dashboard'] | dormant-and-gated | ux-core not imported by apps/web; it is a palette keyword for a "home" entry, not the product |

### F08 GhostID
| file:line | snippet | class | gate/reason |
|---|---|---|---|
| apps/web/src/features/future/ghostid/OfflineProfileReview.tsx:1-110 (12 `ghostId.review.*` uses, :80,81,86-103) | Offline merchant profile reviewer | dormant-and-gated | sole importer components/MerchantProfilePanel.tsx:7; render gated MerchantProfilePanel.tsx:136 `import.meta.env.VITE_GHOSTID_OFFLINE_REVIEW === '1'` (default undefined = off) AND panel only in full App.tsx:10,26 (mainPrelude). Lean never imports App.tsx. Stopped-table: seg ghost-id and features/future/ |
| apps/web/src/components/MerchantProfilePanel.tsx:7,136 | import + flag | dormant-and-gated | as above |
| apps/web/src/i18n/securityKeys.ts:173-186 | 14 'ghostId.review.*' key names | dormant-and-gated | key allowlist only, nothing rendered |
| apps/web/locales/{en,ar,es,ja}.json:2385-2398 | 14 ghostId.review.* strings each (ar/es/ja are untranslated English) | dormant-and-gated (text shipped, not rendered) | key used only in OfflineProfileReview.tsx. en.json is statically bundled (i18n/sourceCatalog.ts:1) so the strings are inside the lean JS; ar/es/ja are lazy chunks via import.meta.glob (i18n/catalog.ts:26). See defect D2 |
| apps/web/e2e/future-ghostid.spec.ts, ci.yml:365-413 | CI scenarios set VITE_GHOSTID_OFFLINE_REVIEW 0/1 | dormant-and-gated | CI matrix only |
Adjacent, not named in directive (caller judgement), all full-only via App.tsx:
| file:line | snippet | class | gate/reason |
|---|---|---|---|
| components/MerchantProfilePanel.tsx (whole), MerchantTemplateIssuer.tsx, MerchantProfileNotice.tsx | load signed merchant profile by URL, pin signer key, issue template invoice | dormant-and-gated (lean) / user-reachable in full without flag | importers: App.tsx:10 only (+MerchantTemplateIssuer/Notice from the Panel). Rendered in FULL shell with no env flag (App.tsx:26). help.html:314-315, privacy.html:122 and docs/user/merchant-profiles.md document it as "Implemented, full build". Not in the ten products by name; overlaps F08 identity / F09 merchant checkout. See D3 |
| lib/merchantIdentity.ts, lib/merchantTemplate.ts (fiat at :4,27,33,43,79), lib/embedHost.ts | support libs | same | only importers are the Panel/Notice and Pay.tsx:49 (notifyEmbedDone) |
| locales merchantProfile.* (51 keys per locale) | profile/template strings | dormant text in lean | used only by the three components above; `merchantProfile.issue.invalid` also thrown from lib/invoiceCreate.ts:142 and lib/merchantTemplate.ts:54 (only reachable with expirySeconds set by the template issuer) |

### F09 GhostPOS
0 hits in apps/web. help.html:321 "Point-of-sale terminal and NFC ... Unsupported beta and v1.0; ordinary invoice QR exchange remains" (truthful exclusion, shared-core-retained wording). examples/pos-terminal, packages/merchant-hooks: not imported by apps/web.
Adjacent: embed SDK (public/ghostpay-embed-v1.js, v2.js; lib/embedHost.ts; lib/embedProtocol.ts; public/_headers:26-37). Not in the ten by name ("Pay with GhostPay" merchant button, spec 14). Gate: lean copyPublicFiltered skips both files (localBuildProfile.mjs:10,265-270); embedProtocol.ts is forbidden in lean (guard); embedHost.ts allowed in lean only exporting notifyEmbedDone (Pay.tsx:49,1153, no-op unless embed session active). Full: iframe handshake needs VITE_EMBED_IFRAME=1 (MerchantProfilePanel.tsx:49) AND a framed page AND signed profile. See flags table.

### F11 GhostTeams
0 hits anywhere in apps/web or packages/ux-* src. (merchant-multisig package exists, not imported.)

### F12 GhostBridge / P2P-Offramp
0 hits (only BTC worker "bridge" false positives).

### F13 Fiat conversion
Class A = shared-core-retained ("exact amount parsing, integer bounds, persisted reference-currency compatibility; reference rate is not a fiat trade"; seller-stated fiat total).
| file:line | snippet | class | gate/reason |
|---|---|---|---|
| lib/format.ts:30,35,36 (fiatDecimals, formatFiat) | minor-unit decimals/format | shared-core-retained | persisted reference-currency / exact amounts; used by lean Pay/Bill |
| lib/invoiceCreate.ts:15,22,34,60,116,119,152 | fiat totals via integer math, `fiat:{currency,minorUnits}` | shared-core-retained | invoice schema carries seller fiat statement; fixed_token invoices need it |
| components/PrintableBill.tsx:6,21,22,65-88 | fiat totals on bill, `bill.fiatStated` | shared-core-retained | seller-stated, unchecked label (L2-F4) |
| views/Pay.tsx:19,1328,1375-1379,1412,1417 | `pay.fiatStated`/`pay.fiatNotChecked`; fiat shown only as statement when fixed token | shared-core-retained | not converted or checked by app |
| lib/pay.ts:86-111 (STABLECOIN_CURRENCY, pay.review.fixedAmountMismatch) | compare fixed token amount to same-currency fiat statement | shared-core-retained | warning only, "never as a price" |
| lib/pay.ts:125 totals check; lib/payExec.ts:365,385 `fiat: "USD n"` | integrity check / receipt field | shared-core-retained | |
| lib/qrClassify.ts:155 | LOCAL_RECEIPT_KEYS includes fiat,quote | shared-core-retained | receipt format compatibility |
| lib/invoiceDraft.ts:24,61,81,138; lib/useInvoiceDraft.ts:20 | AmountMode 'fiat_quote' draft compat | shared-core-retained | persisted-draft compatibility; shownTerms (invoiceDraft.ts:66-70) forces fixed_token when supportedOnly |
| lib/merchantTemplate.ts:4,27,33,43,79 | template fiat minor units | dormant-and-gated | full-only MerchantProfilePanel path; "No fiat conversion is inferred" |
| components/MerchantTemplateIssuer.tsx:5,70 | fiatDecimals for template amount | dormant-and-gated | same |
Class B = reference-rate/quote pricing (acknowledged in STOP_WORK "Current main containment evidence" as full-profile only; not F13 provider/off-ramp):
| file:line | snippet | class | gate/reason |
|---|---|---|---|
| views/CreateInvoice.tsx:29-30,72,135,138,292-296,300-306 | `fiatQuoteAvailable`, option `create.pricing.fiat`, Notice `create.fiatNotice` | dormant-and-gated (lean) | `!supportedOnly &&` on option (:294) and onChange (:292); shownTerms forces fixed_token in lean; `create.fiatNotice` only renders when effectiveAmountMode != fixed_token. Full build: reachable with no flag when a verified Chainlink feed exists |
| lib/invoiceCreate.ts:138 | `amountPolicy={mode:'fiat_quote'}` | dormant-and-gated | only if form.amountMode fiat_quote (unreachable in lean) |
| lib/pay.ts:12,187-201 (fiatToTokenAmount, findFeed, readPrice), :123,380-389 quote expiry | convert fiat to token at payment time | dormant-and-gated | Pay.tsx:155-156 supportsInvoice rejects non-fixed_token when supportedOnly (checked at :329,412,552,562,575,766,1263). Code still in lean bundle (chain-adapters priceFeed). Full: payable |
| views/Pay.tsx:1386 `pay.pricing.quote` | "Fiat quote from {source}..." | dormant-and-gated | only for fiat_quote invoice, rejected in lean |
| locales create.pricing.fiat/.fiatUnavailable/create.fiatNotice/pay.pricing.quote/error.pay.thisInvoiceIsPricedInFiat...(ar/es/ja translated) | strings | dormant text in lean | usage verified above |
| help.html:178 | "Experimental: Fiat-quoted invoices ... full build, testnet feeds" | shipped help text, truthful | lean shows it too; marked experimental/full only |
| help.html:290 | "Pages copy omits ... fiat pricing and the merchant profile panel" | truthful | |
| docs/user/privacy-limits.md:139, product-guide.md:74, merchant-profiles.md:36-38 | fiat quotes/template fiat | docs not shipped in site | |
packages/ux-fiat/src (convert, format, rate, types, view, decimal; 6 files), packages/ux-fees/src/cheapest.ts (FiatRate, 31 hits): not imported by apps/web -> dormant-and-gated (also stopped-table `/packages/ux-fiat/`).

### P07 Encrypted device synchronization
0 sync feature code. Adjacent manual exchanges (retained: "manual export/import, verified backup, fresh-browser recovery"):
| file:line | snippet | class | gate/reason |
|---|---|---|---|
| views/Settings.tsx:5-8,220,253-382; lib/settingsExchange.ts (whole); locales settings.exchange.* (~50 keys) | "Move settings to your other devices" QR/text, plaintext, manual, reviewed before apply | shared-core-retained (manual export/import; not sync) | lean-visible (Settings is core). Unencrypted QR/text, warns RPC/relayer URLs private (settings.exchange.privacyWarning). Flag only for caller judgement: wording "device" could be read as P07 |
| views/SellerPairing.tsx, help.html:253-256 "Share public configuration and settings", privacy.html:113 | public config exchange | shared-core-retained | manual |
| locales requestFile.downloadHint; SecretBackup.tsx:19 | "device sync may keep copies" | shared-core-retained | external-service disclosure |

### F14 Multi-chain routing
0 routing-product hits. Chain selection in CreateInvoice/Pay/Sweep/Settings = "existing supported-chain selection" (retained). Full-only extra-chain PoC views: App.tsx:3-5,12 BtcView/SolanaView/TronView (+policy, behind VITE_GHOSTPAY_EXPERIMENTAL_POLICY): dormant-and-gated in lean (state ViewId filter AppShell.tsx:104,109,124 + guard `deferredPackage`/features regex). Not "routing" but chain-scope expansion; list for caller judgement. packages/ux-fees/src/cheapest.ts compares fees across chains: not imported by web.
