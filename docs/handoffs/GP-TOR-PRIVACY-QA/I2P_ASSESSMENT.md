# I2P compatibility assessment (Milestone F, bounded)

**Runtime I2P network qualification: NOT RUN.** No I2P router or network exists in this environment, and GhostPay must not
operate one.

Owner scope (2026-12-09): I2P is compatibility-only. GhostPay must not implement, bundle, operate or require an I2P router, tunnel,
outproxy or eepsite. This assessment adds none, and changes no app source, CI or dependency.

## What was run

- **Network stand-in.** A test-only local HTTP proxy observer, `scripts/qa/tor-privacy/lib/http-proxy-observer.mjs`, stands in
  for a user's router HTTP proxy.
  - It serves the lean Pages artifact for one synthetic, syntactically valid `<52 base32>.b32.i2p` name, with no destination
    behind it.
  - It refuses and records everything else.
- **Browser.** Firefox ESR 153.9.0 (Mozilla-signed). This is not Tor Browser and not an I2P browser bundle.
  - Fresh profile, driven by geckodriver under `strace -f`.
  - The http and ssl proxy point at the observer, with no direct fallback.
  - The 6 security-class prefs that geckodriver writes are disclosed per session in the report:
    - `browser.contentblocking.category`
    - `dom.forms.autocomplete.formautofill=true`
    - `extensions.autoDisableScopes=0`
    - `extensions.enabledScopes=5`
    - `geo.provider.testing`
    - `security.certerrors.mitm.priming.enabled=false`
- **Final run.** `evidence/final/i2p-final/20261209T111508Z-i2p-ff/` at harness commit `363fe3fb`, with the lean artifact
  `98f400ec…`. Command: `node scripts/qa/tor-privacy/i2p-assess.mjs --control --out <dir>`.
- **Data.** Synthetic only. A grep of the bundle finds no synthetic passphrase.

## Results (qualification: no secure-context allowlist)

21 cases: 13 PASS, 6 FAIL, 1 NOT APPLICABLE, 1 NOT RUN. Exit code 1.

| Case | Status | Evidence |
|---|---|---|
| I2P-SECURE-CONTEXT | PASS (recorded fact) | `isSecureContext=false`. Undefined: `crypto.subtle`, clipboard, `mediaDevices`, `navigator.locks`, `serviceWorker`, `caches`. Available: `getRandomValues`, storage, IndexedDB, WebAssembly, Workers. The app's self-check panel reports this truthfully. |
| I2P-LOAD, I2P-ASSETS | PASS | Served from a bare `/`. 143 static requests, all same-origin, with the b32 `Host` header. |
| I2P-NAV | FAIL (compatibility) | Pay and Public registry: "This browser cannot lock the wallet attempt journal against other tabs. No new wallet request was started." Web Locks is missing outside a secure context. The app fails closed. |
| I2P-INVOICE, I2P-COPY-FEEDBACK, I2P-QR, I2P-QR-DECODE, I2P-IMPORT | PASS | Link created and exported. With no clipboard API the app does not claim the copy succeeded. QR is drawn locally. The request file is reviewed locally. |
| I2P-QR-IMAGE | NOT APPLICABLE | The app refuses non-HTTPS invoice links on any http origin. |
| I2P-BACKUP | FAIL (compatibility) | "This browser has no Web Crypto support." No encrypted keystore can be exported. |
| I2P-RESTORE, I2P-OFFLINE | FAIL (compatibility; depend on I2P-BACKUP) | No backup file can exist. |
| I2P-RESTORE-EXTERNAL | FAIL (compatibility) | A keystore made in a secure context cannot be decrypted here (same message). |
| I2P-WALLET, I2P-UNSUPPORTED, I2P-LOCK | PASS | "No browser wallet found."; the camera refusal text is truthful; lock clears keys. |
| I2P-RPC-CONSENT | PASS | 0 RPC attempts before the explicit Test. After it, the only new destination is `CONNECT rpc.torqa-synthetic.example:443`, refused by the observer. |
| I2P-TRANSPORT-UI | PASS | The scan transports are direct, tor-browser and local-proxy. There is no I2P option anywhere in the UI or the help pages. |
| I2P-IDLE | NOT RUN | Not I2P-specific; covered by the Tor Browser runs. |
| I2P-DNS | FAIL (browser-level) | 2 system DNS queries for HTTPS records (type 65) of the b32 name reached the system resolver, although only an HTTP proxy was configured. Firefox behaviour, not the app; see below. |

The rule for "compatibility" FAILs:
- A case is FAIL with class `compatibility` only when the app itself refuses the feature, because the browser context lacks a
  required capability, and no network violation was seen.
- The original status and reason are kept in the report.
- A FAIL caused by network traffic or a wrong result is never relabelled.

Control run: the synthetic host is added to `dom.securecontext.allowlist`. It is labelled and excluded from the totals: 10 PASS,
7 FAIL, 1 NOT APPLICABLE, 2 NOT RUN.
- With a secure context, Web Crypto, clipboard and Web Locks appear.
- Backup exports and verifies, and a restore in a fresh profile reproduces the same meta-address.
- The control FAILs are the harness's strict off-origin rule tripped by `CONNECT <b32>:443` requests from Firefox itself.
  - A script-free page with the allowlist also produces 1 such request per navigation; the app page produces 2.
  - Attributing the second one to same-origin image loads over https is an inference that was not isolated.

