# Hosting kit handoff (living file; update at every checkpoint)

Branch: `claude/portable-hosting-kit` (integration). Worker branches: `claude/hk-core`, `claude/hk-serve`,
`claude/hk-transports` (local worktrees `/workspace/hk-*`, not pushed; merged here after review).
Exact pushed SHA: see `git log -1 origin/claude/portable-hosting-kit`; status below is per checkpoint.

## Status (checkpoint 3: complete for review; draft PR #36, not merged)
| Area | State |
|---|---|
| All modules (core, serving, Tor/I2P, CLI, wizard, demo, privacy scan, overlay) | merged on this branch from `claude/hk-core`, `claude/hk-serve`, `claude/hk-transports` (worker branches were local only; their commits are in this branch's history) |
| Local checks | lint clean; typecheck clean; `HK_DOCKER_TESTS=1 HK_BROWSER_TESTS=1 npm test`: 280 tests, 279 pass, 0 fail, 1 skip (Java I2P runtime absent); `scripts/scan-secrets.sh` OK; `scripts/check-actions-pinned.sh` OK; local CodeQL `javascript-code-scanning` suite on the kit: 0 results |
| GitHub CI | Run at an earlier commit: `kit` and `qualify-ghostpay-web` passed; `secrets-and-egress` and `CodeQL` failed. Both causes are fixed (the policy regex tripped `scan-secrets.sh`; CodeQL flagged 2 test-file patterns). Re-run on the latest commit was still queued at handoff. |
| Real GhostPay build | `apps/web/dist` from `main` edb0051: validate/package/verify/preview/profile pass; content digest `sha256:26a0a84c8c9ea671c01fe6436eb89a780d95ef9735c3f75ee00241983ea68ef7` (stable across kit revisions); real nginx 1.24 serves it with `_headers` CSP/cache/CORP exactly; headless Chromium renders it with no CSP violations or console errors |
| Independent review | 3 passes. Pass 1: 10 findings; pass 2: 5 + a `--git-dir` bypass; pass 3: 1 (CSP script sources). All fixed with regression tests. Accepted partials: a replaced OPERATOR.md is not detectable without the archive SHA-256 (documented); renamed Tor control sockets cannot be caught by name; I2P `eepPriv.dat` reuse is only documented |

## Reconciliation with recovered GhostPay work (2026-10-27)
Inputs (owner uploads, kept outside the repository; private, not committed): an exact recovery patch
`edb0051 -> 0f85ee9` and a handoff with an incremental patch to tree `a1478b2c`.
- Verified here: every embedded gzip/base64 block matches its stated length and SHA-256. In a detached worktree at
  `edb0051` (= current `main`), the recovery patch applies and `git write-tree` = `3c0aee8d7716c4495cf363d52931681b2d3e5316`;
  the incremental patch then gives `a1478b2cfd2321996b8a436aec6b0b04ffb1845d`; all 13 listed file hashes match.
  These are **tree snapshots**; the producer's commit history is not reconstructed and is not claimed.
- Ownership: that handoff names its own "root" as sole GhostPay integrator (branch not on GitHub). Its 172 changed
  files (apps/web, packages, relayer, docs, lockfile) are **outside this task and not imported** here; publishing
  them was not authorized by the recovery file. Its API ledger and dispatcher script were inspected as data only,
  not executed, and are not copied anywhere.
- Overlap with this branch: **none** (no file changed on both sides; this branch only adds `tools/portable-hosting-kit/**`
  and `.github/workflows/hosting-kit.yml`). Hosting-relevant recovered changes: `_headers` adds
  `/ghostpay-embed-v2.js`; `deploy/nginx` adds the v2 location and an opt-in `security-headers-embed.conf`.
- Qualification of the recovered build (built in the isolated worktree from its own lockfile; 13 files):
  kit validate/package/verify/profile pass; real nginx 1.24 serves `ghostpay-embed-v2.js` with CORP cross-origin and
  `max-age=3600` from the recovered `_headers`; `HK_WEB_DIST=<recovered dist> HK_BROWSER_TESTS=1` real-build CLI test and
  Chromium test pass (CSP served unchanged; no CSP violations/console errors). Content digest
  `sha256:191e22dde7c3fdc608021a7e45f599e9bc5c8fb6fa59bdc7e42325f877ca712e`. No kit change was needed.
- **Owner decision (isolated, not implemented):** the recovered iframe-embed mode (spec 14, opt-in,
  `VITE_EMBED_IFRAME=1`) needs a per-host `frame-ancestors` allowlist of reviewed merchant origins and no
  `X-Frame-Options`. The kit currently allows only `'none'`/`'self'` and keeps headers in the immutable site.
  Supporting it would mean a host-config field (explicit https origins only, never `*` or scheme sources) applied as
  a host overlay. The default build (`frame-ancestors 'none'`) is unaffected.

## Audit fixes (2026-10-28, cluster E; regression tests in `test/integration/cli-hardening.test.mjs`)
- L7-M3: `preview` and `profile` pass `--expect-sha256` / `--expect-digest` to `extractArchive` and fail with an explicit
  mismatch error (exit 1); every command refuses options it does not use (exit 2) instead of ignoring them.
- L7-L5: a directory input is copied (regular files only, O_NOFOLLOW, identity re-checked) into a private mkdtemp dir,
  the copy is verified, and only the copy is previewed or exported; the original stays a forbidden root for keys.
- L7-L2: `package --git-dir` refuses any `filter.<name>.clean/smudge/process` config (covers `$GIT_DIR/info/attributes`,
  which `--attr-source` does not) and runs `git status --ignore-submodules=all`.
- L7-M1: README and PROFILE-README say `static/www` omits `_headers`; `profile --with static` prints that warning.
- Review E-R1: `profile` refuses (exit 2) an `--out` inside or containing a directory input (realpaths, the static
  export's `within()` test): the export reads the private copy, so its own site/out check no longer covers the input.

## Decisions and findings (reuse; do not re-investigate)
- Zero runtime deps, Node >= 22, `.mjs` + JSDoc + `tsc --checkJs` strict; tests `node:test`. Kit-local eslint config
  (root config ignores `*.mjs`). Outside npm workspaces on purpose: no lockfile/root-config edits.
- Header source of truth: the site's `_headers` (GhostPay: `apps/web/public/_headers`); kit default only if absent.
- Archive: ZIP, single top dir, `site/` immutable bytes, manifest + SHA256SUMS + sidecar `.sha256` outside.
- Replikrazy: no licence grant -> no code copied; manifest file records match its draft `ArtifactFile` shape.
- `packages/net-transport/src/onion.ts` has the same v3 onion checksum; kit keeps a dependency-free copy, cross-check
  test `test/config/onion-crosscheck.test.mjs` (203 addresses agree).
- Audit WEB-APP-03 / plan "origin isolation": subpath profiles refused unless `--allow-shared-origin`.
- Plan "digest-pin Docker images": container profile must pin by digest (serving worker requirement).
- Real build ships `deployments/README.md` -> `md` added to the allowlist.
- GhostPay routes by hash (`#gpi=`), relative assets (`base: './'`): subpath works; deep-link fallback only 1 level.
- Sandbox: Docker daemon started manually (test only); nginx 1.24, tor 0.4.9.11, i2pd 2.49 installed, not running.
- No prompt-caching controls exposed by this runner; no Caveman skill installed (`/mnt/skills` empty).
  Only one model is available for agents (no cheaper model selectable).

## Findings about existing repo files (not changed; outside this task)
- `deploy/tor/torrc`: no PoW / intro-DoS / stream limits; `web:8080` resolved once at tor start.
- `deploy/tor/Dockerfile`: base image tag not digest-pinned (since pinned); `ca-certificates` unneeded.
- `infra/publish/torrc.example`: `Log notice file /dev/null` discards errors.
- Debian tracker lists CVE-2026-87724 (remote crash, fixed in tor 0.4.9.12) open for trixie; tested binary 0.4.9.11.
- `apps/web/index.html` `<noscript>` links `help.html`/`privacy.html`, which are not in `apps/web/dist` (404).

## Remaining
1. Confirm the GitHub CI re-run on the latest commit (secrets-and-egress, CodeQL, kit, qualify-ghostpay-web).
2. Recovered tree `a1478b2c` is qualified (see reconciliation). Later private work beyond it remains unavailable.
3. Owner decisions before any public mirror: ADR-0015 gates, dedicated origin, TLS terminator, signing/publishing of digests.

## Not verified (by design or by environment)
Real Tor/I2P reachability; Tor Browser / I2P browser secure-context behaviour; wallet compatibility; Java I2P runtime;
a real TLS terminator; Cloudflare/Netlify runtime `_headers` behaviour; IPv6 listeners; HTTP/2; nginx versions
other than 1.24.0 (host) and 1.30.6 (container image); case-insensitive filesystems.

## Operator-only (never automated)
Activating nginx/containers/Tor/I2P, creating onion/I2P identities, TLS certificates, DNS, firewall, publishing.
