# Browser experience qualification, 2026-12-24 (lane C6)

This is what happened when the lean web app was used the way a first-time seller and payer would use it, in Chromium,
Firefox and WebKit, at 320, 390, 768 and 1280 px. It covers what broke, what was fixed, what still is broken and who holds
that file, plus the checks only a person with a real device can do.

It is a self-run check on emulated browsers and a throwaway local chain. It is not an audit. GhostPay stays testnet only.

- Branch: `nodata/magical-fermat-0is8d0`, on `211f0f8ef`, which has the same files as main `51d46e50d`.
- Build under test: the lean GitHub Pages build under `/GhostPay/`, one build shared by all runs.
- Not deployed anywhere. Everything ran against a local build.
- Playwright 1.64.1: Chromium 1243, Firefox 1555, WebKit 2370.
- How to run it: [`apps/web/e2e/experience/README.md`](../../apps/web/e2e/experience/README.md).

## Results

### Journey and states

| Engine | Width | First visit to swept payment | Error and edge states | Accessibility |
|---|---|---|---|---|
| Chromium | 320 | passed | 12 clean, 9 with an open defect | 16 clean, 5 with an open defect |
| Chromium | 390 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| Chromium | 768 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| Chromium | 1280 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| Firefox | 320 | passed | 11 clean, 10 with an open defect | 16 clean, 5 with an open defect |
| Firefox | 390 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| Firefox | 768 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| Firefox | 1280 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| WebKit | 320 | passed | 12 clean, 9 with an open defect | 17 clean, 4 with an open defect |
| WebKit | 390 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| WebKit | 768 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |
| WebKit | 1280 | passed | 13 clean, 8 with an open defect | 17 clean, 4 with an open defect |

516 tests, none skipped. The full run finished with 515 passes and one failure, "Tab reaches every control" in WebKit at 768 px.
That was the test, not the app: Firefox and WebKit can drop the scroll to a focused control when the next Tab key follows within
about 20 ms, and the build from before this branch does the same in Firefox. The test now leaves 60 ms between keys. After that change all Tab
and 400% zoom tests passed three times on all twelve projects (72 of 72), and the whole WebKit 768 px project was run again. The table shows
that second run for WebKit 768.

"With an open defect" means the test finished, but at least one step in it failed on a known defect from the table further down. It is not
a clean pass.

### Route by engine by viewport

Each cell covers the route without keys, with unsaved keys and with a verified backup, plus the route's own loaded states
(invoice created, payment review, scan with a payment, sweep review). `ok` means every check that touches the route passed.
A code means the route works but shows that open defect; the codes are explained below.

| Route | C 320 | C 390 | C 768 | C 1280 | F 320 | F 390 | F 768 | F 1280 | W 320 | W 390 | W 768 | W 1280 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Home | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 | A1 B1 |
| Seller keys | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| Create invoice | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 | C1 C2 |
| Pay | P1 P2 P3 P4 P5 H1 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 H1 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 H1 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 | P1 P2 P3 P4 P5 |
| Scan and receive | N1 | N1 | N1 | N1 | N1 H1 | N1 | N1 | N1 | N1 | N1 | N1 | N1 |
| Sweep | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 H1 | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 | S1 S2 S3 |
| Public registry | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| Settings | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| About and privacy | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok | ok |

C, F and W stand for Chromium, Firefox and WebKit. A1 and B1 come from the shell and the banner, so they apply to every route; they are listed once, on Home.

Checks behind each cell: axe (WCAG 2.0 to 2.2 A and AA) in English and Arabic and in both themes, sideways overflow,
clipped text, keyboard order and visible focus, live regions, 400% zoom, text spacing, forced colors and reduced motion.
Axe finds only part of WCAG, and nobody tested with a real screen reader, so this does not prove AA.

### Existing suites on other engines

