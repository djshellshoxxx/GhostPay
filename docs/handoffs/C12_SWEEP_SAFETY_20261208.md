# C12 — Sweep, withdrawal and interrupted-funds rescue — Completion & Qualification Handoff

Date: 2026-12-08  
Branch: `feat/c12-sweep-safety-journal-fees`  
PR: `#920` (`https://github.com/djshellshoxxx/GhostPay/pull/920`)  
Base SHA (`origin/main`): `b40f2eca49318539a3c118d5a5bc797d7bd08f25`  
Engineering HEAD (pre-docs): `46038f5b01a8ea4b0f21c39c9b7592141c475b5a` (`87b1285d` claim, `9906837b` Slice 1, `6985be99` 110k fuzz, `d706ae5a` E2E, `46038f5b` audit repairs)

## 1. Status Separation

| Dimension | Status | Scope / Qualification Constraint |
| --- | --- | --- |
| `IMPLEMENTATION_COMPLETE` | `true` (disjoint C12 core) | Hardened `apps/web/src/lib/sweepAttemptJournal.ts` (durable `localStorage` + `legacySweepStorage` + `migrateLegacySweepJournal`, fail-closed `browserSweepStorage` / `legacySweepStorage`, hybrid `nonce+order` refusal, non-string/UTF-8 byte cap enforcement, single-read snapshot + full per-field validation in `toSweepLock`, `isUnresolvedSweepLock`, and read-only `inspectSweepJournal`), `apps/web/src/lib/opStackFee.ts` (`uint256`-bounded `sweepFeeFields` and single-read fail-closed `sweepFeeReserve` with oracle overflow & pre-Isthmus revert separation), and `apps/web/src/lib/destinationWalletScope.ts` (`TypeError` callback check, idempotent disposal gating, single-read `Reflect.apply` provider registration with partial rollback, partial DOM/SSR guards). Caller hardening in `state.tsx`, `sweep.ts`, and `Sweep.tsx` is deferred cleanly for post-PR `#906`/`#886`/`#842` integration. |
| `AUDIT_COMPLETE` | `true` (internal AI only) | Independent read-only AI audit completed (`research` subagent `59798e9993086fe7a0cb1c10333ece28`): 0 Critical, 0 High, 2 Medium, 4 Low; zero active-worker overlap or stop-work violations. All 5 technical findings (`MEDIUM-1`, `MEDIUM-2`, `LOW-1`, `LOW-2`, `LOW-3`) were reproduced red (`4/16`) and repaired (`46038f5b`); `LOW-4` is resolved by these handoff artifacts. AI review is NOT equivalent to an independent professional security audit. |
| `QA_COMPLETE` | `true` (Chromium full & lean) | Real Google Chrome (`desktop` project) passed `6/6` under `full` (`c12-sweep-safety.spec.ts` 4 + `sweep.spec.ts` 2, `1.8m`) and `4/4` under `lean` (`c12-sweep-safety.spec.ts`, `1.4m`) on `46038f5b`. |
| `MERGE_READY` | `true` | All authorized local engineering, red->green regressions, 14-file coverage suite, 110,000-case fuzz, `full`/`lean` builds, security scans, and Chrome E2E gates pass on `46038f5b`; active-worker boundaries & Nov 25 stop-work directive respected. |
| `INTEGRATED` | `false` | Blocked on integration lock (`automation/ghostpay-integration-lock` gen 81), PR coordinator review (`#907`), and CI. |
| `FULLY_QUALIFIED` | `false` | `EXTERNAL_QUALIFICATION_BLOCKED`: Firefox/WebKit/Tor Browser, physical mobile devices, real OP Stack testnet fee-oracle contract, independent professional security audit, caller hardening deferred to PRs `#906`/`#886`/`#842`, and external integration lock. |

## 2. Recovered Work & Disjoint Ownership

