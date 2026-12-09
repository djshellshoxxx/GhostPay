# Tor Browser qualification harness (GhostPay static Pages artifact)

## Purpose and scope

Checks that the built static (lean) GhostPay artifact **works in the user's own Tor Browser** at each security level
(Standard, Safer, Safest) and that the page makes no network connection other than to its own origin.

Binding scope: GhostPay needs Tor Browser **compatibility only**. It does not run, bundle or require a Tor client, proxy or
onion service, and this harness does not either. The container used for development cannot reach the Tor network, so a
**test-only local SOCKS5 observer** stands in for it: Tor Browser is told (env + `network.proxy.socks_port`) to use the
observer as its SOCKS proxy. The observer records every CONNECT (host, port, and the SOCKS username, which Tor Browser sets to
its first-party isolation key), routes exactly one synthetic `.onion:80` name to a local static file server and refuses
everything else with reply `0x02`. The synthetic onion name has a valid v3 checksum but no service behind it.

The harness does not weaken any Tor Browser proxy, isolation, fingerprinting, JavaScript or NoScript setting (it restores
automation-induced differences to the default branch, see below). The only pref it
sets for the security level is `browser.security_level.security_slider` (4 Standard, 2 Safer, 1 Safest), the documented
level setting. Tor Browser applies a level that differs from the profile's startup values only after a restart (until then
it marks the session `security_custom=true`), so for Safer and Safest the harness quits and restarts the browser once on the
same profile, as a user would after the restart prompt. After start every relevant pref is read back (chrome context) into the
report; if the slider does not match or `browser.security_level.security_custom` is not `false`, the level is reported BLOCKED
and nothing dependent is forced. Download-directory prefs, the SOCKS port and xvfb are
listed in the report as `environmentAutomation`.

### Automation pref neutralization

WebDriver automation is not pref-neutral by itself: geckodriver writes default prefs and Marionette applies recommended
automation prefs at start (for example `dom.disable_open_during_load=false`, `security.fileuri.strict_origin_policy=false`,
`dom.input_events.security.minNumTicks=0`, `dom.permissions.testing.enabled=true`, `extensions.autoDisableScopes=0`).
The harness therefore:

1. sets `remote.prefs.recommended=false` (through `moz:firefoxOptions.prefs`, which geckodriver applies over its own defaults);
2. runs one **probe launch** per run, reads every user-valued pref and its default-branch value
   (`Services.prefs.getDefaultBranch('')`, chrome context; nothing is hard-coded) and classifies the difference
   (`lib/pref-diff.mjs`: `equal-to-default`, `automation`, `tb-security-level`, `bookkeeping`, `security`, `other`);
3. writes every `security`-class pref back to its **default-branch value** through `moz:firefoxOptions.prefs`; a security-class pref
   that has no default-branch value is cleared right after start (`clearUserPref`, i.e. back to unset);
4. after start of every session (also the restore session) re-reads and re-classifies the diff. Any `security`-class
   difference that remains is reported as case `TB-PREFS` / `FF-PREFS` = **FAIL** (harness FAIL). The full non-equal table is
   in `report.json` (`levels[].prefDiff.table`) and the counts in `summary.md`.

Only the prefs Tor Browser's security-level machinery itself sets and watches (`browser.security_level.*` and the
`kSecuritySettings` table of `SecurityLevel.sys.mjs`: `javascript.options.{ion,baselinejit,native_regexp,asmjs,wasm}`,
`svg.disabled`, `mathml.disabled`, `gfx.font_rendering.{graphite,opentype_svg}.enabled`) are classified `tb-security-level` and
checked through `security_slider`/`security_custom`, never rewritten; NoScript keeps its per-level policy in extension storage,
not prefs. Any other `javascript.*`, media or NoScript pref stays `security`. Generic bookkeeping name segments (`version`,
`state`, `last*`, ...) never excuse `security.*` or `network.{proxy,dns,trr,http}.*` prefs (for example `security.tls.version.min`).
One Marionette automation pref is kept on purpose and listed as `automation`: `dom.file.createInChild=true` (WebDriver file uploads,
used by the import/backup/restore/QR-image cases, fail with "File not found" without it; it gates the chrome-only
`File.createFromFileName`/`createFromNsIFile` in content processes, not a web API).

