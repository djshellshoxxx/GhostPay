# W1 evidence: Tor Browser runtime compatibility

Worker W1, 2026-12-16. Branch `tor/w1-runtime-compat`, base `main` `d428dffc57472149bf64bfced016965a972e3b7a`.
Companion file: `COMPATIBILITY_MATRIX.md`.

## Classification

**Nothing in this file is native Tor Browser evidence.** W1 did not start Tor Browser. Every result below comes from
Node, jsdom or Chromium (Playwright). Those runs prove how GhostPay's own code behaves when a browser reports a
restriction. They do not prove what Tor Browser reports. Native results that exist on main (CI run `48903717872`, Tor
Browser 16.0.4 with a simulated network) and in PR #986 are cited in the matrix, were read by the recon step, and were not
re-run by W1. Nothing was tested on the live Tor network.

## Acceptance criteria

| Id | Criterion | Result | Evidence |
|---|---|---|---|
| B1.1 | Capability probe module: pure, injectable globals, local only, minimal | Done | `apps/web/src/lib/browserCapabilities/`. 85 tests in 3 files: unit and Tor-like scenarios (73), fast-check properties (5), source and runtime local-only checks (7). Probes never throw, return a closed status and reason code, never keep an error message, and a source scan finds no network or fingerprint identifiers, and reads of `navigator` are limited to a short fixed list. The canvas probe is interactive only and is not in the default set, because canvas extraction can prompt in Tor Browser. 6 of 6 targeted mutants were caught. The module is **not mounted in the UI** (see limitations). |
| B1.2a | Storage unavailable fails closed, no silent in-memory tags | Done | `unavailableTagStore.ts`, `defaultServices.ts` `makeStore()`. `unavailableTagStore.test.ts` 12 tests, `defaultServices.storage.test.ts` 2 tests. Reverting to `MemoryTagStore` makes the test fail (checked). Message key `torCompat.storage.tagsUnavailable`. |
| B1.2b | Altered or blocked canvas readback gives a truthful message, not "No QR code was found" | Done | `packages/qr-exchange` `readers.ts` opt-in `verifyReadback` and error code `READBACK_UNRELIABLE`; `CameraImporter.tsx` passes it. 10 tests in `readers.readback.test.ts`, 5 in `CameraImporter.readback.test.tsx`. Default behaviour unchanged (checked by a test). 3 of 3 targeted mutants were caught. The message does not advise turning a protection off. |
| B1.2c | No camera gives a paste and file message | Verified, no new code | Existing `CameraImporter.lifecycle.test.tsx` (`mediaDevices` undefined shows "Camera scanning is unavailable here. You can still paste the QR text or read it from an image below."). |
| B1.2d | A refused scanner worker gives a clear message | Done (extra) | `workerFactory.ts`; `workerFactory.test.ts` 6 tests. The browser's own error text is dropped. Key `torCompat.worker.unavailable`. |
| B1.3 | Static (JavaScript-off) guidance reachable and accurate; BSB-01, BSB-03, BSB-05, PRIV-UI-03 | Done | BSB-01: privacy "Sweep, direct" row now says localStorage. BSB-03: `spellCheck={false}` on the 7 remaining text areas, `textareaSpellcheck.test.ts` (2 tests; 7 were flagged before the fix, 12 text areas are checked now). PRIV-UI-03 and BSB-05: new privacy section `#shared-origin`; help camera paragraph. New help section `#tor-browser` with a contents link; no-JavaScript entry page links to it. `staticPages.tor.test.ts` 20 tests (all 20 failed before the edit). Chromium JavaScript-off spec `e2e/tor-static-guidance.spec.ts` 2 passed. `claimsWording.test.ts` passes. |
| B1.4 | `COMPATIBILITY_MATRIX.md` | Done | Native cells that no native run covers are "not tested". `N-live` is UNVERIFIED throughout. |
| B1.5 | Worker, WebAssembly and download-cancel tests | Done within what Node and jsdom can show | `torRuntimeAssumptions.test.ts` 5 tests (no WebAssembly use, workers only from same-origin file URLs, no eval or inline script in the CSP; 3 of 3 mutants caught). `downloadBlob.cancel.test.tsx` 2 tests (no saved or cancelled signal). `workerFactory.test.ts`. A cancelled download is not observable (ST-OBS-1). That is documented, not fixed. |

## Commands run

All from `/home/user/ghostpay-wt/w1`, final state of this branch unless a row says otherwise.

