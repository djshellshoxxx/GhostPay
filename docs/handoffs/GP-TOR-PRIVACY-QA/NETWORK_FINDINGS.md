# Network, consent and scope findings

Pinned to main `b40f2eca` unless stated. Severity: High / Medium / Low / Info. "Owner decision" items are scope questions raised
by the 2026-12-09 owner clarification (Tor Browser compatibility only; no GhostPay-operated Tor client, relay, proxy, onion
service or I2P router). This lane records them and edits none of them.

## Owner decisions (scope conflicts with the Tor/I2P clarification)

| ID | Where | What it does | Why it conflicts | Suggested disposition (owner) |
|---|---|---|---|---|
| OD-1 | Open PR #835 (head `1b091ad8`) and draft consolidation PR #906 (head `959e1e2a`, updated 2026-12-09T05:07Z), which lists #835 as merged in full | Adds `deploy/tor-static/` (Dockerfile compiling Tor 0.4.9.17, `tor-start.sh`, onion identity lifecycle `scripts/tor/identity-container.mjs`) and `.github/workflows/tor-static.yml` | Bundles and operates a Tor daemon and an onion service, and holds onion private keys | Decide before #906 merges: drop or archive the onion-hosting parts, keep only browser-compatibility tests |
| OD-2 | Donor PRs #308, #320, #363 | Same onion-service runtime lineage (superseded by #835) | As OD-1 | Archive as donors only |
| OD-3 | `deploy/TOR.md`, `deploy/tor/Dockerfile`, `deploy/tor/torrc`, `deploy/README.md` (`selfhost.sh --onion`, compose profile `onion`) on main | Optional self-hosted v3 onion service | GhostPay-operated onion service | Owner: retire, or label as third-party operator documentation outside GhostPay's product |
| OD-4 | `tools/portable-hosting-kit/src/adapters/tor.mjs`, `i2p.mjs`, `i2p-i2pd.mjs`, `i2p-java.mjs`, `docs/TOR.md`, `docs/I2P.md` on main | Generate onion-service and I2P eepsite/server-tunnel configs (do not start daemons) | Infrastructure generation for GhostPay-hosted onion/I2P mirrors | Owner decision |
| OD-5 | `docs/pages/tor-rpc-compatibility.md` on main | Plans live Tor bootstrap and disposable onion descriptor publication (gated on #363) | GhostPay-operated Tor infrastructure | Rewrite to Tor Browser compatibility only, or archive |
| OD-6 | `packages/net-transport` (README, `src/profiles.ts:76`, `src/claims.ts`) on main | Node SOCKS5h client and `tor-socks` / `i2p-outproxy` / Nym / OHTTP transport profiles (testnet PoC). `apps/web` imports only the browser subset | Node SOCKS client to a local Tor is a client-side Tor integration outside the browser | Owner: keep dormant and out of the static app, or archive |
| OD-7 | `docs/remote/onion-i2p-research.md` on main | Research proposing onion services for SPA/relayer and a relayer Tor SocksPort | Research only, but proposes operated infrastructure | Mark as superseded by the clarification |
| OD-8 | `apps/web/src/lib/scanPrivacy.ts:10-11` `local-proxy` transport; `apps/web/e2e/network-isolation.spec.ts` PRIVATE_SETTINGS uses `https://localhost:9050` | User-run loopback JSON-RPC forwarder; test fixture points at the Tor SOCKS port number | Not GhostPay-operated, but the fixture suggests a Tor port; the app can require a private path | Owner: confirm `local-proxy` is a user-supplied HTTP(S) forwarder, never a GhostPay Tor dependency; fix fixture wording |
| OD-9 | `.github/workflows/hosting-kit.yml:63` | Installs `tor` and `i2pd` packages in CI to validate generated config (services not started) | Low; CI-only | Owner confirm |
| OD-10 | PR #843 native Firefox/WebKit lane | Merging turns main red until Firefox "Page crashed" (#613) is fixed or lane scope decided | Not a Tor scope conflict; a lane-scope decision | Owner decision (see BROWSER_MATRIX.md) |

## Static-artifact observations (lean Pages artifact, built by `scripts/pages/build-pages.sh` at this lane's head)

| ID | Severity | Observation | Evidence |
|---|---|---|---|
| NF-1 | Info | CSP is delivered only as a `<meta>` tag on GitHub Pages: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'self'`. `frame-ancestors` cannot be set by meta; `public/_headers` (which has it) is deleted by `build-pages.sh:138`. The page banner discloses the missing headers. | `site/index.html` sha256 `c63af462…3fb28` |
| NF-2 | Info | `connect-src` allows any `https:`/`wss:` origin; RPC egress is gated by in-app consent and scan-privacy checks, not by CSP. The Tor Browser and fuzz cases below test that gate. | same |
| NF-3 | Info | No SRI on same-origin module/style tags (`crossorigin` only). Same-origin assets on one static host; SRI would not add protection against the host itself. | same |
| NF-4 | Info | No `wasm-unsafe-eval`: WebAssembly cannot compile under this CSP in Chromium or Gecko. Relevant to Tor Browser Safer (WASM off) only if a feature needs WASM. | same |


## Independent review findings (Milestone I)

This is an AI-assisted review, not a professional audit or certification. Four Opus lenses ran: network and consent, browser
boundary, storage and recovery, and disclosures and evidence. Each finding then went to two or three independent skeptics,
who were told to refute it. 25 findings were raised: 17 confirmed and 8 rejected. Severity is the skeptics' consensus. "Lean
reachable" means the path runs in the shipped lean Pages artifact. That artifact has no deployment manifest, so Scan, Pay and
Sweep stop before any network request. All findings except QA-EVID-* are pinned to main `b40f2eca`. None of the cited runtime files changed up to main `1366f40c`, which
this lane merged; the merge changed one runtime file elsewhere, `packages/ux-vault/src/reconciliation-portable.ts`. This lane edits none of these runtime files. Each row names a suggested owner and acceptance test.

| ID | Sev | Lean reachable | Finding | Location | Route to | Acceptance test |
|---|---|---|---|---|---|---|
| STOR-TOR-VAULT-01 | Medium | Yes | A vault kept only in browser storage counts as a "verified" backup (`verified = external === 'verified' \|\| vaultStored`). That opens BackupGate and hides the no-backup banner. The idle lock then disposes the keys because `loadedKeysRecoverable()` is true, and the beforeunload guard goes away. Tor Browser is always in private browsing, and private windows behave the same: closing the browser or New Identity discards IndexedDB, leaving no copy of the seller keys for invoices already issued. A skeptic reproduced it in Tor Browser 16.0.4. The project's own docs say a browser vault is not a backup. | `apps/web/src/lib/session.ts:169-170`, `keyVault.ts` `loadedKeysRecoverable`, `AppShell.tsx` `finishLock` | Session/vault core. Present unchanged on #886 head `765eb16a` (session.ts:187-188). Idle-lock policy is C03 (#914 `appLock.ts`). | After `saveEncryptedVault` with no export, `getSessionBackup().verified === false` and BackupGate still gates. With only a vault, the idle lock suspends and does not `clearSession()`. |
| NET-01 | Low | No | A scan that is already starting can open the second RPC (`eth_chainId`, up to 3 sends) after another tab turned it off or set a required local proxy. The route guard is attached only after `getSecondaryRpc` resolves, and that call uses the stale React closure. | `apps/web/src/views/Scan.tsx:251-257` (main); #886 head `Scan.tsx:292-298` | C01 scanner (#886) | Change the setting during the primary open; `createRpc` is never called with the second URL; the scan ends `routeChanged`. |
| NET-02 | Low | No | The Settings-RPC scan route reuses the cached app client. Its built-in retries (reconnect `eth_chainId` plus the retried call) are not checked against a route revoked during back-off. | `apps/web/src/lib/scanPrivacy.ts:797-798` (main); #886 `:895-896` | C01 scanner (#886) | Counting transport; revoke on the first failing send; 0 sends after revocation. |
| NET-03 | Low | No | Cancel or idle lock during payment verification: receipt and transaction lookups for the matched payment can still go to the second provider. #886 wraps the second client with `withSignal` (`scanClient.ts:214`), which may close this; the owner should confirm with the test. | `apps/web/src/lib/scanClient.ts:528` (main) | C01 scanner (#886) | Abort while the primary receipt is pending; the secondary receives 0 requests after the abort. |
| PRIV-DOC-01 | Low | Doc linked from the Pages banner | `docs/pages/README.md:50` says a required private path with "Tor Browser" blocks the scan when that path is missing. The page cannot detect Tor; `planScan` returns ready with `useSecondary=true`. `tor-rpc-compatibility.md:26` already records this discrepancy. | `docs/pages/README.md:50` | Pages docs owner (coordinator) | Doc assertion; `planScan(tor-browser, requireProxy)` pinned ready with `useSecondary=true`. This lane's `scanPrivacy.torqa.test.ts` already pins the code side. |
| BSB-01 | Low | Text ships; sweep is gated | The privacy matrix says the direct-sweep record is tab-scoped sessionStorage. Since `9646cb3c` it is persistent localStorage. | `apps/web/privacy.html:93` | Privacy-page owner (coordinator); sweep journal is C12 | Test that the "Sweep, direct" row names localStorage. |
| BSB-03 | Low | No | The signed-invoice-link textarea on the receipt panel leaves spellcheck on. A cloud spellchecker could receive the invoice key. | `apps/web/src/components/ReceiptPanel.tsx:285` | C01/C10 receipt panel (#886) | Render test: `spellcheck="false"`. |
| PRIV-UI-03 | Low | Yes | The privacy page does not say that other GitHub Pages sites of the same account share this origin's storage. | `apps/web/privacy.html:106`, `scripts/pages/build-pages.sh` | Pages build owner (coordinator) | `verify-pages-site.mjs` requires the shared-origin warning when the origin is shared. |
| BSB-04 | Info | Yes | No JS frame guard: the Pages artifact can be framed (meta CSP cannot set `frame-ancestors`). Low impact today: no manifest, and the wallet origin gate refuses. | `apps/web/src/AppShell.tsx:435` | Pages hosting owner (decision) | Framed load shows an "open directly" notice. |
| BSB-05 | Info | Yes | A camera permission granted for QR import applies to every Pages site of the account. This is not disclosed. | `packages/qr-exchange/src/camera.ts:125` | QR input owner (#890) | Banner or camera hint mentions the shared origin. |
| TORQA-1 | Low | No | `requireApproval` with a throwing `assertCurrent` getter throws an untyped error rather than the typed cancellation. It still fails closed. | `apps/web/src/lib/walletDisclosure.ts:69` | #894 (edits `walletDisclosure.ts`, not `requireApproval`) | `requireApproval(Object.defineProperty({}, 'assertCurrent', { get() { throw new Error('x') } }))` throws the typed cancel. This lane's `walletDisclosure.torqa.test.ts` holds it as `it.fails`. |

Lane-evidence findings QA-EVID-01, -02, -03, -05, -06, -07 and -08 concern this lane's own harness and ledger. They were fixed in this
PR; see TEST_RESULTS.md.

Rejected after skeptic votes, with the reason in brief:
- NET-04 and PRIV-UI-01 (the "hides your IP" wording): the rendered panel states the condition next to it.
- BSB-02 ("open the approved site"): the published workflow sets the Pages origin, so the notice does not show there.
- BSB-06 (`wss:` in connect-src): no security value; consent gates egress.
- PRIV-UI-02: the user is told the truth where they choose the option.
- PRIV-UI-04: the wallet row is accurate and the build discloses it elsewhere.
- QA-EVID-04: the controls are labelled.
- QA-EVID-09: the fuzz report records its seeds and scale.

Routing, posted 2026-12-09:
- STOR-TOR-VAULT-01, NET-01, NET-02, NET-03 and BSB-03 to #886: https://github.com/djshellshoxxx/GhostPay/pull/886#issuecomment-7547541183
- STOR-TOR-VAULT-01 (idle-lock side) to #914: https://github.com/djshellshoxxx/GhostPay/pull/914#issuecomment-7547541558
- TORQA-1 to #894: https://github.com/djshellshoxxx/GhostPay/pull/894#issuecomment-7547541903
- TB-QR-IMAGE and BSB-05 to #890: https://github.com/djshellshoxxx/GhostPay/pull/890#issuecomment-7547542250

PRIV-DOC-01, PRIV-UI-03, BSB-01 and BSB-04 have no open owner PR. They go to the coordinators with the lane submission.

## Compatibility findings from the native runs (Tor Browser 16.0.4, Firefox ESR, I2P)

Final campaign at harness `363fe3fb`; see TEST_RESULTS.md. None of these is an off-origin request or a leak by the app.

| ID | Severity | Finding | Suggested owner |
|---|---|---|---|
| TB-F1 | Low (compatibility) | **Image QR import fails in Tor Browser at Standard and Safer.** Canvas readback is randomized, so `getImageData` plus jsQR finds nothing. The app then says "No QR code was found in that image. Try a sharper image...", which is misleading: the image is fine. Firefox ESR decodes the same image. Do not ask users to weaken fingerprinting protection; detect randomized readback and say that the browser blocks image reading. | QR input (#890); routed |
| TB-F2 | Info | At Safest JavaScript is off, so the app cannot run and only the static fallback shows. That is expected, and the result is NOT APPLICABLE, not a pass. | none (document in user help) |
| TB-F3 | Info | Payments are disabled on an http `.onion` origin, because the approved-origin check accepts https only. The lean artifact also has no manifest. | Owner decision, if onion payments are ever wanted |
| TB-F4 | Info | `navigator.mediaDevices` is undefined, so there is no camera scan. Paste and file import work. | none |
| TB-F5 | Info | No offline shell: a fresh load fails offline, but recovery works in an already-loaded tab. This is by design, with no service worker. | none |
| TB-F6 | Info | RPC settings accept https only. An http `.onion` RPC endpoint is refused without a request, so onion RPC endpoints need https. | Owner decision |
| TB-F7 | Info | QR density: the invoice QR has 125 modules drawn at 352 px, about 2.8 px per module. It decodes only after enlarging. It may be hard to scan from a phone screen; not tested on devices. | Invoice/QR UI owner |
| ST-OBS-1 | Info | After the browser cancels a keystore download, the status still reads "Encrypted keystore downloaded". The app does also say the backup is unverified until checked. | Backup UI owner |
| I2P-F1 | Low (compatibility) | On an http `*.b32.i2p` origin (non-secure context), backup, restore, the vault and Web Locks wallet flows are unavailable. The app says so truthfully. Its remedy, "open the app from its https:// address", cannot be followed on an eepsite. | Owner wording decision |
| FFX-DNS-01 | Browser-level | **Firefox can send a system DNS lookup for a `.b32.i2p` name despite an HTTP proxy.** It requests the HTTPS (type 65) record before resolving the proxy, linked to HTTPS-First. The app cannot prevent it. User-side mitigation: `network.dns.native_https_query=false` (DoH off), or `network.dns.disabled=true` in a profile where all traffic is proxied. Tor Browser 16.0.4 is not affected. See I2P_ASSESSMENT.md. | Not GhostPay. Owner may document the browser settings; reporting upstream to Mozilla is the owner's call. |
