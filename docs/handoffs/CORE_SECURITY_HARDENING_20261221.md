# Core Crypto, Invoice Schema, UX Privacy & Relayer Guard Security Hardening Handoff — 2026-12-21

- **Branch**: `fix/core-privacy-relayer-hardening`
- **Base SHA (`origin/main`)**: `26af5911131e6596b074e5ee185f1c7f39799374`
- **Scope**: Standard-beta core security, key/passphrase durability, policy safety, and relayer-guard hardening (`AGENTS.md`, `STOP_WORK_20261125.md`, and `OWNER_SCOPE_20261215_PPV2_HOLD.md` compliant; zero excluded/paused F01–F14 or P07 activation).
- **Coordination & Conflict Avoidance**:
  - Earlier local worktree edits in `packages/tx-review` and `packages/ux-flow` were dropped/reverted before committing because concurrent open PRs `#1046` (`fix/tx-review-hardening`) and `#1053` (`fix/ux-presets-flow-security-hardening`) were opened on those packages.
  - Zero source/test file overlap verified against `origin/beta/standard-integration-20261220` (`#1033`), `.github/CODEOWNERS`, and open PRs `#1035`–`#1057` (excluding lockfile-only Dependabot `#1037`), with only an additive EOF entry in `docs/ai/ACTIVE_WORK.md`.

## Summary of Changes & Defects Resolved

1. **`@ghostpay/core-crypto`** (`metadata.ts`, `hex.ts`, `secret.ts`, `hardening.regressions.test.ts`):
   - Pre-checked canonical hex lengths in `parseMetadata`, `strictHexToBytes`, and `assertAddress` in O(1) before regex scanning, slice allocation, or address-cache writes.
   - Isolated `viewTag` byte arrays in `buildErc20Metadata` / `buildNativeMetadata` from caller mutations.
   - Hardened `isByteArray` / `copyCanonicalBytes` (`secret.ts`) to reject `SharedArrayBuffer`, ES2024 detached `ArrayBuffer` (both non-empty and 0-byte, same-realm and cross-realm), and revoked `Proxy` inputs without uncaught `TypeError`, and hardened `zeroize` with intrinsic `%TypedArray%.prototype.fill` + per-entry `try/catch`.

2. **`@ghostpay/invoice-schema`** (`json.ts`, `json.test.ts`, `passphrase.ts`, `expiry.ts`, `hardening.regressions.test.ts`):
   - Hardened plain objects in `canonicalize` (`json.ts`) identically to arrays via `Object.getOwnPropertyDescriptors`, rejecting own accessors, non-enumerable keys, symbol keys, revoked Proxies, cycles, and excessive acyclic nesting (`MAX_CANONICAL_DEPTH = 64` -> `JsonParseError` instead of `RangeError`), while snapshotting entries before child recursion (`json.test.ts:188-198` updated to trigger array-snapshot mutation via `Proxy.ownKeys`).
   - Hardened `passphrase.ts` (`readScryptParams`, `derivePassphraseKey`, `buildPassphraseAad`) with single-read parameter snapshots, `chainId`/`signerHex` checks, defensive `passBytes`/`salt` snapshots, and safe `ArrayBuffer.prototype.detached` + `try/catch` `Uint8Array` view checks (`PassphrasePolicyError` / `UnsupportedError`, never raw `TypeError`), covered across same-realm and `node:vm` cross-realm buffers.
   - Hardened `checkExpiry` (`expiry.ts`) with single-read `expiresAt`/`quote` snapshots and `try/catch` `SchemaError` guards against revoked Proxies and throwing getters.

3. **`@ghostpay/ux-privacy`** (`policy.ts`, `score.ts`, `hardening.regressions.test.ts`, `ux-privacy.fuzz.test.ts`):
   - Replaced multi-read validation + downstream property reads in `validateFriendlyPolicy`, `describePolicy`, and `toSchemePolicyInput` with `validateAndSnapshotPolicy` using `isPlainObject`, `readOwn` (`Object.hasOwn`), `readDenseElements`, and single-read snapshots inside `try/catch` (eliminating getter/Proxy TOCTOU between validation and on-chain `SchemePolicyInput` / human summary output, plus `Object.prototype` pollution leakage).
   - Guarded `formatDuration` (`typeof seconds !== 'bigint'`) and `shortAddress` (`typeof a !== 'string'`), and ensured `validateFriendlyPolicy` never throws on revoked Proxies or throwing getters.
   - Hardened `computePrivacyScore` (`score.ts`) with `isPlainObject`, single-read `readField` (`Object.hasOwn` + `try/catch`), rejecting arrays, revoked Proxies, and `Object.prototype` fallbacks with `UxPrivacyError`.

