# Salvage handoff: static Tor hosting (#835) and native-browser lane (#843) — 2026-12-03

Source-pinned: #835 branch `salvage/tor-static-qualification-20261203` (review began at `aeafd4d2` with origin/main
`685930d8` merged in; later commits on the branch are listed below); #843 branch
`salvage/native-browser-qualification-20261203` at `1603a6a5`. The native lane lives only in #843. This note is a
review record; the branch commits after the review (`7e1ca949`, `a7d7ac7f`, `f55b90b7` and the round-3 pages/testnet
fixes) are the fixes it led to. It does not authorize any stopped product (docs/ai/STOP_WORK_20261125.md); the Tor recipe is shared-core
"Tor compatibility and truthful network disclosures" work. Source PR numbers below come from the commit trailers and the
lead's assignment; they were not re-fetched from GitHub.

## Ported

| Source | Landed as | Notes |
| --- | --- | --- |
| #363 (supersedes #320, #308) `260caca2` | `e1ea0fc7`: `deploy/tor-static/*`, `scripts/tor/*`, shared `validateOnionOrigin`, `.github/workflows/tor-static.yml` | Code/CI/docs only; handoff evidence trees omitted; PR trigger narrowed to Tor paths. |
| #609 (held), #373, #436 | `a731d510`, `f6786ab6` | Browser acceptance reads the English catalog string instead of a stale literal. |
| #212 `4d922418`, #225 base | `35e9f101` | Dependabot scans composite actions under `.github/actions/*`. |
| #226 `5be8daf6` (SonarCloud S6389) | `9aa1bb99`, `d72bd0e9` | Raw bidi code points written as `\u` escapes; `deploy/TOR.md` added to tor-static push paths. |
| `51a50695` | `549f3e54` | HTTPS-only pinned downloads; `npx --no -- vitest` in `scripts/integration/run-in-runner.sh` ONLY (see findings). |
| c0d00610 / #239 (as named) | `d067ab69`, `d531033a` | Shared `scripts/pages/lean-exclusions.mjs`; `scan-bundle` lean-report check; stopped-product modules added (tighten only). |
| #373 native lane (`5299580a 22569e2a b660b2d8`) | #843 `1603a6a5` only (split out of #835 by `8fd80bd0`; `f3c0eb1c` is the pre-split commit) | Native Firefox/WebKit workflow (main push/schedule/dispatch only), redirect fixture, ContextHelp hover-space fix. Not part of #835. |
| Review follow-ups | `7e1ca949`, `a7d7ac7f`, `f55b90b7` | See "Findings": owner-aware identity lock, tmpfs enforcement, Tor source signature check, `npx --no`, bidi escapes, all-HTML scan, Tor README step 1. |

### Correction to `d067ab69`

Its message says scan-bundle "now applies the document checks to every `*.html`/`*.htm`". The diff did not do that: it
added only the `ghostpay-lean-build.json` check against `lean-exclusions.mjs` (plus `verify-pages-site` importing the
shared list, and tests). The all-pages scan was ported later in `a7d7ac7f` (index.html strict, other pages may link out
with plain https `<a href>`), with tests in `apps/web/src/scanBundle.test.ts`. Commit history is unchanged.

## Not ported, and why