| Suite | Engine | Result |
|---|---|---|
| `playwright.native.config.ts`, full list (62 files) | Firefox | 248 passed, 0 failed, 8 skipped, no page crash. Earlier full runs had no crash either, so it is back in the config |
| Same list, as committed | WebKit | 222 passed, **26 failed**, 8 skipped |
| Same list, an earlier build with test-only patches in files other lanes hold | WebKit | 247 passed, 1 failed, 8 skipped |
| The specs changed here plus `print-targets` | Chromium | 28 passed |

The 26 WebKit failures come from the tests, not from the app. 19 start WebKit with a Chromium-only flag (`no-real-dns.ts`), 6 count
the style policy message WebKit logs for every menu, and 1 measures a colour while it is still fading. The files belong to other lanes.

The 8 skips are not passes. Seven need the full build or the GhostID preview, and one restarts a persistent profile, which is
wired for Chromium only.

## Defects fixed here

| Severity | Defect | Fix |
|---|---|---|
| High | Seller keys: the answer to export, import and vault actions appeared at the top of a page several screens long, out of sight | `173697e74` |
| High | Home downloaded the whole app script a second time on a first visit, and again on every return to Home | `e1bf91f16` |
| Medium | Generated and wiped keys were never announced to a screen reader | `173697e74` |
| Low | "Keys loaded" stayed on screen after a lock had wiped them | `173697e74` |
| Medium | Keyboard focus was lost after Generate, Download, Verify, and saving or deleting the browser vault | `173697e74` |
| Medium | Create invoice: the vault registration result was not announced | `ebb357f51` |
| Medium | Closing a help text pushed the newly focused control off screen (seen in Firefox at 400% zoom) | `ebb357f51` |
| Medium | Line-item tables broke "Qty" and prices in the middle of a word, on screen and on the printed bill | `3b233f1d5` |
| Medium | QR import labels ran on from the previous button and the text box was small | `ebb357f51` |
| Low | A refused invoice or camera error could appear just below the visible area | `ebb357f51` |
| Low | Forced colors: the current tab differed only by font weight, and QR frames kept the dark theme's colours | `3b233f1d5` |
| Test | Firefox was missing from the native config after the crashes in #613. It is back after repeated full runs without a crash | `ef836530b` |
| Docs | 14 user guides corrected, 13 of them against the running app and the Bitcoin one against the recorded regtest run. The worst ones: how payments are matched (block time, not scan time), what counts as a backup, the missing payment steps, and what happens after you reject a payment | `1d9f23cc0` and the commit after the handoff |

Every code fix has a test that failed before it.

## Open defects in held files

Nothing was changed in these files, and no strings were duplicated to get around the locale train. In the experience suite
each one is a `heldDefect()` step: it is reported, not counted as fine, and starts failing once somebody fixes it.

