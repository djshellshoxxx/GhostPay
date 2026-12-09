# GP-TOR-PRIVACY-QA final evidence bundle

Redacted copies of the final campaign runs. Originals stay under `/tmp/claude-0/s/514763226977/scratchpad/final-runs/` and were not changed. Screenshots, downloads, profiles, raw strace text, keystores and binaries are not included. See REDACTIONS.md for what was removed and SHA256SUMS for file digests.

Scope reminder: these runs test browser compatibility with a local test-only SOCKS observer standing in for Tor, plus synthetic fixtures. They do not show anonymity, nothing about the real Tor network, and no fingerprinting claim.

## Pins

- Harness commit: 363fe3fb313cb99cf17268454fe298b8983e6a47 (branch nodata/vibrant-volta-lwbndz; working tree clean before and after). No report.json records the commit itself; this pin rests on the checkout state. The commit time (2026-12-09T11:01:18Z) precedes the first run start (11:07:56Z).
- Lean `index.html` sha256: 98f400ec63b25ea592a0e230ef75b15c843213dfccb76717d7c13c8bb20b3fd2
- Full `index.html` sha256: 6f62688396c38dcd3ab227850eeedf3fd9c8b90f545d4ece07c4ba780d47e5a4
- Tor Browser 16.0.4 archive sha256 (TORQA_TB_TAR_SHA256 in env.sh): 8c2a2a21b697264e5e6fdd9d0646429db14672d2c0d0b4dae3b5c93dca121855. env.sh holds only the digest. All three Tor Browser report.json files record `browser.tarSha256` equal to this pin, and each level's pref diff records `extensions.lastTorBrowserVersion = "16.0.4"`, set by the browser itself. Browser engine in reports: Firefox base 153.9.0 (build 20261207140000).
- geckodriver archive sha256 (TORQA_GD_TAR_SHA256): edb9451774895a2ec21935da3ba8cafbebbbc3cd2d671b03a328f48b24739d7c. It equals `browser.gdSha256` in all five TB/FF reports.
- Firefox ESR: 153.9.0, build 20261202012535 (reports' `browser.version`/`buildId`; no archive digest recorded, `tarSha256` null). Chromium: 158.0.8127.88 (`chromium.version`).
- Lean/full `index.html` digests above match the `artifact.files` / audit `files` entries in every report that records them (TB, FF, i2p, audit).

## Runs

Counts are per level or per variant as reported. They were recounted from each report.json's case `status` fields, and controls are excluded. All commands are `scripts/qa/tor-privacy/<script>`. Exit codes for the five TB/FF rows come from the runner's `c1.rc`..`c5.rc` files. For the chromium, stress, i2p and audit rows they come from the runner's report text and are not recorded in any bundled file.

| Run folder | Browser | Origin / profile | Levels | Command | Exit | Counts | Notable FAILs |
|---|---|---|---|---|---|---|---|
| 20261209T110756Z-final-tb-onion | Tor Browser 16.0.4 (Firefox base 153.9.0) | onion, lean | Standard, Safer, Safest | tor-browser-qualify.mjs --origin onion --tag final-tb-onion | 1 | Standard 20 PASS / 1 FAIL; Safer 20 / 1; Safest 5 PASS / 16 NOT APPLICABLE (no JS) | TB-QR-IMAGE at Standard and Safer ("No QR code was found in that image"; known, expected) |
| 20261209T112132Z-final-tb-pages-https | Tor Browser 16.0.4 (Firefox base 153.9.0) | pages-https, lean | Standard, Safer, Safest | tor-browser-qualify.mjs --origin pages-https --tag final-tb-pages-https | 1 | Same as run above: 20/1, 20/1, 5 PASS / 16 NA | TB-QR-IMAGE at Standard and Safer (known, expected) |
| 20261209T113635Z-final-tb-full | Tor Browser 16.0.4 (Firefox base 153.9.0) | pages-https, full build | Standard | tor-browser-qualify.mjs --origin pages-https --profile full --artifact full-dist-final --levels Standard --no-controls --tag final-tb-full | 1 | Standard 20 PASS / 1 FAIL | TB-QR-IMAGE (known, expected). Planned RPC call to rpc.torqa-synthetic.example:443 was routed, as expected for pages-https |
| 20261209T113928Z-final-ff-pages-https | Firefox ESR 153.9.0 (not Tor Browser) | pages-https, lean | default | tor-browser-qualify.mjs --browser firefox-esr --origin pages-https --tag final-ff-pages-https | 1 | 19 PASS / 2 FAIL | FF-NAV (1 unattributed connection during navigation) and FF-IDLE; unattributed Firefox background traffic, failed closed, not proof the app connected |
| 20261209T114254Z-final-ff-localhost | Firefox ESR 153.9.0 (not Tor Browser) | localhost, lean, no controls | default | tor-browser-qualify.mjs --browser firefox-esr --origin localhost --no-controls --tag final-ff-localhost | 1 | 18 PASS / 2 FAIL / 1 NOT APPLICABLE | FF-INVOICE (1 unattributed connection) and FF-IDLE; same background hosts (safebrowsing.googleapis.com:443 x1, aus5.mozilla.org:443 x2, all refused) |
| chromium-final (lean-bg, full-bg, lean-nobg) | Chromium | lean with and without background, full with background | n/a | chromium-session.mjs --out final-runs/chromium-final --run-id final (all 3 variants) | 0 | each variant 15 PASS / 0 FAIL | none |
| stress-final | Chromium and Tor Browser (Tor cycles) | native stress, steps 1-7 | n/a | native-stress.mjs --steps 1,2,3,4,5,6,7 --cycles 50 --tor-cycles 10 | 0 | 7 of 7 steps PASS | none. Sub-check indexedDbQuota NOT RUN (quota could not be induced) |
| i2p-final/20261209T111508Z-i2p-ff | Firefox ESR 153.9.0 (not Tor Browser, not an I2P browser) | synthetic eepsite, HTTP proxy only, with control | n/a | i2p-assess.mjs --control (xvfb-run) | 1 | Qualification (21 cases): 13 PASS / 6 FAIL / 1 NOT APPLICABLE / 1 NOT RUN. Control (20 cases, no I2P-DNS, not counted): 10 PASS / 7 FAIL / 1 NA / 2 NOT RUN | Final report statuses after the harness capability rule. I2P-NAV, I2P-BACKUP and I2P-RESTORE-EXTERNAL are FAIL (compatibility): the app refuses these features in the non-secure context (no-web-locks / no-web-crypto). I2P-RESTORE and I2P-OFFLINE are FAIL (compatibility) because they depend on I2P-BACKUP. I2P-DNS is FAIL (browser-level): 2 system DNS HTTPS queries for the b32 host despite HTTP-proxy-only. The raw pre-rule lines in run.log.txt/runner.log.txt show NAV as "alerts: Pay, Public registry" and BACKUP/RESTORE/RESTORE-EXTERNAL/OFFLINE as BLOCKED. Runtime I2P network qualification NOT RUN by design (no router) |
| audit-final | n/a (static audit) | lean, full, diff | n/a | artifact-audit.mjs (lean, full, --diff) | 0, 0, 0 | lean PASS (18 files, FAIL=0, 16 observations); full PASS (21 files, FAIL=0, 17 observations); diff: onlyFull 5, onlyLean 2 | none; observations only (no SRI, no frame-ancestors via meta, stopped-marker strings) |

## Key results (from runner reports)

- Tor Browser runs: TB-PREFS, TB-DIRECT, TB-DNS PASS at every level. Strace findings 0. Pref-diff residual security-class count 0. Security level stayed on the built-in presets (security_custom=false).
- Controls in Tor Browser (runs 1 and 2): the CSP detector, the proxied-not-flagged check, the direct-connect mutation and the DNS mutation all behaved correctly. The proxy-type-0 mutation was INEFFECTIVE because Tor Browser forces the pref back; that is an observation, not a detector failure. 0 NOT DISCRIMINATING.
- Firefox runs (plain Firefox ESR, not Tor Browser): FF-PREFS, FF-DIRECT, FF-DNS PASS. Each run has 4 strace findings (DNS to 203.0.113.53:53 and a direct 151.101.x.91:443 connect, in both the main and restore sessions), and all 4 are also in the idle-browser baseline. Off-origin app connections 0. In ff-pages-https, the control CTRL-MUTATION-DNS was NOT DISCRIMINATING, because the same DNS destination is in the idle baseline. FF-DNS PASS therefore rests on the idle-baseline comparison, not on a working DNS-mutation detector. ff-localhost ran with --no-controls.
- Stress: 50 launch cycles and 100 offline invoices over 5 tabs with 0 unauthorized network effects; 10 Tor Browser launch cycles with pref-diff PASS 10 of 10.
- Observation: after the browser cancelled a download, the app status still read "Encrypted keystore downloaded" (app wording, not a harness defect).

## Trimmed files

- i2p-final/20261209T111508Z-i2p-ff/report.json: `control.proxyRecords` removed to stay under 400 KB (see `_trimmed` in the file).

Logs are stored as `*.log.txt` because the repository ignores `*.log`. The content is unchanged; SHA256SUMS covers the renamed files.
