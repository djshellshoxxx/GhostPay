# Evidence Bundle: FABLE-P1 (`FABLE-INV-01` / `INV-C08`)

- **Priority:** 1 (Financial safety / double-sweep risk + crash consistency)
- **Risk class:** Cross-process `localStorage` linearizability gap on synchronous sweep lock journal (`REC-P1-03`)
- **Base SHA:** `e0ddf7598fdadd266a674d96f9126107174cbea1` (`origin/main`)
- **Peer PR Reconciliation:** PR `#920` (`feat/c12-sweep-safety-journal-fees`, head `6b07c1f9`, OPEN ready-for-review) modifies `apps/web/src/lib/sweepAttemptJournal.ts` (UTF-8 byte cap & helper naming) but **retains synchronous `localStorage`-only admission** — this issue remains unaddressed on `#920`.
- **Source lines:**
  - `apps/web/src/lib/sweepAttemptJournal.ts:7-18,140-225` (explicitly documents cross-process `localStorage` cache lag limit at lines 10–13)
  - `apps/web/src/state.tsx` (`beginSweepAttempt`, `resolveSweepAttempt`, `storage` listener)
  - `apps/web/src/views/Sweep.tsx:311,323,334,384,393,434` (all 6 synchronous UI call sites)
  - `docs/audits/fund-recovery-register-20261203.md:11` (`REC-P1-03`)

## Approved Requirement
At most one unresolved direct or relayed sweep attempt per `(chainId, stealthOwner)` across tabs and restarts, except explicit same-nonce replacement of a direct `unknown-after-handoff` lock (`<= 3` `otherHashes`).

## Complete Production Call-Site Inventory (Pre-Audited)
- `Sweep.tsx:311`: `beginSweepAttempt(lock)` (before relayed sweep handoff)
- `Sweep.tsx:323`: `resolveSweepAttempt(handoff.lock, { ...status: 'refused' })`
- `Sweep.tsx:334`: `resolveSweepAttempt(handoff.lock, { ...expectedHash, status: 'submitted' })`
- `Sweep.tsx:384`: `handoff.lock = beginSweepAttempt(a, replaces)` (before direct sweep handoff)
- `Sweep.tsx:393`: `resolveSweepAttempt(handoff.lock, { ...status: res.attempt.status })`
- `Sweep.tsx:434`: `resolveSweepAttempt(attempt, next)` (status re-check)

## Minimized Counterexample
1. Tab A and Tab B open the same origin in separate browser renderer processes (`MultiTabOrigin`, `mirrorLag: true` on Tab B).
2. Tab A reads `readSweepAttempts(tabA.localStorage) -> []` and writes a `submitted` lock for `(84532, 0x2222...2222, nonce=0, hash=0x...0191)`.
3. Before IPC syncs `localStorage` into Tab B's renderer cache, Tab B synchronously reads `readSweepAttempts(tabB.localStorage) -> []` and passes admission to sign a conflicting sweep for the same `(chainId, owner)`.

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C08"
```

## Expected vs Actual
- **Independent model expectation:** Cross-tab admission is linearizable (as in `duplicateAttemptJournal.ts` via Web Locks + IDB `durability: 'strict'`).
- **Actual (`origin/main` & PR `#920`):** Synchronous `localStorage`-only admission succeeds in both tabs under cross-process cache lag; once synced (`tabB.syncMirrorFromShared()`), the lock becomes visible.

## Approaches Attempted / Why Blocked Without Fable
- `duplicateAttemptJournal.ts` solved the equivalent gap (`JRNL-M2`) via async `navigator.locks` + IndexedDB `durability: 'strict'`.
- Migrating `sweepAttemptJournal` to async Web Locks + IDB touches `state.tsx` + all 6 `Sweep.tsx` call sites and requires specifying lock-ordering with `ATTEMPT_JOURNAL_LOCK` (`JRNL-L1`), crash-before-mirror recovery, and fail-closed rollback when network handoff throws.

## Specific Questions for Fable
1. Should `sweepAttemptJournal` adopt an independent Web Lock (`ghostpay:durable-sweep-attempts:v1`) + IDB `durability: 'strict'` snapshot before `onBeforeHandoff` (matching `JRNL-M2`), or remain an explicitly accepted cross-process beta limitation?
2. If migrated to async Web Locks + IDB, what exact rollback/crash-recovery invariants apply when `eth_sendRawTransaction` or relayer `POST /v1/sweep` fails before vs after network handoff?

## Proposed Acceptance Test
Native 2-tab Playwright test + lagging-mirror Vitest test proving at most one sweep handoff proceeds under simultaneous multi-tab clicks for the same `(chainId, stealthOwner)`.