## The `.b32.i2p` DNS lookup (escalated; Fable investigation plus an independent skeptic)

Full write-up and tallies: [evidence/i2p-dns/](evidence/i2p-dns/FINDINGS.investigation.md).

- **Who sends it.** Firefox's parent process, on the main thread. It requests the host's HTTPS record (DNS type 65) after
  `http-on-opening-request` and before the channel resolves its proxy, so the proxy setting never applies.
  - All 116 resolver requests in the Firefox sessions show this, and 49 of 49 in the reruns.
  - It is switched by `dom.security.https_first`: 0 lookups in 240 navigations with it off. Yet no load was ever upgraded.
  - `dom.security.https_first_for_unknown_suffixes=true` nearly removed it. The most likely source is HTTPS-First's handling
    of unknown suffixes such as `.i2p`. The exact call site is unproven.
- **Not the app.** A script-free page reproduces it at the same rate (stock prefs: minimal page 14/20 sessions, app page 11/20).
  On first navigations the packet left 6 to 572 ms before the first request reached the proxy.
- **When it happens:**
  - WebDriver navigations: about 5% (39/760; 34/720 in the reruns).
  - Bookmark-like loads: 9 lookups in 240 navigations.
  - Typing `http://…` in the address bar: 0 in 480 navigations.
  - Same-site script navigations: 0 in 230.
  - The real-world rate is unknown.
- **What stops it (user-side browser settings):**
  - `network.dns.native_https_query=false` with DNS over HTTPS off: 0 packets, reproduced.
  - `network.dns.disabled=true`: 0 DNS of any name, pages still load. It suits only a profile where all traffic goes through
    the proxy, and the proxy must be given as an IP address. "Weakens nothing" is unverified.
  - These do not stop it:
    - prefetch, predictor and speculative-connection settings;
    - ECH, Alt-Svc and HTTPS-RR upgrade;
    - `network.trr.mode=5`.
- **Tor Browser 16.0.4:** 0 packets and 0 type-65 requests for the name in 60 sessions. As shipped, it rewrites the proxy to SOCKS
  and blocks local lookups with `network.dns.disabled`.
- **App side:** nothing can prevent it. The lookup happens before the first response byte, so no markup or header could act on
  it.
- **Side observation:** stock Firefox also resolves and connects directly to `firefox.settings.services.mozilla.com`, bypassing
  the proxy, in every session without `network.dns.disabled`. That is Firefox background traffic, not the app.

## What this means for a user who runs their own I2P router (not tested here)

1. **The browser profile is the user's responsibility.** Use http and ssl proxy to the router, no direct fallback, and handle DNS
   explicitly (for example `network.dns.native_https_query=false`, or `network.dns.disabled=true` for a profile where everything
   goes through the proxy). A stock Firefox profile can leak the eepsite name to the system resolver.
2. **Expect a non-secure context on an http eepsite.** The things that require Web Crypto do not work there:
   - encrypted backup, restore and the browser vault;
   - Web Locks wallet flows;
   - clipboard and camera.
   
   The app says so. Recovery has to happen in a secure context; the options are outside GhostPay:
   - a user-set allowlist for that host (shown to work in the control run, with a trust implication the user must accept);
   - Tor Browser on an onion address;
   - a local copy of the static files.
   
   GhostPay must not add an app-side workaround.
3. **RPC endpoints need an outproxy.** They are reached through the router's outproxy, which sees the destination host.
   GhostPay does not and cannot configure this.
4. **Do not select the "Tor Browser" scan transport** in an I2P browser; that would be a false declaration. The only egress option
   that exists is "local proxy" with a user-run forwarder.

## Existing I2P-related code (owner decisions, not changed here)

- `packages/net-transport` has an `i2p-outproxy` profile, which is Node-only. `apps/web` imports only the browser subpath, so the
  web app does not use it.
- The portable hosting kit generates eepsite and server-tunnel configuration (`tools/portable-hosting-kit/src/adapters/i2p*.mjs`).
  This is OD-4 in NETWORK_FINDINGS.md.
- `.github/workflows/hosting-kit.yml` installs `i2pd` in CI to validate the generated configuration. This is OD-9.

## Limitations

- Plain Firefox ESR only, with the geckodriver prefs listed above.
- No I2P router, no b32/b33 resolution, no real eepsite, no outproxy, no latency or reliability data.
- No I2P browser bundle; whether such bundles preconfigure a secure-context allowlist or DNS settings is not verified.
- One synthetic host and one build. The observer does not model a router's header rewriting or address helpers.
- The DNS attribution rests on log position, record type and pref on/off runs, not a symbolised stack.

What can be supported: the static artifact loads, and its flows that do not need Web Crypto work, through an HTTP proxy at a
`*.b32.i2p` origin in Firefox ESR. Backup, recovery and wallet flows do not work there, and the app says so. Any claim that
GhostPay "works over I2P" is unsupported.
