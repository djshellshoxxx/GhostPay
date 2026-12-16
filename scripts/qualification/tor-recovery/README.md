# Offline recovery qualification (Tor Browser mission, W3)

Tests that the recovery path works without the app, a server, browser storage or the network, and that it leaks no
secret. Synthetic fixtures only. Nothing here runs in Tor Browser: Node and Chromium on Linux results are labelled as such.
Results and limits: `docs/qualification/tor/RECOVERY_QUALIFICATION.md` and `docs/qualification/tor/W3_EVIDENCE.md`.

Needs Node 22, `strace`, `unshare -rn` (user namespaces) and Playwright Chromium. Build the workspace libraries first
(`npm ci --ignore-scripts && npm run build:libs`). Set `GHOSTPAY_CHROMIUM` (and `PLAYWRIGHT_BROWSERS_PATH`) if Chromium is
not Playwright's default.

```sh
node scripts/qualification/tor-recovery/run.mjs [--out DIR] [--seed S] [--runs N] [--only suite,suite]
node --test --test-concurrency=1 scripts/qualification/tor-recovery/scenarios.keys.test.mjs   # one suite
W3_SEED=<seed> ...                                                                             # replay a seeded failure
node scripts/qualification/tor-recovery/native-kit.mjs /tmp/w3-native                          # kit for the native run
```

| File | Purpose |
|---|---|
| `scenarios.journal*.test.mjs` | The offline journal reader under storage loss, restart, New Identity, new install, wrong passphrase, corruption, interruption |
| `scenarios.keys.test.mjs` | The independent recovery script for keystores and spec 18 exports |
| `independence.test.mjs` | No network, hosted site or browser storage needed; static scans and traced runs with a positive control |
| `secret-hygiene.test.mjs` | Canary passphrases and keys must not appear in output, files, trace payloads or the browser profile |
| `offline-separation.test.mjs` | Which steps need the network and which do not |
| `guidance.test.mjs` | Recovery guidance reachable with scripting off; runbook content |
| `native-kit.mjs`, `serve-loopback.mjs` | Artifact, hashes and launch aids for the native Tor Browser run |
| `lib/` | Harness: sandbox (`unshare -rn` and `strace -f`), strace parser, canary scanner, reader driver, fixtures |

Known gaps are `todo` tests whose names say they are open and which owner must close them (SC-05k-G2: PR 931; GUID-02: the
owner of `apps/web/help.html`). A `todo` test that starts passing is a fixed gap still marked as known, so `run.mjs` reports it
as `STALE TODO` and fails: remove the `todo` option so the test guards the fix. `W3_HELP_HTML=<path>` points GUID-02 at another
`help.html` (for example W1's) to check that a pending change closes G3 without merging it.

`lib/journal-oracle.mjs` is a test-only `node:crypto` decoder used to cross-check the application library. It is not a reader.
