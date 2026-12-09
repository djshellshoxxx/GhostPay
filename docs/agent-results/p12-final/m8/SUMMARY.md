# M8 real-browser QA (Chromium only) - GP-P12-FINAL unit U5

Date 2026-12-09. Branch nodata/charming-heisenberg-piguje (main ed1f19d1). Synthetic seeded keys only.

## M5 recheck fixes (2026-12-09)
The independent recheck found that several Step 2 claims were not proven by the spec as written. Each is corrected below; the old table rows in Step 2 and Step 3 are marked superseded where they differ. Files: apps/web/e2e/p12f-receipt-lifecycle.spec.ts, apps/web/e2e/fixtures/p12f-lifecycle.ts, NEW apps/web/e2e/p12f-dormancy-bundle.spec.ts, scripts/p12-final/browser/*.mjs. No app source, config or CI edited.

| # | Previously claimed, not proven | Fix |
|---|---|---|
| 1 | Observation test: "no stealth address in raw IDB". The needle was the first `0x`+40 hex match, which is the tx hash prefix, not the address. | Needle is the staged fixture address (`staged.mine.stealthAddress`). Controls: it is a 20-byte address, is not the tx hash prefix, and appears in the rendered saved observation. Absent from raw IDB in original, lower and upper case, with and without 0x. |
| 2 | "ciphertext char flipped / emptied" mutants. They mutated `sellerKeyId` (first long string key) and wrote uppercase `A`, which fails the lowercase-hex format check. | Mutants target `ciphertext` (and `iv`) by name. The flip changes one lowercase hex nibble to another, so the format check passes and only AES-GCM can refuse; the refusal text is asserted ("Could not decrypt or validate the reconciliation data."). Separate cases: emptied ciphertext ("Invalid encrypted reconciliation fields."), uppercase ciphertext (same), sellerKeyId rewrite and foreign-seller backup (scope refusal). Every mutant now asserts its own specific alert text. |
| 3 | "5 MB oversize" is below MAX_VAULT_BYTES (8,000,000). | Valid JSON above the cap. File input: component refuses with "Encrypted reconciliation backup exceeds its safety limit.", textarea stays empty, Preview disabled. Textarea: its own `maxLength` (8,000,000 units) truncates a longer paste, so that path is asserted as truncated-to-cap then "Invalid encrypted reconciliation format." (the size message is not reachable there for ASCII). Vault size check reached via valid JSON of 4,000,000 two-byte characters (under maxLength, over the cap in UTF-8 bytes): "Encrypted reconciliation data exceeds its safety limit." |
| 4 | `previewBackup(...).catch(() => false)` counted any helper error as a refusal. | New `attemptPreview` returns {activated, alert}; helper timeouts throw and fail the test. Refusal means a visible alert with the specific text AND no Activate. |
| 5 | Keyboard test: `context.pages().length > 0` and Escape checks could not fail. | Removed. Replaced by a real property: Tab from the last focusable ledger control leaves the ledger region, Shift+Tab returns to it. |
| 6 | Concurrent import: fixed 1.5 s wait plus a poll that is true immediately. | Poll until, in each tab, Activate is gone or a ledger alert is visible. Any alert must match the specific "Reconciliation data changed in another tab. Reload and try again." message. |
| 7 | Title said "after reload while offline" but never reloaded. | Reload while offline is now attempted and recorded: Chromium refuses it (`net::ERR_INTERNET_DISCONNECTED`; no service worker, nothing cached), so the title no longer claims it. After going online and reloading, the registration made offline is asserted to persist. |
| 8 | Reload-during-import branches were not recorded. | Per delay, the stored vault is read just before reload; branch outcomes are in annotations `reload-during-import-branches` and the log. Observed (both profiles): delays 0 and 5 ms: old state at reload and after, retry succeeded; delay 25 ms: import not yet visible at the pre-reload read, and after reload sometimes old, sometimes imported (both branches seen across repeats); a write seen before reload must persist (asserted). |
| 9 | Dormancy of the web bundle only checked by a node test that skips without dist (rest-0 CI job). | NEW p12f-dormancy-bundle.spec.ts: walks apps/web/dist, fails (does not skip) if dist is missing or has no .js, asserts no file contains `ghostpay.sd.`. Runs once, under `desktop` (device projects only match accessibility/devices specs); a project-name skip guards against future widening. Scanned 19 files/6 .js (lean), 21 files/9 .js (full). |
| 10 | run-sd.mjs exit code and a "determinism" comment with no check. | `process.exitCode = 1` on any failed case, external request, page error or determinism mismatch (shown by corrupting one expectation: 9 failures, exit 1; restored). Determinism implemented: third context ctxA2 with ctxA's seed; per-case outcomes identical (true), different-seed pass pattern identical (true). Envelope digests are reported, not required equal: stealth-receipt and invoice-fields envelopes differ between same-seed contexts (issuance uses non-seeded randomness), key-possession is identical. sd-harness-entry.mjs now imports the alias `p12f-sd-dist`, set by build.mjs from env `P12F_SD_DIST` (default the .p12f-wt/831 dist). File path unchanged, so the QA_EXEMPT_FILES entry still applies; the import is env-derived, which the dormancy guard cannot see statically (noted in the file header). |

New assertions shown to fail when broken (temporary sabotaged copies, deleted afterwards): uppercase flip (old bug) fails the decrypt-refusal assertion; the old tx-hash-prefix needle fails the "address is not the tx hash" control; keyboard check using a non-last control fails; dormancy needle `ghostpay` fails with 12 files listed.

Results (desktop, `--repeat-each=2`, `--trace off`, 11 tests x 2 = 22 per profile): lean 22/22 pass, 0 flaky, 0 retries, 141.5 s of test time (2m28 wall); full 22/22 pass, 0 flaky, 0 retries, 144.2 s (2m25 wall). Raw: logs/step2-lean-m5.{json,log,time}, logs/step2-full-m5.{json,log,time}.
Honest flake record: the first lean run of the new spec failed 1 of 22 (keyboard test): `activateButton.focus()` was called while the button was still disabled during the preview action's settling, so focus was a silent no-op. Test defect, not a product defect; fixed by awaiting `toBeEnabled()` before focus (no retries added). That run's logs are kept as logs/step2-lean-m5-run1-1flake-fail.* and the first full run as logs/step2-full-m5-run1.*; both runs were then repeated after the fix with the results above. One earlier attempt was cut short by a container restart (no result).
Selective-disclosure harness rerun: 3 contexts x 33 cases = 99/99 pass, 0 page errors, 0 external requests, exit code 0 (step3-sd-browser.json). `node --test scripts/tests/p12-dormancy.test.mjs` 5/5. eslint clean; `tsc --noEmit` reports 0 errors in p12f files.

## Environment
- Chromium: Google Chrome for Testing 158.0.8127.88 (/opt/pw-browsers/chromium -> chromium-1243), headless, `--no-sandbox`, Linux x86_64, 4 CPU.
- Playwright 1.64.1, Node 22, config apps/web/playwright.config.ts (webServer builds and previews on :4173), `--trace off`.
- Device projects (pixel-7-chromium, iphone-se-chromium) are Chromium viewport/touch emulation only, not WebKit.

## UNQUALIFIED engines
Firefox, WebKit/Safari (real), Tor Browser, and any real mobile device were NOT run (not installed; install forbidden). iPhone/iPad entries above are Chromium emulation. No claim is made for those engines.

## Step 1: existing specs on main (all exit 0, no failures, no flakes, no retries)
Desktop project, 15 specs. Counts are Playwright tests (pass/skip); skips are by-design profile gates, not failures.

| Spec | lean | full |
|---|---|---|
| receipt-lean | 1/0 | 1/0 |
| reconciliation | 1/0 | 1/0 |
| backup-panel | 1/1 skip (full-only combined panel test) | 1/1 skip (lean-only exclusion test) |
| backup-ownership | 2/0 | 2/0 |
| product-backup-retry | 0/1 skip (tag archive is full-only) | 1/0 |
| recovery | 3/0 | 3/0 |
| stealth-archive-recovery | 1/0 | 1/0 |
| individual-stealth-export | 1/0 | 1/0 |
| independent-keystore-recovery | 1/0 | 1/0 |
| idle-session | 14/0 | 14/0 |
| privacy-mask-history | 1/0 | 1/0 |
| network-isolation | 4/0 | 4/0 |
| sensitive-clipboard | 3/0 | 3/0 |
| stopped-scan-payment-export | 1/0 | 1/0 |
| accessibility | 4/0 | 4/0 |
| **Total** | **38 pass, 2 skip, 0 fail (127 s)** | **39 pass, 1 skip, 0 fail (135 s)** |

Mobile viewport projects (accessibility, devices, devices-mobile-restore, devices-mobile-workflows): pixel-7-chromium 10 pass and iphone-se-chromium 10 pass, per profile (20 per profile, 0 skip, 0 fail; lean 104 s, full 102 s).
Raw: logs/step1-*.log and .json.

## Step 2 (table claims superseded where they differ by the M5 recheck section above): new spec apps/web/e2e/p12f-receipt-lifecycle.spec.ts (helpers apps/web/e2e/fixtures/p12f-lifecycle.ts)
10 tests, real app and real IndexedDB (`ghostpay-reconciliation-encrypted`), seeded public test scalars (11..22..33.. and 44..55..66..), no chain except one test that uses the existing mocked-RPC fixtures (flowMocks). Reachable in both profiles (nothing profile-specific), so each ran in lean and full.

| Test | What it proves |
|---|---|
| backup export then restore in a fresh context | 2 registered invoices exported, backup and raw IDB hold no digest plaintext (plus positive control that the IDB sweep does see a planted sentinel), fresh empty context previews and activates, same digests, survives reload |
| browser restart / reload | real persistent profile closed and relaunched: registrations persist; reload without keys shows no ledger; other seller scope sees nothing |
| two tabs importing concurrently | same backup in both tabs: exactly 1 record; backups A and B in two tabs: both land (2 records, no duplicate, no loss, exactly 1 stored vault value). Observed: no CAS conflict surfaced in any run (alerts empty); the test also accepts one-winner-plus-visible-alert |
| reload during import (0, 5, 25 ms after Activate) | stored vault is either old (empty) or fully imported, never partial; retry succeeds; re-import does not duplicate |
| idle lock between preview and activate | clock moved 61 s past 1-minute limit: keys wiped, Activate gone, ledger gone, IDB empty; reloading keys does not resurrect preview or records |
| corrupted/foreign/malformed backups | SUPERSEDED (see M5 recheck fixes): the original 5 MB oversize and flipped/emptied-ciphertext mutants did not test what was claimed. Now 11 mutants plus 3 oversize cases, each with its specific refusal text; none reaches Activate, no alert echoes input, records and raw stored vault unchanged byte-for-byte, genuine backup still previews after |
| verified payment observation (mocked RPC) | saved observation: raw IDB contains no tx hash, stealth address (now the real fixture address, M5 fix), or invoice digest (with or without 0x) |
| offline (context.setOffline) | register, unlock, export, preview, activate all work offline; reload while offline is refused by Chromium (recorded), registration survives reload once online |
| keyboard | Lock -> Tab reaches Export with a 3 px focus outline; Enter downloads; tab order textarea, file input, preview; Enter previews; Space activates |
| 375x667 mobile (isMobile, touch) | restore via tap works, no horizontal overflow, all ledger controls within viewport, activate target >= 24 px high |

No-third-party-network: every test records `request` events and asserts zero non-localhost hosts (the observation test allows only the mocked `rpc.e2e.test`, which is fulfilled by Playwright routing and never leaves the machine).

SUPERSEDED by M5 recheck results above. Original results: `--repeat-each=2`, lean 20/20 pass (161 s), full 20/20 pass (164 s), 0 flaky, 0 retries. The test bodies took 1.4-6 s each except the concurrency test (~35 s, four unlocked page loads x2 scenarios). An earlier lean run (logs/step2-lean-run1.log) had 2 failures, both defects in my own test, fixed before the final runs: (a) a `.catch` around a selectOption that waits for a select that only exists with keys (hung to the 120 s timeout); (b) programmatic `focus()` after a mouse click does not match `:focus-visible` and Preview is disabled (not tabbable) until the textarea has text. No product defect was found.

## Step 3: selective-disclosure harness (dormant package, PR #831 package commit dff0ddc7 dist, built in .p12f-wt/831; P12F-004 fix included)
- (66/66 figure superseded: now 3 contexts, 99/99, see M5 section.) Lead recheck 2026-12-09: rebuilt after replacing an absolute vite import path in build.mjs with the bare specifier; reran run-sd.mjs: 66/66 pass, 0 failures (step3-sd-browser.json overwritten with the rerun, duration 627 ms).
- scripts/p12-final/browser/: `sd-harness-entry.mjs` (in-page harness), `build.mjs` (vite 8.3.5 library build from root node_modules; no install), `run-sd.mjs` (tiny static server on a free 127.0.0.1 port, headless Chromium, two separate browser contexts). Build output `out/` is regenerable and was removed.
- ctxA seed `p12-m8-sd-seed-1`, ctxB seed `p12-m8-sd-seed-1-b`. Each context issues and verifies all three statement types (stealth-receipt crypto-only, invoice-fields with two disclosed paths, key-possession), then per statement: wrong audience, wrong challenge, expired, mutated body field (re-canonicalised), non-canonical text, unsupported version, unknown statement, cross-statement verification, single-use first accept and replay refusal.
- Result: 33/33 cases per context (66 total), 0 failures, 0 page errors, 0 external requests, run time 0.87 s. Observed reasons: AUDIENCE_MISMATCH, CHALLENGE_MISMATCH, EXPIRED, SIGNATURE_INVALID, NON_CANONICAL, UNSUPPORTED_VERSION (status unsupported), UNKNOWN_STATEMENT (unsupported), STATEMENT_MISMATCH, REPLAYED; refused results had empty `established`.
- Raw: step3-sd-browser.json.

## Findings
None (no product defects in Chromium for the exercised flows). No live-owner path was edited.

## Limitations
- Chromium 158 only; headless; single OS. Firefox, WebKit, Tor Browser UNQUALIFIED. IndexedDB eviction, private-mode, quota and Safari ITP behavior untested.
- "Browser restart" is a relaunched persistent Chromium profile, not an OS-level crash or kill -9.
- Reload-during-import samples three delays (0, 5, 25 ms); it cannot force a tab kill between the IDB write and its commit.
- Concurrent import never produced a visible CAS conflict in 4 runs per scenario (timing dependent); that path is covered by unit tests, not forced here.
- Observation test uses the repo's mocked JSON-RPC, not a chain; archived signed receipts (receipt-archive) require the receipt-signing flow with a real invoice link and were not driven here, only registered invoices and an observation record. The keystore-file route to a same-key restore was not used; contexts reload identical seeded hex keys instead (keystore recovery is covered by step-1 specs).
- Selective-disclosure harness runs inside the page against dist; replay stores are in-memory per context, and ctxA envelopes were not cross-verified in ctxB.
- eslint ignores scripts/p12-final/** (ignore pattern); only the .ts files were linted (clean). `tsc -p apps/web/tsconfig.json` reported no errors for the p12f files.

## Exact commands (from apps/web unless noted; profile = lean|full)
```
GHOSTPAY_LOCAL_BUILD_PROFILE=$P npx playwright test --project=desktop receipt-lean reconciliation backup-panel backup-ownership product-backup-retry recovery stealth-archive-recovery individual-stealth-export independent-keystore-recovery idle-session privacy-mask-history network-isolation sensitive-clipboard stopped-scan-payment-export accessibility --trace off --reporter=list,json
GHOSTPAY_LOCAL_BUILD_PROFILE=$P npx playwright test --project=pixel-7-chromium --project=iphone-se-chromium --trace off --reporter=list,json
GHOSTPAY_LOCAL_BUILD_PROFILE=$P npx playwright test --project=desktop p12f-receipt-lifecycle --trace off --repeat-each=2 --reporter=list,json
(repo root) npx eslint --config eslint.config.js apps/web/e2e/p12f-receipt-lifecycle.spec.ts apps/web/e2e/fixtures/p12f-lifecycle.ts
(repo root) node scripts/p12-final/browser/build.mjs && node scripts/p12-final/browser/run-sd.mjs
```