| Code | Severity | Defect | File | Suggested fix |
|---|---|---|---|---|
| P1 | High | After the wallet answers, the page jumps to the site header. "Submitted" or the rejection is thousands of pixels further down | `WalletDisclosure.tsx`, `Pay.tsx` | Focus `main h2`, then `main h1`, then `h2`, then `h1`. Also scroll the submitted panel into view, since the focus change alone does not fix the success case |
| P2 | Medium | Keyboard focus is lost after Continue, Connect and Prepare. After Continue the next Tab skips Connect | `Pay.tsx` | Focus the new panel's heading after the payer's own press, never the Send button |
| P3 | Medium | "No browser wallet found" says to reload, and a reload drops the invoice | string `pay.noWallet` | Say to open the invoice link again. Keep clearing the link |
| P4 | Low | A protected invoice says "Reading invoice…" while it waits for the passphrase | `Pay.tsx` | Add `&& !needsPassphrase` |
| P5 | Medium | An unreachable RPC is reported as a code only | `Pay.tsx`, strings | Name the provider and Settings, keep the code |
| H1 | Medium | At 320 px the banner and header fill the first screen, so a refusal sits below it | `AppShell.tsx`, `build-pages.sh` | After navigation scroll the heading with `block: 'nearest'`. Do not hide the testnet badge |
| S1 | Medium | Keyboard focus is lost after the sweep review and after signing | `Sweep.tsx` | Focus the review region, then the attempt notice |
| S2 | Medium | A balance that was read and an opened review are not announced | `Sweep.tsx`, string | Announce that it finished. No amount in a live region (#286) |
| S3 | Medium | The disabled review button does not say that the balance must be read first | `Sweep.tsx`, string | Add a note at the button. Do not read the balance automatically |
| N1 | Low | Focus is lost after Start scan | `Scan.tsx` | Keep Start focusable while it runs. Do not move focus to Cancel |
| C1 | Low | A new invoice starts on a network without a deployment. Only shows in builds that bundle a manifest | `defaultServices.ts` | [#1084](https://github.com/djshellshoxxx/GhostPay/pull/1084) already does it. Remove the `create-chain` entry when it lands |
| C2 | Low | A refused line description does not name the line | `lib/errors.ts` | The schema error carries the field path and the app drops it. `error.invoice.field` exists and is unused |
| A1 | Medium | Arabic: text that stays English, and the mirror banner, are not marked as English | `i18n/context.tsx`, `build-pages.sh` | Wrap fallbacks in `lang="en" dir="ltr"`. Do not translate security texts to get around it |
| B1 | Low | The mirror banner is outside every landmark (best practice, not a WCAG failure) | `build-pages.sh` | Wrap it in an `aside`; the skip link stays reported |

Smaller follow-ups that are not in the suite:

- Scan: the history panel reads its whole privacy text again on every status change (`Scan.tsx:940`). Keep its warnings live.
- Pay: the final-check panel is an unnamed `div`; make it a `section` (`Pay.tsx:2139`).
- Shell: when an invoice link was open and the seller then makes new keys, clearing that link moves focus to the page's main area and away from the backup steps (`AppShell.tsx`, the effect on view and fragment). Found by reading the code, not reproduced. When only the fragment was cleared, move focus only if it already fell back to the page.
- `receive-and-scan.md` mentions an RPC field on Scan and a tag archive on the lean site. Neither exists there. #1084 edits that step but keeps the RPC part.

Found here and already fixed in open pull requests, so nothing to do but land them:

- Ticking Deep scan silently reset a typed start block to 0 (`Scan.tsx`): #1084.
- Two strings and `set-up-stealth-meta-address.md` said a vault in this browser counts as a backup: #1086.
- An address whose checksum has only capital letters (about 1 in 4,600) is refused as invalid. A random test address hit it: claim `W3-ADDR`.
- After a rejected payment the same invoice stays blocked in that browser. That is deliberate and now documented. Whether the message should say so is the owner's call.

## Speed

Measured on the same machine, back to back. "Slow phone" is Chromium with 1.6 Mbit/s, 150 ms latency and a 4x slower CPU.

| Measure | Before | After |
|---|---|---|
| First visit, slow phone, data over the network | 1015.6 KB | 515.1 KB |
| First visit, slow phone, until the page can be used (median of 5, two rounds) | 3144 and 3137 ms | 3113 and 3153 ms (no real change) |
| Entry script | 514.3 KB gzip | 515.3 KB gzip |
| Scan of 6,000 announcements in the worker, with results shown | 1,604 per second | 1,650 per second (scanner not changed, this is noise) |
| Scan result digest | `20ef6e5720e71706` | `20ef6e5720e71706` |

The saving is data, not waiting time: the second download happened after the page was already usable. It holds in Chromium.
Firefox still downloads the script twice on the very first visit and gets a "not modified" answer after that, and WebKit's
private sessions cache nothing, so there it saves nothing. First paint is not compared: the
"before" copy was built without the mirror banner, which is plain HTML and paints before the script runs.

Memory after a scan: 26 to 29 MB at 20,000 announcements and 72 MB at 60,000 (peaks of 67 and 127 MB), back to 6.5 MB
once the scan is released. The worker itself holds 2 to 4 MB.

`size-budget.mjs` now fails when a file grows past its limit. It is not wired into CI, because workflows belong to C2.

Measured savings that sit in held files (gzip off the 514 KB entry script):

| Change | Saving | File |
|---|---|---|
| Mark the unused security key table as side-effect free | 17.5 KB | `i18n/securityKeys.ts` |
| Load ENS normalisation only on an ENS lookup | 27.3 KB | `packages/chain-adapters/src/registryEns.ts` |
| Strip `btc.`, `tron.`, `sol.` and `tagArchive.` strings from lean builds. Not `chainView.`, `policy.` or `merchantProfile.`, which lean still uses | not measured on its own | `scripts/stoppedProducts.mjs` |
| Lazy routes, about 0.5 s sooner | needs an owner decision | `AppShell.tsx`. A loaded tab could then no longer open Sweep when the host is down |

Two more, both low: a very dense scan page can block the main thread for up to 0.5 s (`chain-adapters/src/logs.ts`), and the
scan client keeps up to 64 raw log windows in memory (72 MB at 60,000 announcements, `scanPrivacy.ts`).

## Not covered

- Real devices, Safari, Tor Browser, real wallets, real screen readers and real networks. See the checklist.
- The full (non-lean) build in Firefox and WebKit. Seven native tests need it and were skipped, so they are not passes.
- The native suite in WebKit still needs test-only patches in files this lane does not own: `no-real-dns.ts`, `helpers.ts`, `app.spec.ts`, `c06-wallet-authorization.spec.ts`, `flows.spec.ts` and `ux-home-layout.spec.ts`.
- GitHub runners. Everything ran in one Linux container.

## Manual device checklist

Use a testnet build and test funds only. Note the device, OS and browser version for each line.

**iPhone and iPad, Safari**
- [ ] Open an invoice link from Messages and from Mail. The review appears and the address bar no longer shows the link's `#` part.
- [ ] Save the encrypted keystore to Files, then pick it again under Verify the backup.
- [ ] The network and currency menus look right and are readable. WebKit logs a style policy message for every menu.
- [ ] Turn the phone, zoom in, and use the largest text size. Nothing is cut off and the keyboard does not cover the field.
- [ ] Scan an invoice QR code with the camera, then refuse the permission and use the other ways.
- [ ] Switch to another app during a scan and come back.

**Android, Chrome and Firefox**
- [ ] Same journey, with the keystore saved to and read from the system file picker.
- [ ] Print a bill to PDF. All columns are on the page.

**Tor Browser, Standard and Safer**
- [ ] The app loads, keys can be made, and the self-check panel tells the truth about storage.
- [ ] Safest turns scripts off. The page should say so instead of staying blank.
- [ ] Blocked storage: paying stays closed and the reason is shown.

**Real wallets** (browser extension, and a wallet's own in-app browser)
- [ ] Connect, reject, connect again.
- [ ] Reject the payment, then try the same invoice: it stays blocked. A new invoice from the seller can be paid.
- [ ] Wrong network: the app names the one it needs.
- [ ] The wallet shows the router address and the exact amount from the final check.

**Screen readers** (VoiceOver on iOS and macOS, NVDA with Firefox, TalkBack)
- [ ] Generate keys, back up, verify. Each result is spoken once, without keys, addresses or amounts.
- [ ] Create an invoice with a mistake. The error is spoken.
- [ ] Pay an invoice. P1 and P2 above will be noticeable until they are fixed.
- [ ] Arabic: English security texts are read with the wrong voice until A1 is fixed.

**Windows**
- [ ] A contrast theme: the current tab, focus rings and QR codes stay visible, and a phone can still scan the QR code.
