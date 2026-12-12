# C07 — Durable payment attempts and duplicate prevention — Completion & Qualification Handoff

Date: 2026-12-08  
Branch: `feat/c07-durable-payment-attempts`  
PR: `#908` (`https://github.com/djshellshoxxx/GhostPay/pull/908`)  
Base SHA (`origin/main`): `b40f2eca49318539a3c118d5a5bc797d7bd08f25`  
Engineering HEAD (pre-docs): `7e8eba8c7277086043327c7bcab004c5204b015f` (`src/` finalized at `3debf2c5`, E2E finalized at `7e8eba8c`)

## 1. Status Separation

| Dimension | Status | Scope / Qualification Constraint |
| --- | --- | --- |
| `IMPLEMENTATION_COMPLETE` | `true` (disjoint C07 core) | Authoritative IndexedDB + mirror persistence, `#800` completion-capacity budgeting, exact-ID 129-union recovery, `txDigest` retention, `inspectAttemptJournalMirror`, throwing-`localStorage` unload guard, `#821` `openExistingJournal`/`readJournalSnapshot` (with `OPEN_TIMEOUT_MS` late-open handle close), and `diagnoseAttemptJournal` implemented. Wiring `preflightAttemptAdmission` into `wallet.ts` and `diagnoseAttemptJournal` into `WalletAttempts.tsx` is explicitly deferred to PR `#886`/integration. |
| `AUDIT_COMPLETE` | `true` (internal AI only) | Independent read-only AI audit completed (`research` subagent `a239ee177ba1215ce4aaea9c525941e6`): 0 Critical/High/Medium in production code; 1 Medium in E2E Test 4 + 2 Low (`diagnoseAttemptJournal` single `getItem` read; sync fuzz `addReplacement` & 40k real transitions) repaired (`3debf2c5`) and re-verified on `7e8eba8c`. AI audit is NOT an independent professional security audit. |
| `QA_COMPLETE` | `true` (Chromium full & lean) | Real Google Chrome (`desktop` project) passed 4/4 under both `full` and `lean` build profiles (`7e8eba8c`). |
| `MERGE_READY` | `true` | All authorized local engineering, red->green `#800` reproduction, coverage, 120,100-case fuzz, build, security, and Chrome E2E gates pass; active worker boundaries & Nov 25 stop-work directive respected. |
| `INTEGRATED` | `false` | Blocked on integration lock held by `codex-ghostpay-f483cf413900` (`automation/ghostpay-integration-lock` gen 81), PR coordinator review (`#907`), and CI. |
| `FULLY_QUALIFIED` | `false` | `EXTERNAL_QUALIFICATION_BLOCKED`: Firefox/WebKit/Tor Browser, physical mobile devices, real wallet extensions, native browser/OS crash & power-loss testing, independent professional security audit, caller hooks deferred to `#886`, and external integration lock. |

## 2. Recovered Work & Disjoint Ownership

