# Evidence Bundle: FABLE-P1 (`FABLE-INV-01` / `INV-C08`)

- **Priority:** 1 (Financial safety / double-sweep risk + crash consistency)
- **Risk class:** Cross-process `localStorage` linearizability gap on synchronous sweep lock journal (`REC-P1-03`)
- **Base SHA:** `b40f2eca49318539a3c118d5a5bc797d7bd08f25` (`origin/main`)
- **Active owner:** PR `#920` (`feat/c12-sweep-safety-journal-fees`, `6b07c1f9`)
- **Source lines:**
  - `apps/web/src/lib/sweepAttemptJournal.ts:7-18,140-199`
  - `apps/web/src/state.tsx` (`beginSweepAttempt`, `resolveSweepAttempt`, `storage` listener)
  - `docs/audits/fund-recovery-register-20261203.md:11` (`REC-P1-03`)

## Approved Requirement
At most one unresolved direct or relayed sweep attempt per `(chainId, stealthOwner)` across tabs and restarts, except explicit same-nonce replacement of a direct `unknown-after-handoff` lock (`<= 3` `otherHashes`).

## Minimized Counterexample
1. Tab A and Tab B open the same origin in separate browser renderer processes (simulated via `MultiTabOrigin` with `mirrorLag: true` on Tab B).
2. Tab A reads `readSweepAttempts(tabA.localStorage) -> []` and writes a `submitted` lock for `(84532, 0x2222...2222, nonce=0, hash=0x...0191)`.
3. Before Chromium/Firefox IPC syncs `localStorage` into Tab B's renderer process, Tab B synchronously reads `readSweepAttempts(tabB.localStorage) -> []` and passes admission to sign a second conflicting sweep for the exact same `(chainId, owner)`.

## Exact Reproduction Command
```bash
npx --workspace apps/web vitest run src/test/system-invariants/interleavings.test.ts -t "INV-C08"
```

## Expected vs Actual
- **Independent model expectation:** Cross-tab admission is linearizable (as in `duplicateAttemptJournal.ts` via Web Locks + IDB `durability: 'strict'`).
- **Actual (`origin/main` `b40f2eca`):** Synchronous `localStorage`-only admission succeeds in both tabs under cross-process cache lag; once synced (`tabB.syncMirrorFromShared()`), the lock becomes visible.

## Approaches Attempted / Why Blocked Without Fable
- `duplicateAttemptJournal.ts` solved the equivalent gap (`JRNL-M2`) using `navigator.locks` + IndexedDB `durability: 'strict'`, which is async.
- `state.tsx` sweep state and `Sweep.tsx` UI currently assume synchronous `beginSweepAttempt` / `resolveSweepAttempt`; moving sweep locking to async Web Locks + IDB introduces cross-lock ordering interactions with `ATTEMPT_JOURNAL_LOCK` (`JRNL-L1`), crash-before-mirror rollback, and synchronous React store reads.

## Specific Questions for Fable
1. Should `sweepAttemptJournal` adopt an independent Web Lock (`ghostpay:durable-sweep-attempts:v1`) + IndexedDB `durability: 'strict'` snapshot before `onBeforeHandoff` (matching `JRNL-M2`), or remain documented as a known cross-process limit for beta?
2. If migrated to async Web Locks + IDB, what exact rollback/crash-recovery invariants apply when `eth_sendRawTransaction` or relayer `POST /v1/sweep` fails after IDB commit vs after network handoff?

## Proposed Acceptance Test
Native two-tab Playwright test (`apps/web/e2e/`) plus deterministic multi-tab lagging-mirror Vitest test proving at most one sweep handoff proceeds when Tab A and Tab B click Sweep simultaneously for the same stealth owner.
