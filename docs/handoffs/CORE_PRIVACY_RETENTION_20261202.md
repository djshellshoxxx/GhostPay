# Shared-core privacy retention and stopped-product dormancy gate — 2026-12-02

AI-assisted qualification by Claude Code session `01KtKj8mNK3PkvgBEf7qq7mp`, with read-only helper agents for row
drafting and one independent code review. **Not an audit, not a release authorization.** Nothing was deployed or
published, and no funds were used. GhostPay makes no anonymity or unlinkability claim.

## Pinned revision

- Branch `audit/core-privacy-retention-20261202`, base main `0934ea094cb1db90293b74d2d1e9d9324e09a883` (#768).
- **Code head for every run below: `a3c2a9077e1aefabeafdd8c4228fee6db0ff0fdc`.** Later commits on this branch change only
  docs (this file and `docs/ai/ACTIVE_WORK.md`).
- Environment: Node 22.23.5; Chromium from `/opt/pw-browsers`; 4 CPUs. `npm ci --ignore-scripts && npm run build:libs`.
  Foundry is **not installed** here (`forge`, `anvil` and `cast` are missing). No `ANVIL_BIN` was set.

## Deliverables

| Item | Path |
|---|---|
| D1 retention manifest and summary | `docs/privacy/core-privacy-retention.json`, `docs/privacy/CORE_PRIVACY_RETENTION.md` |
| D2 retention verifier and tests | `scripts/release/verify-core-privacy-retention.mjs`, `scripts/tests/core-privacy-retention.test.mjs`; static step in `.github/workflows/ci.yml` job `secrets-and-egress` |
| D3a source inventory | `docs/privacy/stopped-product-dormancy.md` |
| D3b emitted-content scan | `scripts/release/emitted-content-scan.mjs` (run by `verify-release-exclusions.mjs`), `scripts/tests/release-content-scan.test.mjs` |
| D3c activation-flag refusal and catalog strip | `apps/web/scripts/{stoppedProducts.mjs,stoppedProducts.d.mts,localBuildProfile.mjs}`, tests in `localBuildProfile.test.mjs` |
| D3d route test | `apps/web/src/stoppedProductRoutes.test.tsx` |

## Commands and real results (head `a3c2a907`)

| Check | Command | Result |
|---|---|---|
| Lean Pages build, **release mode** (clean tree, no `GHOSTPAY_PAGES_DEV`) | `bash scripts/pages/build-pages.sh <new dir>` | exit 0; `pages-evidence.json` commit `a3c2a907…`, `release: true`, DEMO (no manifests). Output: "Release exclusions verified: 383 rendered modules and 17 site files contain no F01, F02, F04, F08, F09, F11, F12, F13, F14, P07, FUTURE module; 17 emitted text files carry no unreviewed stopped-product name, route or build flag." |
| Release exclusions on that site | `node scripts/release/verify-release-exclusions.mjs <evidence>/ghostpay-lean-build.json <site>` | exit 0, same summary, no allowlist warnings |
| Retention gate, static | `node scripts/release/verify-core-privacy-retention.mjs` | exit 0: 26 mechanisms (23 verified, 3 partial, 0 gap) |
| Retention gate, full run | `node scripts/release/verify-core-privacy-retention.mjs --run --record <file>` | exit 0. **139/139 cited titles passed.** Vitest, cited files only: apps/web 48 files and 1066 tests, core-crypto 3/31, invoice-schema 4/114, payment-uri 1/7, chain-adapters 2/94, secret-box 1/32, with 0 failed and 0 skipped. node:test: `seller-keystore-recover` 18/18, `stealth-export-recover` 23/23, 0 skipped. **Playwright lean, desktop, 17 specs: 66 passed, 0 failed, 0 flaky, 1 skipped.** The skipped test is not cited by any row. |
| Lean e2e specs required by the task | covered by the run above: `core-journey`, `network-isolation`, `privacy-mask-history`, `sensitive-clipboard`, `recovery`, `independent-keystore-recovery`, `idle-session` (plus `flows`, `passphrase-vault`, `invoice-minimization`, `qr-invoice-image`, `invoice-link-clipboard`, `retention-resume`, `https-rpc-compatibility`, `individual-stealth-export`, `backup-panel`, `stealth-archive-recovery`) | all cited titles passed (see above) |
| Gate and build-guard node tests | `node --test scripts/tests/*.test.mjs scripts/pages/*.test.mjs apps/web/scripts/localBuildProfile.test.mjs` | 422 tests: 421 pass, 0 fail, 1 skip (`ssh-keygen not installed`, pre-existing) |
| Repository script tests (CLAUDE.md set) | `node --test scripts/testnet/*.test.mjs scripts/regtest/*.test.mjs scripts/tests/*.test.mjs scripts/agent/*.test.mjs` | 300 tests: 298 pass, **1 fail**, 1 skip. The failure is `scripts/testnet/verify-sources.test.mjs` "valid manifest: confirmed run invokes forge…": `cast: command not found` (Foundry missing). `scripts/testnet` is identical to main, so this is environmental and not a pass. |
| Affected checks | `node scripts/agent/affected.mjs --run --checks typecheck,lint,test` | apps/web typecheck OK and lint OK. apps/web test: 362 files (360 passed, 2 skipped), **4776 passed, 49 skipped, 0 failed**, coverage thresholds met; nocov 3/3. The node-script step exits 1 only on the same `cast` failure. The 49 skips are anvil-gated tests without `ANVIL_BIN`: **a skip is not a pass**, and hosted CI sets `REQUIRE_ANVIL=1`. |
| Secret scan, action pins, package map | `bash scripts/scan-secrets.sh`, `bash scripts/check-actions-pinned.sh`, `node scripts/agent/package-map.mjs --check` | OK, OK (120 refs), OK |
| Workflow YAML | `python3 -c 'yaml.safe_load(...)'` | parses |

### Red demonstrations (each gate fails when it should)

- **Content scan on main's unfixed build** (`0934ea09`, release-mode build on the clean base): exit 1 with 56 problems,
  for example `assets/{index,ar,es,ja}-*.js: F08 GhostID name "ghostId" emitted into the site` (DORM-1).
- **Activation flag through an env file** (`VITE_GHOSTID_OFFLINE_REVIEW=1` in an untracked
  `apps/web/.env.production.local`, removed afterwards). With main's build scripts the Pages build exits 0 and verifies,
  so the flag was silently accepted (DORM-2). With this change it exits 1:
  `lean build refuses stopped-product activation flag(s): VITE_GHOSTID_OFFLINE_REVIEW (F08 GhostID)`.
- **Planted fixtures** (`release-content-scan.test.mjs`, 10 tests): a planted product string in HTML, JS and JSON, a
  planted hash or view route, a planted `VITE_*` flag, camelCase identifiers, an empty site and a `.map` or `_headers`
  file each fail. Reviewed disclosure copy passes only in its reviewed form and file.
- **Retention negatives** (`core-privacy-retention.test.mjs`, 14 tests): each of these fails as required: missing id,
  dangling path, vanished test title, and verified without evidence. Also failing: a skip/todo/fixme or commented-out
  title, a symlinked parent dir escaping the repo, a Playwright `test.fail()`/skipped/flaky outcome, and schema errors.
- **Route test** (`stoppedProductRoutes.test.tsx`, 5 tests): it includes a positive control. In the full profile with
  the flag set, the GhostID reviewer appears, which proves the absence assertions can fail.

## Findings

| Id | Severity | Finding | Status |
|---|---|---|---|
| DORM-1 | Low | GhostID offline-reviewer copy (14 `ghostId.review.*` messages × 4 locales, `apps/web/locales/*.json:2379-2392`) shipped in the lean Pages bundle, unrendered | Fixed by lean-only catalog strip; scan regression |
| DORM-2 | Low | Lean Pages build accepted stopped-product activation flags from `apps/web/.env*` files (`build-pages.sh` clears only the process env) | Fixed by lean build refusal; unit and real-build regression |
| RET-1 | Gap (partial), **closed** | `address-reuse-warnings`: no render assertion for `DestinationReuseNotice`, and Sweep mounts it at `apps/web/src/views/Sweep.tsx:477` untested | Closed in this PR with test code only (see below). The row is now verified. |
| RET-2 | Gap (partial) | `tor-compatibility-truthful-network-disclosure`: Tor Browser acceptance never run; copy and no-silent-downgrade are tested only | Scoped follow-up |
| RET-3 | Gap (partial) | `encrypted-backups`: lean has no encrypted tag-vault (labels) export; `BackupPanel`/`TagArchive` are full-only (`apps/web/src/App.tsx:26`, rejected by `localBuildProfile.mjs`), while lean Scan writes tags | Scoped follow-up; owner decision (also reported in draft #815 as G1) |

The independent review of the first commit found 9 items. Eight were fixed in `a3c2a907`, each with a regression test:
the camelCase scan gap, the empty-site pass, static title matching on comments and skips, the Playwright `test.fail`
mapping, node:test suites counted as passed, symlinked parent paths, JSON parsing from stdout, and catalog-strip root
matching. The ninth, Node version on the CI runner, is informational: the static verifier is dependency-free and uses
only Node 20 APIs.

## Hosted CI follow-up (after the PR opened)

- `ghostid-native (lean-with-flag)` failed on `c9d40680`. Cause: this PR. The new lean refusal stopped the existing
  exclusion scenario, which builds lean with `VITE_GHOSTID_OFFLINE_REVIEW=1`, from building at all. I kept that scenario
  and added the process-env-only test override `GHOSTPAY_LEAN_EXCLUSION_TEST_ALLOW_FLAGS=1`, set only by that scenario;
  build-pages strips it. Reproduced locally: without the override the build refuses (as in CI); with it,
  `future-ghostid.spec.ts` gives 1 passed and 1 skipped, the counts that job asserts.
- `ts-check` failed only at `npm audit` on a new `ws` advisory (GHSA-37g9-w4hg-h9qr, no fix published). The lockfile is
  unchanged from main, and an unrelated branch on the same main fails identically. That needs a separate dependency
  decision, recorded on the PR.

## RET-1 closed (test code only, after the PR opened)

- `apps/web/src/components/DestinationReuseNotice.test.tsx` (3 tests) asserts that every advisory renders its own
  warning text in a polite live region. It goes red when the repeat-sweep text is swapped.
- `apps/web/src/views/Sweep.test.tsx` adds "renders the address-reuse warning for a destination this tab already swept
  to, for this or another seller profile". It goes red when the notice is unmounted at `Sweep.tsx:477`.
- The Pay-side render stays covered by the component test and `flows.spec.ts`. No source change.
- `address-reuse-warnings` is now **verified**: 24 verified and 2 partial in total.

## `ws` advisory facts (for the owner decision; no dependency changed here)

- GHSA-37g9-w4hg-h9qr affects `ws` `>=8.0.0 <8.23.0`. `ws` 8.23.0 and 8.23.1 are published.
- The root `package.json` `overrides` pins `"ws": "8.21.0"`, which is why npm reports "No fix available".
- Rendered lean modules contain no `ws`, `@solana`, `ethers` or `@fhevm` module, and the lean site emits no
  `WebSocket` constructor. The advisory does not reach the Pages artifact. It affects the production dependency tree of
  other workspaces, which `npm audit --omit=dev` covers.
- The likely fix is a separate dependency PR that raises the override to a patched `ws` (8.23.x), with lockfile and
  `THIRD_PARTY.md` updates and a full CI run.

## W-K review follow-up (2026-12-03, items L2, L4 and the full-dist crash)

- **L2:** a manual lean build with `GHOSTPAY_LEAN_EXCLUSION_TEST_ALLOW_FLAGS=1` exported now records
  `exclusionTestOverride` in its lean report, and `verify-release-exclusions.mjs` refuses any report carrying that
  marker. A real manual flagged build was refused, exit 1. A normal `build-pages.sh` (dev) still passes:
  383 modules, 17 text files.
- **L4:** the lean route test now covers hash routes for all ten products (12 hashes).
- **Full-dist crash:** an unreadable report made the CLI throw `TypeError: unusedAllow is not iterable`. It still exited
  1, but with a stack trace. It now prints a clean `cannot read lean report` problem. Regression added.
- Not changed here: M1 (static false credit, the coordinator's seam), M2 (F05/F10 rules, pending a recorded owner
  decision), M3 (extra manifest rows, owner scope) and M4 (a fresh `--run` after #832 lands, planned).

## Not run or not covered

- Firefox, WebKit and Safari, real mobile devices, third-party wallet extensions and hardware wallets, Tor Browser, real
  public RPC providers, and native assistive technology (VoiceOver, NVDA).
- Anvil-backed tests: 49 web tests skipped locally, and the anvil recovery scripts were not cited. `forge` and `cast`
  are not installed in this sandbox, and solc could not be fetched before (RELEASE_READINESS_20261126).
- Hosted CI on this head: see the PR checks.
- A content scan cannot see names written with `\u` escapes or split across concatenated strings. Module provenance
  remains the primary proof.
- `--run` is not wired into CI by design (cost). It belongs to local and release qualification.

## Next independent tasks

1. Owner decision on RET-3 (lean tag backup or documented non-portability).
2. Tor Browser acceptance pass (RET-2), with manual Firefox/WebKit/device passes on the built Pages artifact.
3. Optional: wire `verify-core-privacy-retention.mjs --run` into the release workflow once the owner accepts its run time
   (about 5 minutes here).
4. Reconcile with draft #815 (module-presence check), which is complementary and has no overlapping paths.
