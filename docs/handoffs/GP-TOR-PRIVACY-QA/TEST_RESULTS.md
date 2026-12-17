# Test results

Final campaign run on 2026-12-09.
- Harness commit `363fe3fb` (lane branch with main `1366f40c` merged). The tree was clean before and after every run.
- Artifacts were built from that commit:
  - lean Pages site (`scripts/pages/build-pages.sh`): `index.html` sha256 `98f400ec63b25ea592a0e230ef75b15c843213dfccb76717d7c13c8bb20b3fd2`;
  - full web build (`npm run build -w @ghostpay/web`): `index.html` sha256 `6f62688396c38dcd3ab227850eeedf3fd9c8b90f545d4ece07c4ba780d47e5a4`.
- Both have no deployment manifest, so payments are disabled on every chain, as in the published demo.
- Re-check after merging main `27b2acd0` (lane head `dbac9d10`). That merge changed only dormant P13 `future/` code and tests. The
  rebuilt lean site is byte-identical to the tested one except for the `ghostpay-build` commit stamp in `index.html`, `help.html`,
  `privacy.html` and `build-info.json`.
- Redacted run reports, digests and the redaction log are in [evidence/final/](evidence/final/INDEX.md).

Status words: PASS, FAIL, BLOCKED, NOT RUN, NOT APPLICABLE. Control cases prove that a detector works; they are never counted as
qualification passes. A browser that was not run is NOT RUN or BLOCKED, never a pass.

What these runs can and cannot show:
- They test the browser against a local test-only SOCKS observer standing in for Tor, with synthetic hosts and synthetic data.
- They say nothing about the real Tor or I2P networks.
- They are not a claim of anonymity or of resistance to fingerprinting or transaction tracing.

## Tor Browser 16.0.4 (Firefox base 153.9.0, build 20261207140000)

- Signed archive verified with gpg; archive sha256 `8c2a2a21…121855`; geckodriver 16.0.4 `edb94517…739d7c`.
- Two origins: a synthetic v3 `.onion` over http, and a synthetic HTTPS Pages-style origin (`pages-https`).
- Each security level is set through the browser's own slider and verified as `security_custom=false`.
- Prefs written by WebDriver automation are neutralized and restored from the default branch. The residual security-class pref
  difference is 0 at every level. One automation pref is kept and disclosed: `dom.file.createInChild` (file uploads).

| Case | Standard | Safer | Safest |
|---|---|---|---|
| TB-PREFS (pref diff, no residual security-class change) | PASS | PASS | PASS |
| TB-LOAD, TB-ASSETS (all subresources same-origin) | PASS | PASS | PASS (no JavaScript: static fallback only) |
| TB-CSP, TB-CSP-RESTORE (policy present, no violations) | PASS | PASS | NOT APPLICABLE |
| TB-NAV (every view, no alerts, no off-origin request) | PASS | PASS | NOT APPLICABLE |
| TB-INVOICE, TB-IMPORT (create, export, re-import a request) | PASS | PASS | NOT APPLICABLE |
| TB-QR, TB-QR-DECODE (local SVG QR decodes to the exact link) | PASS | PASS | NOT APPLICABLE |
| TB-QR-IMAGE (import a QR from an image) | **FAIL** | **FAIL** | NOT APPLICABLE |
| TB-BACKUP, TB-RESTORE (encrypted keystore, clean-profile restore) | PASS | PASS | NOT APPLICABLE |
| TB-OFFLINE (recovery with the network cut) | PASS | PASS | NOT APPLICABLE |
| TB-WALLET ("No browser wallet found.", no provider request) | PASS | PASS | NOT APPLICABLE |
| TB-UNSUPPORTED (camera and garbage-file refusal text) | PASS | PASS | NOT APPLICABLE |
| TB-LOCK (lock clears keys, then silence) | PASS | PASS | NOT APPLICABLE |
| TB-RPC-CONSENT (0 RPC before Test, 0 after clearing) | PASS | PASS | NOT APPLICABLE |
| TB-IDLE (idle lock at 60 s, no network activity) | PASS | PASS | NOT APPLICABLE |
| TB-DIRECT, TB-DNS (strace: no direct connection, no local DNS) | PASS | PASS | PASS |

Totals:
- Onion origin (`20261209T110756Z-final-tb-onion`) and pages-https (`20261209T112132Z-final-tb-pages-https`) are identical:
  - Standard: 20 PASS / 1 FAIL;
  - Safer: 20 PASS / 1 FAIL;
  - Safest: 5 PASS / 16 NOT APPLICABLE.
