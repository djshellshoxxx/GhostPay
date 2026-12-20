# GP-TOR-PRIVACY-QA requirements and historical test identifiers

Source pins: main `b40f2eca49318539a3c118d5a5bc797d7bd08f25` (tree `6c73eaa7d3db048eee5fa4e86d0e9df8919d499c`). Lane branch
`nodata/vibrant-volta-lwbndz` (PR #916). Non-test application source and `packages/` are byte-identical to b40f2eca: `git diff --stat b40f2eca HEAD -- apps packages` lists only the torqa test files and `apps/web/src/test/torqaKit.ts`. The lane adds those test files and the harness under `scripts/qa/tor-privacy` only; no other file under `scripts/` and no lockfile changed. Current main `e0ddf759` is not b40f2eca: it changes 42 files under `apps/` and `packages/`, so the lane is not identical to current main.
Inventory: 5 read-only readers plus a reconciler that spot-checked the load-bearing claims against git and the GitHub REST API
(2026-12-09). Status words: PASS, FAIL, BLOCKED, NOT RUN, NOT APPLICABLE. A skipped test is never a pass. Chromium results are not
Firefox results, and neither is a Tor Browser result.

**Scope (owner clarification, 2026-12-09):** GhostPay needs Tor Browser compatibility only. It must not implement, bundle, operate or
require its own Tor client, relay, proxy or onion service, nor its own I2P router. Qualification uses the user's Tor Browser. The
static, client-side, noncustodial GitHub Pages architecture is preserved. Conflicting existing work is listed in
[NETWORK_FINDINGS.md](https://github.com/djshellshoxxx/GhostPay/blob/3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0/docs/handoffs/GP-TOR-PRIVACY-QA/NETWORK_FINDINGS.md) as owner decisions; this lane does not edit it.

## 1. Mission requirements mapped to evidence

"Main evidence" is what existed before this lane. "Lane case" is this lane's test ID; its outcome is in
[TEST_RESULTS.md](https://github.com/djshellshoxxx/GhostPay/blob/3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0/docs/handoffs/GP-TOR-PRIVACY-QA/TEST_RESULTS.md) and [verification.json](https://github.com/djshellshoxxx/GhostPay/blob/3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0/docs/handoffs/GP-TOR-PRIVACY-QA/verification.json). A lane case is either an ID the harness or a
torqa test emits, a wildcard prefix (`TB-*`), `torqa:<test file>`, `artifact-audit:<check id>`, or `NOT RUN (reason)`,
`BLOCKED (reason)` or `external: <evidence>`. `node scripts/qa/tor-privacy/check-requirement-ids.mjs` checks this column.

| Req | Requirement | Main evidence (before this lane) | Gap before this lane | Lane case(s) |
|---|---|---|---|---|
| B1 | Initial load in Tor Browser | none (no Tor Browser run anywhere) | all | TB-LOAD |
| B2 | Local JS/CSS/fonts/WASM assets | Chromium same-origin egress (app.spec.ts:89, cdl-hosting-boundary); static scan-bundle | Tor Browser; whole-session observer | TB-ASSETS, artifact-audit:external-subresource, artifact-audit:font-remote, artifact-audit:no-wasm |
| B3 | Navigation | Chromium e2e (core-journey, flows) | Tor Browser | TB-NAV |
| B4 | Invoice creation and import | Chromium e2e (flows, payment-request-file) | Tor Browser | TB-INVOICE, TB-IMPORT |
| B5 | QR and file handling | Chromium e2e (qr-*, payment-request-file) | Tor Browser; no camera | TB-QR |
| B6 | Encrypted backup export | Chromium e2e (backup-panel; lean skips noted in CI 48229037577) | Tor Browser | TB-BACKUP |
| B7 | Clean-profile restore | Chromium/WebKit emulated (devices-mobile-restore, recovery) | Tor Browser | TB-RESTORE |
| B8 | Offline recovery interfaces | Chromium offline-session.spec.ts | Tor Browser | TB-OFFLINE |
| B9 | Wallet availability detection | injected mock EIP-6963 / window.ethereum only | no-wallet path (Tor Browser default) | TB-WALLET |
| B10 | Unsupported capability refusal | browser-checks.spec.ts synthetic faults (Chromium) | real restricted browser | TB-UNSUPPORTED |
| B11 | Session lock and cancellation | idle-session.spec.ts, core-journey lock (Chromium) | Tor Browser; whole-session observer | TB-LOCK |
| B12 | Security levels Standard/Safer/Safest separately | none; JS-off help pages in Chromium only (static-help.spec.ts) | all | TB-PREFS (run once per level: Standard, Safer, Safest, via --levels) |
| C1 | No unauthorized DNS | Chromium `--host-resolver-rules` launch flag (not an assertion) | observation | TB-DNS, FF-DNS, I2P-DNS, CH-STRACE |
| C2 | No direct connections | Playwright route/request listeners only | socket-level | TB-DIRECT, FF-DIRECT, CH-STRACE |
| C3 | No RPC before consent | network-isolation.spec.ts, https-rpc-compatibility (Chromium, route-intercepted) | Tor Browser; socket level | TB-RPC-CONSENT |
| C4 | No provider discovery requests | mock providers only | real browser without wallet | TB-WALLET |
| C5 | No unauthorized WebSocket | app.spec.ts:106 WebSocket observer (Chromium) | Tor Browser | TB-ASSETS |
| C6 | No analytics | static scan only | session observer | TB-ASSETS, artifact-audit:external-subresource, artifact-audit:external-fetch-target |
| C7 | No remote fonts/assets | scan-bundle @font-face allowlist | session observer | TB-ASSETS, artifact-audit:font-remote, artifact-audit:font-data-uri |
| C8 | No background requests after cancel/lock/revoke | partial (core-journey lock, retention-resume, btc-spent-consent full profile) | Tor Browser; model fuzz | TB-LOCK, ST-*, torqa:apps/web/src/lib/scanGuard.torqa.test.ts, torqa:apps/web/src/lib/session.torqa.test.ts |
| C9 | Transport restrictions respected; no silent fallback on failure | scanPrivacy.integrity.test.ts (example-based) | property-based, faults | torqa:apps/web/src/lib/scanPrivacy.torqa.test.ts, torqa:apps/web/src/lib/scanGuard.torqa.test.ts |
| C10 | Authorized positive controls still work | Chromium e2e with mocks | Tor Browser | TB-RPC-CONSENT |
| D1 | CSP | meta CSP in index.html; public/_headers deleted by build-pages.sh:138; Chromium "no CSP violation" | Tor Browser; per-page audit | TB-CSP, TB-CSP-RESTORE, artifact-audit:html-no-csp, artifact-audit:csp-weak, artifact-audit:csp-multiple |
| D2 | SRI | none (embed-sri.mjs not wired) | audit | artifact-audit:sri-absent |
| D3 | Referrer policy | meta no-referrer; poc-04 at d6e5ea17 | artifact audit | artifact-audit:no-referrer-meta, artifact-audit:referrer-weak |
| D4 | External resource loading | scan-bundle URL allowlist | session observer | TB-ASSETS, artifact-audit:external-subresource, artifact-audit:external-fetch-target, artifact-audit:external-navigation-links, artifact-audit:external-url-literals |
| D5 | Storage boundaries | app.spec.ts:182 no secrets in storage (Chromium) | Tor Browser restore path | TB-RESTORE |
| D6 | Service worker | static grep only; contexts block SW | artifact audit + Tor Browser | TB-ASSETS, artifact-audit:service-worker, artifact-audit:no-service-worker |
| D7 | Clipboard | stubbed navigator.clipboard only | model fuzz of cleanup | torqa:apps/web/src/lib/clipboardPrivacy.torqa.test.ts |
| D8 | Download and file handling | downloadNames tests | fuzz + Tor Browser download | TB-BACKUP, torqa:apps/web/src/lib/downloadNames.torqa.test.ts |
| D9 | URL and fragment exposure | app.spec.ts:147-171 fragment fail-closed (Chromium) | Tor Browser | TB-INVOICE |
| D10 | Error/diagnostic redaction | app.spec.ts:267 (Chromium) | reports/logs of this lane | NOT RUN (no case ID emitted; redaction has unit tests only, util.test.mjs and artifact-audit.test.mjs) |
| D11 | Artifact integrity | build-pages SHA256SUMS, verify-pages-site, Pages run 48225795131 (same tree) | digests recorded per run | NOT RUN (no harness records a per-run artifact digest; main has build-pages SHA256SUMS and Pages run 48225795131) |
| D12 | Disabled feature containment, full vs lean | verify-pages-site release exclusions | full-vs-lean diff | artifact-audit:lean-excluded-module, artifact-audit:stopped-products-absent-lean |
| E1 | Chromium | CI 48229037577 at b40f2eca: e2e full 225 passed/3 skipped, lean 212 passed/6 skipped | session observer | CH-* (chromium-session.mjs) |
| E2 | Firefox (Gecko) | none on main; #843 lane unmerged, Firefox "Page crashed" (#613) | all | FF-* |
| E3 | WebKit | mobile-browser-qualification.yml run 48225794769 at 58f1adee (same tree): 60 passed per job, emulated devices on Linux | privacy cases | external: GitHub Actions run 48225794769 (mobile-browser-qualification.yml; WebKit with emulated devices on Linux, main tree) |
| E4 | Tor Browser | none | all | TB-* |
| E5 | Physical Android/iOS | none | all | NOT RUN (no physical-device harness or run; no PHYS-* case emitted) |
| F1 | I2P compatibility assessment | docs only (hosting-kit I2P.md, onion-i2p-research.md) | assessment | I2P-* |
| G1 | Fuzz: config/input, consent/cancel, storage/session, network faults | fuzz exists for retention, QR, journals, destination reuse; none for scanPrivacy, walletDisclosure, discoverWallets, validateRpcUrl | all four campaigns | torqa:apps/web/src/lib/scanPrivacy.torqa.test.ts, torqa:apps/web/src/lib/walletDisclosure.torqa.test.ts, torqa:apps/web/src/lib/scanGuard.torqa.test.ts, torqa:apps/web/src/lib/scanStorage.torqa.test.ts, torqa:apps/web/src/lib/session.torqa.test.ts, torqa:apps/web/src/lib/wallet.torqa.test.ts, torqa:apps/web/src/lib/metadataRetention.torqa.test.ts |
| H1 | Stress and fault injection (model + native) | amount-blur security stress only | all | ST-*, torqa:apps/web/src/lib/lockStress.torqa.test.ts |
| I1 | Independent security review | earlier network-isolation review (docs/privacy/evidence/network-isolation-independent-review.json) | this lane | NOT RUN (milestone I independent review is pending; no REV-* case emitted by this lane) |

## 2. Existing evidence inventory (before this lane)

The [source-pinned evidence inventory](https://github.com/djshellshoxxx/GhostPay/blob/3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0/docs/handoffs/GP-TOR-PRIVACY-QA/REQUIREMENTS.md#2-existing-evidence-inventory-before-this-lane) covers the earlier revision. Qualify the current build independently.
