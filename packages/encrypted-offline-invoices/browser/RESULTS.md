# P04 browser qualification results (Chromium only)

- Date: 2026-12-03T10:15:08.807Z
- Chromium version (browser.version()): 158.0.8127.36
- Commit: ba821eebed4feed2dacfd442ddd006e20894455e
- Command: `node packages/encrypted-offline-invoices/browser/qualify.mjs` (bundle built with vite into a non-committed dir; served via Playwright route handler on https://p04.harness.test/, no real network)
- Overall: **PASS**
- Checks per pass: desktop-online-after-load 59, desktop-offline 59, mobile-emulated-pixel7-cpu4x-offline 59 (rows marked N/A are recorded, not evidence)

> Mobile rows are **Playwright device emulation (Pixel 7 profile) plus CDP CPU throttling 4x on desktop hardware**. This is NOT a physical device: real phone CPU, thermal throttling, memory pressure, OS-level background kill and mobile browser differences are not measured.

## Per-check results

| Check | desktop-online-after-load | desktop-offline | mobile-emulated-pixel7-cpu4x-offline |
|---|---|---|---|
| none:prepare | PASS | PASS | PASS |
| none:export-url/file/qr | PASS | PASS | PASS |
| none:payload-digest-matches-preview | PASS | PASS | PASS |
| none:open | PASS | PASS | PASS |
| none:canonicalDigest-equal | PASS | PASS | PASS |
| none:file-import-open-same-digest | PASS | PASS | PASS |
| none:protection-reported | PASS | PASS | PASS |
| none:no-private-fields | PASS | PASS | PASS |
| none:within-30s-budget | PASS | PASS | PASS |
| none:tamper-rejected | PASS | PASS | PASS |
| bearer-key:prepare | PASS | PASS | PASS |
| bearer-key:export-url/file/qr | PASS | PASS | PASS |
| bearer-key:payload-digest-matches-preview | PASS | PASS | PASS |
| bearer-key:open | PASS | PASS | PASS |
| bearer-key:canonicalDigest-equal | PASS | PASS | PASS |
| bearer-key:file-import-open-same-digest | PASS | PASS | PASS |
| bearer-key:protection-reported | PASS | PASS | PASS |
| bearer-key:memo-round-trip | PASS | PASS | PASS |
| bearer-key:within-30s-budget | PASS | PASS | PASS |
| bearer-key:fragment-not-plaintext-memo | PASS | PASS | PASS |
| bearer-key:tamper-rejected | PASS | PASS | PASS |
| separate-secret:prepare | PASS | PASS | PASS |
| separate-secret:export-url/file/qr | PASS | PASS | PASS |
| separate-secret:payload-digest-matches-preview | PASS | PASS | PASS |
| separate-secret:open | PASS | PASS | PASS |
| separate-secret:canonicalDigest-equal | PASS | PASS | PASS |
| separate-secret:file-import-open-same-digest | PASS | PASS | PASS |
| separate-secret:protection-reported | PASS | PASS | PASS |
| separate-secret:memo-round-trip | PASS | PASS | PASS |
| separate-secret:within-30s-budget | PASS | PASS | PASS |
| separate-secret:fragment-not-plaintext-memo | PASS | PASS | PASS |
| separate-secret:tamper-rejected | PASS | PASS | PASS |
| separate-secret:wrong-passphrase | PASS | PASS | PASS |
| separate-secret:missing-passphrase | PASS | PASS | PASS |
| lock-epoch-bump-during-prepare:STALE_SESSION | PASS | PASS | PASS |
| lock-only-no-epoch-change-during-prepare:no-artifact | PASS | PASS | PASS |
| abort-during-prepare:CANCELLED | PASS | PASS | PASS |
| legacy:plain:digest-equals-node | PASS | PASS | PASS |
| legacy:plain:fiat_quote+memo | PASS | PASS | PASS |
| legacy:encrypted:digest-equals-node | PASS | PASS | PASS |
| legacy:encrypted:fiat_quote+memo | PASS | PASS | PASS |
| legacy:passphrase:digest-equals-node | PASS | PASS | PASS |
| legacy:passphrase:fiat_quote+memo | PASS | PASS | PASS |
| timing:* (each protection/N succeeds within 30 s) | PASS (4) | PASS (4) | PASS (4) |
| no-navigation:href-unchanged | PASS | PASS | PASS |
| no-navigation:history-length-unchanged | PASS | PASS | PASS |
| no-navigation:hash-empty | PASS | PASS | PASS |
| network:only-harness-document-and-bundle | PASS | PASS | PASS |
| network:zero-requests-during-runP04 | PASS | PASS | PASS |
| navigation:single-frame-navigation | PASS | PASS | PASS |
| navigation:document-referrer-empty | N/A (no navigation) | N/A (no navigation) | N/A (no navigation) |
| env:secure-context+subtle | PASS | PASS | PASS |
| page:no-uncaught-errors | PASS | PASS | PASS |
| interop-chromium-to-node:none | PASS | PASS | PASS |
| interop-chromium-to-node:bearer-key | PASS | PASS | PASS |
| interop-chromium-to-node:separate-secret | PASS | PASS | PASS |

## Timings (median of N reps, ms; prepare = sign+encode(+scrypt), open = decode+decrypt+verify(+scrypt))

| Protection | scrypt N | Desktop prepare | Desktop open | Mobile-emu(4x) prepare | Mobile-emu(4x) open | Mobile max (prep/open) |
|---|---|---|---|---|---|---|
| none | n/a | 3 | 1 | 16 | 11 | 18/11 |
| bearer-key | n/a | 2 | 2 | 15 | 11 | 21/20 |
| separate-secret | 2^15 | 193 | 195 | 713 | 654 | 767/744 |
| separate-secret | 2^17 | 678 | 622 | 2415 | 2450 | 3187/2601 |

Reps: desktop 3, mobile-emu 3. The 30 s operation budget is a pass/fail bound; all other numbers are measurements.

## JS heap (`performance.memory`, Chromium-only, coarse)

| Pass | performance.memory available | usedJSHeap at end | totalJSHeap | peak during timing loops (last timing row) |
|---|---|---|---|---|
| desktop-online-after-load | true | 9.5 MB | 9.5 MB | 9.5 MB |
| desktop-offline | true | 9.5 MB | 9.5 MB | 9.5 MB |
| mobile-emulated-pixel7-cpu4x-offline | true | 9.5 MB | 9.5 MB | 9.5 MB |

## Request log summary

| Pass | Total requests | Document+bundle | Others | During runP04 (after load) | location.href after |
|---|---|---|---|---|---|
| desktop-online-after-load | 2 | 2 | 0 | 0 | https://p04.harness.test/ |
| desktop-offline | 2 | 2 | 0 | 0 | https://p04.harness.test/ |
| mobile-emulated-pixel7-cpu4x-offline | 2 | 2 | 0 | 0 | https://p04.harness.test/ |

Requests observed (desktop pass): GET https://p04.harness.test/ [document]; GET https://p04.harness.test/harness.js [script]

No navigation occurs: the envelope is only passed to the provider in memory; `location.href`, `location.hash` and `history.length` are asserted unchanged, so `document.referrer` handling is N/A.

## Legacy interop (Node WebCrypto/scrypt <-> Chromium)

Node-produced `fiat_quote` envelopes (plain, encrypted, passphrase scrypt 2^15, signer key 7) are opened in the page and must match Node's canonicalDigest (`keccak256:4960fc97d328634c4501...`); envelopes produced in the page by the P04 provider (none, bearer-key, separate-secret) are opened in Node via invoice-schema `openFragment` and compared. See `legacy:*` and `interop-chromium-to-node:*` rows above.

## Not covered (BLOCKED)

| Target | Status | Reason |
|---|---|---|
| Firefox | BLOCKED | Not installed in this environment; installing browsers is out of scope (no `playwright install`). |
| WebKit / Safari | BLOCKED | Not installed in this environment; installing browsers is out of scope. |
| Physical devices (iOS Safari, Android Chrome, low-end phones) | BLOCKED | No hardware available; Playwright emulation and CDP CPU throttling are not a physical device. |

## Environment notes

playwright module: /opt/node22/lib/node_modules/playwright (1.63.0)

User agents: Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.8127.36 Safari/537.36 ; Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.8010.12 Mobile Safari/537.36
