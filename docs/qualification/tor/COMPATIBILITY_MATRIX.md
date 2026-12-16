# Tor Browser compatibility matrix

Status: working draft by worker W1, 2026-12-16, branch `tor/w1-runtime-compat`, base `d428dff`.
Scope: Tor Browser compatibility only. GhostPay does not run, bundle or require a Tor service, an onion service or an
I2P service. Nothing here claims that Tor Browser anonymizes an on-chain payment. The public chain, the RPC provider and
the wallet see what they saw before.

## How to read this

Each cell is `classification [evidence tier] evidence ids`. A cell with no native evidence says so.

Classifications:

| Label | Meaning |
|---|---|
| fully supported | The feature works at this level, shown by native Tor Browser evidence for that exact feature and level. |
| supported with limitations | It works, and the limit is named in the cell. |
| safely unavailable | The browser does not offer it at this level, and GhostPay says so and keeps a way forward, with no unsafe fallback. |
| failed | A native run showed it not working or losing data. |
| not tested | No native evidence. The cell may name what non-native tests show about GhostPay's own logic. |

Evidence tiers. The tier decides how much a cell proves.

| Tier | What it is | Counts as Tor Browser evidence |
|---|---|---|
| `N-sim` | A real Tor Browser 16.0.4 binary (Gecko 153.9.0, Linux x86_64) in GitHub Actions, using a **simulated network**: a test SOCKS observer, a synthetic `.onion` name with no service, and a synthetic RPC. No live Tor circuit is involved. | Yes for browser behaviour (JavaScript engine, storage, security level, canvas protection). No for anything that depends on the Tor network. |
| `N-live` | Native Tor Browser on the live Tor network, run by the lead. | Yes. **None recorded yet. Every `N-live` cell is UNVERIFIED.** |
| `D` | Tor Project documentation, read by W1. | No. It says what Tor Browser is meant to do. |
| `X` | Node, jsdom or Chromium. | **No.** It shows GhostPay's own logic only. |

Rules used in this file:

- No cell is "fully supported" without `N-sim` or `N-live` evidence for that feature at that level.
- Every `N-sim` cell is UNVERIFIED on the live Tor network.
- A cell backed only by `X` is "not tested". The cell then says what the `X` test shows, so a reader can see the design
  without mistaking it for browser evidence.
- W1 did not start Tor Browser. The `N-sim` evidence below is the run and the PR artifacts the recon step read. W1 did
  not re-run them.

## Evidence key