## Origin variants

| `--origin` | meaning |
|---|---|
| `onion` (default) | synthetic v3 `.onion` over plain HTTP, observer routes `<onion>:80`. No trust change. Baseline. |
| `pages-https` | the production path: `https://djshellshoxxx.github.io/GhostPay/` (artifact served under `/GhostPay/` with no extra headers) over a TLS server whose leaf is issued at run time by a **synthetic test CA** (openssl, CA key deleted after signing). The observer routes `djshellshoxxx.github.io:443` and `rpc.torqa-synthetic.example:443` to local TLS servers. The second one is a deterministic synthetic JSON-RPC server for Base Sepolia (chainId 84532) with CORS for the app origin, so the authorized RPC positive control completes end to end. |
| `localhost` | Firefox ESR only: `http://localhost:<port>`, sent through the SOCKS observer (`network.proxy.allow_hijacking_localhost`, empty `no_proxies_on`; test plumbing). |

**Environment trust augmentation (pages-https).** The test CA is imported into the throw-away test profile only
(`nsIX509CertDB.addCertFromBase64`, trust `C,,`). This is not a security-level change; production uses GitHub's real
certificate. **Tor Browser ships `security.nocertdb=true`**: certificate imports fail with `SEC_ERROR_ADDING_CERT`. The harness
does not flip that pref. For Tor Browser it falls back to a temporary (in-memory) per-host certificate override bound to the
exact synthetic leaf of each of the two synthetic hosts; the report records which method was used (`environmentTrustAugmentation`).

## Firefox ESR (`--browser firefox-esr`)

Plain Firefox ESR (env `TORQA_FIREFOX_BIN`, same geckodriver, empty fresh profile) for a compatibility comparison. **These are not
Tor Browser results.** Test plumbing prefs: `network.proxy.type=1`, SOCKS to the observer, `socks_remote_dns=true`,
`socks_version=5`, quiet update/telemetry prefs. Firefox has no security levels (run once), no first-party isolation key on SOCKS
(an empty key). A SOCKS record is browser-internal only when its exact `host:port` was also seen in the idle-browser baseline probe (`idleSocksDestinations`); any other non-app destination seen during an app step is `unattributed` and fails closed (a violation, never a PASS reason). Such a record is listed with an `[unattributed]` tag and the FAIL reason says it may be Firefox background traffic (for example update or Safe Browsing checks first made after the 8 s idle probe): it is not proof of an app connection. The old broad Google/Mozilla domain regex `FIREFOX_INTERNAL_HOSTS` is deprecated and no longer used for attribution here. Firefox also has no Tor
fingerprinting protections. Cases carry the `FF-` prefix.

## Cases

`PREFS` (pref neutralization verdict), `LOAD`, `ASSETS`, `CSP`, `CSP-RESTORE` (CSP console in the restore profile), `NAV`, `INVOICE`,
`QR` (QR drawn), `QR-DECODE` (element screenshot PNG of the invoice QR, decoded in Node with `jsqr` after a minimal PNG decode via
`zlib`; must equal the copied link), `QR-IMAGE` (the same image imported through the app's "Read a QR from an image" control
under the browser's canvas protections; the harness never alters resist-fingerprinting settings, a FAIL is a compatibility
finding), `IMPORT`, `BACKUP`, `RESTORE`, `OFFLINE`, `WALLET`, `UNSUPPORTED`, `LOCK`, `RPC-CONSENT`, `IDLE` (the app's idle lock
minimum is 1 minute: configured, verified-backup keys, no input, wipe expected), and the trace cases `DIRECT` and `DNS` (see below). Statuses: PASS FAIL BLOCKED NOT RUN NOT APPLICABLE.
Controls run at every Tor Browser level (and for Firefox ESR once).