| Command | Result |
|---|---|
| `npm test -w apps/web` (coverage run, then the no-coverage config run), once, after the last code commit | Exit 0. Coverage run: 387 test files passed, 2 skipped; 5119 tests passed, 49 skipped (skipped need a local chain node). No-coverage run: 7 files, 20 tests passed. Coverage 94.07 statements, 90.76 branches, 95.82 functions, 97.71 lines. Thresholds 90/85/90/90 were not touched. Duration 754 s plus 87 s. |
| Baseline, same command, main `d428dff` (from the recon baseline, not re-run by W1) | 376 files passed, 2 skipped; 4980 tests passed, 49 skipped; coverage 94.03 / 90.68 / 95.83 / 97.70. |
| `npm run typecheck -w apps/web` | Exit 0, 27 s. |
| `npm run lint -w apps/web` (covers `src` and `e2e`) | Exit 0, 64 s. |
| `npm run typecheck`, `lint`, `test` in `packages/qr-exchange` | Exit 0 each. 18 files, 307 tests (baseline 17 files, 297 tests). |
| `npx vitest run` on the 11 W1 web test files: `src/lib/browserCapabilities/` (3 files), `src/lib/{unavailableTagStore,defaultServices.storage,workerFactory}.test.ts`, `src/components/{CameraImporter.readback,downloadBlob.cancel}.test.tsx`, `src/{textareaSpellcheck,staticPages.tor,torRuntimeAssumptions}.test.ts` | 139 tests passed, 0 failed. |
| `npx playwright test e2e/static-help.spec.ts e2e/responsive-pages.spec.ts e2e/tor-static-guidance.spec.ts --project=desktop` (Chromium; JavaScript off for the guidance spec), final state | 19 passed (10 + 7 + 2), 0 failed. This includes the existing axe accessibility audit of `help.html` and `privacy.html` at three widths and reflow at 320 CSS pixels. **Not Tor evidence.** |
| `GHOSTPAY_LOCAL_BUILD_PROFILE=lean npm run build` in `apps/web` | Built; the scanner worker chunk is still emitted after the `workerFactory.ts` change. |
| `node --test scripts/pages/serve-pages.test.mjs` | 54 tests passed. |
| `node --test scripts/recovery/seller-keystore-recover.test.mjs scripts/recovery/stealth-export-recover.test.mjs` | 41 of 41 passed (Node, outside the browser). |
| `node --test scripts/coordination/reconcile-claims.test.mjs` (reads `ACTIVE_WORK.md`) | 13 of 13 passed. |
| `bash scripts/scan-secrets.sh` | "OK: no committed env files or key material found." |
| `git diff d428dff..HEAD -- package.json package-lock.json apps/*/package.json packages/*/package.json` | Empty: no new or changed dependency. |
| `git diff d428dff..HEAD` search for `console.`, `debugger`, `TODO`, `FIXME`, `.only(`, `.skip(` in added TypeScript | No hits. |

New tests, with counts: capability probes 85, tag store 12 + 2, readback in `qr-exchange` 10 + camera importer 5,
text area spellcheck 2, static pages 20, worker factory 6, runtime assumptions 5, download cancel 2, Chromium spec 2.
Total 151 (149 in vitest, 2 in Playwright).

## Methods

- Test first. Red runs were watched before each change: static pages 20 of 20 failed, worker factory 5 of 6 failed,
  text areas flagged exactly the 7 known ones, the tag-store test failed with the old fallback.
- Targeted mutation checks, each restored afterwards: 6 on the probes, 3 on the readback check, 1 on the tag store,
  3 on the runtime guards. Every mutant was caught. Two probe mutants first survived; tests were added and they were then
  caught.
- Hostile input: probes were driven with throwing getters, proxies, hanging and rejecting APIs and untrusted options.
  fast-check found one real defect (`runCapabilityProbes(g, null)` threw). It is fixed and pinned.
- Secret hygiene: probes return reason codes only, never an error message or value; the local-only test asserts that
  canary strings in hostile errors do not appear in results. Static page text does not name a key or a secret.
- Supply chain: 0 new dependencies. `fast-check` was already a dev dependency of `apps/web`.
- Library facts were checked in current documentation (fast-check, vitest) before use.
- Trail of Bits and Mats skills were not available in this environment. Their methods were applied by hand as above. No
  claim is made that those skills ran.
- Debugging: one failure was root-caused rather than patched. A Playwright string text locator found 0 matches in
  `<noscript>` content while a pattern found 1, consistent with Playwright's text engine skipping `NOSCRIPT` (`shouldSkipForTextMatching`
  in the installed `playwright-core`). Why the pattern form still matches was not traced further. The spec uses the
  pattern and says why.

## Files outside W1's own paths

Shared or hot files W1 touched, each with the reason. All edits are additive or default-preserving.