| Id | Evidence | Tier |
|---|---|---|
| E1 | GitHub Actions run `48903717872`, workflow `tor-browser-compatibility.yml`, PR #999 head `5ae13a96`, 2026-12-12, success. Two jobs (`pages-https`, `onion`), levels Standard, Safer, Safest. Case ids `TB-*` below come from its summary. Standard and Safer: 20 to 21 cases PASS. Safest: 5 cases PASS (`TB-PREFS`, `TB-LOAD`, `TB-ASSETS`, `TB-DIRECT`, `TB-DNS`) and 16 NOT APPLICABLE because JavaScript is off. Harness loaded at run time from PR #916 commit `3cdf8c4f`. Read by the recon step, not re-run by W1. | N-sim |
| E2 | PR #986 native run (Tor Browser 16.0.4, Standard, private browsing, local SOCKS), `scripts/qualification/c07/tor/results-eae5cbe2.json`: 4 of 5 checks pass. After a same-profile restart the payment-attempt journal (IndexedDB `ghostpay-wallet-attempt-journal`) was empty and the app showed no warning. Cited by the recon step, not re-run by W1. | N-sim |
| E3 | PR #916 harness findings (`NETWORK_FINDINGS.md`): TB-F4 `navigator.mediaDevices` is undefined in Tor Browser desktop; ST-OBS-1 a cancelled download is not detected; a second download in one Safer session produced no new file (harness comment, UNVERIFIED by W1). | N-sim |
| E4 | Tor Project security-level documentation, saved by W1: Safer turns JavaScript off on sites that are not HTTPS; Safest turns it off by default on all sites. | D |
| E5 | Tor Project bug trackers (search only, not current official documentation): canvas readback may return blank or altered data until the user allows it. Current `getImageData` behaviour in 16.0.4 is **UNVERIFIED**. | D |
| X1 | `apps/web/src/lib/browserCapabilities/*.test.ts` (capability probes: fail-closed, hostile-input, property tests with fast-check, local-only AST scan). | X |
| X2 | `packages/qr-exchange/src/readers.readback.test.ts`; `apps/web/src/components/CameraImporter.readback.test.tsx` (altered or blocked pixel readback gives a truthful message). | X |
| X3 | `apps/web/src/components/CameraImporter.lifecycle.test.tsx` (camera unavailable gives the paste and file message). | X |
| X4 | `apps/web/src/lib/unavailableTagStore.test.ts`; `apps/web/src/lib/defaultServices.storage.test.ts` (no IndexedDB: tags fail closed with a message, no silent in-memory fallback). | X |
| X5 | `apps/web/src/lib/workerFactory.test.ts` (a refused worker gives one localized message). | X |
| X6 | `apps/web/src/torRuntimeAssumptions.test.ts` (no WebAssembly use, workers only from same-origin file URLs, no eval or inline script in the CSP). | X |
| X7 | `apps/web/src/components/downloadBlob.cancel.test.tsx` and `apps/web/src/components/Common.test.tsx` (the download helper gives no saved or cancelled signal; URL revoked after 1 s; a failed start is reported). | X |
| X8 | `apps/web/src/staticPages.tor.test.ts` (help, privacy and no-JavaScript pages: Tor section, shared-origin note, localStorage wording). `apps/web/e2e/tor-static-guidance.spec.ts` (Chromium with JavaScript off reaches the Tor section from the entry page). | X |
| X9 | `apps/web/src/textareaSpellcheck.test.ts` (every production text area sets `spellCheck={false}`). | X |
| X10 | `scripts/recovery/seller-keystore-recover.test.mjs` and `scripts/recovery/stealth-export-recover.test.mjs` under Node: 41 of 41 pass on this branch. | X |

## Matrix

### A. Delivery and static pages

| Feature | Standard | Safer | Safest |
|---|---|---|---|
| App loads from an HTTPS origin | fully supported [N-sim] E1 `TB-LOAD`, `TB-ASSETS`, `TB-CSP` PASS on `pages-https` | fully supported [N-sim] E1 same cases PASS | safely unavailable [N-sim] E1: JavaScript is off, the no-JavaScript page loads (`TB-LOAD`, `TB-ASSETS` PASS), 16 app cases NOT APPLICABLE; E4 |
| App loads from an `http` `.onion` origin | supported with limitations [N-sim] E1 `onion` job PASS; the `.onion` name is synthetic and has no service, so a real onion service is UNVERIFIED | supported with limitations [N-sim] E1 `onion` job PASS. E4 says Safer turns JavaScript off on non-HTTPS pages, yet E1 saw it run on the `http` `.onion` in 16.0.4. The reason is UNVERIFIED. Do not rely on it | safely unavailable [N-sim] E1, E4 |
| No-JavaScript entry page links to the Tor Browser guidance | not tested (applies at Safest; at Standard the app runs) | not tested | not tested. `N-sim` `TB-LOAD` shows the entry page loads at Safest, but nothing native clicked through to the guidance. X8 shows the link and the text exist, and a Chromium JavaScript-off run follows the link (not Tor evidence) |
| Static help and privacy pages (storage wording, shared-origin note, Tor section) | not tested. X8 | not tested. X8 | not tested. X8. Reachable by plain links, with no script |
| Content-Security-Policy enforced | fully supported [N-sim] E1 `TB-CSP`, `TB-CSP-RESTORE` PASS | fully supported [N-sim] E1 same | safely unavailable [N-sim] E1: cases NOT APPLICABLE |

### B. Browser runtime features