### TB-DIRECT and TB-DNS (FF-DIRECT / FF-DNS)

Decided after every browser session of a level has exited, from that session's `strace.txt` (main and restore sessions):

- `TB-DIRECT`: FAIL on any `direct-connection` (AF_INET/AF_INET6 destination that is not an allowed loopback port) or
  `loopback-unlisted` finding that is not in the idle-browser baseline.
- `TB-DNS`: FAIL on any port-53 destination that is not in the idle-browser baseline.
- Baseline matching is by kind, port and IPv4 /16 (`straceBaselineKey`). Firefox ESR has a measured, non-empty idle baseline that is
  subtracted. Tor Browser must make no direct or DNS connection at all, so a Tor Browser finding that only the (expected empty) idle
  baseline explains is BLOCKED, never PASS.
- BLOCKED (never PASS, never NOT APPLICABLE): `strace.txt` missing or unreadable, a trace with no destination at all, a trace with no
  connect to the session's SOCKS observer port (`browserSocksConnects`: only the browser talks to SOCKS, geckodriver's Marionette
  connects do not show that strace followed the browser tree), no sessions, or (Firefox) no idle baseline to attribute against.
- PASS means only: the traces of this run's sessions show no such finding beyond the baseline. It does not cover connections
  from outside the traced tree, UNIX-socket resolvers or `io_uring` (see "How traffic is judged").
- The detector controls (`CTRL-MUTATION-DIRECT-CONNECT`, `CTRL-MUTATION-DNS`, `CTRL-PROXIED-NOT-FLAGGED`) evaluate the same function
  on their control profile (`observed.caseStatusesInThisProfile`): a mutation counts as `DETECTED` only when the corresponding case is FAIL there.
- Results (counts, run IDs) are in the run's `report.json` / `summary.md` under `$TORQA_RUNS_DIR/<runId>/`
  (`levels[].cases`, `levels[].straceFindings`, `levels[].straceVsIdleBaseline`); this README states no result without a run ID.

## Exit codes (`tor-browser-qualify.mjs`)

| code | meaning |
|---|---|
| 0 | every expected qualification case is present and PASS or NOT APPLICABLE |
| 1 | at least one qualification case is FAIL (controls are excluded) |
| 2 | usage or environment error (bad flag, missing env, no `index.html`) |
| 3 | no FAIL, but a case is BLOCKED or NOT RUN, or an expected case id is missing from a level (not proven) |

With `--controls-only` (no qualification case runs) the code comes from the controls: 0 when every control shows its expected
outcome, 1 when a mutation is NOT DETECTED or a negative control is flagged, 3 when a control is BLOCKED or not discriminating.
An unexpected exception also exits non-zero (Node default 1) after the partial report is written. Strace, geckodriver and the
browser run in their own process group; it is killed on close, and on exit or SIGINT/SIGTERM/SIGHUP of the harness.

## Prerequisites (user supplied)

- Node >= 22 (builtins and global `fetch` only; no npm dependencies), `strace`, `xvfb-run`, Linux.
- Tor Browser (extracted tarball) and the Tor Project `geckodriver` for that version. Verify both against the Tor Project
  signatures yourself; the harness records their sha256 only if you pass the optional `TORQA_*_SHA256` values.
- The built artifact, e.g. from `scripts/pages/build-pages.sh` (lean profile).

| env | meaning |
|---|---|
| `TORQA_TB_DIR` | extracted `tor-browser/` directory (contains `Browser/firefox.real`) |
| `TORQA_GECKODRIVER` | path to the Tor Project geckodriver binary |
| `TORQA_ARTIFACT` | artifact directory (`index.html` at its root) |
| `TORQA_RUNS_DIR` | output root (default `./torqa-runs`); each run writes `<runId>/` |
| `TORQA_TB_TAR_SHA256`, `TORQA_GD_TAR_SHA256` | optional, recorded in the report |
| `TORQA_FIREFOX_BIN`, `TORQA_FIREFOX_TAR_SHA256` | Firefox ESR binary (only for `--browser firefox-esr`), optional archive sha256 |
| `TORQA_ONION` | optional synthetic onion name (default: a generated valid-checksum name) |

