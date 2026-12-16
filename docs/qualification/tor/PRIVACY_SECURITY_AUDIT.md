# Privacy and security audit of the Pages artifact

Worker W5, 2026-12-16. Branch `tor/w5-privacy-audit`, base `main` `d428dffc57472149bf64bfced016965a972e3b7a`.
Companions: [PRIVACY_OBSERVER_MATRIX.md](PRIVACY_OBSERVER_MATRIX.md), [SUPPLY_CHAIN.md](SUPPLY_CHAIN.md),
[W5_REVIEW_FINDINGS.md](W5_REVIEW_FINDINGS.md), [W5_EVIDENCE.md](W5_EVIDENCE.md).

## Classification

**This is not Tor Browser evidence.** The static part reads the bytes of the built artifact. The runtime part drives
Chromium (`/opt/pw-browsers/chromium`, Playwright) with synthetic random canary secrets and a stub RPC. It shows what
GhostPay's own code does. It does not show what Tor Browser reports, blocks or randomises, and nothing ran on the Tor
network. Native Tor Browser qualification is a separate step run by the lead.

## What the audit is

An executable audit in `scripts/qualification/tor-privacy-audit/`. It takes the lean Pages artifact (19 files, built by
`scripts/pages/build-pages.sh`) and answers one question: does shipped GhostPay code send anything, store anything, or read
anything about the browser that it should not, and would this audit notice if it did.

| Part | What it does | Proves | Does not prove |
|---|---|---|---|
| Static (`lib/detectors.mjs`, 13 detectors) | Lexes the JavaScript (own lexer), tokenises HTML, scans CSS, and checks origins, telemetry and error-reporting SDK names, browser fingerprint APIs, referrer policy, CSP, secrets in URLs, file inventory, secret-shaped strings, storage names, cross-origin loads. | The shipped bytes contain no third-party origin, no telemetry SDK, no forbidden fingerprint API, and only reviewed storage names. | That a dynamic path (a string built at run time) never does these things. |
| Runtime (`lib/runtime.mjs`, `lib/runtime-analysis.mjs`, 14 `AUD-RT-*` detectors) | Loads the built site in Chromium and drives key creation, a vault save, invoice creation and opening, an RPC setting, hostile input, error injection and an external link click. Every off-site request is intercepted. Canary secrets are searched for in requests, storage, console and page text. | During those steps, no canary left the page, the only off-site traffic was the stub RPC the test configured and the clicked link, storage held what the policy allows, and fresh loads create no persistent identifier. | That the paths not driven are clean, or that Tor Browser behaves the same. |
| Controls (`lib/runtime-controls.mjs` and the static mutations) | Plants known-bad behaviour (98 static mutations, 19 runtime behaviours giving 32 expectations plus one clean negative control) and requires the audit to report each. | The audit can fail. A detector that stops working turns the run red. | Nothing about GhostPay itself. |

## How to run

Prerequisites: Node 22 or newer, repository dependencies installed (`npm ci --ignore-scripts`), the workspace libraries built
(`npm run build:libs`), and a Chromium for Playwright. No new dependency is needed: the scripts use `@playwright/test`,
`fast-check` and Node built-ins that the repository already has. The runtime part looks for Chromium at
`$GHOSTPAY_CHROMIUM`, then `/opt/pw-browsers/chromium`.

Build the artifact. Release mode needs a clean tree (`apps/web`, `packages`, `scripts`, `package.json`, `package-lock.json`,
`tsconfig.base.json`); use `GHOSTPAY_PAGES_DEV=1` on a modified tree and label the result a development build.

```sh
npm ci --ignore-scripts
npm run build:libs
bash scripts/pages/build-pages.sh /tmp/gp-pages          # writes /tmp/gp-pages/site
```

Audit it (all parts, about 75 s):

```sh
node scripts/qualification/tor-privacy-audit/run.mjs --site /tmp/gp-pages/site --out /tmp/gp-audit
```

Or build and audit in one step (falls back to a development build on a modified tree):

```sh
node scripts/qualification/tor-privacy-audit/run.mjs --build --out /tmp/gp-audit
```