| File | Change | Reason |
|---|---|---|
| `packages/qr-exchange/src/readers.ts`, `errors.ts` | Opt-in `verifyReadback`, new error code | Truthful message when canvas readback is altered. **Tor CI trigger path.** |
| `apps/web/src/views/CreateInvoice.tsx` | `spellCheck={false}` on 2 text areas (attributes only) | BSB-03. **Tor CI trigger path.** |
| `apps/web/src/components/{ReceiptPanel,PaymentRequestQr,MerchantTemplateIssuer,ReconciliationLedger}.tsx` | `spellCheck={false}` | BSB-03. |
| `apps/web/src/components/CameraImporter.tsx` | Passes `verifyReadback`, maps the new code | B1.2b. |
| `apps/web/src/lib/defaultServices.ts`, `tags.ts` (comment) | Fail closed without IndexedDB | B1.2a. |
| `apps/web/src/i18n/securityKeys.ts`, `apps/web/locales/{en,es,ja,ar}.json` | New `torCompat.*` namespace, 3 keys, in a security group so unreviewed locales show English | New messages. es, ja and ar are machine drafts, not reviewed translations. |
| `apps/web/{help,privacy,index}.html` | Corrections and Tor guidance | B1.3. |
| `docs/ai/ACTIVE_WORK.md` | Claim entry | Process. |

Not touched: `session.ts`, `keyVault.ts`, `SellerKeys.tsx`, `AppShell.tsx`, qr-exchange `pngFrame.ts`, journal files,
`packages/chain-adapters`, the egress inventory, `scripts/qa/tor-privacy/**`, the Tor workflow, `packages/external-pools/**`.

Because `readers.ts` and `CreateInvoice.tsx` changed, a pull request from this branch will start the 55-minute Tor Browser
CI. That is the intended extra check for those two files.

## UNVERIFIED

- Everything native. W1 ran no Tor Browser. All cells for Standard, Safer and Safest that are not cited to run
  `48903717872` or PR #986 are "not tested".
- Current Tor Browser behaviour for canvas `getImageData` (blank, randomized, prompt or throw). The readback check handles
  all four shapes in tests, but which one Tor Browser 16.0.4 produces is not established. The source is a search of Tor and
  Mozilla trackers, not current documentation.
- Whether the new readback message appears in Tor Browser for a JPEG, WebP or 16-bit PNG.
- Whether a `Worker` starts under Tor Browser at Standard and Safer with the real scanner (CI stops before the scan).
- Why JavaScript ran on the `http` `.onion` at Safer in CI, against the documented rule.
- Scrypt derive time at Safer.
- Live Tor network behaviour of anything.
- The accuracy of the es, ja and ar machine-drafted messages.
- Whether the static guidance renders well in Tor Browser at Safest (Chromium only).

## Limitations

- The capability probe module exists and is tested but nothing mounts it. The shipped behaviours (tag fail-closed, worker
  message, readback message) use direct feature checks. W1 did not add a UI that runs the probes, to avoid a canvas prompt
  and a second diagnostics surface next to `browserChecks.ts`. The probe logic partly duplicates `browserChecks.ts` on
  purpose, so the existing panel and its tests did not change.
- Only the tag store was converted to fail closed. Settings and scan checkpoints still degrade quietly when
  localStorage is unavailable. The payment-attempt journal and sweep journal belong to W2 and the journal owners.
- The Bitcoin scan worker (`features/btc/scanWorkerClient.ts`) was not given the refused-worker message.
- The loss of the payment-attempt journal after a same-profile restart (PR #986) is not addressed here. It is W2's item.
- A cancelled download cannot be observed. W2's export flow must not mark an export as saved from the click alone.
- Spellcheck: the attribute is set. Whether Tor Browser would have sent text anywhere without it is not established.

## Proposals (not applied: these paths are owned by #916 and #964)

1. Extend the workflow's pull request trigger paths to include `apps/web/{index,help,privacy}.html`,
   `apps/web/src/lib/{defaultServices,workerFactory}.ts` and `apps/web/src/lib/browserCapabilities/**`, so static-page
   and fallback changes also reach a native run.
2. Add harness cases (not edited here): at Safest, open `index.html`, follow the Tor Browser link, assert the help
   section heading; at Standard and Safer, import a JPEG, a WebP and a 16-bit PNG QR and record whether the readback
   message appears and whether a canvas prompt appears; at Standard, start a scan against a stub RPC to prove the worker
   starts.
3. Record the observed `getImageData` result for a probe canvas natively and add it to the matrix (`E5` is currently
   documentation only).
4. The #916 summary prints `js=true` at Safest because it reads the preference, not NoScript. Already listed in its next
   steps; mention it in the report.
5. Later cleanup, not needed for Tor: have `browserChecks.ts` use the probe module so the two do not drift.
6. Have a reviewer read the es, ja and ar `torCompat.*` messages.

## Owner decisions respected

No Tor daemon, onion service or I2P service is run, bundled or required. No guidance asks anyone to lower a Tor Browser
protection. Capability detection is local, minimal and never transmitted. FHE and the stopped products were not
touched. Testnet and synthetic data only.