- `pages-hosting.test.mjs`, `build-pages-artifact-gate.test.mjs` (#386/#544): absent from this branch; the builder
  behaviours they assert (artifact checksum attestation, deployed-origin check, banner link rel) were not re-verified.
- Native crypto probe and its test: no spec on main consumes it. `network-authorization.spec.ts`: absent on main.
- #609 other hunks: PR is on hold. Handoff evidence trees of #363/#373: omitted by design.
- Legacy `deploy/tor/` profile: untouched; `deploy/TOR.md` only points to the static recipe.

## Verification done (this review, 2026-12-03, Node 22.23.5, no `node_modules`, Docker daemon not used)

- `node --test scripts/tor/*.test.mjs scripts/pages/{verify-pages-site,verify-pages-artifact,serve-pages,approved-origin}.test.mjs scripts/tests/release-exclusions.test.mjs`: 153 tests, 152 pass, 0 fail, 1 skipped (`GHOSTPAY_REAL_TOR_BIN` unavailable).
- `node --test tools/portable-hosting-kit/test/{adapters/tor,config/host-config,serve/headers}.test.mjs`: 45 pass, 0 fail.
- Source audit (below) of `tools/portable-hosting-kit/src`, `scripts/pages`, `scripts/release`, `deploy/tor-static`,
  `scripts/tor`. No path traversal, shell injection, unvalidated archive extraction or key material in logs was found.
  The ZIP reader is strict and bounded (`core/zip.mjs`), `serve-pages` lstat-checks every component, config writers
  quote or allowlist every interpolated value, failure reports carry only authored codes.

## Findings (status at the round-3 head)

Fixed on the branch: README step 1 (`f55b90b7`); `npx --no` in the builders (`a7d7ac7f`); tmpfs enforcement and the
owner-aware lock (`7e1ca949`: reclaim only a provably dead owner, manual `rmdir` still documented); Onion-Location
wording in SERVER-PROFILES (`f55b90b7`); `verify-pages-site --expect-commit` (missing value `f55b90b7`; strict
`--expect-commit <40 lowercase hex>` only, everything else exit 2, round 3); `build-pages.sh` apps/web guard now
compares `realpath -m` of both sides (round 3). Fixed rows are marked **(fixed)** and kept for the record;
unmarked rows are still open.

| Sev | Where | Issue | Suggested fix |
| --- | --- | --- | --- |
| Med | `deploy/tor-static/README.md:13-29` | **(fixed)** Told operators to package "the reviewed lean web build with its matching `_headers`" "as `build-pages.sh` does", but `scripts/pages/build-pages.sh:138` always deletes `_headers` and injects the GitHub Pages mirror banner; `verify-pages-site` forbids `_headers` and requires the banner. The only working path is the CI one (`tor-static.yml`: `npm run build -w @ghostpay/web`, move the lean report, package `apps/web/dist`). Lines 17-19 are also garbled (a sentence ends in "From the repository root:" and an unrelated paragraph follows). | Rewrite step 1: build with `GHOSTPAY_LOCAL_BUILD_PROFILE=lean npm run build -w @ghostpay/web`; state that the Pages build output must NOT be used (no `_headers`, wrong banner); keep the move and exclusion-check commands; fix the dangling sentence. |
| Med | `scripts/pages/build-pages.sh:125` | **(fixed)** Bare `npx tsc` / `npx vite` in the release build; `549f3e54` ("npx must not install on demand") fixed only `scripts/integration/run-in-runner.sh`. Others: `scripts/devnet/e2e.mjs:261`, `infra/devnet/Dockerfile.web:11`, `scripts/beta/browser-devnet.sh:107,113`. | `npx --no -- tsc ...`, `npx --no -- vite ...` (or `node_modules/.bin/`), with a test. |
| Low | `deploy/tor-static/prepare.mjs:81` (START.md text), `identity-check.sh:65` | **(tmpfs enforced)** "Tor loads private copies in tmpfs" is true only because the generated `compose.tor.yml` mounts `/tmp` as tmpfs (`adapters/tor.mjs:421`). The script never checks; under plain `docker run` without a read-only root the key copies go to the container layer (removed on exit, not shredded). | Reword to "when run through the generated Compose files, which mount `/tmp` as tmpfs"; optionally fail closed if `/tmp` is not tmpfs. |
| Low | `deploy/tor-static/README.md:100-102` | "Failures do not downgrade the transport or disable defenses" is accurate for sidecar startup (no fallback path in `tor-start.sh`; PoW and GPL required by `runtime-check.sh`). It does not mean the web app cannot reach clearnet RPCs (README:279-282 says so elsewhere). | "A failed startup check never falls back to a weaker Tor configuration." |
| Low | `tools/portable-hosting-kit/docs/TOR.md:171-172` | "The onion mirror must not ... load resources from clearnet hosts" reads as an enforced property; the generated server enforces only the app's own CSP, which allows `https:` connect targets. | "Operators must verify with a real Tor Browser that no clearnet request is made; the recipe does not enforce this." |
| Low | `tools/portable-hosting-kit/docs/TOR.md:122-124` | Container identity path `/var/lib/tor/hidden_service` and backup via `docker compose cp` of a live volume. CLI default is `/var/lib/tor/ghostpay-site` (`cli.mjs:692`); the static recipe uses `/var/lib/tor/ghostpay` and a stopped-service tar backup (README:182-199). Contradicts line 115 ("stop tor or copy atomically"). | Use the recipe's path and procedure, or say the path follows `--hs-dir`. |
| Low | `tools/portable-hosting-kit/docs/TOR.md:97-102,148-153,195-207` | Retrieved 2026-10-27 against tor 0.4.9.11; the container section describes Debian's `tor` package while GhostPay's recipe builds 0.4.9.17 and enforces that floor. `CVE-2026-87724` (line 101) could not be verified and its identifier shape is implausible. | Add a pointer to `deploy/tor-static/README.md`; re-verify or delete the CVE sentence. |
| Low | `tools/portable-hosting-kit/docs/TOR.md:17` | API sketch says `virtualPort` "default 80" only; with `publicOrigin` set it must be 80 (`adapters/tor.mjs`, enforced). | Add "must be 80 when publicOrigin is configured". |
| Low | `tools/portable-hosting-kit/docs/SERVER-PROFILES.md:103-104` | **(fixed)** Said `Onion-Location` is validated as `http(s)://<56 base32>.onion`. The code (`headers.mjs` `onionOrigin`) now accepts only canonical `http://<checksum-valid v3>.onion`: https and a trailing slash are refused (behaviour change). | Update to the canonical form. |
| Low | `deploy/TOR.md:4-5` | "artifact-verified" can read as authenticated; README:37-40 says the SHA-256 is only as strong as its independent channel. | "checksum-verified against an operator-supplied SHA-256". |
| Low | `deploy/tor-static/identity-check.sh:49,63`, `tor-start.sh:28` | **(fixed)** The lock is a bare directory: SIGKILL, OOM or host loss (and `docker stop` past its 10 s grace) leaves it and every later start refuses (fail closed). Manual `rmdir` recovery is documented (README:240-247). | Phase 1.1 (owner PID + boot id) if availability matters. |
| Low | `apps/web/scripts/scan-bundle.mjs:229-230` | Lean-report check is skipped silently when the report is absent. | Fail when the lean profile is active and the report is missing. |
| Low | `scripts/pages/verify-pages-site.mjs:276`, `scripts/release/verify-release-exclusions.mjs:173` | `--expect-commit` with no value silently disabled the commit check (fixed for `verify-pages-site`); `scripts/release/verify-release-exclusions.mjs:173` is not touched, and omitting `<site-dir>` there still needs a re-check. | Treat both as usage errors. |
| Low | `scripts/pages/build-pages.sh:39` | The "not inside apps/web" guard was a literal prefix test (fixed: non-normalized paths refused, then `realpath -m` on both sides for `//` and symlinked parents). | Normalize `$out` first. |

### Claims verified against implementation (no overclaim found)

- No downgrade of the sidecar: `tor-start.sh` refuses unknown options, a non-0700 or foreign-owned data dir, any missing,
  mismatched, partial, hardlinked or symlinked identity, and Tor below 0.4.9.17 without PoW or GPL. Tests:
  `identity.test.mjs`, `identity-diagnostics.test.mjs`. The real-Tor test skipped here.
- Canonical onion origin: `validateOnionOrigin` (`host-config.mjs:109`) requires `http:`, an exact `URL.origin` round trip,
  no port, 56 lowercase base32 characters and a valid v3 checksum; used by the host config, Tor adapter and `Onion-Location`.
- virtualPort 80: `HiddenServicePort 80 web:8080` generated; non-80 is refused when `publicOrigin` is set; the CLI has no
  virtual-port option.
- `_headers`: `prepare.mjs` refuses an archive without `_headers`; the kit never serves it (`NEVER_SERVED_NAMES`) and
  derives nginx headers from it. The Pages build drops it, so the README must not point at the Pages output (fixed in `f55b90b7`).
- Offline compose: `compose.identity.yaml` sets `network_mode: none`; `tor-static.yml` asserts both compose models.
  `compose.onion.yaml` removes ports and the publish network (`!reset`, `!override`, Compose >= 2.24.4).
- Tor source: SHA-256 pinned in `Dockerfile` and `prepare.mjs`; since `7e1ca949` the detached OpenPGP signature is also
  verified against pinned maintainer keys (`verify-source.sh`), with the signed hash required to equal the pin. Supply-chain residual: unpinned apt packages in the image build.

## Unverified

- Real Tor: no Tor binary here (`GHOSTPAY_REAL_TOR_BIN` skip), no onion reachability, no Tor Browser secure-context or
  WebCrypto behaviour, no Docker image build, no `identity-container.mjs` run, no tor-static CI evidence attached.
- The Tor 0.4.9.17 release, its hash provenance (Buildroot list) and the Tor Browser 16.0.1 metadata in
  `LIVE_ACCEPTANCE.md` were not re-fetched.
- Native engines: Firefox and WebKit were not run. Firefox "Page crashed" (GFX RenderCompositorSWGL / juggler, issue #613)
  is undiagnosed; the lane stays on dispatch/schedule/main only, no `continue-on-error`.
- #843 redirect-isolation and ContextHelp e2e were not run in Chromium here; coordination with #766 ControlTips is open.
- Full CI for both heads; GitHub PR numbers and trailers above.