| Feature | Standard | Safer | Safest |
|---|---|---|---|
| Web Crypto (SHA-256, AES-GCM, scrypt N=2^17 on the main thread) | fully supported [N-sim] E1 `TB-BACKUP`, `TB-RESTORE` (keystore encrypt and decrypt) PASS. Probe logic: X1 | supported with limitations [N-sim] E1 `TB-BACKUP`, `TB-RESTORE` PASS. No timing assertion exists for scrypt with the JIT off, so speed is UNVERIFIED | safely unavailable [N-sim] E1 (JavaScript off) |
| Web Worker (scanner) | not tested. Scan stops before the network in E1. X5: a refused worker gives one localized message instead of a generic error | not tested. X5 | safely unavailable [N-sim] E1 (JavaScript off) |
| WebAssembly | not tested. GhostPay does not use it, so no flow depends on it; the CSP has no `wasm-unsafe-eval`. X6 | not tested. Same. Tor Browser's WebAssembly behaviour at Safer is UNVERIFIED | safely unavailable [N-sim] E1 |
| Service worker, offline shell | not tested. Absent by design (E3 `TB-F5`: no offline shell) | not tested. Same | safely unavailable [N-sim] E1 |
| Capability detection (local, never transmitted) | not tested. X1: probes are pure, take injected globals, return closed codes only, and a source scan finds no network or identifier reads. The module is **parked**: not mounted in the UI and absent from the built artifact, so it has no runtime effect. It is a tested building block. A consumer could mount it only on a user action, never at startup, because its canvas probe can prompt in Tor Browser (UNVERIFIED natively, E5) | not tested. X1 | not tested. Needs JavaScript, so it cannot run |

### C. Storage and recovery

| Feature | Standard | Safer | Safest |
|---|---|---|---|
| localStorage (settings, direct-sweep attempt record) | supported with limitations [N-sim] E2: a localStorage canary was written and was gone after a same-profile restart, with private browsing on. Treat as session-only. Privacy page now says localStorage (X8) | not tested | safely unavailable [N-sim] E1 |
| IndexedDB (vault, tags, reconciliation, payment-attempt journal) | supported with limitations [N-sim] E2: works in the session, erased by a restart | not tested | safely unavailable [N-sim] E1 |
| Tags when IndexedDB is missing | not tested. X4: tags fail closed with a message, no silent in-memory fallback | not tested. X4 | safely unavailable [N-sim] E1 |
| Payment-attempt journal after a same-profile restart | **failed** [N-sim] E2: journal empty, no warning shown. Owner of the fix: W2 (ephemeral-storage notice and encrypted export). Not changed by W1 | not tested | safely unavailable [N-sim] E1 |
| Restore into a fresh profile from the downloaded keystore | fully supported [N-sim] E1 `TB-RESTORE`, `TB-OFFLINE` PASS | fully supported [N-sim] E1 same | safely unavailable [N-sim] E1. Recovery without the app: the saved keystore with the Node recovery scripts, outside the browser. X10 (Node only, not browser evidence) |
| Erasure by New Identity, a private session or cleared site data is stated | not tested. X8: help section names the vault, tags, reconciliation and attempt records | not tested. X8 | not tested. X8 (static page, no script) |

### D. Files and clipboard

| Feature | Standard | Safer | Safest |
|---|---|---|---|
| Blob download (keystore) | fully supported [N-sim] E1 `TB-BACKUP` PASS | supported with limitations [N-sim] E1 `TB-BACKUP` PASS; E3 reports a second download in one session produced no new file (UNVERIFIED by W1) | safely unavailable [N-sim] E1 |
| Detecting a cancelled or interrupted download | supported with limitations [N-sim] E3 ST-OBS-1: the page cannot tell. GhostPay never treats the click as "saved". X7 | supported with limitations. Same. E3, X7 | safely unavailable [N-sim] E1 |
| File input (restore, request file, image) | fully supported [N-sim] E1 `TB-IMPORT`, `TB-RESTORE` PASS | fully supported [N-sim] E1 same | safely unavailable [N-sim] E1 |
| Clipboard write and paste | not tested. Probes only check that the API exists and never read the clipboard (X1) | not tested | safely unavailable [N-sim] E1 |

### E. QR codes

