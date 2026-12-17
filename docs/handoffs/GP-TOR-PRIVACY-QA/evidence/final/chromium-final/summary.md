# Chromium session (Chromium results, not Tor Browser results)

## lean-bg (artifact /tmp/claude-0/s/514763226977/scratchpad/pages-lean-final/site, bg networking default, Chromium 158.0.8127.88)

| case | status | note |
|---|---|---|
| CH-LOAD | PASS | secureContext=true subtle=true wasm=object nav=9 |
| CH-ASSETS | PASS | all subresources same-origin |
| CH-IDLE | PASS | idle 10 s: no app or page requests and no non-origin observer record in the window |
| CH-NAV | PASS | 9 views reachable |
| CH-QR | PASS | QR drawn locally (inline SVG/canvas) |
| CH-INVOICE | PASS | invoice link created, copied and exported (.txt and payment request) |
| CH-BACKUP | PASS | encrypted keystore downloaded and verified in-app; passphrase and keys absent from the file |
| CH-RESTORE | PASS | backup restored in a fresh browser context; meta-address identical |
| CH-RPC-CONSENT | PASS | zero RPC attempts before the explicit Test; attempt appears only after it; none after the URL was cleared |
| CH-CERT-NOT-BLANKET | PASS | untrusted certificate still rejected: the test plumbing is not a blanket certificate bypass |
| CH-LOCK | PASS | lock cleared keys; seller-only view refused; silence after lock |
| CH-NET-OFFORIGIN | PASS | 0 off-origin requests by the app before consent: Playwright page requests and net-log app-initiated requests show none, and every observer r... |
| CH-STRACE | PASS | 0 direct-connection / DNS / unlisted-loopback findings under strace -f; every connect() went to the SOCKS observer |
| CH-NETLOG | PASS | net-log parsed for initiator classification |
| CH-CSP-CONSOLE | PASS | informational: console errors/warnings captured |

background (Chromium-internal): 127.0.0.1:9x3, redirector.gvt1.com:443x1; unexplained observer records: 0; strace findings: 0; control flags bypass: true; CSP console positive control seen: true

## full-bg (artifact /tmp/claude-0/s/514763226977/scratchpad/full-dist-final, bg networking default, Chromium 158.0.8127.88)

| case | status | note |
|---|---|---|
| CH-LOAD | PASS | secureContext=true subtle=true wasm=object nav=12 |
| CH-ASSETS | PASS | all subresources same-origin |
| CH-IDLE | PASS | idle 10 s: no app or page requests and no non-origin observer record in the window |
| CH-NAV | PASS | 12 views reachable |
| CH-QR | PASS | QR drawn locally (inline SVG/canvas) |
| CH-INVOICE | PASS | invoice link created, copied and exported (.txt and payment request) |
| CH-BACKUP | PASS | encrypted keystore downloaded and verified in-app; passphrase and keys absent from the file |
| CH-RESTORE | PASS | backup restored in a fresh browser context; meta-address identical |
| CH-RPC-CONSENT | PASS | zero RPC attempts before the explicit Test; attempt appears only after it; none after the URL was cleared |
| CH-CERT-NOT-BLANKET | PASS | untrusted certificate still rejected: the test plumbing is not a blanket certificate bypass |
| CH-LOCK | PASS | lock cleared keys; seller-only view refused; silence after lock |
| CH-NET-OFFORIGIN | PASS | 0 off-origin requests by the app before consent: Playwright page requests and net-log app-initiated requests show none, and every observer r... |
| CH-STRACE | PASS | 0 direct-connection / DNS / unlisted-loopback findings under strace -f; every connect() went to the SOCKS observer |
| CH-NETLOG | PASS | net-log parsed for initiator classification |
| CH-CSP-CONSOLE | PASS | informational: console errors/warnings captured |

background (Chromium-internal): redirector.gvt1.com:443x1, 127.0.0.1:9x3; unexplained observer records: 0; strace findings: 0; control flags bypass: true; CSP console positive control seen: true

## lean-nobg (artifact /tmp/claude-0/s/514763226977/scratchpad/pages-lean-final/site, bg networking Playwright-disabled, Chromium 158.0.8127.88)

| case | status | note |
|---|---|---|
| CH-LOAD | PASS | secureContext=true subtle=true wasm=object nav=9 |
| CH-ASSETS | PASS | all subresources same-origin |
| CH-IDLE | PASS | idle 10 s: no app or page requests; 2 non-origin observer record(s) in the window, all to hosts the net-log shows as browser-initiated (Chro... |
| CH-NAV | PASS | 9 views reachable |
| CH-QR | PASS | QR drawn locally (inline SVG/canvas) |
| CH-INVOICE | PASS | invoice link created, copied and exported (.txt and payment request) |
| CH-BACKUP | PASS | encrypted keystore downloaded and verified in-app; passphrase and keys absent from the file |
| CH-RESTORE | PASS | backup restored in a fresh browser context; meta-address identical |
| CH-RPC-CONSENT | PASS | zero RPC attempts before the explicit Test; attempt appears only after it; none after the URL was cleared |
| CH-CERT-NOT-BLANKET | PASS | untrusted certificate still rejected: the test plumbing is not a blanket certificate bypass |
| CH-LOCK | PASS | lock cleared keys; seller-only view refused; silence after lock |
| CH-NET-OFFORIGIN | PASS | 0 off-origin requests by the app before consent: Playwright page requests and net-log app-initiated requests show none, and every observer r... |
| CH-STRACE | PASS | 0 direct-connection / DNS / unlisted-loopback findings under strace -f; every connect() went to the SOCKS observer |
| CH-NETLOG | PASS | net-log parsed for initiator classification |
| CH-CSP-CONSOLE | PASS | informational: console errors/warnings captured |

background (Chromium-internal): accounts.google.com:443x5; unexplained observer records: 0; strace findings: 0; control flags bypass: true; CSP console positive control seen: true
