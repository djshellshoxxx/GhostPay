# Session 6 independent reviews, 2026-12-29

Unbatched open pull requests #1289, #1290 and #1291: not in S1's 12:07 UTC batch C list on #380. Reviewed against main `6deec10b0` and batch B `integration/s1-batch-b-1229` `e58f3e7f2`. No push or comment to the PR branches. Local runs: Node v22.24.0, `npm ci --no-audit --no-fund --ignore-scripts`, `node scripts/agent/affected.mjs --prepare <workspaces>`, coverage off, no fuzz or stress. Each run was in a clean detached worktree at the PR head (`git status --short` empty).

Author: each PR has one commit by `noone <127660907+djshellshoxxx@users.noreply.github.com>`, opened by `djshellshoxxx`. The added ACTIVE_WORK claims name the worker `Antigravity` and carry no `GP-` claim id. The #1290 and #1291 bodies say vitest, tsc and ESLint were not run ("no node_modules").

| PR | Branch | Head | Verdict | S6 fix branch |
|---|---|---|---|---|
| #1289 | `fix/release-pages-verifiers-1229` | `05d1c24a50663cd2cede54c8835453421086c557` | READY-FOR-S1 | none needed |
| #1290 | `fix/core-pay-sweep-safety-1229` | `da95ec9cadd23c7011ebbdb7eaa6cf5fab3b7e9f` | CHANGES-NEEDED | `claude/s6-fix-pr1290-1229` `effcd435fbcb124ecb46a603f4bec9976afdb1e0` (tests only; the gas-floor finding stays open) |
| #1291 | `fix/net-transport-cli-reader-hardening-1229` | `1ef087cba25e22fa30166d0e6a7e4196669f3f99` | CHANGES-NEEDED | `claude/s6-fix-pr1291-1229` `88187024a9302d6b24fd64bdaf737a2e99334a10` (all findings fixed, checks green) |

Merge-tree (`git merge-tree --write-tree`): each PR merges cleanly with main `6deec10b0`, with batch B `e58f3e7f2` and with `claude/s6-batch-1229`. Merged with each other, every pair conflicts only in `docs/ai/ACTIVE_WORK.md`: the claims are append-only, so keep both.

## #1289 release and Pages verifier hardening: READY-FOR-S1

Scope: `scripts/{pages,release,tests}` release and Pages gates plus one additive claim. No product, crypto, contract, dependency or workflow change. This hardens existing release gates, which the owner directive says to keep.

Findings:
- `scripts/release/verify-release-core.mjs:1213-1216`: ❓ q: `meta http-equiv=refresh` with a relative URL passes, and one without a URL is refused. Should the bundle refuse every refresh?
- `scripts/release/verify-release-core.mjs:1143-1157`: 🔵 nit: `decodeHtmlRefs` nearly duplicates the one in `scripts/pages/verify-pages-site.mjs`, with different entity coverage. Keep one, or note why the release verifier stays standalone.
- `scripts/release/verify-release-exclusions.mjs:214-223`: 🔵 nit: the `rootValid` lstat repeats the root guard that is now in `scanSiteContent` (`emitted-content-scan.mjs:200-211`). It only stops the problem being reported twice.
- `scripts/pages/verify-pages-site.test.mjs:160`: FYI: the changed assertion adds a rendered `src/main.tsx` module because of the new "no rendered application module" rule. The test is not weaker.
- FYI: the new exact CSP parsing accepts the real policies in `apps/web/{index,help,privacy}.html`.
- FYI: `exclusionTestOverride` is written only when overrides are present (`apps/web/scripts/localBuildProfile.mjs:306`), so refusing the key in any form does not break normal builds.
- FYI: ESLint ignores `scripts/**`: all 10 files reported "File ignored", so lint does not check these files.

Commands at `05d1c24a5`:
- `npm run build:libs`: exit 0.
- `node --test scripts/pages/*.test.mjs`: 127 tests, 127 pass.
- `node --test scripts/tests/release-*.test.mjs scripts/tests/verify-release-core-hardening.test.mjs`: 220 tests, 209 pass, 0 fail, 11 skip (`ssh-keygen` missing).
- Mutation: the 5 source files were reset to main and the 5 changed or added test files were run. Result: 56 tests, 46 pass, 10 fail. All 10 failures are the new regression tests. The files were restored and `git status` was clean.
- `bash scripts/scan-secrets.sh`: OK. `git diff --check origin/main...HEAD`: clean.
- PR CI snapshot about 13:20 UTC: 9 success, 2 neutral, 1 skipped, 19 queued. The successes include "Build and verify the Pages site", which runs `verify-release-exclusions`, `verify-paused-exclusions` and `verifySite` on a real lean build. MCP returned no head SHA for the check runs; the PR has one commit.