## Commands

```bash
export TORQA_TB_DIR=... TORQA_GECKODRIVER=... TORQA_ARTIFACT=... TORQA_RUNS_DIR=/tmp/torqa-runs
node scripts/qa/tor-privacy/tor-browser-qualify.mjs                     # all levels + detector controls (re-execs under xvfb-run)
node scripts/qa/tor-privacy/tor-browser-qualify.mjs --levels Safer --no-controls
node scripts/qa/tor-privacy/tor-browser-qualify.mjs --levels Standard --controls-only   # detector controls only (no case table; exit code from the controls)
node scripts/qa/tor-privacy/tor-browser-qualify.mjs --origin pages-https                  # production path, synthetic TLS (see Origin variants)
node scripts/qa/tor-privacy/tor-browser-qualify.mjs --browser firefox-esr --origin localhost   # needs TORQA_FIREFOX_BIN; NOT Tor Browser
node scripts/qa/tor-privacy/tor-browser-qualify.mjs --origin pages-https --artifact <full-build-dir> --levels Standard --no-controls
node --test scripts/qa/tor-privacy/*.test.mjs                            # unit tests (no browser needed)
```

Run under a virtual display (`xvfb-run`); Tor Browser's headless mode crashes its graphics stack. Takes about 10 minutes. Exit code: see "Exit codes".
Outputs: `report.json` (full evidence: prefs, per-case status, every SOCKS record classified, every static request, strace
findings, controls) and `summary.md`. Temporary profiles are deleted; processes are torn down in `finally`.

## How traffic is judged

- SOCKS records with isolation key `<onion>:0` are **app** traffic: any destination other than the onion origin on port 80 is a
  FAIL. Records with `--unknown--:0` are **browser-internal** (for example the OnionAlias list fetch from securedrop.org:443);
  they are listed as environment observations, not app findings. Any other key (another first party, for example after an
  app-initiated navigation or popup, or no key) fails closed and is listed as `otherIsolationKeyConnections`.