| Feature | Standard | Safer | Safest |
|---|---|---|---|
| QR display (inline SVG) | fully supported [N-sim] E1 `TB-QR` PASS. Density about 2.8 px per module (E3 `TB-F7`, information) | fully supported [N-sim] E1 `TB-QR` PASS | safely unavailable [N-sim] E1 |
| QR import from a PNG image (8-bit RGB or RGBA, not interlaced; no canvas) | fully supported [N-sim] E1 `TB-QR-IMAGE` PASS on `pages-https`; NOT APPLICABLE on `onion` (an `http` origin refuses a non-HTTPS invoice link) | fully supported [N-sim] E1 same | safely unavailable [N-sim] E1 |
| QR import from other image types (canvas readback) | not tested. When readback is altered or blocked, GhostPay now says so and points to a PNG or pasted text (X2). Current Tor Browser readback behaviour is UNVERIFIED (E5). This check is a third canvas read in the artifact: a synthetic 8 by 8 drawing on a fresh canvas, made only after a user-chosen image gave no QR, touching no user pixels. It may itself trigger a Tor Browser canvas prompt, UNVERIFIED natively (E5) | not tested. X2, E5. Same synthetic read | safely unavailable [N-sim] E1 |
| Camera scan | safely unavailable [N-sim] E3 `TB-F4`: `navigator.mediaDevices` is undefined. GhostPay shows the paste and file message (X3) | safely unavailable. Same | safely unavailable [N-sim] E1 |
| Paste an invoice link or QR text | fully supported [N-sim] E1 `TB-INVOICE`, `TB-IMPORT` PASS | fully supported [N-sim] E1 same | safely unavailable [N-sim] E1 |

### F. Network and wallet

| Feature | Standard | Safer | Safest |
|---|---|---|---|
| App requests stay on the app origin and use no direct or DNS path outside the browser | fully supported [N-sim] E1 `TB-DIRECT`, `TB-DNS` PASS, 0 off-origin SOCKS connections. Covers the tested flows only | fully supported [N-sim] E1 same | fully supported [N-sim] E1 `TB-DIRECT`, `TB-DNS` PASS. No app code runs at Safest, so this shows only that loading the page made no direct or DNS connection |
| HTTPS RPC through the browser | supported with limitations [N-sim] E1 `pages-https` positive control against a synthetic RPC. Real providers through real exits, rate limits and latency are UNVERIFIED | supported with limitations. Same | safely unavailable [N-sim] E1 |
| WebSocket | not tested. Not used by GhostPay | not tested. Same | safely unavailable [N-sim] E1 |
| Browser wallet extension | safely unavailable [N-sim] E1 `TB-WALLET`: the app shows "No browser wallet found." | safely unavailable. Same | safely unavailable [N-sim] E1 |

### G. Privacy hygiene of the page

| Feature | Standard | Safer | Safest |
|---|---|---|---|
| Spellcheck off on text areas that hold invoices, receipts or pasted QR text | not tested. X9: all 12 production text areas set `spellCheck={false}` | not tested. X9 | safely unavailable [N-sim] E1 |
| Shared `github.io` origin and camera-permission note | not tested. X8 | not tested. X8 | not tested. X8 (static page) |

## What this matrix does not show

- Any result on the live Tor network. All `N-sim` cells used a simulated network. `N-live`: UNVERIFIED everywhere.
- Any Tor Browser version other than 16.0.4, any platform other than Linux x86_64, Tor Browser for Android, Windows,
  macOS or a physical device.
- How Tor Browser answers canvas readback in 16.0.4 for formats other than 8-bit PNG (E5).
- Whether the synthetic canvas read that follows a no-QR image (a third canvas read in the artifact, F-W1-01) prompts or is altered in Tor Browser.
- Whether `http` `.onion` pages keep running JavaScript at Safer in other versions (E1 versus E4).
- Real RPC providers, rate limits, latency and loss through Tor exits.
- Time to derive a key (scrypt) with the JIT off at Safer.
- Fingerprinting of the page and any persistent identifier. W1 made no claim about either.
- Locales other than English under Tor Browser.

## Native cells the lead fills

The lead replaces a "not tested" or `N-sim` cell with an `N-live` cell only with a run id, the Tor Browser version and
level, and what was observed. A cell stays "not tested" until then. Suggested native checks that the `X` evidence
cannot replace:

1. Standard and Safer: import a JPEG, a WebP and a 16-bit PNG of an invoice QR. Record whether the new
   readback message appears and whether a canvas prompt appears (E5).
2. Safest: open `index.html`, follow "Tor Browser: security levels and recovery without the app", and confirm the help
   section and the privacy page open with JavaScript off.
3. Standard: open Scan with an RPC that answers, and confirm the scanner worker starts (X5 only proves the failure path).
4. Safer: time the keystore derive and unlock.
5. Standard: repeat the E2 restart check after W2's notice lands.