## #1290 core pay/sweep/payments safety: CHANGES-NEEDED

Scope: `apps/web/src/lib/{payExec,sweep}.ts`, `packages/chain-adapters/src/payments.ts`, their tests, plus one claim. This is core payment and sweep code, which is in scope.

Findings:
- `packages/chain-adapters/src/payments.test.ts:555`: 🔴 bug: `node({ blockHash })` gives `World` a property it does not have (TS2353, chain-adapters typecheck exit 2). The fake RPC ignores it, so the "non-canonical block" half of the test never runs. Fix: use `canonicalHash`.
- `packages/chain-adapters/src/payments.test.ts:550,558`: 🔴 bug: `toMatchObject({ observedBalance: undefined })` fails when the key is absent (1 failed, 48 passed). Fix: use `expect(r).not.toHaveProperty('observedBalance')`.
- `apps/web/src/lib/sweep.test.ts:840`: 🔴 bug: the ERC-20 floor test sweeps the Base Sepolia `target.token` on chain 11155111. The token is refused with `TOKEN_NOT_ALLOWLISTED` (1 failed, 257 passed). Fix: use Sepolia USDC `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238`, as L873 does.
- `apps/web/src/lib/sweep.ts:745-746`: 🟡 risk: the clamp to `TRANSFER_GAS` (21 000) does not do what the PR says.
  - 21 000 is below the intrinsic gas of the 68-byte ERC-20 `transfer` calldata. The four selector bytes alone bring it to at least 21 064. For an amount of 777 it is 21 584, and more under the EIP-7623 calldata floor.
  - A node therefore still refuses the transaction as "intrinsic gas too low". `sweep.ts:858-866` then still records `unknown-after-handoff`, so the claimed fix for the nonce lock does not happen.
  - The clamp is harmless: it never lowers gas.
  - Fix: refuse an estimate below the transfer's intrinsic gas before signing (this needs a catalog key), or drop the clamp and correct the PR claim.
- `apps/web/src/lib/sweep.test.ts:854`: 🔵 nit: the `1_800_000_000.5` case passes on main as well, because it is already within the 30 s safety margin. Only the `NaN` and `MAX_SAFE_INTEGER + 1` cases test the new check.
- `packages/chain-adapters/src/payments.ts:267-284`: FYI: router claims refused before the block-hash check no longer carry `observedBalance`. No code outside tests in `apps`, `packages` or `tools` reads `observedBalance` (grep), so there is no UI regression. `readBalanceOf` (L113-130) returns `undefined` on error, so moving the read into the `try` changes no outcome. The non-router path (L260-262) still reads the balance before any plausibility check; that path is unchanged and out of scope.
- `apps/web/src/lib/payExec.ts:460-482`: OK: up to 6 reads 1.5 s apart, with `assertBuyerChain` after every read. The test sees 3 reads and 2 sleeps.
- `apps/web/src/lib/sweep.ts:128-131`: OK: a `NaN` `expiresAt` used to pass both `<=` checks. This is a real fix.

Commands at `da95ec9ca`:
- `npm run typecheck -w apps/web`: exit 0.
- `npm run typecheck -w packages/chain-adapters`: exit 2 (TS2353).
- `npx eslint` on the 6 changed files: clean.
- `vitest run src/lib/payExec.test.ts src/lib/sweep.test.ts src/lib/payExec.networkIdentity.test.ts src/lib/sweep.quoteExpiry.test.ts`: 1 failed, 257 passed (258).
- `vitest run src/payments.test.ts` (chain-adapters): 1 failed, 48 passed (49).
- `node scripts/check-tx-review-guard.mjs`: ok. `scan-secrets`: OK. `git diff --check`: clean.