Options: `--static`, `--runtime`, `--controls` select parts (default: all); `--verbose` prints every finding;
`--out <dir>` writes `audit-report.json`; `--inventory <file>` names the `docs/privacy/network-egress-inventory.json` of the
checkout the artifact was built from (default: the one next to the runner; an unreadable explicit file exits 2).
Only the names listed in `INVENTORY_BACKED_NAMES` depend on it (see "Adding a rule"). When you audit a branch's artifact from
a different checkout, pass that branch's own inventory:

```sh
node scripts/qualification/tor-privacy-audit/run.mjs --site /tmp/gp-pages/site --inventory /path/to/branch/docs/privacy/network-egress-inventory.json
```

Exit status: `0` when no `fail` finding and every control was detected; `1` on a failed finding or a missed control; `2`
on a usage or environment error. `warn` findings are documented residual risks and do not change the status.

The report is scrubbed: canary text is replaced, stored values are redacted, and only names and sizes remain. Check it with
`grep -c` for the canary prefix if you want to be sure.

Run the audit's own tests (158 tests, no browser needed):

```sh
node --test scripts/qualification/tor-privacy-audit/*.test.mjs
```

These tests are not in a CI glob yet (`.github/workflows/ci.yml` runs `scripts/testnet|regtest|tests|agent` only).
Proposal for the lead: add `scripts/qualification/**/*.test.mjs` to that glob, or run the audit from the Tor workflow after
the existing build step. W5 did not edit either workflow.

Adding a rule: put the allowance in `lib/policy.mjs` with a reason and a maximum count. A new browser API use or a new
storage name fails the audit until a reviewer adds it there. That is intended. Two forms are narrower than a plain bound:

- **Per-source count (`plus`).** `canvas 2d getContext` and `canvas getImageData` have a baseline bound of 2, which is what the
  main-equivalent artifact uses. One more read of each is accepted only when the exact string literal `READBACK_UNRELIABLE`
  (the error code that only the qr-exchange readback check throws) is in the same JavaScript file as the reads. The written
  reason is in `lib/policy.mjs`: synthetic readback fidelity check in qr-exchange `readers.ts`, runs only after a user-chosen
  image produced no QR, touches no user pixels. A new read on a main-equivalent artifact still fails, a fourth read fails even
  with the marker, and a marker in a comment, an identifier, a longer string or another file does not count. The marker is a
  reviewer tripwire, not authentication: whoever plants both a read and the marker string passes this check, so a reviewer
  still reads any change that adds the marker.
- **Inventory-backed names (`INVENTORY_BACKED_NAMES`).** The W2 journal backup names (`ghostpay.journal-backup.v1`,
  `ghostpay.journal-backup.ack.v1`, `ghostpay-journal-backup-export`, `ghostpay-journal-backup-restore`) are accepted only when
  the inventory passed to the run has the row `journal-backup-state`, that row is zero-egress (`transport` none, no
  `sensitiveData`) and it lists the name under `storageNames` or `formFieldNames`. Without the row the name is an unclassified
  finding that says which row to add. This ties the artifact to the inventory, so neither can drift without the other.

## Result on this branch

Built from commit `d428dff` (round 2; the first run used `f480df0`, same production code), release mode, 19 files, 386 rendered
modules, runner at `330fc464`. See [W5_EVIDENCE.md](W5_EVIDENCE.md) "Round 2 remediation" for the W1, W2 and W4 artifacts.

| Part | Result |
|---|---|
| Static | 0 fail, 4 warn, 81 info. Controls: 98 of 98 mutations detected (86 at the first run, 12 added in round 2: canvas bound per source and W2 inventory-backed names). |
| Runtime | 0 fail, 3 warn, 19 info. Controls: 33 of 33 detected (32 planted expectations and 1 clean negative control). |
| Overall | `PASS`, exit 0. |