- geckodriver runs under `strace -f -v -s 0 -e trace=connect,sendto,sendmsg,sendmmsg` (no payload bytes). Every
  AF_INET/AF_INET6 destination that is not loopback on an expected port (observer, geckodriver, marionette, websocket, dummy
  Tor control port; not the static server, which only the observer reaches) is a *direct-connection* finding, any port 53 is
  a *DNS* finding. AF_UNIX is ignored, so name resolution through nscd or systemd-resolved over a UNIX socket is not seen
  (the raw `strace.txt` shows glibc's nscd socket attempt and whether it failed); `io_uring` sends are not traced.
- Controls (never counted as a qualification pass): a proxied navigation is not flagged; a **mutation** run with
  `network.proxy.type=0` (and one with DNS enabled) in a separate control-only profile must be flagged (findings already present
  in the idle-browser baseline do not count: plain Firefox resolves names itself, so its DNS mutation is reported
  `NOT DISCRIMINATING` rather than detected); a synthetic page with a
  restrictive CSP proves the CSP console reader sees violations.
- RPC consent: the lean build only accepts `https:` RPC endpoints. Onion origin: an attempt to a synthetic `https` host appears
  only after the in-app **Test** click and is refused by the observer. `pages-https` origin: the observer routes that host to the
  synthetic TLS JSON-RPC server, so the authorized control completes end to end: 0 requests before consent, `eth_chainId`
  answered and "Connected" shown after the Test click, 0 requests after the RPC URL is cleared and saved.

## Other notes

- `--profile full` (with `--artifact <full build>`): the full build has more nav buttons than the lean build (12 vs 9); `LOAD`
  records the count instead of expecting 9, and `NAV` visits every nav button present (count recorded as `navButtonsVisited`; same PASS/FAIL criteria).
- Plain Firefox makes its own direct DNS/TLS connections even when idle. The probe launch records an **idle-browser baseline**
  (SOCKS destinations and strace findings with no page loaded); strace findings are compared with it (`straceVsIdleBaseline`, by
  kind, port and IPv4 /16), the Firefox controls subtract it, and `TB-DIRECT`/`TB-DNS` use it. Whether Tor Browser showed zero strace findings in a given session is recorded per run in `report.json`; this README claims nothing without a run ID.
- `TB-QR-DECODE` enlarges the QR element only when the natural-size screenshot cannot be decoded (module pitch below 3 px for long
  links); both attempts are recorded. `TB-QR-IMAGE` is `NOT APPLICABLE` when the image was decoded but the app refuses the
  non-HTTPS invoice link of an http origin.
- The lean artifact in use has `pagesOrigin: null` in `build-info.json`, so the app shows its hosting-origin warning and keeps
  payments disabled even on the HTTPS GitHub Pages host name. Wallet payment flows are therefore not exercised.

## What is and is not proven

Proven (for the tested build and Tor Browser version): the artifact loads and runs from an `.onion` HTTP origin at the
levels recorded, its subresources are same-origin, it opens no connection to any other host through the browser's proxy,
the traced browser tree makes no direct or DNS connection beyond the idle baseline (cases `TB-DIRECT`, `TB-DNS`, per run report), and the listed user flows behave as recorded. Each of these statements holds only for the runs whose IDs are in the run report.

Not proven: anonymity, any property of the real Tor network or of onion services, resistance to fingerprinting, behaviour of
other Tor Browser versions or platforms, absence of connections the browser makes outside the traced process tree, or the
correctness of GhostPay's cryptography. Results from ordinary Firefox/Chromium must never be described as Tor Browser results.
All keys, passphrases and funds are synthetic; the backup passphrase is redacted from reports.

## Other harness entry points (same directory)

All are test harnesses; Chromium and Firefox results are never Tor Browser results. Commands are copied from each script's header.

- **Chromium session** (`chromium-session.mjs`): Chromium (Playwright) through the SOCKS observer under `strace -f`, mirroring `lib/cases.mjs` (`CH-` cases).
  `node scripts/qa/tor-privacy/chromium-session.mjs [--artifact DIR] [--full-artifact DIR] [--out DIR] [--only lean|full|nobg]`;
  env `TORQA_ARTIFACT`, `TORQA_FULL_ARTIFACT`, `TORQA_RUNS_DIR`, `TORQA_PLAYWRIGHT`, `TORQA_CHROMIUM_EXE`. Exit 1 when any case FAILs, else 0.
- **Native stress** (`native-stress.mjs`): repeated Chromium steps plus Tor Browser launch/quit cycles; measures time, heap, retained processes and unauthorized network effects.
  `node scripts/qa/tor-privacy/native-stress.mjs [--steps 1,2,3,4,5,6,7] [--cycles 50] [--tor-cycles 10] [--out DIR]`;
  env `TORQA_ARTIFACT`, `TORQA_TB_DIR` + `TORQA_GECKODRIVER` (step 7), `TORQA_PLAYWRIGHT`, `TORQA_CHROMIUM_EXE`. Exit 2 when the artifact is missing, 1 when a step FAILs, else 0.
- **I2P assessment** (`i2p-assess.mjs`): bounded compatibility check of plain Firefox ESR against a synthetic `*.b32.i2p` host served by a test-only HTTP proxy observer; no I2P router is run.
  `xvfb-run -a node scripts/qa/tor-privacy/i2p-assess.mjs [--out DIR] [--control] [--artifact DIR]`;
  env `TORQA_FIREFOX_BIN`, `TORQA_GECKODRIVER`, `TORQA_ARTIFACT`, optional `TORQA_I2P_OUT`. The script also has labelled DNS investigation modes (`--idle-only`, `--dns-bisect-only`, `--dns-experiment`; see its source); none is counted in any total. Exit 1 when a qualification case FAILs, 2 on a missing env/artifact, else 0.
