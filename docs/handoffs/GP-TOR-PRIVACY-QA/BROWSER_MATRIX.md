# Browser matrix

Each engine is recorded separately. Ordinary Firefox and Chromium results are never reported as Tor Browser results. Final runs:
harness `363fe3fb`, lean artifact `98f400ec…`, full artifact `6f626883…`. Details: [TEST_RESULTS.md](TEST_RESULTS.md) and
[evidence/final/INDEX.md](evidence/final/INDEX.md).

## Engines

| Engine | Version and source | Status | Result |
|---|---|---|---|
| Tor Browser, Standard | 16.0.4 (Firefox 153.9.0 base, build 20261207140000); dist.torproject.org, gpg-verified | RUN (onion, pages-https, full artifact) | 20 PASS / 1 FAIL (TB-QR-IMAGE) on each origin |
| Tor Browser, Safer | same | RUN (onion, pages-https) | 20 PASS / 1 FAIL (TB-QR-IMAGE) |
| Tor Browser, Safest | same | RUN (onion, pages-https) | 5 PASS (prefs, load, assets, no direct connection, no local DNS) / 16 NOT APPLICABLE. JavaScript is off, so the app cannot run; only the static fallback shows. |
| Firefox ESR | 153.9.0, build 20261202012535; Mozilla-signed archive | RUN (pages-https, localhost) | 19 PASS / 2 FAIL; 18 PASS / 2 FAIL / 1 NA. The FAILs are unattributed Firefox background connections, which fail closed. Image QR import works. |
| Chromium | 158.0.8127.88; Playwright build in /opt/pw-browsers | RUN (lean with and without background networking, full) | 15/15 PASS in each variant |
| WebKit | not installable here | BLOCKED locally | Existing evidence: main run 48225794769 at `58f1adee`, emulated devices, 60 passed per job. Not physical, not Tor Browser. |
| Firefox with I2P HTTP proxy | Firefox ESR 153.9.0, synthetic `.b32.i2p` | RUN (bounded) | 13 PASS / 6 FAIL / 1 NA / 1 NOT RUN; see I2P_ASSESSMENT.md |
| Physical Android or iOS, Tor Browser for Android | no device attached | BLOCKED | none |

## Tor Browser compatibility, per feature

| Feature | Standard | Safer | Safest | Notes |
|---|---|---|---|---|
| Load, local assets, CSP | Works | Works | Static fallback only | 0 off-origin requests; no remote fonts or scripts |
| Navigation, invoice create/import, QR display | Works | Works | No | The QR is an inline SVG drawn locally |
| QR import from an image | **Fails** | **Fails** | No | Canvas readback is randomized, so decoding fails and the app says "No QR code was found". Paste and file import work. |
| Camera QR scan | Not available | Not available | No | `navigator.mediaDevices` is undefined; the app offers paste and image import instead |
| Encrypted keystore backup, clean-profile restore, offline recovery in an open tab | Works | Works | No | A fresh load while offline fails: there is no offline shell by design. Restore works in a tab that is already loaded. |
| Browser wallet | None detected | None detected | No | Truthful "No browser wallet found."; `window.ethereum` is undefined |
| Payments | Disabled | Disabled | No | The lean artifact has no deployment manifest, and the approved-origin check accepts https only, so an http onion origin is never approved |
| RPC settings | https only | https only | No | An http `.onion` RPC URL is rejected without a request. There are 0 requests before the explicit Test and 0 after clearing. |
| Idle lock | 60 s minimum works | Works | No | See STOR-TOR-VAULT-01: a browser-only vault counts as a verified backup, and Tor Browser is always in private browsing |

## Not covered

- Real Tor network, real onion service and real I2P router: out of scope by owner decision. Synthetic fixtures were used instead.
- Tor Browser for Android, iOS (Onion Browser), physical devices: BLOCKED.
- Wallet payment flows in any browser: payments are disabled in both artifacts, so these cannot be exercised.
