# Desktop engine recovery qualification — 2026-12-01

Status: in progress. Recovery, browser compatibility and release acceptance are not marked complete.

## Source and ownership

- Integration baseline: remote main `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Branch: `qa/recovery-cross-engine-20261201`; runner checkpoint `81dde55244d2b6341f0cf4c0ffb9d784e89b270d`, tree `824c075db5919e436f68194db69cf3356dee1d7a`.
- Own only the new recovery config, additive ACTIVE_WORK claim and this handoff. Existing recovery runtime, fixtures and specs are unchanged. No dormant product or experimental pool is enabled.
- Local main was fast-forwarded from `c7c6349c` after fetching GitHub. The nested independent `ghostpay/GhostPay` clone, sibling worktrees, dirty Scan patch and invalid `GhostPay-mobile` metadata were preserved. No branch was deleted or reset.
- GitHub API reported owner pull/push/admin permissions and main unprotected. Repository integration protocol still applies: generation 79 is held by `claude-cloud-lead-ghostpay-6a` at lock commit `489f8d50b8382433381b981d00ad9b170197d7e2`; expiry is not release. No main merge or deployment is authorized by this handoff.

## Reproduction

Node `26.13.1`, npm `12.0.2`, TypeScript `5.9.3`, Playwright `1.64.1`, Windows. Install dependencies with the repository's pinned setup before rebuilding libraries. Firefox's matching engine was installed for this task; Chromium and WebKit were already present.

From the repository root, run `npm run build:libs`. From `apps/web`, use PowerShell:

```powershell
$env:GHOSTPAY_LOCAL_BUILD_PROFILE = 'lean'
$env:GP_COMMIT = '81dde55244d2b6341f0cf4c0ffb9d784e89b270d'
$env:PLAYWRIGHT_NO_COPY_PROMPT = '1'
node ../../node_modules/@playwright/test/cli.js test --config playwright.recovery.config.ts
```

The config selects exactly two existing specs on actual desktop Chromium, Firefox and WebKit, uses one worker and zero retries, rejects an explicit non-lean profile, and builds a fresh local preview with the existing signed synthetic manifest. It does not reuse a running server. Chromium launch options are excluded from the other engines. Screenshots, traces and video are off; `PLAYWRIGHT_NO_COPY_PROMPT` suppresses Playwright 1.64.1's additional failure-page snapshot. Ordinary assertion/error output can remain. Use synthetic material only.

The server readiness budget is 180 seconds. The unchanged specs set their own 180-second (keystore) and 300-second (archive/master) test deadlines; the inherited 60-second config default does not replace those overrides. Test output goes under ignored `.integration-fixtures/recovery-test-results`. Retain an artifact fingerprint immediately after the run, before another web build.

## Evidence ledger

Local disposable logs are under `.integration-fixtures/recovery-20261201/`; they are not shipped or committed.

| Check | Actual result |
| --- | --- |
| Playwright `--list` with recovery config | Exactly six cases, two per actual engine. |
| Explicit `GHOSTPAY_LOCAL_BUILD_PROFILE=full` | Refused with the expected lean-only error (config worker). |
| Targeted strict TypeScript compilation of the new config | Passed, including `exactOptionalPropertyTypes`. |
| `bash scripts/scan-secrets.sh` using Git Bash | Passed: no committed env files or key material. |
| Reference recovery tests | 46 passed, 0 failed/skipped; 164.5 seconds. Includes bounded fuzz, malformed/tampered input, maximum accepted KDF import, codec parity and recovery outside the repository. |
| Focused ux-vault codec tests, five files, `--maxWorkers=2` | 72 passed, 4 failed. Three 60-second timeouts in `stealth-export-portable.test.ts` (header authentication, valid-looking AAD edits, maximum archive), followed by an encryption-spy count mismatch (3 versus 2). Library build was running concurrently. Cause and isolated rerun remain open; no assertion or timeout was changed. |
| ESLint on config without an explicit project | Parser refused: new config is outside the existing web tsconfig's include list. Direct type-aware lint with an explicit default-project allowance is being checked. |
| All-library build | Pending process completion. |
| Six-case browser matrix | Pending. |
| Hosted exact-head CI | Pending branch publication and PR. |

Reference command: `node --test scripts/recovery/seller-keystore-recover.test.mjs scripts/recovery/seller-keystore-recover.fuzz.test.mjs scripts/recovery/stealth-export-recover.test.mjs`.

Codec command, from `packages/ux-vault`: `node ../../node_modules/vitest/vitest.mjs run src/stealth-export-portable.test.ts src/stealth-export-portable.property.test.ts src/keystore-portable.vectors.test.ts src/keystore-portable.fuzz.test.ts src/keystore-portable-memory.test.ts --coverage=false --maxWorkers=2`.

## Review

A separate offline worker reviewed both changed files and supporting config/spec behavior. Codex Security diff scan `9f38f421-ea1d-4063-8c73-41615bacb1b9` sealed the exact `0934ea09..81dde552` range with no reportable findings. This is an AI-assisted static feature review, not a third-party audit or application-wide qualification; its canonical report remains in the local Codex Security workbench. Later evidence-only documentation is outside that sealed range.

## Evidence boundaries and next actions

- Keystore recovery closes the original BrowserContext, independently derives a synthetic payment key, checks its address with viem and restores identity in a fresh context. It does not restart the engine process or import into an installed wallet.
- Archive/master recovery leaves the original context open and uses separate storage. Export-side leak checks do not cover the fresh recovery context. Its negative cases assert no rendered keypair; their download counter begins later, so they do not establish zero earlier downloads. Master loading checks the displayed meta-address, not a subsequent spend.
- UI calls retain production-default KDF paths; these unchanged specs do not explicitly assert downloaded KDF header values. No reduced-cost override is added.
- Local routes fulfill synthetic RPC/deployment fixtures or abort off-origin HTTP. This does not establish universal egress or Tor isolation. The lean local E2E artifact is distinct from the final Pages release artifact. No real-device, public-testnet, settlement/finality or third-party-wallet acceptance is claimed.
- Finish the library build; reproduce the timed-out codec file without concurrent builds; investigate any remaining failure. Then execute the six-case matrix, record per-case outcomes and artifact/engine identity, update this ledger, publish a reviewable checkpoint and require exact-head CI. Main integration remains subject to legitimate lease reconciliation.

Context7's official hosted MCP was configured, authenticated and verified with a Playwright documentation query. It adds no application runtime dependency or egress.