Runtime capture facts (Chromium, synthetic): 25 requests; the off-site ones were the user-configured stub RPC POST and the
user-clicked external link (no `Referer`). 0 WebSocket, popup, dialog or beacon. Error injection caused 0 requests. The
invoice URL fragment was cleared after the invoice was opened. Final storage was `localStorage` `ghostpay.settings.v1` (339
bytes of plaintext JSON), IndexedDB `ghostpay-encrypted-seller-vault` and `ghostpay-wallet-attempt-journal` (`[]`), a
`BroadcastChannel` `ghostpay.app-lock.v1`, no cookies, no caches and no service worker. Two fresh loads were identical and
left storage empty. Application code did not read `userAgent`, `platform`, screen, canvas pixels, WebGL, audio or time zone.

## Findings

Severity is about privacy and security impact in Tor Browser use, for the main-baseline code unless a branch is named.
No finding is a network leak in the driven paths. None was fixed by W5 (W5 changes no production code); each names an owner
and a change.

| Id | Severity | Finding | Evidence | Recommended change |
|---|---|---|---|---|
| AUD-F01 | Medium | **The app can be framed by another origin** (mission id BSB-04). A meta CSP cannot set `frame-ancestors`, and GitHub Pages sets no header. The app rendered inside a cross-origin iframe. A hostile page can overlay or frame it to trick a click (clickjacking). Actions still need the wallet prompt or a passphrase, which limits what a click alone can do. | `[ST AUD-CSP]` warns for `index.html`, `help.html`, `privacy.html`; `[RT AUD-RT-FRAME]` confirmed in Chromium. Not tested in Tor Browser (UNVERIFIED). | Add a small top-level check before the app mounts (render nothing and show a link when `window.top !== window.self`) in the Pages build. Additive. Needs an owner decision because the existing embed mode (`merchant-embed`) must stay available in non-Pages builds. |
| AUD-F02 | Medium | **RPC and relayer secrets are stored in plaintext.** `ghostpay.settings.v1` keeps the RPC URL and the relayer URL exactly as typed. A provider key in the RPC URL path or query, or a token in the relayer path, is readable by anyone with the profile, by other pages on the same origin (see AUD-F03), and by a malicious extension. The relayer URL cannot carry a query, so the token sits in the path. | `[RT AUD-RT-STORAGE]` (the canary key and token were found in the 339 byte value); `[SRC apps/web/src/lib/settings.ts:43,52]`; `[INV local-preferences-and-pins]`. W4 adds a hint on its branch (`torNetwork.rpc.urlKeyHint`). | Prefer not to persist a URL that carries a key, or keep it for the session only; at minimum keep W4's hint. A hint does not remove the exposure. |
| AUD-F03 | Medium | **Shared web origin on GitHub Pages.** Every Pages site of the same account is one origin, so sibling sites can read GhostPay's localStorage and IndexedDB and share its permissions. The app cannot detect how it is hosted. | Web security model; W1 documents it in `privacy.html#shared-origin` (branch `tor/w1-runtime-compat`). Not tested on a live `github.io` (UNVERIFIED). | Serve from a custom domain or a dedicated account. Mention it in deployment docs. W1's text is accurate; the risk remains. |
| AUD-F04 | Low | **The Content Security Policy is wider than the code needs.** `connect-src 'self' https: wss:`. The transport cannot open a WebSocket (`net-transport/src/fetchTransport.ts:32`), yet `validateRpcUrl` accepts `wss:` URLs (`packages/chain-adapters/src/rpc.ts:87`), so a user can save a `wss:` RPC URL that no code can use. Already known and documented, not fixed: `docs/pages/tor-rpc-compatibility.md:24` and `docs/pages/README.md:221` ("broad on purpose, because users choose their own RPCs"). | `[ST AUD-CSP]` warn; source lines above. | Drop `wss:` from the Pages CSP and reject `wss:` in the Settings form for the Pages profile, or add a WebSocket client with its own review. |
| AUD-F05 | Low | **Attempt journals are stored in plaintext.** The payer journal (IndexedDB) and the sweep journal (localStorage `ghostpay.sweep-attempts.v1`) hold payment attempt records. They carry no key material by design, but they name invoices and destinations to anyone with the profile. | `[SRC apps/web/src/lib/sweepAttemptJournal.ts:8]`; `[RT AUD-RT-STORAGE]` shows the IndexedDB store with `[]`; real contents UNVERIFIED. W3 describes the plaintext record set. | Document it (done in the observer matrix). How long the records survive in Tor Browser depends on its site-data handling, which W5 did not test (UNVERIFIED). No code change recommended. |
| AUD-F06 | Low | **The entry script is fetched on every Home mount.** The release-hash check downloads the whole entry script (about 1.5 MB) each time Home mounts and hashes it. Over Tor this is slow and shows a repeated large transfer to the static host and any observer of the circuit. | `[INV release-hash]`. W4 caches the hash once per page load on its branch (`apps/web/src/lib/release.ts`). | Take W4's change. |
| AUD-F07 | Low | **Capability-check copy tells the user to allow storage.** `app.checks.storage.unavailable` says "Allow site storage, or export your backups". For a Tor Browser user whose storage is blocked on purpose (Safest, private window, strict settings) this reads as advice to weaken a protection. | `apps/web/locales/en.json:41` on main. W1 and W4 did not change it. | Reword to "export your backups before you close the tab" and drop "Allow site storage". Copy-only, additive. |
| AUD-F08 | Low | **External links on help and privacy pages lack `rel=noreferrer`.** The page-wide `no-referrer` meta policy still applies, and the click produced no `Referer`. A browser that ignores the meta policy would send one. | `[INV external-navigation]`; `[RT AUD-RT-REFERER]` (clicked link, Referer null). | Add `rel="noreferrer noopener"` to the external anchors in the help and privacy pages. Defence in depth. |
| AUD-F09 | Info | **Accepted browser reads.** `navigator.languages` (locale), `navigator.connection` (React DOM, guarded), `matchMedia`, `devicePixelRatio`, `innerWidth`, `innerHeight` (layout), `toLocaleString` and `Intl` formatters (display), `getImageData` (QR decode of a user-chosen image: 2 sites, 3 only with the qr-exchange readback marker), `getUserMedia` (camera scan after an explicit action), `wakeLock` (QR display). Each is local and never sent. | `lib/policy.mjs` with a reason and a maximum count per API; `[RT AUD-RT-FINGERPRINT]`: no fingerprint API touched by app code during the run. | None. A new use fails the audit until reviewed. |
| AUD-F10 | Info | **Download name identifies the product.** The keystore is saved as `ghostpay-keystore.json`. Anyone who sees the downloads folder can tell the user holds a GhostPay keystore. | `[RT AUD-RT-DOWNLOAD]`. | Optional: a neutral default file name. A privacy trade-off against ease of finding the file. Owner decision. |
| AUD-F11 | Info | **Vite preload helper creates `<link>` elements.** Reported as info, not as an origin. | `RUNTIME_POLICY.infoTags` in `lib/runtime-analysis.mjs` (reported at info level in the runtime run). | None. |