- **Hardened C12 fund-safety core (`9906837b`, `46038f5b`)**:
  - `apps/web/src/lib/sweepAttemptJournal.ts`: Preserved `origin/main`'s durable `localStorage` model (`browserSweepStorage`), legacy `sessionStorage` migration (`legacySweepStorage`, `migrateLegacySweepJournal`), and non-tombstone write-failure handling (`MAX_SWEEP_ATTEMPTS = 64`, `MAX_OTHER_HASHES = 3`), while closing:
    - `MEDIUM-1`: `browserSweepStorage()` fails closed with `SweepJournalUnavailableError` when `typeof window !== 'undefined'` and `window.localStorage` is missing or lacks `getItem`/`setItem`; `legacySweepStorage()` fails closed on non-null broken storage objects.
    - `MEDIUM-2`: `toSweepLock()` snapshots fields/arrays once (`Array.from`) and enforces full per-field schema/range validation (`chainId`, `owner`, `status`, `nonce`, lowercase normalized `expectedHash`/`otherHashes`, `order` relayer/uint256 nonce/deadline/extra fields, and `expectedHash || order`), keeping `nonce + order` mutual exclusion in `encode()`/`decode()`/`writeSweepAttempt()` so `state.tsx`'s `sameNonceReplacement` error remains intact.
    - `LOW-3` + core checks: non-string storage return rejection, UTF-16 length precheck before UTF-8 `32,000`-byte cap in `inspectSweepJournal`/`writeSweepAttempt`/`migrateLegacySweepJournal`, exported `isUnresolvedSweepLock`, and read-only non-mutating `inspectSweepJournal`.
  - `apps/web/src/lib/opStackFee.ts`: Added `RangeError` `uint256`/non-negative/type bounds in `sweepFeeFields`, removed dead ternary (`tip > maxFeePerGas`), and wrapped single-read `tx` snapshotting (including `chainId`), `rpc` validation, pre-Isthmus `executionReverted` handling, and `(l1 + operator) * 2n` `uint256` overflow guards inside fail-closed `UserFacingError` propagation in `sweepFeeReserve`.
  - `apps/web/src/lib/destinationWalletScope.ts`: Enforced `TypeError` on non-function `invalidate`, idempotent `disposed` gating preventing post-`stop()` callbacks from buggy providers, single-read `Reflect.apply` provider listener attach/unlink inside `try/catch` with exact partial registration rollback, and partial `window`/`document` event-method guards.
