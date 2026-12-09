# M8 real-browser QA (Chromium only) - GP-P12-FINAL unit U5

Date 2026-12-09. Branch nodata/charming-heisenberg-piguje (main ed1f19d1). Synthetic seeded keys only.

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

## Step 2: new spec apps/web/e2e/p12f-receipt-lifecycle.spec.ts (helpers apps/web/e2e/fixtures/p12f-lifecycle.ts)
10 tests, real app and real IndexedDB (`ghostpay-reconciliation-encrypted`), seeded public test scalars (11..22..33.. and 44..55..66..), no chain except one test that uses the existing mocked-RPC fixtures (flowMocks). Reachable in both profiles (nothing profile-specific), so each ran in lean and full.

| Test | What it proves |
|---|---|
| backup export then restore in a fresh context | 2 registered invoices exported, backup and raw IDB hold no digest plaintext (plus positive control that the IDB sweep does see a planted sentinel), fresh empty context previews and activates, same digests, survives reload |
| browser restart / reload | real persistent profile closed and relaunched: registrations persist; reload without keys shows no ledger; other seller scope sees nothing |
| two tabs importing concurrently | same backup in both tabs: exactly 1 record; backups A and B in two tabs: both land (2 records, no duplicate, no loss, exactly 1 stored vault value). Observed: no CAS conflict surfaced in any run (alerts empty); the test also accepts one-winner-plus-visible-alert |
| reload during import (0, 5, 25 ms after Activate) | stored vault is either old (empty) or fully imported, never partial; retry succeeds; re-import does not duplicate |
| idle lock between preview and activate | clock moved 61 s past 1-minute limit: keys wiped, Activate gone, ledger gone, IDB empty; reloading keys does not resurrect preview or records |
| corrupted/foreign/malformed backups | 9 mutants (empty object, non-JSON, truncated, other seller scope, trailing garbage, plaintext legacy array, 5 MB oversize, flipped ciphertext char, emptied ciphertext): none reaches Activate, no alert echoes input, records and raw stored vault unchanged byte-for-byte, genuine backup still previews after |
| verified payment observation (mocked RPC) | saved observation: raw IDB contains no tx hash, stealth address, or invoice digest (with or without 0x) |
| offline (context.setOffline) | register, unlock, export, preview, activate all work offline |
| keyboard | Lock -> Tab reaches Export with a 3 px focus outline; Enter downloads; tab order textarea, file input, preview; Enter previews; Space activates |
| 375x667 mobile (isMobile, touch) | restore via tap works, no horizontal overflow, all ledger controls within viewport, activate target >= 24 px high |

No-third-party-network: every test records `request` events and asserts zero non-localhost hosts (the observation test allows only the mocked `rpc.e2e.test`, which is fulfilled by Playwright routing and never leaves the machine).

Results: `--repeat-each=2`, final run after the last edit: lean 20/20 pass (161 s), full 20/20 pass (164 s), 0 flaky, 0 retries. The test bodies took 1.4-6 s each except the concurrency test (~35 s, four unlocked page loads x2 scenarios). An earlier lean run (logs/step2-lean-run1.log) had 2 failures, both defects in my own test, fixed before the final runs: (a) a `.catch` around a selectOption that waits for a select that only exists with keys (hung to the 120 s timeout); (b) programmatic `focus()` after a mouse click does not match `:focus-visible` and Preview is disabled (not tabbable) until the textarea has text. No product defect was found.

## Step 3: selective-disclosure harness (dormant package, PR #831 package commit dff0ddc7 dist, built in .p12f-wt/831; P12F-004 fix included)
- Lead recheck 2026-12-09: rebuilt after replacing an absolute vite import path in build.mjs with the bare specifier; reran run-sd.mjs: 66/66 pass, 0 failures (step3-sd-browser.json overwritten with the rerun, duration 627 ms).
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
