# I2P compatibility assessment 20261209T111508Z-i2p-ff

I2P COMPATIBILITY assessment only: no I2P router, no external service, no new app route. Plain Firefox ESR (NOT Tor Browser, NOT an I2P browser). A test-only HTTP proxy observer stands in for the user's own router proxy. RUNTIME I2P NETWORK QUALIFICATION: NOT RUN.

Synthetic host: 7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p (valid b32.i2p syntax: true). Browser: Firefox 153.9.0 (build 20261202012535), NOT Tor Browser. Artifact files: 18; "i2p" occurrences in the artifact: [{"file":"assets/index-Cdfq07Zl.js","count":2}].

Qualification totals (no securecontext pref): {"PASS":13,"FAIL":6,"NOT APPLICABLE":1,"NOT RUN":1}. Control run is excluded from all totals.

| case | qualification | control (not counted) | note |
|---|---|---|---|
| I2P-SECURE-CONTEXT | PASS | PASS | isSecureContext=false, crypto.subtle undefined, clipboard undefined, mediaDevices undefined; the app's "Secure browser context" row says "Failed" and ... |
| I2P-LOAD | PASS | PASS | secureContext=false subtle=false wasm=object |
| I2P-ASSETS | PASS | FAIL | all subresources same-origin; every app-isolated SOCKS connect targeted the app origin host and port |
| I2P-NAV | FAIL | FAIL | the app itself refuses this feature because the non-secure-context browser lacks a required capability (no-web-locks): "✖ Problem:This browser cannot ... |
| I2P-INVOICE | PASS | FAIL | invoice link created, copied (button feedback) and exported as .txt and payment-request file |
| I2P-COPY-FEEDBACK | PASS | PASS | navigator.clipboard is undefined; the page does not claim success and shows: "Anyone who has this link or its QR code can pay it. Anyone with the link... |
| I2P-QR | PASS | PASS | QR drawn locally in the page (inline SVG) |
| I2P-QR-DECODE | PASS | PASS | the invoice QR decodes to exactly the copied link only after the element is enlarged to 625x625; at its natural on-page size (352x352) jsqr could not ... |
| I2P-QR-IMAGE | NOT APPLICABLE | NOT APPLICABLE | the image was decoded and its text delivered, but the app refuses invoice links that are not HTTPS at its own host ("Use an exact GhostPay v1 fragment... |
| I2P-IMPORT | PASS | FAIL | payment-request file and pasted link both reviewed locally |
| I2P-BACKUP | FAIL | FAIL | the app itself refuses this feature because the non-secure-context browser lacks a required capability (no-web-crypto): "✖ Problem:This browser has no... |
| I2P-RESTORE | FAIL | FAIL | cannot run: I2P-BACKUP is refused by the app (no-web-crypto: "✖ Problem:This browser has no Web Crypto support."), so no keystore can exist here [was ... |
| I2P-RESTORE-EXTERNAL | FAIL | NOT RUN | the app itself refuses this feature because the non-secure-context browser lacks a required capability (no-web-crypto): "✖ Problem:This browser has no... |
| I2P-OFFLINE | FAIL | PASS | cannot run: I2P-BACKUP is refused by the app (no-web-crypto: "✖ Problem:This browser has no Web Crypto support."), so no keystore can exist here [was ... |
| I2P-WALLET | PASS | PASS | truthful no-wallet state; the page issued discovery only in-page; zero provider/network requests |
| I2P-UNSUPPORTED | PASS | FAIL | camera and malformed-input paths fail closed with a visible message |
| I2P-LOCK | PASS | PASS | wipe/lock cleared keys, seller-only views (Create invoice) refused, and 10 s of silence followed |
| I2P-RPC-CONSENT | PASS | PASS | zero RPC attempts before the explicit Test; the attempt appears only after it and was refused by the observer; none after the URL was cleared |
| I2P-TRANSPORT-UI | PASS | PASS | Settings offers scan transports [direct, tor-browser, local-proxy]; no I2P option exists in the app UI; I2P mentioned in Settings text: false |
| I2P-IDLE | NOT RUN | NOT RUN | the 60 s idle-lock case is not I2P-specific (no origin or secure-context dependence) and was not repeated here; see the Tor Browser runs |
| I2P-DNS | FAIL | - | 2 system DNS HTTPS query(ies) for the b32 host reached the system resolver during the session though only an HTTP proxy was configured; not in the idl... |

Proxy observer (qualification): {"app":146,"browser-internal":325,"other":0}; app records not http://host:80: ["CONNECT rpc.torqa-synthetic.example:443 [refused]","CONNECT rpc.torqa-synthetic.example:443 [refused]","CONNECT rpc.torqa-synthetic.example:443 [refused]"]; other destinations: []; browser-internal: ["ads.mozilla.org:443 [refused]","aus5.mozilla.org:443 [refused]","detectportal.firefox.com:80 [refused]","firefox-settings-attachments.cdn.mozilla.net:443 [refused]","firefox-settings.mozilla-backup.org:443 [refused]","firefox.settings.services.mozilla.com:443 [refused]","incoming.telemetry.mozilla.org:443 [refused]","location.services.mozilla.com:443 [refused]","push.services.mozilla.com:443 [refused]","safebrowsing.googleapis.com:443 [refused]"]
Strace findings (qualification): 4 (not in idle-browser baseline: 0); idle baseline findings: 2

## CONTROL (not a qualification pass): dom.securecontext.allowlist = 7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p
Totals (informational only): {"PASS":10,"FAIL":7,"NOT APPLICABLE":1,"NOT RUN":2}; proxy: {"app":175,"browser-internal":333,"other":0}; other destinations: []; strace findings not in idle baseline: 0

DNS queries seen in strace payloads (qualification):
- main: 7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p HTTPS x1
- main: cloudflare-dns.com HTTPS x2
- main: example.org A x47
- main: firefox.settings.services.mozilla.com A x3
- main: ipv4only.arpa A x45
- restore-external: 7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p HTTPS x1
- restore-external: cloudflare-dns.com HTTPS x1
- restore-external: example.org A x7
- restore-external: firefox.settings.services.mozilla.com A x1
- restore-external: ipv4only.arpa A x6
DNS cache (nsIDashboard) contains an .i2p name: ["restore-external:7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p"]

DNS queries seen in strace payloads (control (not counted)):
- main: cloudflare-dns.com HTTPS x1
- main: example.org A x53
- main: firefox.settings.services.mozilla.com A x3
- main: ipv4only.arpa A x51
- restore: 7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p HTTPS x1
- restore: cloudflare-dns.com HTTPS x1
- restore: example.org A x6
- restore: firefox.settings.services.mozilla.com A x1
- restore: ipv4only.arpa A x5
DNS cache (nsIDashboard) contains an .i2p name: ["restore:7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p"]

Pref diff vs Firefox default branch (qualification; geckodriver writes its own default prefs, NOT restored by this script): main: {"automation":93,"security":6,"other":2,"equal-to-default":9,"bookkeeping":31}; security-class: browser.contentblocking.category="standard" (default null), dom.forms.autocomplete.formautofill=true (default false), extensions.autoDisableScopes=0 (default 15), extensions.enabledScopes=5 (default null), geo.provider.testing=true (default null), security.certerrors.mitm.priming.enabled=false (default true) | restore-external: {"automation":93,"security":6,"other":2,"equal-to-default":9,"bookkeeping":31}; security-class: browser.contentblocking.category="standard" (default null), dom.forms.autocomplete.formautofill=true (default false), extensions.autoDisableScopes=0 (default 15), extensions.enabledScopes=5 (default null), geo.provider.testing=true (default null), security.certerrors.mitm.priming.enabled=false (default true)

Pref diff vs Firefox default branch (control (not counted); geckodriver writes its own default prefs, NOT restored by this script): main: {"automation":93,"security":7,"other":2,"equal-to-default":9,"bookkeeping":31}; security-class: browser.contentblocking.category="standard" (default null), dom.forms.autocomplete.formautofill=true (default false), dom.securecontext.allowlist="7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p" (default null), extensions.autoDisableScopes=0 (default 15), extensions.enabledScopes=5 (default null), geo.provider.testing=true (default null), security.certerrors.mitm.priming.enabled=false (default true) | restore: {"automation":93,"security":7,"other":2,"equal-to-default":9,"bookkeeping":31}; security-class: browser.contentblocking.category="standard" (default null), dom.forms.autocomplete.formautofill=true (default false), dom.securecontext.allowlist="7qgioqgc6b3xg6pp2xmtx7xoh5nlnempran7dcmtnkjxfoiqatba.b32.i2p" (default null), extensions.autoDisableScopes=0 (default 15), extensions.enabledScopes=5 (default null), geo.provider.testing=true (default null), security.certerrors.mitm.priming.enabled=false (default true)

## Watched prefs (qualification main session)
- dom.securecontext.allowlist = null (default null, user-set false)
- dom.securecontext.allowlist_onions = false (default false, user-set false)
- dom.securecontext.allow_http_localhost = null (default null, user-set false)
- dom.security.https_only_mode = false (default false, user-set false)
- dom.security.https_first = true (default true, user-set false)
- dom.security.https_first_pbm = true (default true, user-set false)
- network.proxy.type = 1 (default 5, user-set true)
- network.proxy.http = "127.0.0.1" (default "", user-set true)
- network.proxy.http_port = 37913 (default 0, user-set true)
- network.proxy.ssl = "127.0.0.1" (default "", user-set true)
- network.proxy.ssl_port = 37913 (default 0, user-set true)
- network.proxy.socks = "" (default "", user-set true)
- network.proxy.failover_direct = false (default true, user-set true)
- network.proxy.no_proxies_on = "" (default "", user-set true)
- network.proxy.allow_hijacking_localhost = false (default false, user-set false)
- network.dns.disabled = false (default false, user-set false)
- network.trr.mode = 0 (default 0, user-set false)
- privacy.resistFingerprinting = false (default false, user-set false)
- javascript.enabled = true (default true, user-set false)
- security.fileuri.strict_origin_policy = true (default true, user-set false)
- dom.disable_open_during_load = true (default true, user-set false)