4. **`@ghostpay/relayer-guard`** (`secrets.ts`, `ip.ts`, `client.ts`, `breaker.ts`, `limiter.ts`, `challenge.ts`, `hardening.regressions.test.ts`, `relayer-guard.fuzz.test.ts`):
   - `secrets.ts`: validated `minBytes`/`maxBytes` finite integer bounds (`0 <= minBytes <= maxBytes <= 4096`, closing `NaN` length bypasses), `fileVar`/`valueVar` string checks, single-read `env`/`src` snapshotting in `loadOptionalSecret`/`loadSecret`, `ownProp` checks blocking `Object.prototype.ALLOW_SECRET_ENV` bypasses, `\0` path refusal, temporary buffer zeroing, and hex-length pre-bounds before regex scanning.
   - `ip.ts` & `client.ts`: typed `parseIp`/`parseCidr`/`groupOfBucketKey` guards, intrinsic `Uint8Array` + `SharedArrayBuffer`/detached-buffer checks in `copyBytes`, single-read snapshots (`bucketKey`, `cidrContains`, `TrustedProxies` bounded integer length, `resolveClientIp`), `ownProp` checks, and bounded right-to-left `X-Forwarded-For` scanning without unbounded `.split(',')` allocations.
   - `breaker.ts`, `limiter.ts`, `challenge.ts`: single-read constructor option snapshots (no retained mutable/getter config refs), `ownProp` guards blocking `Object.prototype.validated` bypasses, finite clock checks, `LossBudget` single-window snapshotting (`allowsAll`/`charge`/`reserveAll`/`settle`/`release`), atomic `resolve` before `MAX_LOSS_KINDS` errors, `LossBudget.admits` cross-window/overflow `perKeyLimit` enforcement (`window !== w` accounting fix caught by fuzzing), and `SharedArrayBuffer` secret refusal in `ChallengeService`.

## Verification Evidence (Latest Run on Exact Pre-Commit Tree)

| Check | Outcome | Evidence / Notes |
| --- | --- | --- |
| `npm run build:libs` | PASS (`exit 0`) | All workspace libraries rebuilt cleanly |
| `npm run typecheck` (`core-crypto`, `invoice-schema`, `ux-privacy`, `relayer-guard`, `chain-adapters`, `sdk`, `cli`, `web`, `relayer`, `pool-relayer`) | PASS (`exit 0`) | `0` type errors |
| `npm run lint` (`core-crypto`, `invoice-schema`, `ux-privacy`, `relayer-guard`, `web`, `relayer`) | PASS (`exit 0`) | `0` errors, `0` warnings |
| `npm test -w @ghostpay/ux-privacy` | PASS (`exit 0`) | `6/6` files, `65/65` tests (incl. `12,000` seeded fuzz runs); V8 coverage: `100%` Stmts / `100%` Branch / `100%` Funcs / `100%` Lines |
| `npm test -w @ghostpay/relayer-guard` | PASS (`exit 0`) | `7/7` files, `206/206` tests (incl. `13,500` seeded fuzz runs across 8 properties); V8 coverage: `98.48%` Stmts / `96.46%` Branch / `100%` Funcs / `98.97%` Lines |
| `npm test -w @ghostpay/core-crypto` | PASS (`exit 0`) | `13/13` files, `97/97` tests (incl. `13,000` seeded fuzz runs); V8 coverage: `97.6%` Stmts / `98.21%` Branch / `100%` Funcs / `97.13%` Lines |
| `npx --workspace=@ghostpay/invoice-schema vitest run` | PASS (`exit 0`) | `17/17` files, `863/863` tests (incl. `11,000` `json` fuzz runs + `25,000` `requestFile` fuzz runs); edited-file V8 coverage pre-`node:vm`-test-addition was `98.08%` Stmts / `96.93%` Branch / `100%` Funcs / `99.22%` Lines (full-package `--coverage` not re-run locally on final edit because 2-vCPU V8 instrumentation slows 16 sequential `scryptAsync(N=2^15)` calls in `passphrase.test.ts` past 60s) |
| `npm test -w @ghostpay/relayer` | PASS (`exit 0`) | `17` passed, `1` skipped (`e2e.anvil.test.ts` — `anvil` not installed on devbox); `470` passed, `5` skipped |
| `npx --workspace=@ghostpay/pool-relayer vitest run src/service.test.ts src/http.test.ts` | PASS (`exit 0`) | `2/2` files, `30/30` tests |
| `npx --workspace=@ghostpay/web vitest run src/lib/sweep.test.ts src/lib/session.test.ts src/lib/pay.test.ts src/lib/receipts.test.ts src/lib/scannerCore.test.ts` | PASS (`exit 0`) | `5/5` files, `212/212` tests |
| `npm run build -w @ghostpay/web` (+ `scan-bundle.mjs`) | PASS (`exit 0`) | `dist/` built cleanly; bundle scan passed (`22` files validated) |
| `bash scripts/scan-secrets.sh`, `npm run ci:check-actions`, `npm run ci:check-tx-origin`, `git diff --check` | PASS (`exit 0`) | No secrets, all 130 actions SHA-pinned, 40 Solidity files clean, clean diff |

## Follow-Up / Out-of-Scope Observations
- Pre-existing `tx-review` direct-caller findings observed before reverting `packages/tx-review` (left to PR `#1046`): if direct `review()` callers bypass `decodeTx`/`decodeTypedData`, validate omitted required intent fields and `0 <= bigint <= MAX_UINT256` / `chainId >= 1` bounds (`review.ts`), and avoid `Map`/`Set` cross-realm `instanceof` checks if cross-realm `ReviewPolicy` objects are expected.
- Pre-existing `ExpiringTable.purge()` note (`packages/relayer-guard/src/challenge.ts`): relies on monotonic `now` progression (`now - lastFullScan >= FULL_SCAN_INTERVAL_MS`), consistent with existing callers passing monotonic clocks.
- Foundry (`forge`/`anvil`/`solc`) is absent in this devbox, so Anvil tests remain skipped locally (`5` tests in `apps/relayer/src/e2e.anvil.test.ts`).
