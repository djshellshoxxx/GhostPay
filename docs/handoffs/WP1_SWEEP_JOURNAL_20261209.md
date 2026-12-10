# WP-1 (FABLE-P1 / `INV-C08`) — Linearizable Cross-Tab Sweep Journal Handoff

Source-pinned handoff for mission `GP-FOUNDATION-COMPLETE` (PR [#947](https://github.com/djshellshoxxx/GhostPay/pull/947)). Not an external audit, not deployed, testnet only, unmerged.

## 1. Source identity and status

| Field | Value |
|---|---|
| Branch | `feat/wp1-sweep-journal-lock-20261209` |
| Stacked base | PR #920 (`feat/c12-sweep-safety-journal-fees` @ `6b07c1f90a70617ae105d7118aace59b22f587af`, base `b40f2eca`) |
| Seam commit (negative controls red) | `0fcdc4623be39b59d26d39ebf14ae996ea685ff4` |
| Implementation commit | `a41c03d8732fbb8bf16726274c455aae3c497c85` |
| Audit fixes, migrated tests, and E2E head | `172c1fd6bd25478feb9290e70eb6689148d4fb13` |
| Specification | `docs/handoffs/GP-SYSTEM-INVARIANTS/FABLE_RESOLUTION.md` §FABLE-P1, §4 WP-1, §5 A1–A7 (#937, merged into #925 @ `425efd17`) |
| `origin/main` inspected at reconciliation | `3cdb8da1f0bd8988d3c6de13e31575b199557095` |
| Status distinction | Implementation complete; Integration complete (within #920 base); Locally tested; AI-assisted security & bug reviewed (not an independent audit); Hosted CI pending on final push; **Not merged** (blocked by #920 dependency, #953 main reconciliation, integration authority #380/#907, and owner P1 timing call recorded in #942). |

## 2. Invariant & Ordering Coverage Map (`FABLE_RESOLUTION` A4)

| Requirement | Enforcing code | Verified by |
|---|---|---|
| SI-P1-a / O1 (linearizable admission, one per `(chain, owner)`) | `sweepAttemptStore.ts` (`begin` inside `withJournal`) | `state.sweep.multitab.test.ts` ("two tabs, lagging mirror, same owner: one admission", "two store instances driving real directSweep..."), `e2e/sweep-two-page.spec.ts` Test 1 |
| SI-P1-b / O2 (no lost update of other keys) | `sweepAttemptStore.ts` + `reconcileSweepJournals` | `state.sweep.multitab.test.ts` ("lagging tab begin for owner2 keeps owner1 lock", "concurrent begins for different keys", "a mirror rewritten without a key keeps the authoritative lock"), `e2e/sweep-two-page.spec.ts` Test 2 |
| SI-P1-c / O3 (IndexedDB `strict` commit completes before handoff) | `attemptJournalStorage.ts` (`durability: 'strict'`), `sweep.ts` (`await i.onBeforeHandoff`) | `state.sweep.multitab.test.ts` ("begins take the sweep lock...", "durability: strict", "deferred commit"), `sweep.test.ts` (relayed & direct async hooks), `e2e/sweep.spec.ts` + `e2e/sweep-two-page.spec.ts` `onHandoff` snapshot checks |
| O4 (CAS resolve preserves newer locks and other keys) | `sweepAttemptStore.ts` (`resolve`) | `state.sweep.multitab.test.ts` ("a late resolve keeps the other tab's new lock and returns changed (O4)"), `state.sweep.test.ts` |
| O5 (same-nonce replacement, CAS, `<= 3` `otherHashes`) | `sweepAttemptStore.ts` (`begin` with `replaces`) | `state.sweep.test.ts` (L2-F2 / B-R5 migrated async), `c12.sweepSafety.fuzz.nocov.test.ts` |
| O6 (crash after IDB commit before mirror write) | `sweepAttemptStore.ts` (`SweepMirrorWriteError`, hydrate refresh) | `state.sweep.multitab.test.ts` ("tab crash after the IndexedDB commit..."), `state.sweep.fuzz.nocov.test.ts` (100 interruption cycles) |
| O7 / SI-P1-d(i) (same-tab abandon by CAS before network only) | `sweepAttemptStore.ts` (`abandon`), `sweep.ts` (`onHandoffAbandoned`), `Sweep.tsx` | `state.sweep.multitab.test.ts` ("abandon by CAS...", "abandon leaves a foreign lock", "abandon in tab B does not break tab A", "abandon without previous restores..."), `sweep.test.ts` ("a send error never abandons"), `Sweep.wp1.test.tsx` (direct & relayed) |
| O8 (lock body: 1 IDB tx + sync mirror write; no wallet lock or fetch) | `sweepAttemptStore.ts` (`lockedUpdate`) | `state.sweep.multitab.test.ts` ("lock body requests no other lock and makes no RPC or fetch call (O8)") |
| SI-P1-d(ii)-(iv) (relayer pre-broadcast refusal, chain reconcile, explicit discard) | `Sweep.tsx`, `sweepAttemptStore.ts` (`discard`) | `Sweep.test.tsx`, `state.sweep.multitab.test.ts` (discard on malformed snapshot/mirror/conflict; false without Locks/IDB) |
| SI-P1-e (fail closed on missing Locks/IDB, timeout, error/blocked/abort, malformed) | `sweepAttemptStore.ts`, `sweepAttemptJournal.ts` | `state.sweep.multitab.test.ts` ("FABLE-P1: fail closed", 9 tests), `Sweep.wp1.test.tsx` (Check status unreachable -> `sweep.note.checkNotRecorded`) |
| SI-P1-f (mirror / events / memory advisory only) | `sweepAttemptStore.ts` (`loadMirror`, `refresh`) | `state.sweep.test.ts` ("SI-P1-f: mirror emptied or tampered..."), `state.sweep.multitab.test.ts` (all lagging-mirror & reconcile tests), `sweepAttemptJournal.reconcile.test.ts` (12 tests) |
| A2 (documented limits & troubleshooting) | `docs/audits/fund-recovery-register-20261203.md` REC-P1-03; `docs/user/troubleshooting.md:32` | Source verified |

## 3. Negative Controls and Mutation Verification (A1)

- **Seam-only commit (`0fcdc462` over #920 `6b07c1f9`)**:
  - `state.sweep.multitab.test.ts`: 3/3 failed on their named assertions (`two tabs, lagging mirror, same owner`: `2` fulfilled instead of `1`; `owner2 keeps owner1`: `1` record instead of `2`; `lagging resolve`: other tab's new lock overwritten). Existing sweep suites stayed green (`187` tests across `c12`, `state.sweep`, `Sweep`, `quoteLifecycle`, `revocation`).
- **Pre-fix E2E negative control (`6b07c1f9` in temporary detached worktree, removed afterwards)**:
  - `e2e/sweep-two-page.spec.ts` Test 1 (one stealth address, stale mirror in page B, distinct destination `0x7777...`): **RED** at line 155 `expect(distinct()).toBe(1)` -> **`Expected: 1, Received: 2`** (two distinct raw transactions broadcast).
  - `e2e/sweep-two-page.spec.ts` Test 2 (two stealth addresses, stale mirror in page B): **RED** at line 230 `readSweepJournal(pageA)` -> only 1 lock remained (page A's lock erased by page B's lost update).
- **Mutation controls (head `172c1fd6`)**: 13/13 killed (`0` survived, exit code 1 with exact `AssertionError`):
  1. `M1` (`draft.get` -> `memory.get`), 2. `M2` (remove `locks.request`), 3. `M3` (build draft from `mirror`), 4. `M4` (drop `{ durability: 'strict' }`), 5. `M5a` (drop `await` relayed hook), 6. `M5b` (drop `await` direct hook), 7. `M6a` (drop post-await recheck relayed), 8. `M6b` (unwire `onHandoffAbandoned` in `Sweep.tsx`), 9. `M7` (abandon without CAS), 10. `M8` (vanished-lock check latches even when snapshot present), 11. `M9` (resolve `updateJournalSnapshot` before `tx.oncomplete`), 12. `M10` (post-handoff error abandons), 13. `M11` (missing Web Locks degrades to passthrough).

## 4. Verification, Fuzz/Stress, and Browser QA Evidence (head `172c1fd6`)

### Unit, integration, static checks
- `apps/web` TypeScript (`npx tsc --noEmit -p tsconfig.json`): **exit 0**.
- `apps/web` ESLint on all 22 touched/new TS/TSX files (`npx eslint --config ../../eslint.config.js ...`, `@typescript-eslint/recommendedTypeChecked` with `no-floating-promises`): **exit 0** (0 errors, 0 warnings). Note: whole-repo `npm run lint` in `apps/web` hit Windows process crash `0xC0000005` under concurrent test CPU/RAM contention and was not re-run over untouched files locally; hosted CI runs the full lint job.
- `apps/web` production build (`npm run build`: `tsc --noEmit` + `vite build` + `postbuild` `node scripts/scan-bundle.mjs`): **exit 0** (`Bundle scan passed: 21 files; bundled deployment source validated; no dynamic code, unexpected origins, source maps, or loose deployment JSON.`).
- Committed-secret check (equivalent of `scripts/scan-secrets.sh` patterns): **0** env files, **0** hits.
- Sweep, journal, and i18n Vitest suites (`29` files: `state.sweep*.test.ts`, `sweepAttemptJournal.reconcile.test.ts`, `sweep.test.ts`, `c12.sweepSafety.test.ts`, `Sweep*.test.tsx`, `sweep.idleDeadline.test.tsx`, `sweep.reviewAuthority.test.ts`, `relayerContract.test.ts`, `src/i18n/**`): **29/29 files, 543/543 tests passed**.
- Remaining journal regression suites (`12` files: `sweepAttemptJournal.test.ts`, `sweepAttemptJournal.strictJson.test.ts`, `duplicateAttemptJournal*.test.ts`, `walletJournal*.test.ts`): **12/12 files, 269/269 tests passed**.

### Lightweight fuzz and stress (seeded, reproducible — not full production qualification)
- `src/state.sweep.fuzz.nocov.test.ts` (`SWEEP_FUZZ_SEED=424242`, `SWEEP_FUZZ_RUNS=2000`): **4/4 passed** (42.8s).
  - 2,000 multi-tab concurrent scenarios / **23,952 executed ops** (`begin`: 9,879 + 864 unreachable; `resolve`: 4,497 + 357; `abandon`: 2,188 + 180; `refresh`: 2,229 + 190; `event`: 2,152 + 195; `tamper`: 1,131 + 90): **0 invariant violations** (I1–I4).
  - Negative mutation control (same model without Web Lock): **caught** (violations found).
  - 100 concurrent 4-tab same-key begins (25 rounds): **100% single admission**.
  - 100 post-commit mirror-kill interruption/reload cycles: **100% lock preserved and blocking**.
- `src/lib/c12.sweepSafety.fuzz.nocov.test.ts` (migrated to async journal, all 6 seeds unchanged): **6/6 passed** (35.96s, **110,000 cases**, including 15,000 async state CAS/replacement/reload rounds at seed `2026120845`).

### Native browser QA matrix (Playwright against real `vite build` + `scan-bundle.mjs` + `vite preview`)

| Engine / Profile | Spec | Result | Notes |
|---|---|---|---|
| Native Chromium (`desktop`, full profile) | `e2e/sweep-two-page.spec.ts` + `e2e/sweep.spec.ts` | **4/4 PASS** (2.7m) | Real Web Locks, IndexedDB, scrypt KDF, signing; 14 axe states with `0` violations |
| Native Chromium (`desktop`, full profile) | `e2e/c12-sweep-safety.spec.ts` | **4/4 PASS** (1.0m) | Preserves #920 E2E regressions |
| Native Chromium (`desktop`, **lean** Pages beta profile) | `e2e/sweep-two-page.spec.ts` | **2/2 PASS** (46.9s) | Verifies lean beta bundle |
| Native Firefox (`desktop-firefox`, full profile) | `e2e/sweep-two-page.spec.ts` | **2/2 PASS** | Both single-address mutual exclusion and two-address no-lost-update passed |
| Native WebKit (`desktop-webkit`, full profile) | `e2e/sweep-two-page.spec.ts` | **PARTIAL** (Test 1 PASS; Test 2 TIMED OUT in pre-sweep scrypt KDF) | Test 1 passed on initial run (`task-503`); Test 2 & retry timed out during vault scrypt save/unlock on Windows WebKit (pre-sweep setup, not sweep journal). Reported honestly as partial; Test 2 unverified on WebKit. |
| Native Tor Browser | — | **NOT RUN** (unavailable in environment) | — |
| Local Anvil relayed sweep (`REQUIRE_ANVIL`) | — | **BLOCKED_ENV_NO_FOUNDRY** | Relayed flow covered in Vitest (`sweep.test.ts`, `Sweep.test.tsx`, `Sweep.wp1.test.tsx`) |

## 5. Independent AI-Assisted Reviews (Not an External Audit)

Two separate read-only review agents audited commit `a41c03d8` against `6b07c1f9` and `FABLE_RESOLUTION.md`:
- **Security review**: 0 Critical, 0 High, 0 Medium; 2 Low (`R1`, `R2`), 5 Info (`R3`–`R7`).
  - `R1` (fixed): `record()` latched `broken` even for the unreachable class -> now latches only on the invalid class.
  - `R2` (fixed): `Check status` with an unreachable store reused `storeUnreachable` ("nothing was sent") -> added dedicated `sweep.note.checkNotRecorded` in `en/es/ja/ar` + `securityKeys.ts`.
  - `R3`–`R7` (documented/accepted fail-closed trade-offs matching spec): lagging mirror can re-adopt an abandoned/discarded lock until reload (known cost); mirror write failure after commit keeps lock and latches; `sessionStorage` throw classified invalid; UI gates discard.
- **Bug review**: 0 Critical, 0 High, 1 Medium design/UI (`B1`), 5 Low (`B2`–`B5`, `B7`), 2 Info (`B6`, `B8`).
  - `B2` (fixed): vanished-lock check moved inside the IndexedDB transaction callback so an abort never writes a missing-lock snapshot.
  - `B3` (fixed with `R1`): `record()` failure class alignment.
  - `B4` (fixed): hydrate-time notifications defer via `queueMicrotask` so React `getSnapshot` never notifies synchronously during render.
  - `B5` (fixed): `abandon()` without `previous` restores a replaced resolved record tracked via `WeakMap`.
  - `B7` (fixed): discard button guards concurrent double-click with a ref and catches rejections.
  - `B8` (fixed): `resolve()` returns `'unavailable'` on malformed `toSweepLock` input.
  - `B1` (reconcile-conflict discard scope): matches `FABLE_RESOLUTION` conflict scope (b); additionally addressed on `main` by PR #953 (`59834280f`), see §6 below.

## 6. Reconciliation & Remaining External Blockers

1. **PR #920 dependency**: #947 is stacked on `feat/c12-sweep-safety-journal-fees` (`6b07c1f9`) and awaits C12 owner acknowledgement and #920's merge.
2. **Intervening `origin/main` PR #953 (`59834280f`)**: merged after #920's base (`b40f2eca`), adding `apps/web/src/lib/sweepJournalSalvage.ts`, `sweepJournalCause: 'unreadable' | 'write-failed'`, `retrySweepJournalRead()`, and `useSweepJournalProblem()`. When #920 + #947 rebase onto `main`, preserve #953 inside `sweepAttemptStore.ts`:
   - Track `problem: 'unreadable' | 'write-failed' | undefined` (`SweepMirrorWriteError` sets `'write-failed'`; parse/reconcile/vanished-lock errors set `'unreadable'`).
   - Expose `retryRead()` (runs `refresh()` and clears `broken` if the authoritative snapshot + mirror are clean) and `problem()`.
   - In `discard()`, salvage decodable records via `salvageSweepJournal` from the snapshot + mirror before writing the salvaged array back under `SWEEP_JOURNAL_LOCK` (resolving bug-review finding `B1` at the same time!).
3. **Probe flip (`INV-C08` / MR-14 on #925)**: per `FABLE_RESOLUTION` §4 probe-flip rule, `apps/web/src/test/system-invariants/**` is absent from this base and stays untouched here; flip `INV-C08` on #925 only when rebasing onto a `main` that contains WP-1.
4. **Integration authority & owner timing**: no merge outside the integration authority (#380/#907); second review (#942) noted P1 before-beta vs after-beta timing as an owner decision.
