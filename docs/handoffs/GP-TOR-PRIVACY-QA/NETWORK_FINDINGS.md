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

Further findings from the native runs, fuzz campaigns and independent review are appended below as they are verified.