- Full artifact, pages-https, Standard (`20261209T113635Z-final-tb-full`): 20 PASS / 1 FAIL. NAV visited all 12 views of the full build.

Network observations in every Tor Browser session:
- 0 off-origin app connections, 0 connections under another isolation key, 0 unattributed connections and 0 strace findings.
- The only browser-internal connection was `securedrop.org:443` (the browser's OnionAlias update, refused by the observer).
- On pages-https the RPC host was contacted only after the explicit Test click; it answered `eth_chainId` and the app showed
  "Connected". There were 0 attempts after the URL was cleared.

Controls (onion and pages-https, at all three levels; excluded from totals):
- CSP detector: works.
- A proxied connection: not flagged.
- Direct-connect mutation and DNS mutation: detected, and TB-DIRECT / TB-DNS turn to FAIL.
- `network.proxy.type=0` mutation: ineffective. Tor Browser forces the proxy type back to 1; this is an observation, not a
  detector result.

The only FAIL is TB-QR-IMAGE. Tor Browser randomizes canvas readback (an all-black canvas read back as random values), so the
jsQR decode of an imported image fails. The app then says "No QR code was found in that image." Firefox ESR accepts the same image.
- This is a compatibility finding, not a privacy leak.
- The fix is on the app side (detect randomized readback and say so); see NETWORK_FINDINGS.md.
- No fingerprinting protection was weakened to obtain a pass.

## Firefox ESR 153.9.0 (comparison only, not Tor Browser)

Firefox has no isolation key. Background traffic is attributed only to exact host:port destinations seen in an idle-browser
baseline; anything else is "unattributed" and fails closed.

| Run | Result | FAILs |
|---|---|---|
| pages-https with controls (`20261209T113928Z-final-ff-pages-https`) | 19 PASS / 2 FAIL | FF-NAV, FF-IDLE: unattributed Firefox background connections (`safebrowsing.googleapis.com:443`, `aus5.mozilla.org:443`), all refused. Not shown to be the app. |
| localhost (`20261209T114254Z-final-ff-localhost`) | 18 PASS / 2 FAIL / 1 NOT APPLICABLE | FF-INVOICE, FF-IDLE: same background hosts. FF-QR-IMAGE NOT APPLICABLE (the app refuses non-HTTPS invoice links). |

- FF-QR-IMAGE PASS on pages-https: the image that fails in Tor Browser decodes in Firefox.
- FF-DIRECT and FF-DNS PASS: 4 strace findings, all in the idle baseline. Plain Firefox makes its own direct DNS and a direct
  Fastly connection while idle; Tor Browser does none of this.
- The Firefox DNS-mutation control is NOT DISCRIMINATING, because the mutated destination is already in the idle baseline. So FF-DNS
  PASS rests on the baseline comparison only.

## Chromium 158.0.8127.88 (Playwright build in /opt/pw-browsers; not Tor Browser)

Socket-level session through the SOCKS observer, with loopback also proxied, under `strace -f`, and the net-log parsed for request
initiators. All three variants pass 15/15 (`chromium-final`):
- lean with Chromium background networking left on;
- full artifact with background networking on (12 views);
- lean with Playwright's background-networking-off arguments.

Cases: CH-LOAD, ASSETS, IDLE, NAV, QR, INVOICE, BACKUP, RESTORE (fresh context), RPC-CONSENT, CERT-NOT-BLANKET, LOCK, NET-OFFORIGIN,
STRACE, NETLOG, CSP-CONSOLE.
- 0 off-origin app requests before consent: the page tracker, the net-log and the observer agree, with 0 unexplained observer
  records.
- RPC: 0 attempts before Test (also after typing the URL); 1 after Test; 0 in the 6 s after clearing.
- An http `.onion` RPC URL is rejected without a request.
- A second, untrusted certificate is still refused, so the test plumbing is not a blanket certificate bypass.
- Chromium's own background traffic is classified from the net-log initiator, not counted as app traffic:
  `redirector.gvt1.com:443`, and `accounts.google.com:443` with Playwright's defaults.

## WebKit and physical devices

- WebKit: BLOCKED locally (not installable here). Existing evidence on main: mobile-browser-qualification run 48225794769 at
  `58f1adee`, emulated devices, 60 passed per job. That run is Chromium/WebKit device emulation, not a physical device and not
  Tor Browser.
- Physical Android or iOS devices: BLOCKED (none attached). Tor Browser for Android was not run.

## Native stress (`stress-final`, Chromium unless stated; 7 of 7 steps PASS)

| Step | Result |
|---|---|
| ST-LAUNCH-CYCLES (50 launch/load/close) | Medians: launch 296.5 ms, load 505 ms, close 188 ms. Heap median 5.59 MB (range 5.39 to 6.01), slope +1,192 B per cycle. 0 leftover processes, 0 pending requests, 0 unauthorized. |
| ST-CONCURRENT-OFFLINE (5 tabs, offline/online toggles) | 100/100 invoices; 0 requests attempted while offline. Offline is context-wide: one window across 5 tabs. |
| ST-FREEZE-RESUME (50 frozen/active cycles during an in-flight RPC) | exactly 1 request, no retry; page recovered and a second Test connected |
| ST-STORAGE-QUOTA | localStorage and sessionStorage filled to quota. Settings fall back to this tab with the truthful notice; invoice and backup still work; the vault record is unchanged. IndexedDB quota sub-check: NOT RUN (could not be induced). |
| ST-INTERRUPTED-DOWNLOAD | denied downloads, then a valid keystore that verified in-app. Observation: the status still reads "Encrypted keystore downloaded" after the browser cancelled, although the app also says the backup is unverified. |
| ST-REVOKE-IN-FLIGHT (5 revocations during an in-flight RPC) | 0 "Connected" shown; 0 further requests or connections |
| ST-TOR-LAUNCH-CYCLES (Tor Browser, 10 launch/quit) | Medians: launch 4,526 ms, load 790 ms, quit 2,436 ms. 0 leftover processes, 0 app violations, pref diff PASS 10/10. |

## Seeded fuzz and model stress (`apps/web/src/lib/*.torqa.test.ts`)

Scale 50, base seed 20261209 (stress seed 20261409), 28 properties. Report:
[evidence/torqa-fuzz-report-scale50.json](evidence/torqa-fuzz-report-scale50.json). None of the target source files changed
between `b40f2eca` and the merged head.

| Campaign | Cases | Requested |
|---|---|---|
| Configuration and input (URL validators, onion, retention, planScan) | 148,501 | 50,000 |
| Consent and cancellation (guard sequences, scheduler) | 21,500 | 20,000 |
| Storage and session | 25,000 | 20,000 |
| Network faults | 10,000 | 10,000 |
| Model stress operations | 10,000 | 10,000 |

Stress results:
- 0 unauthorized calls, 0 fulfilled after revocation and 0 pending promises at the end.
- Heap growth at the four quarter checkpoints stayed between 842 and 972 KB, with no growth trend.

Every mutation check was caught. A first-byte-only onion checksum mutation survived once; the property was strengthened to
corrupt any byte.

One finding, TORQA-1 (low): it is held as `it.fails` and routed to #894. At scale 1 the suite gives 42 passed plus 1 expected
failure.

## Static artifact audit (`audit-final`)

| Artifact | Files | Size | FAIL | Observations |
|---|---|---|---|---|
| Lean Pages site | 18 | 2,839,697 bytes | 0 | 16 |
| Full web build | 21 | 3,478,353 bytes | 0 | 17 |

- Neither artifact has a service worker, WebAssembly, `eval`, source maps, remote fonts or analytics hosts.
- Neither contains a module from a stopped product.
- Observations only:
  - no SRI (all assets are same-origin);
  - no `frame-ancestors` (a meta CSP cannot set it on Pages);
  - stopped-product marker strings appear only as display text.
- Diff: 5 files only in full, 2 only in lean.

## I2P (bounded compatibility assessment; plain Firefox ESR; runtime I2P network NOT RUN)

Qualification on a synthetic `.b32.i2p` origin: 13 PASS / 6 FAIL / 1 NOT APPLICABLE / 1 NOT RUN.
- Five FAILs are compatibility results: the app itself refuses backup, restore, Web Locks wallet flows and offline recovery in a
  non-secure context, with truthful messages.
- One FAIL is browser-level DNS (Firefox, not the app).

See [I2P_ASSESSMENT.md](I2P_ASSESSMENT.md).

## Unit tests and checks for this lane

- Harness: `node --test scripts/qa/tor-privacy/*.test.mjs scripts/qa/tor-privacy/lib/*.test.mjs`: 144 pass, 0 fail.
- Requirement-ID checker: `node scripts/qa/tor-privacy/check-requirement-ids.mjs`: 80 lane-case tokens resolve.
- Review mutation checks, verified by adversarial verifiers:
  - Tor Browser harness logic: every mutant caught except an uncovered full-profile NAV mutant;
  - Chromium, stress and I2P logic: 26/26 mutants caught.
- Affected repository checks and hosted CI: see STATUS.md.