- **Recovered PR `#800` (`duplicateAttemptJournal.ts`, `duplicateAttemptJournal.policy.test.ts`, 5 H51 tests in `walletJournal.adversarial.test.ts`)**: Completion-capacity budgeting preserving confirmed clears at capacity, exact-ID 129-union recovery across committed/mirror/legacy stores, `txDigest` same-hash retention, `inspectAttemptJournalMirror`, and throwing-`localStorage` unload guard. Left `#886`-owned `apps/web/src/lib/wallet.ts` untouched (avoiding `#800`'s `wallet.finalAccount` / `WalletPrivacy.lifecycle` regressions and preserving `main`'s `readChainId(provider, check)`) and proved `preflightAttemptAdmission` directly and via zero-send `sendViaWallet` assertions.
- **Recovered PR `#821` QA-I1 read-only snapshot (`attemptJournalStorage.ts`, `duplicateAttemptJournal.ts`)**: Added `openExistingJournal()` and `readJournalSnapshot()` closing any late-resolved IDB handle past `OPEN_TIMEOUT_MS`, plus `diagnoseAttemptJournal()` (`Classify`/`CopyStatus`/`rawChars` single-read classification across IDB, mirror, and legacy stores) with zero DB creation or storage mutation.
- **Active-worker & Nov 25 stop-work compliance**: Untouched: `apps/web/src/lib/{wallet,payExec,txGuard,reconciliationPresence,reconciliationVault}.ts`, `apps/web/src/components/WalletAttempts.tsx`, `apps/web/src/views/{Pay,Scan}.tsx`, `apps/web/locales/*.json`, `apps/web/src/i18n/securityKeys.ts`, and all stopped/archived features (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07`).
- **Context7 limitation**: Context7 MCP is unavailable in this VM; IndexedDB/Web Locks/`viem@2.57.13`/`vitest@5.0.5`/`@playwright/test@1.64.1`/`fast-check@4.10.2` APIs verified against lockfile-pinned `node_modules` and workspace sources.

## 3. Acceptance Matrix

| Requirement | Existing / Updated Implementation | Verification Evidence | Status |
| --- | --- | --- | --- |
| Authoritative IndexedDB + mirror persistence & survive wiped mirror | `attemptJournalStorage.ts`, `duplicateAttemptJournal.ts` | Red `#800` (51 fails) -> green; `duplicateAttemptJournal.policy.test.ts` (86/86); Chrome E2E Test 2 wipes mirror & blocks retry via IDB snapshot | `VERIFIED` |
| Cross-tab admission serialization & restart/close survival | `browserAttemptLocks` (Web Locks + storage serialization), `beginAttempt`, `withAttemptJournal` | `walletJournal.adversarial.test.ts` (154/154); Chrome E2E Test 1 holds concurrent wallet calls, closes winning tab mid-send, reloads & blocks survivor retry (`unknown`) | `VERIFIED` |
| Missing/corrupt history fail-closed & non-destructive mirror retention | `inspectAttemptJournalMirror`, `diagnoseAttemptJournal`, `openExistingJournal` | `duplicateAttemptJournal.c07.test.ts` (10/10); Chrome E2E Test 3 corrupts mirror, blocks send with `0` wallet calls & preserves raw string | `VERIFIED` |
| 129-union exact-ID recovery & completion capacity budgeting | `duplicateAttemptJournal.ts` (budgeting, exact-ID union, unload guard) | `REV-I6` policy suite (`duplicateAttemptJournal.policy.test.ts` 86/86) + H51 legacy-only migration tests (`walletJournal.adversarial.test.ts`) + seed `2026120823` (100 IDB 3-store rounds) | `VERIFIED` |
| First-hash & `txDigest` retention + duplicate refusal | `attemptTxDigest`, `finishReturnedAttempt`, `retryReturnedAttempts` | `duplicateAttemptJournal.{hashIntegrity,hashType,returned,returned.stress,returned.fuzz}.test.ts`; seed `2026120824` (10k); Chrome E2E Tests 1, 2, 4 | `VERIFIED` |
| Unknown/replaced/reorged RPC outcome checking | `attemptStatus.ts` (`resolveAttempt`, `linkReplacement`), `addReplacement` | `attemptStatus.test.ts` (45/45); `WalletAttempts.status.test.tsx` (8/8); seed `2026120825` (20k hostile RPC fuzz); seed `2026120822` (40k synchronous state transitions incl. `addReplacement`) | `VERIFIED` |
| Caller compatibility & deferred integration hooks | `wallet.ts` (`readAttempts` / `sendViaWallet` intact), `WalletAttempts.tsx` (privacy gate intact) | `wallet.finalAccount.test.ts` (4/4), `wallet.test.ts` (71/71), `WalletPrivacy.lifecycle.test.tsx` (42/42), `WalletAttempts.*.test.tsx` (17/17); Chrome E2E Test 4 asserts disconnected privacy gate -> wallet connect reveals hash; `wallet.ts` `preflightAttemptAdmission` & UI diagnostic hook deferred to `#886` | `VERIFIED_DISJOINT` |

## 4. Test, Fuzz, Build, Audit & QA Summary

- **Affected 23-file unit/component suite** (`--maxWorkers=2`, commit `7e8eba8c`): **23/23 files, 510/510 passed**, 0 failed, 0 skipped:
  - `duplicateAttemptJournal.{c07 (10), clearUnsaved (3), durable (18), fuzz (15), hashIntegrity (4), hashType (3), policy (86), returned.fuzz (2), returned.stress (3), returned (6), test (7)}`, `walletJournal.{adversarial (154), durable (12), readbackRegression (2), test (6)}`, `attemptStatus.test.ts` (45), `wallet.finalAccount.test.ts` (4), `wallet.test.ts` (71), `WalletPrivacy.lifecycle.test.tsx` (42), `WalletAttempts.{privacy (4), status (8), test (2), unsaved (3)}`.
- **Scoped V8 coverage** (`--maxWorkers=2`, 16 non-UI journal/status test files, 376/376 passed, commit `7e8eba8c`):
  - **Combined (`All files`)**: `94.11%` Stmts / `91.18%` Branch / `97.95%` Funcs / `99.12%` Lines (unchanged thresholds `90/85/90/90` passed).
  - `attemptJournalStorage.ts`: `89.88%` Stmts / `76.92%` Branch / `95.23%` Funcs / `100%` Lines.
  - `attemptStatus.ts`: `98.19%` Stmts / `96.2%` Branch / `100%` Funcs / `100%` Lines.
  - `duplicateAttemptJournal.ts`: `93.53%` Stmts / `90.34%` Branch / `98.16%` Funcs / `98.7%` Lines.
- **Seeded `nocov` fuzz campaign** (`apps/web/src/lib/c07.attemptJournal.fuzz.nocov.test.ts`, commit `7e8eba8c`, 78.28s): **1/1 file, 6/6 tests, 120,100 real cases**:
  - `2026120820` (25,000 hostile JSON/UTF-8 payloads), `2026120821` (25,000 non-conforming `Storage` adapters), `2026120822` (40,000 synchronous state transitions), `2026120823` (100 three-store IDB 130-record recovery rounds), `2026120824` (10,000 `attemptTxDigest` checks), `2026120825` (20,000 hostile RPC response checks).
- **Typecheck / Lint / Builds / Security** (commit `7e8eba8c`):
  - `typecheck -w @ghostpay/web` passed; `lint -w @ghostpay/web` passed.
  - `GHOSTPAY_LOCAL_BUILD_PROFILE=full build`: `1109` modules, `scan-bundle.mjs` passed (`21 files`).
  - `GHOSTPAY_LOCAL_BUILD_PROFILE=lean build`: `870` modules, `scan-bundle.mjs` passed (`19 files`).
  - `ci:scan-secrets`: `OK: no committed env files or key material found.`
  - `ci:check-tx-origin`: `OK: no tx.origin in 40 Solidity source file(s).`
- **Playwright Chrome QA** (`apps/web/e2e/c07-durable-attempts.spec.ts`, `GHOSTPAY_CHROMIUM=/usr/bin/google-chrome`, `--project=desktop`, commit `7e8eba8c`):
  - `full` profile: **4/4 passed** (1.4m); `lean` profile: **4/4 passed** (1.4m).
  - Fixed during QA: TS2345 tuple inference on `page.evaluate`, passed `state` into `mockNetwork(context, state)` for TX_HASH receipt verification in Tests 2 & 4, and disambiguated strict-mode alert locator (`.last()`) in Test 3.

## 5. Audit Dispositions & External Qualification Blockers

- **Medium #1** (E2E Test 4 privacy gate assumption on `WalletAttempts` disconnected view): Fixed (`3debf2c5`) — Test 4 asserts disconnected concealment, connects wallet via `Network for wallet history` -> `Find wallet for history` -> `Connect E2E Wallet`, then confirms `TX_HASH` & IDB snapshot durability with zero unexpected network egress.
- **Low #1** (`c07.attemptJournal.fuzz.nocov.test.ts` async `void withAttemptJournal` inside synchronous loop & padded counter): Fixed (`3debf2c5`) — replaced with synchronous `addReplacement`, genuine IDB-only `withAttemptJournal`, and exact `40,000` real state transitions / `100` 3-store IDB rounds (`120,100` cases).
- **Low #2** (`diagnoseAttemptJournal` duplicate `getItem` read): Fixed (`3debf2c5`) — `classifyCopy` returns `{ status, rawChars }` so `readCopy` validates without re-reading `Storage`.
- **Deferred integration work (disjoint boundary)**: Wire `preflightAttemptAdmission` into `apps/web/src/lib/wallet.ts` and `diagnoseAttemptJournal` into `apps/web/src/components/WalletAttempts.tsx` when integrating with PR `#886`.
- **External blockers**: Firefox, WebKit, Tor Browser, physical mobile hardware, real browser wallet extensions, OS/browser hard crash & power-loss testing, independent professional security audit (AI review is not equivalent), and external `automation/ghostpay-integration-lock` / coordinator merge authorization.
