# Next steps

## Remaining beta blockers (owner or other lanes; this lane does not edit runtime code)

| Item | Owner | Size (estimate) | Why it blocks |
|---|---|---|---|
| STOR-TOR-VAULT-01: stop treating a browser-only vault as a verified backup, and keep keys on idle unless an external verified copy exists | #886 (session.ts), #914 (idle lock) | about 1 day with tests and docs | Seller keys can be lost in Tor Browser and in private windows; reachable in the shipped Pages build |
| OD-1: decide whether #906 may carry #835's onion service and Tor daemon | Owner, before #906 merges | decision | Conflicts with the 2026-12-09 Tor scope clarification |
| TB-F1: truthful message when canvas readback is randomized (Tor Browser image QR import) | #890 | 2 to 4 hours | The current message misleads Tor Browser users |
| NET-01, NET-02 (and NET-03 if #886's `withSignal` does not close it) | #886 | about 1 day | Must land before any build ships deployment manifests; latent in the lean build today |
| PRIV-DOC-01, PRIV-UI-03, BSB-01: docs and privacy-page corrections | Coordinator to assign | 1 to 2 hours each | User-facing claims must match the code |
| Physical devices and Tor Browser for Android | Owner (needs hardware) | about half a day once a device is attached | BLOCKED here |

## Not blockers, but recorded

- BSB-03 (spellcheck, about 15 minutes, #886), TORQA-1 (about 30 minutes, #894), BSB-04 (framing guard, owner decision) and BSB-05
  (camera note, #890).
- Compatibility notes TB-F2 to TB-F7, I2P-F1, ST-OBS-1.
- FFX-DNS-01 is a Firefox behaviour. Owner: optionally document the settings for I2P users, and decide whether to report it to
  Mozilla.

## Lane follow-ups (this lane)

1. Hosted CI on the final head, and the coordinator submission to #907 and #380. Merge only when authorized, then verify the
   checks on the resulting main.
2. To re-run any campaign: `scripts/qa/tor-privacy/README.md` lists every command.
   - Tor Browser 16.0.4 and geckodriver 16.0.4 come from dist.torproject.org (gpg-verify), and Firefox ESR from Mozilla.
   - The lean artifact comes from `scripts/pages/build-pages.sh`.
3. Harness gaps, documented and not hidden:
   - The full-profile NAV mutant is not covered by a unit test.
   - Firefox attribution depends on the idle-baseline length.
   - Chromium background hosts come from the whole run's net-log.
   - The Tor Browser Safest summary prints the `javascript.enabled` pref (true) although NoScript blocks scripts; the wording
     should be fixed.

Continuation point if this session stops: read STATUS.md, then evidence/final/INDEX.md.