- **Active-worker & Nov 25 stop-work compliance**:
  - Untouched: `apps/web/src/lib/{sweep,pay,txGuard,relayerClient,wallet}.ts`, `apps/web/src/views/Sweep.tsx`, `apps/web/src/state.tsx`, `apps/web/e2e/{sweep.spec.ts,sweep-network.ts}`, `apps/web/locales/*.json`, `apps/web/src/i18n/securityKeys.ts`, `packages/chain-adapters/*`, `packages/tx-review/*`, `packages/address-safety/*`, `packages/contracts/*`, and all stopped/archived features (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07`).
- **Context7 limitation**: Context7 MCP is unavailable in this VM; `vitest@5.0.5`, `fast-check@4.10.2`, `@playwright/test@1.64.1`, `viem@2.57.13`, and Web Storage / EIP-1193 APIs were verified against lockfile-pinned `node_modules` and workspace sources.

## 3. Acceptance Matrix

| Requirement | Existing / Updated Implementation | Verification Evidence | Status |
| --- | --- | --- | --- |
| Durable pre-sign lock, no unresolved eviction & legacy migration | `sweepAttemptJournal.ts` | Red Slice 1 (`12/12` fail) & audit red (`MEDIUM-1`, `MEDIUM-2`) -> `c12.sweepSafety.test.ts` (16/16), `sweepAttemptJournal*.test.ts`, `state.sweep.test.ts`; fuzz seeds `2026120840`–`41` (45k cases) | `VERIFIED` |
| Hybrid `nonce+order`, UTF-8 bytes, non-string storage & read-only diagnostics | `sweepAttemptJournal.ts` (`inspectSweepJournal`, `isUnresolvedSweepLock`, `toSweepLock`, `encode`, `decode`) | 7 corrupt classifications verified zero-write; `migrateLegacySweepJournal` conflict isolation; Chrome E2E Test 3 preserves raw hybrid `localStorage` entry and disables signing | `VERIFIED` |
| OP Stack L1/operator reserve conservation, pre-Isthmus revert & uint256 bounds | `opStackFee.ts` (`sweepFeeFields`, `sweepFeeReserve`) | `c12.sweepSafety.test.ts`, `opStackFee.serialization.test.ts`, `sweep*.test.ts`, `pay.test.ts`, fuzz seeds `2026120842`–`43` (35k cases); Chrome E2E Tests 1 & 2 | `VERIFIED` |
| Duplicate-sweep prevention & interrupted direct same-nonce re-sign settlement | `sweepAttemptJournal.ts` (`otherHashes`), `Sweep.tsx`, `state.tsx` | `Sweep.test.tsx`, fuzz seed `2026120845` (15k state rounds); Chrome E2E `sweep.spec.ts` (2/2) + `c12-sweep-safety.spec.ts` Test 4 (`otherHashes` retained -> first tx mines -> `Included on chain`) | `VERIFIED` |
| Destination wallet invalidation & safe disposal | `destinationWalletScope.ts` (`watchDestinationWallet`) | `destinationWalletScope.test.ts`, `c12.sweepSafety.test.ts` (`LOW-1`), fuzz seed `2026120844` (15k provider/fallback rounds) | `VERIFIED` |
| Deferred caller hardening (`state.tsx`, `sweep.ts`, `Sweep.tsx`, `Pay.tsx`) | Left untouched for PR `#906` / `#886` / `#842` | Explicitly audited by `59798e9993086fe7a0cb1c10333ece28` and recorded in Section 5 below | `DEFERRED_DISJOINT` |

## 4. Test, Fuzz, Build, Audit & QA Summary

All checks below ran cleanly on engineering HEAD `46038f5b01a8ea4b0f21c39c9b7592141c475b5a`:

- **Affected 14-file unit/component suite** (`--maxWorkers=2`): **14/14 files, 456/456 passed**, 0 failed, 0 skipped (`166.40s`):
  - `c12.sweepSafety.test.ts` (16), `sweepAttemptJournal.test.ts`, `sweepAttemptJournal.strictJson.test.ts`, `opStackFee.serialization.test.ts`, `destinationWalletScope.test.ts`, `state.sweep.test.ts`, `sweep.test.ts`, `sweep.reviewAuthority.test.ts`, `sweep.idleDeadline.test.tsx`, `pay.test.ts`, `Sweep.test.tsx`, `Sweep.quoteLifecycle.test.tsx`, `Sweep.revocation.test.tsx`, `Sweep.privacy.test.tsx`.
- **Scoped V8 coverage across all 3 owned files**:
  - **Combined (`All files`)**: `96.12%` Stmts / `95.84%` Branch / `100%` Funcs / `98.84%` Lines.
  - `destinationWalletScope.ts`: `100%` Stmts / `96.66%` Branch / `100%` Funcs / `100%` Lines.
  - `opStackFee.ts`: `98.3%` Stmts / `98.36%` Branch / `100%` Funcs / `100%` Lines.
  - `sweepAttemptJournal.ts`: `94.94%` Stmts / `95.18%` Branch / `100%` Funcs / `98.34%` Lines.
- **Seeded `nocov` fuzz campaign** (`apps/web/src/lib/c12.sweepSafety.fuzz.nocov.test.ts`, `37.05s`): **1/1 file, 6/6 tests, 110,000 real cases**:
  - `2026120840` (25,000 hostile journal payloads/adapters, `2.63s`), `2026120841` (20,000 stateful journal write/readback/evict/migrate/fault rounds, `27.31s`), `2026120842` (20,000 `sweepFeeFields` bounds, `0.48s`), `2026120843` (15,000 `sweepFeeReserve` tx/oracle failure & fee conservation cases, `1.54s`), `2026120844` (15,000 `watchDestinationWallet` disposal/rollback rounds, `0.78s`), `2026120845` (15,000 `state.tsx` CAS/replacement/hydration rounds, `1.31s`).
- **Typecheck / Lint / Builds / Security** (`46038f5b`):
  - `typecheck -w @ghostpay/web` passed; `lint -w @ghostpay/web` passed.
  - `GHOSTPAY_LOCAL_BUILD_PROFILE=full build`: `1109` modules, `scan-bundle.mjs` passed (`21 files`).
  - `GHOSTPAY_LOCAL_BUILD_PROFILE=lean build`: `870` modules, `scan-bundle.mjs` passed (`19 files`).
  - `ci:scan-secrets`: `OK: no committed env files or key material found.`
  - `ci:check-tx-origin`: `OK: no tx.origin in 40 Solidity source file(s).`
- **Playwright Chrome QA** (`GHOSTPAY_CHROMIUM=/usr/bin/google-chrome`, `--project=desktop`, `46038f5b`):
  - `full` (`c12-sweep-safety.spec.ts` 4 + `sweep.spec.ts` 2): **6/6 passed** (`1.8m`).
  - `lean` (`c12-sweep-safety.spec.ts` 4): **4/4 passed** (`1.4m`).

## 5. Audit Dispositions, Deferred Caller Hardening & External Blockers

- **Repaired in `46038f5b`** (after RED reproduction `4/16` failed):
  - `MEDIUM-1` (`sweepAttemptJournal.ts`): Fail-closed `browserSweepStorage()` / `legacySweepStorage()` validation in browser contexts.
  - `MEDIUM-2` (`sweepAttemptJournal.ts`): Single-read field/array snapshotting and complete per-field validation in `toSweepLock()`.
  - `LOW-1` (`destinationWalletScope.ts`): Moved provider `.on`/`.removeListener` property reads and `Reflect.apply` inside `try/catch`; typeof-function guarded fallback `window`/`document` listeners.
  - `LOW-2` (`opStackFee.ts`): Removed dead `tip > maxFeePerGas` branch; moved `tx` null check and `tx.chainId` / field snapshotting inside `sweepFeeReserve` `try/catch`.
  - `LOW-3` (`sweepAttemptJournal.ts`): Ordered UTF-16 `raw.length > MAX_BYTES` check ahead of `utf8Bytes(raw)`.
  - `LOW-4`: Resolved by adding this handoff document and evidence JSON.
- **Deferred disjoint caller hardening (for post-PR `#906` / `#886` / `#842` integration)**:
  - `apps/web/src/state.tsx`: Cross-tab Web Lock synchronization (documented limit today); refresh on `getSweepAttempt`/`isSweepJournalBroken`; fail `resolveSweepAttempt` when `sweepJournalBroken` is true or `next`'s `(chainId, owner)` differs from `from`; persist in `recordSweepAttempt` before mutating memory; snapshot/isolate `notifySweepAttempts`; move `sameNonceReplacement` check before `toSweepLock` in `beginSweepAttempt` so `nonce + order` can move directly into `toSweepLock`.
  - `apps/web/src/lib/sweep.ts`: Explicit bounds check before `Number(parseQuantity(...))` in `sweepNonce`, `BigInt(order.deadline) + BigInt(RELAYED_EXPIRY_MARGIN_SECONDS)` in `reconcileRelayedOrder`, and wrapping raw `RangeError` from `sweepFeeFields` into `UserFacingError`.
  - `apps/web/src/views/Sweep.tsx`: Surface `inspectSweepJournal` corrupt reason/counts, key `SweepPanel` by `(chainId, stealthAddress)` to clear form state on selection change, re-verify currency/selection after `onCheckStatus` awaits, and pass saved destinations (`known`) into `checkDestination`.
- **External blockers**: Firefox, WebKit, Tor Browser, physical mobile hardware, live OP Stack testnet gas-price oracle verification, independent professional security audit (AI audit is not equivalent), deferred caller hardening (`#906`/`#886`/`#842`), and external `automation/ghostpay-integration-lock` / coordinator merge clearance.