Checks that passed with no finding: no third-party origin in HTML, CSS or JavaScript; no telemetry or error-reporting SDK;
no secret-shaped string in the artifact; no secret in a URL; no `userAgent` or other forbidden fingerprint API; no
persistent identifier created on load; no cookie, cache or service worker; error injection produces no request; no canary
in console output or page errors.

## Limits of this audit

1. Chromium is not Tor Browser. Tor Browser may block, randomise or prompt for APIs this run used, and may expose behaviour
   this run cannot see.
2. The runtime steps are a fixed scenario with an empty payment journal. Paths that need a wallet, a real chain or a
   relayer were not driven. Their egress is described by the inventory, not observed.
3. The static detectors read the shipped bytes. A value assembled at run time can escape them; the runtime part is the check
   for that, and only for the paths it drove.
4. The artifact audited is the lean Pages profile. The full profile has more features and was not audited.
5. W5 did not test an onion mirror, the shared-origin behaviour on live `github.io`, or the served files against a release.
6. Playwright Firefox was not run. Only Chromium was.

## Method notes

Trail of Bits skills and "Mats" skills were not installed in this environment. No claim is made that they ran. Their methods
were applied by hand: differential review of the four other workers' branches, property-based tests (`fast-check`) in the
analysis tests, hostile-input and mutation tests for the detectors, secret-hygiene review of the report writer, and a
supply-chain check (see [SUPPLY_CHAIN.md](SUPPLY_CHAIN.md)). Playwright usage was checked against current documentation
through Context7 before use.
