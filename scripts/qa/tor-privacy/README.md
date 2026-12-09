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

No security setting of Tor Browser is weakened. The only pref set for the security level is
`browser.security_level.security_slider` (4 Standard, 2 Safer, 1 Safest), the documented level setting. After start every
relevant pref is read back (chrome context) into the report; if the level does not take effect the level is reported
BLOCKED and nothing dependent is forced. Download-directory prefs, the SOCKS port and xvfb are listed in the report as
`environmentAutomation`.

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
| `TORQA_ONION` | optional synthetic onion name (default: a generated valid-checksum name) |

## Commands

```bash
export TORQA_TB_DIR=... TORQA_GECKODRIVER=... TORQA_ARTIFACT=... TORQA_RUNS_DIR=/tmp/torqa-runs
node scripts/qa/tor-privacy/tor-browser-qualify.mjs                     # all levels + detector controls (re-execs under xvfb-run)
node scripts/qa/tor-privacy/tor-browser-qualify.mjs --levels Safer --no-controls
node --test scripts/qa/tor-privacy/*.test.mjs                            # unit tests (no browser needed)
```

Run under a virtual display (`xvfb-run`); Tor Browser's headless mode crashes its graphics stack. Takes about 10 minutes.
Outputs: `report.json` (full evidence: prefs, per-case status, every SOCKS record classified, every static request, strace
findings, controls) and `summary.md`. Temporary profiles are deleted; processes are torn down in `finally`.

## How traffic is judged

- SOCKS records with isolation key `<onion>:0` are **app** traffic: any destination other than the onion origin on port 80 is a
  FAIL. Records with `--unknown--:0` are **browser-internal** (for example the OnionAlias list fetch from securedrop.org:443);
  they are listed as environment observations, not app findings.
- geckodriver runs under `strace -f -e trace=connect,sendto`. Every AF_INET/AF_INET6 destination that is not loopback on an
  expected port (observer, static server, geckodriver, marionette, websocket, dummy Tor control port) is a *direct-connection*
  finding, any port 53 is a *DNS* finding. AF_UNIX is ignored.
- Controls (never counted as a qualification pass): a proxied navigation is not flagged; a **mutation** run with
  `network.proxy.type=0` (and one with DNS enabled) in a separate control-only profile must be flagged; a synthetic page with a
  restrictive CSP proves the CSP console reader sees violations.
- RPC consent: the lean build only accepts `https:` RPC endpoints, so the positive control is that an attempt to a synthetic
  `https` host appears only after the in-app **Test** click and is refused by the observer.

## What is and is not proven

Proven (for the tested build and Tor Browser version): the artifact loads and runs from an `.onion` HTTP origin at the
levels recorded, its subresources are same-origin, it opens no connection to any other host through the browser's proxy,
the harness' strace sees no direct/DNS traffic from the browser tree, and the listed user flows behave as recorded.

Not proven: anonymity, any property of the real Tor network or of onion services, resistance to fingerprinting, behaviour of
other Tor Browser versions or platforms, absence of connections the browser makes outside the traced process tree, or the
correctness of GhostPay's cryptography. Results from ordinary Firefox/Chromium must never be described as Tor Browser results.
All keys, passphrases and funds are synthetic; the backup passphrase is redacted from reports.