Fix branch `claude/s6-fix-pr1290-1229` `effcd435f` (parent `da95ec9ca`) changes 3 test lines in 2 files. The sweep.ts gas floor is unchanged there.
- web typecheck: 0. chain-adapters typecheck: 0. eslint on the 6 files: clean.
- web vitest, same 4 files: 258/258. chain-adapters `payments.test.ts`: 49/49.
- `scan-secrets`: OK. `git diff --check`: clean.
- Mutation: each source file was reset to main in turn.
  - `payments.ts`: 1 test fails (the new one).
  - `sweep.ts`: 4 fail (gas clamp, empty `relayerUrl`, `NaN`, `MAX_SAFE_INTEGER + 1`).
  - `payExec.ts`: 2 fail (C5-PAY-1 grant and revoke).
  - The files were restored and `git status` was clean.

## #1291 net-transport, CLI and offline-reader hardening: CHANGES-NEEDED

Scope: `packages/net-transport`, `packages/cli`, `tools/payment-journal-reader/build.mjs`, plus one claim. Tor compatibility is a protected shared-core item. FYI: CLI work is outside the Pages-beta release focus in AGENTS.md, but this PR adds no new CLI surface.

Findings:
- `tools/payment-journal-reader/build.mjs:18`: 🔴 Critical: the alias `find: /\/i18n\/source(?:\.ts)?$/` is not anchored.
  - Vite replaces only the matched suffix, so `../i18n/source` becomes `../<absolute path>/messages.ts`.
  - The build then fails with `UNLOADABLE_DEPENDENCY` at `apps/web/src/lib/errors.ts:4`, so the offline journal reader cannot be built.
  - `node --test tools/payment-journal-reader/test.mjs`: 0/1. `node --test tools/offline-recovery/test.mjs`: 27/28 (test 18, "offline builders ... rebuild byte-identically").
  - The CI step "Verify standalone backup and payment journal recovery from disk" (`ci.yml:274-282`, e2e lean) would fail.
  - Fix: restore `/^\.\.\/i18n\/source$/`.
- `packages/net-transport/src/ohttp.test.ts:378,414`: 🔴 bug: `globalThis as { fetch?: typeof fetch }` followed by `g.fetch = saved` fails with TS2412 under `exactOptionalPropertyTypes` (net-transport typecheck exit 2). Fix: use `{ fetch?: unknown }`, as L366 does.
- `packages/net-transport/src/ohttp.test.ts:388`: 🔴 bug: `@typescript-eslint/unbound-method` error on `ReadableStream.prototype.getReader`. Fix: `vi.spyOn(ReadableStreamDefaultReader.prototype, 'releaseLock')`.
- `packages/cli/src/payment-context.ts:134-136`: OK: an https onion URL is refused up front when `allowOnion` is 0 (exit 6, `ONION_URL`).
- `packages/net-transport/src/resilience.ts:449-452`: OK: the only callers are in the CLI (`payment-context.ts:226,230`). Non-positive integer timeouts still reach the existing `TIMEOUT_ERROR` path.

Commands at `1ef087cba`:
- net-transport typecheck: exit 2. cli typecheck: 0.
- eslint on 8 TS files: 1 error. `build.mjs` is ignored by the ESLint config.
- net-transport vitest `resilience.attemptTimeout`, `core`, `ohttp`: 114/114. cli vitest `tor-cli`: 4/4.
- `tsc -p tools/payment-journal-reader/tsconfig.json`: 0.
- payment-journal-reader test: 0/1. offline-recovery test: 27/28.
- `scan-secrets`: OK. `git diff --check`: clean.

Fix branch `claude/s6-fix-pr1291-1229` `88187024a` (parent `1ef087cba`): restores the anchored alias and rewrites the lock test with the `unknown` type and `vi.spyOn`.
- net-transport typecheck: 0. cli typecheck: 0. eslint on the 8 files: clean.
- net-transport vitest: 114/114. cli vitest: 4/4. payment-journal-reader tsc: 0.
- payment-journal-reader test: 1/1. offline-recovery test: 28/28.
- `scan-secrets`: OK. `git diff --check`: clean.
- Mutation: each source file was reset to main in turn.
  - `profiles.ts`: 1 fails (reader lock).
  - `resilience.ts`: 8 fail (all invalid-limit cases).
  - `settings.ts`: 1 fails (rpc mode URL rules).
  - `payment-context.ts`: 1 fails (Tor fail-closed cases).
  - The files were restored and `git status` was clean.
