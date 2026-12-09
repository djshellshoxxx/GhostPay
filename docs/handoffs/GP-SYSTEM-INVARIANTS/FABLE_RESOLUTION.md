# GP-SYSTEM-INVARIANTS-B — Specialist Correctness Resolution

Worker: `GP-SYSTEM-INVARIANTS-B` (specialist reasoning). Consumer: Antigravity (`GP-SYSTEM-INVARIANTS-A`) and the PR owners named per finding.
This document is a specification. It changes no production code, test, harness or model file. Nothing here was merged, deployed or run against live RPC or real funds.

## 0. Source identity, inputs and method

| Item | Value |
|---|---|
| Base (`origin/main` at handoff) | `e0ddf7598fdadd266a674d96f9126107174cbea1` |
| Current `origin/main` | `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (differs from base only in `.claude/settings.json`) |
| Mission branch / head read | `test/gp-system-invariants-a` @ `322aea16d0f55081ab2a32462120c73a9388ad2c` (draft PR #925) |
| This branch | `nodata/eloquent-fermat-buu9nz` (mission head + this worker's commits only) |
| Production files cited | 13 files byte-identical between mission head and current `origin/main` (blob compare of `sweepAttemptJournal.ts`, `state.tsx`, `Sweep.tsx`, `payExec.ts`, `wallet.ts`, `txGuard.ts`, `keyVault.ts`, `session.ts`, `receipts.ts`, `ReceiptPanel.tsx`, `attemptStatus.ts`, `scanClient.ts`, `duplicateAttemptJournal.ts`). Line numbers below refer to that content. |
| Inputs | `FABLE_HANDOFF.md`, `evidence/FABLE-P1.md` … `FABLE-P6.md`, model under `apps/web/src/test/system-invariants/model/`. Handoff judged complete and current; no corrected handoff needed. |

Counterexample reproduction in this container (2026-12-09, Node `v22.23.5`): `npm ci --ignore-scripts && npm run build:libs` exit 0, then
`cd apps/web && npx vitest run src/test/system-invariants/interleavings.test.ts --coverage=false` → 11/11 tests pass. Each probe asserts the current defective or limited behaviour, so "pass" means "counterexample reproduced".

Method: one read-only specialist reasoning pass per finding (delegated sub-agents) (bounded reads of the cited ranges, no repository-wide scan), then coordinator verification of every load-bearing code claim at `file:line` before inclusion, then integration and the model review in §3. Not done here: production edits, full suite, fuzz or stress campaigns, Foundry/Anvil runs, peer-PR inspection (pre-audited in the handoff).

Decision vocabulary: `FIX_BEFORE_BETA` (repair required before the testnet beta gate), `ACCEPT_DOCUMENTED_LIMIT` (ship with the exact wording given), `POLICY_CLARIFICATION_NEEDED` (owner decides; the fail-closed default stated here ships meanwhile).

## 1. Summary

| Finding | Severity | Decision | Owner route | Acceptance flip |
|---|---|---|---|---|
| FABLE-P1 (`INV-C08`) sweep journal | Medium | `FIX_BEFORE_BETA` | follow-up PR stacked on #920 (C12) | `INV-C08`: tab B's production `beginSweepAttempt` rejects `error.sweepState.pending`; lagging tab keeps other owners' locks |
| FABLE-P2-A (`INV-C02`) post-disclosure re-check | Low | `ACCEPT_DOCUMENTED_LIMIT` (60 s TTL already enforced at send) | #885 (C06) docs | `INV-C02` equalities relabelled accepted limit; +60 s characterization sibling (passes on main) refuses, zero sends |
| FABLE-P2-B (`INV-C02`) buffer calldata guard skip | Medium-Low (defence in depth) | `FIX_BEFORE_BETA` | #885 (C06) + `pay.ts` (head recheck) | `txGuard.test.ts:180` flips to refusal; new buffer-review and value-binding tests |
| FABLE-P3 (`INV-C07`) vault unlock | Low | `FIX_BEFORE_BETA` (ordering); deletion after confirming read `ACCEPT_DOCUMENTED_LIMIT` | standalone PR (not #914: per FABLE_HANDOFF.md:22 it does not touch `keyVault.ts`/`session.ts` at `a364e421`; not re-verified, rebase if it does) | `INV-C07`: `verified` is `false` and `vaultStepUp` `true` when `unlockEncryptedVault` resolves |
| FABLE-P4 (`INV-C01`) receipt timing | Medium | `FIX_BEFORE_BETA` (ADR-0026 block-time window); late-accepted receipts `POLICY_CLARIFICATION_NEEDED` (refuse meanwhile) | C10 owner #898/#900 or standalone | `INV-C01`: on-time match binds after expiry; late, missing block time and payment older than `createdAt - 300` refuse |
| FABLE-P4-B (new) one payment, many bound receipts | Medium | `FIX_BEFORE_BETA` (consult vault link and archive); new durable index `POLICY_CLARIFICATION_NEEDED` | C10 owner #898/#900 | new tests: second invoice refused when a readable vault link or archived receipt names another digest; positive controls; residual traces (unarchived first receipt, reload, second tab, failed archive write) documented, SI-P4-f not enforced until OD-2 |
| FABLE-P5 (`INV-C03`) replacement masking | Low | `FIX_BEFORE_BETA` (mined replacement only); both-pending stays `pending`; fallback `ACCEPT_DOCUMENTED_LIMIT` | #908 (C07) or small follow-up | `INV-C03`: new step — replacement with canonical receipt while original still served ⇒ `replaced` + `confirmed` |
| FABLE-P6 (`FABLE-INV-06`) scanner pin | Q1 Low; Q2 Medium (availability) | Q1 `ACCEPT_DOCUMENTED_LIMIT` (+R1 hardening); Q2 `FIX_BEFORE_BETA` visibility only (R2); dismissal `POLICY_CLARIFICATION_NEEDED` | core scanner + ux-vault owners | characterisation `reconciliationVault.replay.fuzz.test.ts:369-396` unchanged; new R1/R2 tests |

## 2. Findings

Sections FABLE-P1 … FABLE-P6 in priority order. Each section was produced by a read-only specialist pass and then checked by the coordinator; the "Coordinator verification" line lists the anchors re-read at current head, and "Coordinator additions" are binding amendments to the section.

### FABLE-P1 — Sweep lock journal: lost updates and non-linearizable admission across tabs (`FABLE-INV-01` / `INV-C08`)
| Field | Value |
|---|---|
| Severity | **Medium** (testnet beta). No double spend or third-party theft: every signature pays a destination the user chose, relayer fee is inside `amount` (`GhostPaySweepRelayer.sol:117-133`). Worst case: an unresolved lock is silently erased (also for a *different* stealth address), a second sweep is signed while the first is live, wasted gas on a reverting `nonce+1` ERC-20 transfer, funds land at tab B's destination, UI says "replaced"/"no pending sweep" for a live transaction. |
| Decision | **FIX_BEFORE_BETA** (the approved requirement says "across tabs"; the repo already has the pattern). Until merged, the REC-P1-03 recorded limit stands; no policy question open. |
| Owner / boundary | Follow-up PR stacked on #920 (C12 owner). Changes: `apps/web/src/lib/sweepAttemptJournal.ts`, `lib/attemptJournalStorage.ts` (database-name parameter only), `state.tsx` sweep section (66-280), `views/Sweep.tsx` (6 call sites + discard at 546), `lib/sweep.ts` (262, 681: await the callback), tests, register row. Out of scope: wallet journal semantics, relayer, contracts, stopped products. |
| Affected source | `sweepAttemptJournal.ts:10-13,168-187`; `state.tsx:95-110,140-171,174-184,213-219,255-269`; `Sweep.tsx:308-315,323,334,381-387,393,434,546`; `sweep.ts:169,262,304,564,681-684` |

**Coordinator verification (all confirmed at current head):** whole-array read-modify-write in `writeSweepAttempt` (`sweepAttemptJournal.ts:168-187`); foreign lock adopted silently, throw only on a missing unresolved key (`state.tsx:99-104`); synchronous unlocked begin and resolve (`state.tsx:140-171,213-219`); synchronous `onBeforeHandoff` immediately before `submitSweep` / `eth_sendRawTransaction` (`sweep.ts:262-263,681-684`); relayed lock written pre-handoff as `unknown-after-handoff` (`Sweep.tsx:308-315`); random order nonce and 20-minute deadline (`sweep.ts:190,199`); `pending` nonce (`sweep.ts:564`); fee inside `amount` (`GhostPaySweepRelayer.sol:117-133`); bounded fail-closed Web Locks (`duplicateAttemptJournal.ts:91-110`); hard-coded wallet database with `durability: 'strict'` (`attemptJournalStorage.ts:2,34`); CAS rollback pattern (`wallet.ts:612-620`); pre-broadcast refusal rule (`relayerClient.ts:56-58`).

#### Requirement and counterexample check
Requirement (evidence bundle): at most one unresolved sweep per `(chainId, stealthOwner)` across tabs and restarts, except same-nonce replacement (≤3 `otherHashes`). The counterexample holds and is wider than the handoff states: the journal is one `localStorage` key holding all owners (`sweepAttemptJournal.ts:19,173,179`), so every write is a whole-array read-modify-write from this process's view. A lagging tab that writes drops records for **other** owners too, and `resolveSweepAttempt`→`recordSweepAttempt` (`state.tsx:174-184`) has the same lost update.

#### Root cause
`beginSweepAttempt` checks and writes synchronously against per-process `localStorage` (`state.tsx:141-163`); no cross-process mutual exclusion, no authoritative store. `loadSweepAttempts` accepts a foreign lock replacing its own unresolved lock without disarming (`state.tsx:99-104` throws only when the key is *missing*). Cross-process lag: asserted in `SECURITY_FINDINGS.md:10` (JRNL-M2) and `attemptJournalStorage.ts:1`; browser internals **unverified** here (from memory: HTML spec drops the storage mutex; Chromium caches DOM storage per renderer).

#### Minimized failing trace
1. Tab A `beginSweepAttempt(L_A{owner1})` → shared `[L_A]`; A broadcasts.
2. Tab B (stale cache `[]`) `beginSweepAttempt(L_B{owner1 or owner2})`: check passes, `writeSweepAttempt` writes `[L_B]` — `L_A` erased.
3. Same owner: B's `eth_getTransactionCount(owner,'pending')` (`sweep.ts:564`) returns N (same nonce, one mines) or N+1 (ERC-20 `transfer` reverts after A mines, gas burned). A's memory silently adopts `L_B`; A's resolve CAS returns false (`state.tsx:216-217`). If A's tx mines, `L_B` reconciles `replaced` (`sweep.ts:481-494`).
4. Different owner: after reload owner1 has no lock while its tx/order is live; a third signature is admitted. Relayed: order nonces are random per order (`sweep.ts:199`); a second order cannot execute unless the address is refunded ≥ `amount` before its 20-minute deadline (`sweep.ts:190`).

#### Required invariant
- **SI-P1-a (linearizable admission):** for each `(chainId, owner)`, no signed bytes leave any tab running a build that contains this repair unless that tab committed its lock to the authoritative store while holding the sweep Web Lock, having read no unresolved lock there (or the exact lock it replaces, same nonce, ≤3 `otherHashes`).
- **SI-P1-b (no lost update):** no journal write removes or alters another key's record; every write is read-modify-write of the authoritative snapshot under the lock.
- **SI-P1-c (durable before handoff):** the IndexedDB `strict` transaction has completed before `eth_sendRawTransaction` / `POST /v1/sweep`.
- **SI-P1-d (release only on proof):** a lock leaves the unresolved set only by (i) same-tab proof nothing was handed off, (ii) relayer pre-broadcast refusal (`relayerClient.ts:56-58`), (iii) chain evidence via `reconcileSweepLock`, (iv) explicit user discard.
- **SI-P1-e (fail closed):** no Web Locks, no IndexedDB, lock timeout, blocked/aborted transaction, malformed snapshot or mirror ⇒ no signing.
- **SI-P1-f:** `localStorage`, `storage` events and in-memory map are cache/notification only; never the admission authority.

#### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| Accept documented limit | violates approved requirement; lost update hits other owners | best | none | none | Reject |
| Web Lock only, keep `localStorage` | lock holder may still read a stale cache (JRNL-M2) | good | none | low | Reject |
| Reuse `ATTEMPT_JOURNAL_LOCK` + wallet DB | safe | sharing the lock makes sweeps wait behind wallet prompts (≤20 s, `duplicateAttemptJournal.ts:19,104`); sharing only the database needs no version bump (second out-of-line key in store `journal`, `attemptJournalStorage.ts:3-4,15,36,47`) but couples sweep availability to the wallet database (open error or 10 s open timeout, `:5,16-19`); a separate database keeps sweeping independent of it | same | medium | Reject |
| **Own Web Lock + own IDB snapshot (`strict`), `localStorage` mirror** | meets SI-P1-a..f | async begin; refuses without Locks/IDB | same fields as today (`sweepAttemptJournal.ts:13-14`), second local store | medium, existing pattern | **Adopt** |

#### Repair specification
**Storage.** `attemptJournalStorage.ts`: `updateJournalSnapshot(update, database = DATABASE)`; thread into `openJournal`. Sweep database `ghostpay-sweep-attempt-journal`. Snapshot value = today's journal text (same codec and caps).

**Lock.** `SWEEP_JOURNAL_LOCK = 'ghostpay:durable-sweep-attempts:v1'` through `browserAttemptLocks()` (bounded 20 s, `duplicateAttemptJournal.ts:91-110`). Never nested with `ATTEMPT_JOURNAL_LOCK`: `Sweep.tsx` calls neither `sendViaWallet` nor `withAttemptJournal` (grep: none), so no ordering/deadlock exists; forbid nesting by comment and test. Lock body = one IDB transaction + synchronous mirror write only; no RPC, relayer or signing inside (JRNL-L1).

**Core (`sweepAttemptJournal.ts`), mirrors `updateBrowserJournal` (`duplicateAttemptJournal.ts:319-361`); as there (`:345-348`), a rejection of `updateJournalSnapshot` that is not a `UserFacingError` is rethrown as `SweepJournalUnavailableError`, and a `UserFacingError` thrown by `op` passes through:**
```
withSweepJournal(op, access?):
  locks.request(SWEEP_JOURNAL_LOCK, async () => {
    local  = readSweepAttempts(localStorage)          // malformed ⇒ throw
    legacy = sessionStorage journal                   // as today
    { result, snapshot } = await updateJournalSnapshot(saved => {
      base = reconcile(parse(saved), local, legacy)   // rules below
      result = op(base)                               // synchronous, may throw ⇒ tx.abort
      return { result, snapshot: encode(next) }       // caps enforced
    }, SWEEP_DB)
    mirror: localStorage.setItem(snapshot) + read-back; remove legacy
    return result
  })
```
`reconcile` per key (IDB = authority): IDB missing → adopt local (pre-upgrade or evicted IDB; never lose a lock). IDB present, local missing → IDB record kept unchanged (never a conflict, never dropped). Same attempt (both have `order` with equal relayer, nonce and deadline; or neither has `order`, `nonce` is equal (both undefined counts: legacy hash-only lock, `sweepAttemptJournal.ts:99-100`) and local `expectedHash` ∈ IDB `{expectedHash}∪otherHashes`; a lock with `order` vs one without is always a different attempt) → IDB wins. Different attempt: local resolved → IDB wins; local unresolved and IDB resolved → adopt local (old-build tab; re-blocks); both unresolved → throw `SweepJournalUnavailableError`. Cap: if the reconciled set exceeds `MAX_SWEEP_ATTEMPTS` or `MAX_BYTES`, drop oldest resolved records first; if still over, throw `SweepJournalUnavailableError`; an unresolved record is never dropped (`sweepAttemptJournal.ts:17,174-178`). Legacy keeps `migrateLegacySweepJournal` rules (`:207-212`). Conflict scope: `reconcile` runs over every key in every call, so one both-unresolved conflict refuses every sweep journal operation for every owner in that tab (invalid class, see `state.tsx` failure classes). Reachable by (a) an old-build tab that resolves a lock in `localStorage` and begins another for the same owner, (b) a lagging mirror still showing L1 unresolved while IDB holds L2. Exits: reload once the mirror has converged (b); discard after review (a), which drops every lock including the old tab's live one. Discard never runs `reconcile`. Known cost (fail closed): an unresolved mirror record that is not the same attempt as a resolved or discarded IDB record is adopted and re-blocks its address until Check status (`reconcileSweepLock`) clears it; same trade-off as `duplicateAttemptJournal.ts:329-331`.

**`state.tsx`.**
- `beginSweepAttempt(attempt, replaces?): Promise<SweepLock>` — move the checks at `:145-159` unchanged into `op` against `base`; then set memory, notify. Any failure before commit: nothing recorded, throw. Mirror failure after commit: set `sweepJournalBroken`, **throw** (caller aborts before handoff; durable lock stays — fail closed).
- `resolveSweepAttempt(from, next): Promise<'recorded' | 'changed' | 'unavailable'>` — CAS (`sameLock`) inside `op`; CAS miss ⇒ `'changed'`. On lock/IDB failure: durable record unchanged (still unresolved), returns `'unavailable'`. `Sweep.tsx:434` shows `sweep.note.lockChanged` only for `'changed'` and the journal-unavailable message for `'unavailable'`. Failure classes (all operations): *unavailable* (no Locks/IDB, lock wait timeout, IDB open error/timeout/blocked, transaction abort not caused by `op`) fails the operation closed, does not set `sweepJournalBroken` and never offers discard; the next operation retries. *Invalid* (malformed snapshot, mirror or legacy journal; reconcile conflict; mirror write or read-back failure; an unresolved in-memory lock absent from the authoritative view) sets `sweepJournalBroken` as today (cleared only by discard or reload, `state.tsx:266`). Safe because the pre-handoff record already carries `expectedHash` or `order`.
- New `abandonSweepAttempt(lock, previous?: SweepLock): Promise<void>` — CAS: stored == `lock` ⇒ restore `previous` (the lock replaced) or delete the key. Pattern: `removeUnsentAttempt` (`wallet.ts:615-620`). Failure ⇒ record stays.
- `discardSweepJournalAfterReview(): Promise<boolean>` — the only whole-journal delete and the stated exception to SI-P1-b: every owner's lock is dropped, as today (`state.tsx:255-269`), and it is offered only while `sweepJournalBroken`. It takes `SWEEP_JOURNAL_LOCK` directly, not `withSweepJournal`: no parse, no `reconcile`, so it works on a malformed snapshot or mirror and on a reconcile conflict. Inside the lock: `updateJournalSnapshot(() => ({ result: undefined, snapshot: '[]' }), SWEEP_DB)` whatever `saved` is (`updateJournalSnapshot` has no delete, `attemptJournalStorage.ts:44-47`; `'[]'` and a missing snapshot are equivalent for `reconcile`); only after that transaction completes, remove the `localStorage` and `sessionStorage` entries and read back `null`; then clear memory and `sweepJournalBroken`. Any failure (no Locks/IDB, timeout, abort, read-back mismatch) returns false and re-arms nothing; a mirror left behind is re-adopted by `reconcile` (fail closed).
- `loadSweepAttempts` (mirror, advisory): a mirror/memory discrepancy (an in-memory unresolved lock missing, or replaced by a different attempt that is not its same-nonce successor) never sets `sweepJournalBroken` by itself; it schedules one authoritative refresh `withSweepJournal(() => undefined)`. Only the refresh decides: memory is replaced by the authoritative view, and `sweepJournalBroken` is set if the refresh throws in the invalid class or the authoritative view lacks a lock that memory held unresolved (today's vanished-lock rule, `state.tsx:104`, now judged against IDB; SI-P1-f). `getSweepAttempt`/hooks stay synchronous (advisory). `hydrate` fires the same refresh once (migrate, repair the mirror, load memory). The refresh is fire-and-forget with a catch: no unhandled rejection, never throws into render; in the unavailable class memory stays as loaded from the mirror.
- Authoritative view → memory: every successful `withSweepJournal` (begin, resolve, abandon, refresh) replaces the in-memory map with the committed snapshot and notifies listeners (a `storage` event is not delivered to the writing document). After an `op` refusal (`error.sweepState.pending`, CAS miss) the caller runs one refresh, so the refusing tab shows the blocking lock.

**`sweep.ts`.** `onBeforeHandoff?: (x) => void | Promise<void>`; new `onHandoffAbandoned?: () => Promise<void>`. At 262 and 681:
```
await i.onBeforeHandoff?.(x);
try { assertCurrent(); /* 262 (relayedSweep) only; not in scope at 681: */ checkQuote(); } catch (e) { await i.onHandoffAbandoned?.().catch(() => undefined); throw e; }
// next statement is the network call; nothing may throw in between
```
**`Sweep.tsx`.** Relayed (308-315): the hook becomes `async`; `handoff.lock = await beginSweepAttempt(lock)`; `onHandoffAbandoned: () => abandonSweepAttempt(handoff.lock)` (no `replaces` in scope there). Direct (381-387): `handoff.lock = await beginSweepAttempt(a, replaces)`; `onHandoffAbandoned: () => abandonSweepAttempt(handoff.lock, replaces)`. `onHandoffAbandoned` is a no-op while `handoff.lock` is undefined; pass it to both `relayedSweep` and `directSweep`; 323/334/393/434/546: `await`. `assertNoUnresolvedAttempt` stays as an early advisory check.

**State transitions.** `∅|resolved → unknown-after-handoff` (begin, durable) → handoff → `submitted` | stays `unknown-after-handoff` (throw/timeout/5xx/409/hash mismatch) | `refused` (relayer pre-broadcast only). Crash anywhere after begin: record stays `unknown-after-handoff`; "never handed off" is indistinguishable from "handed off", so it blocks until chain evidence (direct: receipt, same-nonce re-sign, or nonce final ⇒ `replaced`; relayed: `nonceUsed` or deadline+margin ⇒ `expired`). No new status.

#### Ordering and atomicity guarantees
1. Two concurrent begins for one key: exactly one resolves; the other rejects `error.sweepState.pending`; one handoff.
2. Concurrent begins for different keys both succeed and both records persist.
3. No network call while the lock is held; handoff never starts before the IDB transaction `complete`.
4. A resolve never overwrites a lock it did not start from, and never drops another key.
5. Replacement: same nonce, CAS on the exact lock, >3 `otherHashes` refused (unchanged).
6. Tab killed at any point after the IDB transaction completes (including before the mirror write): after reload, once hydrate's authoritative refresh settles, every tab shows the lock unresolved.

#### Regression tests
`apps/web/src/state.sweep.test.ts` (with `createMultiTabOrigin`: `origin.indexedDB` is the in-tree `memoryIndexedDb()`, `tab.lockManager` wraps the shared `createTestLocks()`, `harness/multiTab.ts:46-48`; do not add the `fake-indexeddb` npm package, it is not a dependency). `updateJournalSnapshot` reads the global `indexedDB` (`attemptJournalStorage.ts:9`): `vi.stubGlobal('indexedDB', origin.indexedDB)`. Fake limits: `memoryIndexedDb` drops the `durability` option (`memoryIndexedDb.ts:45,110`), never fires `onblocked` and writes to live records (`:48`); open `onerror`/`onblocked` cases use `installOpenFactory` (`src/test/fakeIndexedDb.ts:14`). Tests in this file assert on the IDB snapshot, the mirror and memory only:
- "two tabs, lagging mirror, same owner: one admission" — `allSettled` 1 fulfilled/1 rejected with `translation.key === 'error.sweepState.pending'`; the IDB snapshot holds exactly the winner's lock.
- "lagging tab begin for owner2 keeps owner1 lock" — snapshot has both.
- "lagging resolve keeps other tab's new lock".
- "abandon by CAS": key absent (or previous lock restored for re-sign); "abandon leaves a foreign lock": stored lock ≠ `lock` ⇒ snapshot unchanged.
- Not in this file (it has no send or relayer, `state.sweep.test.ts:3-5`). `lib/sweep.test.ts` (extend M1 at `:218`): "handoff waits for an async onBeforeHandoff" (relayed and direct: no `fetchFn` / `eth_sendRawTransaction` call until the hook resolves, none when it rejects); "review or quote change during the awaited hook" (no send, `onHandoffAbandoned` called once); "error from `submitSweep` / `rpc.request` never calls `onHandoffAbandoned`". `views/Sweep.quoteLifecycle.test.tsx` (must run the real `state` module): "direct send throws ⇒ stays unknown-after-handoff"; "relayed 503, 409, timeout, 4xx without envelope code or with an unknown code ⇒ stays"; "`beforeBroadcast` true (`relayerClient.ts:56-58`) ⇒ refused"; "post-admission review change abandons" (send count 0); "two store instances, same owner: `eth_sendRawTransaction` spy count 1".
- "upgrade: unresolved localStorage-only lock blocks begin and is copied to IDB".
- Fail closed, one test each, each asserting rejection by key, IDB snapshot unchanged, mirror byte-identical and memory unchanged: "no navigator.locks" (`removeTestLocks()`); "lock wait timeout" (real `browserAttemptLocks()` over `installTestLocks()`, `AbortSignal.timeout` stubbed as in `walletJournal.adversarial.test.ts:1154-1155`; the injected `tab.lockManager` bypasses the bounded wait; the lock is not held afterwards); "IDB open onerror" and "IDB open onblocked" (`installOpenFactory`); "transaction abort"; "malformed snapshot"; "malformed mirror".
INV-C08 probe (`interleavings.test.ts:389-408`; node environment, `vite.config.ts:104`, where `browserSweepStorage()` is undefined, so a bare `.rejects` passes vacuously): make the callback `async`. Tab A commits its lock through production `beginSweepAttempt` on tab A's store instance (Test seam: `tabA.localStorage`, `tabA.lockManager`, `origin.indexedDB`) instead of `writeSweepAttempt`. Keep the lagging-mirror assertion at 403 as the documented mirror property. Then from lagging tab B's instance: (1) `await expect(beginB({chainId:84532, owner, nonce:0, expectedHash:HASH_REPL, status:'unknown-after-handoff'})).rejects.toMatchObject({ translation: { key: 'error.sweepState.pending' } })` (`HASH_OTHER` does not exist; `HASH_ORIG`/`HASH_REPL` at `:68-69`; never a bare `.rejects` or a text match); (2) the IDB snapshot still holds exactly A's lock; (3) positive control: `beginB` for a second owner fulfils and the snapshot holds both; (4) `origin.locks.granted(SWEEP_JOURNAL_LOCK) >= 2`. Retitle `[FIXED]`.

#### Mutation controls
| Mutant | Killed by |
|---|---|
| `op` decides from the mirror or memory instead of `base` | state.sweep "two tabs, lagging mirror, same owner: one admission" (red on the seam-only commit) |
| lock request removed | state.sweep "begins take the sweep lock": after two begins `origin.locks.granted(SWEEP_JOURNAL_LOCK) === 2` (Vitest only) |
| snapshot built from the mirror array instead of `saved` | state.sweep "lagging tab begin for owner2 keeps owner1 lock" (red on the seam-only commit) |
| `{ durability: 'strict' }` removed | argument spy "sweep transaction opens `('journal', 'readwrite', { durability: 'strict' })` on `ghostpay-sweep-attempt-journal`"; no behavioural test can kill it (`memoryIndexedDb.ts:45,110` drops the option) |
| `await` removed before `i.onBeforeHandoff` (`sweep.ts:262,681`) | sweep.test "handoff waits for an async onBeforeHandoff" |
| post-await `assertCurrent()` / `checkQuote()` removed, or `onHandoffAbandoned` not wired | sweep.test "review or quote change during the awaited hook"; Sweep view "post-admission review change abandons" |
| abandon without CAS | state.sweep "abandon leaves a foreign lock" |
| any post-handoff error releases | Sweep view "direct send throws ⇒ stays unknown-after-handoff" and the relayed 503/409/timeout test |
| missing Locks degrades to sync path | state.sweep "no navigator.locks" |

#### Integration tests
Playwright, one context, two pages, real IndexedDB and Web Locks, mocked RPC and relayer routes. Reuse `e2e/sweep.spec.ts` and `e2e/sweep-network.ts` (held broadcast; today single-page, `localStorage`-only, direct-only: extend to two pages and add an IDB snapshot reader). Same stealth address armed in both. Negative control (stale mirror): page B gets an init script that makes its view of `localStorage['ghostpay.sweep-attempts.v1']` ignore other pages' writes (returns its own last write, else its first-read value) and drops `storage` events. Page A signs and its `eth_sendRawTransaction` is held; assert the IDB snapshot already holds A's lock while held (SI-P1-c). Page B signs; assert one distinct raw transaction and that the snapshot holds only A's lock. Record this test red on the pre-fix head (two distinct raws). UI text cannot show which check refused (`sweep.pendingBlocksSigning` and `error.sweepState.pending` render the same string, `locales/en.json:204,2057`) and simultaneous clicks are not deterministic, so neither is the assertion. Relayed (`POST /v1/sweep`) only if a relayer route mock is added; otherwise record it as covered in Vitest only; close page A before its response, reload B: lock still shown. Repeat with two different addresses: both sent, both locks present.

#### Remaining risks and assumptions
- Old-build tabs still open write `localStorage` only and can still admit from it alone until they reload (SI-P1-a does not cover them). The reconcile rule keeps their unresolved locks blocking in new-build tabs, but a resolve-then-begin for one owner in an old tab jams sweep signing in new-build tabs until discard (see Conflict scope).
- A crash before handoff blocks a relayed address until deadline + margin (fail closed, by design).
- Browser support for Locks/IDB in private modes is **unverified**; behaviour there is refusal. Recorded limit (`ACCEPT_DOCUMENTED_LIMIT`; behaviour change, today's path needs only `localStorage`, `state.tsx:140-171`): "Where Web Locks or IndexedDB are missing, sweep signing, recording a status-check result and discarding the sweep record are all refused, including for a lock recorded before the upgrade; sweep from a browser profile that has both." This wording goes into the REC-P1-03 register row. A new journal-unavailable locale key is required in all catalogs, through wording review: the existing `error.sweepAttemptJournal.theSweepAttemptRecordInThisTabIsUnavailableOr` text tells the user to discard the record (`locales/en.json:1946`), which cannot succeed there.
- Relayer-side per-owner in-flight dedupe was not inspected (**unverified**); the analysis relies on contract balance/allowance limits only.

**Coordinator additions.**
- Test seam: the new journal API takes an injectable access object (storage, legacy storage, lock manager, database name; tests stub the global `indexedDB` with `origin.indexedDB`, so the storage change stays database-name only), as `withAttemptJournal(…, access)` already does (`wallet.ts:619`), so two simulated tabs share one lock manager and one IndexedDB in one Vitest process. The seam must also cover `state.tsx`: `sweepAttempts`, `sweepJournalHydrated`, `sweepJournalBroken` and `sweepStorageListening` are module singletons (`state.tsx:77-81`) and `beginSweepAttempt` reads `window.localStorage` directly (`:160`). Move them into `createSweepAttemptStore(access)` (`access = { storage, legacy, locks, database }`); the exported functions delegate to one default browser instance; each simulated tab gets its own instance, and two tabs never share memory or the broken flag. Each two-tab test first asserts tab B's own `getSweepAttempt` is undefined. Negative control: commit 1 adds only this seam with today's synchronous `localStorage` behaviour (existing suite green); the two-tab tests are recorded red on it (both begins fulfil; owner1 record absent from the journal); then the repair. Without it the INV-C08 acceptance probe cannot drive production admission (MR-14).
- Ordering 7: `abandonSweepAttempt` may run only in the execution that committed the lock and only before the network-call statement; any error raised from or after that statement never abandons or resolves to `refused` (except the relayer pre-broadcast rule).
- Coverage map (A4; one named test each, names as in Regression tests or new): O1/SI-a two-tab same-owner; O2/SI-b owner2-keeps-owner1 and "mirror rewritten without a key keeps the IDB lock"; O3/SI-c "handoff waits for an async onBeforeHandoff" and "begin resolves only after `tx.oncomplete` with the lock released" (`origin.locks.isHeld(SWEEP_JOURNAL_LOCK) === false`); O4 "lagging resolve keeps other tab's new lock" (A holds `from`; B resolves it and begins a new lock; A's resolve returns `'changed'`; snapshot keeps B's lock and every other key); O5 existing L2-F2/B-R5 tests converted to async, asserting the IDB snapshot; O6 "tab crash after IDB commit, before mirror write" (`tabA.crash()`, `origin.restartTab`): both tabs show the lock after refresh, begin rejects pending; O7 "abandon leaves a foreign lock" and "error from `submitSweep` / `rpc.request` never calls `onHandoffAbandoned`"; O8 "lock body requests no other lock and makes no RPC or fetch call"; SI-d(iii) "`reconcileSweepLock` result resolves by CAS"; SI-d(iv) discard: succeeds with malformed snapshot, malformed mirror and reconcile conflict; returns false and deletes nothing without Locks or IDB; SI-e the fail-closed list; SI-f "mirror emptied or tampered plus storage event: begin still rejects pending from IDB"; `reconcile` one test per branch (IDB missing; local missing; same attempt incl. hash-only legacy lock; local resolved vs IDB unresolved; local unresolved vs IDB resolved re-blocks and Check status clears it; both unresolved ⇒ throw, nothing written; legacy `sessionStorage` merge then removal; over cap never evicts an unresolved lock); failure classes ("resolve lock timeout: record unresolved, tab not broken, no discard offered"; "mirror failure after commit: begin rejects, IDB lock stays"); memory ("B resolves then re-begins while A missed the intermediate storage event: A not broken, shows L_B"; "refused lagging tab then shows the blocking lock"; "no `navigator.locks`: hydrate causes no unhandled rejection").
- Ordering 8: no `await` other than the IndexedDB transaction runs inside the sweep lock; signing, quote, simulation and RPC reads stay outside.
- Existing tests to migrate in the same PR, none deleted or weakened: `src/state.sweep.test.ts` (all synchronous today: `toThrow` becomes `rejects` by key, every begin/resolve/discard awaited, each mirror assertion gains the IDB snapshot assertion); mocks that call `input.onBeforeHandoff?.(…)` without `await` and then simulate dispatch (`views/Sweep.quoteLifecycle.test.tsx:292,310,358,406,426,496,582`, `views/Sweep.revocation.test.tsx:147`) must await it as production does; `lib/sweep.test.ts:218` M1 gains async resolve and reject variants; `e2e/sweep.spec.ts` + `e2e/sweep-network.ts:36` (`readSweepJournal` reads `localStorage` only) also read the IDB snapshot. An un-awaited begin/resolve must fail lint (`@typescript-eslint/no-floating-promises`; whether it is enabled was not verified here).

### FABLE-P2 — Post-disclosure gas/simulation window is a bounded limit; buffer calldata guard skip is the real gap (`FABLE-INV-02` / `INV-C02`)

| Field | Value |
|---|---|
| Severity | **Low** for the post-disclosure window (worst case: seller's sweep gas is short, tokens wait at the stealth address; no loss, no revert). **Medium-Low** for `'skipped-buffer'` (defence-in-depth hole on the only router path where `msg.value` is payer money given away with `refund: 'none'`; needs a prior bug to matter, none found). |
| Decision | Split. **P2-A** (gas/eth_call re-check after disclosure): `ACCEPT_DOCUMENTED_LIMIT`. **P2-B** (`txGuard.ts:188` skip): `FIX_BEFORE_BETA`. No owner policy call needed. |
| Owner / boundary | PR #885 (C06) owner: `apps/web/src/lib/txGuard.ts`, `txGuard.test.ts`, `apps/web/DEVIATIONS.md`. `apps/web/src/lib/pay.ts` + `pay.test.ts` (ownership of `pay.ts` unverified; coordinator confirms no open PR conflict). Out of scope: `packages/tx-review` (keeps refusing the selector, L-04), `wallet.ts`, journal lock, `submitTx`/INV-C04, contracts. |
| Affected source | `payExec.ts:325-352`; `txGuard.ts:176-188`; `pay.ts:342-357,363-368,409-448`; `wallet.ts:540-603`; `packages/chain-adapters/src/router.ts:251-258,300-301,355-358`; `packages/tx-review/src/decode.ts:114`, `review.ts:46,76-95` |

**Coordinator verification (all confirmed at current head):** `guard()` contains `assertPreparedBufferFresh` and is re-run after each RPC step and handed to `submitTx` as the pre-send check (`payExec.ts:326-348`); inside `sendViaWallet` the check runs after disclosure approval, after `recheckWallet`, inside the journal update and immediately before `eth_sendTransaction` (`wallet.ts:562-565,576-578,596-600`); spec 13 requires "Re-estimate at confirm; reject quote older than 60 s" and lists "fee spike after inclusion (documented)" (`docs/specs/13-gas-buffer-v2.md:9,14`); the skip returns on `preview.method` (`txGuard.ts:176-188`); the live re-estimate is a lower bound only (`pay.ts:352-356`); policy cap applies at build time (`pay.ts:411-426`). `decodePaymentCalldata`, `reviewPolicy`, `builtBufferQuotes` and `assertBufferWithinPolicy` exist; `refuseWith` and `BUFFER_SELECTOR` do **not** exist and are not used by the repair specification.

#### Requirement and counterexample check
- What the buffer is: payer-funded `msg.value`, forwarded unchanged to the seller's stealth address, no fee (`docs/CONTRACTS_SPEC.md:21-22,32`; `router.ts:81`). The seller's later direct sweep spends it as gas. Refund is fixed at none (`docs/specs/13-gas-buffer-v2.md:10`).
- If insufficient: the payment still succeeds. The seller's sweep is underfunded until gas falls or the seller funds gas another way (a linkage cost). Stuck funds, not loss, not revert.
- Spec text: "Re-estimate at confirm; reject quote older than 60 s; cap at invoice `maxBufferWei`; ... never auto-submit." (`13-gas-buffer-v2.md:9`). Threats: "fee spike after inclusion (documented)" (`:14`).
- The evidence bundle's wording "must hold for the payment about to be broadcast" appears in neither spec. `docs/remote/specs/tx-review.md:7` requires decode-and-compare "Before any wallet prompt or local signature"; `:50` says "Simulation is never a security proof".
- "At confirm" is implemented as "before the wallet is asked" (`pay.ts:338-340`), with the TTL as the staleness bound (`pay.ts:359-368`). The probe's 100x spike at 30 s is inside that bound.
- The TTL is enforced after disclosure. `guard` is passed as `assertCurrent` (`payExec.ts:347`), wrapped by `walletAuthority.assert` (`wallet.ts:525-526`), and `check()` runs after approval (`:563`), after `recheckWallet` (`:565`), under the lock before `beginAttempt` (`:599`), and synchronously before the provider call (`:577-578`). `guard` includes `assertPreparedBufferFresh` and `assertReadyToSend` (`payExec.ts:326-332`).
- Disclosure may wait 120 s (`walletDisclosure.ts:9`) against a 60 s TTL (`pay.ts:221`): a slow review is refused with "Nothing was sent", which is fail-closed and true.

#### Root cause
- P2-A: not a defect. The sweep happens at an arbitrary later time, so a spike 30 s before broadcast is indistinguishable from the accepted "spike after inclusion".
- Once `eth_sendTransaction` starts, the wallet prompt cannot be cancelled by the page (`wallet.ts:540`) and lasts up to the 20-minute router deadline (`pay.ts:378`). A post-disclosure re-check cannot close that larger window.
- Headroom: the quote is 2x `eth_gasPrice` (`opStackFee.ts:46-47`) times 1.2 (`fees.ts:22`); the re-estimate refuses drift above that 20 % (`pay.ts:345-356`).
- P2-B: `guardRouterPayment` dispatches on `preview.method` and returns before any policy check (`txGuard.ts:188`); `txGuard.test.ts:180` shows a non-buffer transaction with a relabelled preview waved through.
- `assertReadyToSend` covers, for a buffer payment: preview equals calldata on all `COMPARED` fields including `value` and `maxBufferWei`, canonical re-encode, `1 <= value <= maxBufferWei`, manifest router, chain, invoice token, gross/fee/net (`pay.ts:436-448`; `router.ts:253,300-301,355-358`).
- Not covered at send: token allowlist, deadline window and fee-share cap (`review.ts:92-94`; the last is unreachable today because `fee = routerFee(gross)`, `router.ts:297`), and any upper bound on `tx.value`. Cap and seller policy are checked only in `buildFinal` (`pay.ts:413`); `assertBufferStillSufficient` is a lower bound (`pay.ts:352-356`).
- The skip is not in `apps/web/DEVIATIONS.md`; `tx-review.md` acceptance says every signing call site passes review.

#### Minimized failing trace
P2-B (needs a prior build/state bug; none found on main, unverified beyond `buildFinal`):
1. A `BuiltPayment` has method `payERC20WithBuffer`, self-consistent preview and calldata, `tx.value = V'` different from the quote (for example above `MAX_BUFFER_WEI`), `maxBufferWei >= V'`.
2. `assertReadyToSend` passes: `value` is compared only preview to calldata.
3. `guardRouterPayment` returns `'skipped-buffer'`.
4. `assertBufferStillSufficient` passes (`needed <= V'`).
5. The wallet is asked to send `V'`; the router forwards it to the stealth address, no refund.

#### Required invariant
- **SI-P2-a** (documented limit): at the synchronous step that calls `eth_sendTransaction`, the buffer quote is younger than `BUFFER_QUOTE_TTL_SECONDS`, and the live re-estimate ran once after that quote and before the wallet was asked. No `eth_gasPrice` or `eth_call` on `rt.rpc` runs between disclosure approval and the provider call (the probe's two equalities). What does run there: the wallet-provider identity re-reads of `recheckWallet` (`eth_accounts`, chain id; `wallet.ts:397,409,415`) and the journal lock wait (up to `LOCK_WAIT_MS` = 20 s, `duplicateAttemptJournal.ts:19`); `check()` re-runs `guard()`, TTL included, after each (`wallet.ts:565,599,577`).
- **SI-P2-b**: no router payment reaches the wallet without a decode of the final bytes checked against manifest router, token allowlist, fee-share cap, deadline window and the reviewed preview. Dispatch is on the function decoded from the final calldata, never on `preview.method`.
- **SI-P2-c**: for a buffer payment, `tx.value === quote.bufferWei === preview.maxBufferWei`, within `MAX_BUFFER_WEI` and the invoice `bufferPolicy`, re-asserted in every `guard()` call. A buffer quote exists if and only if the method is `payERC20WithBuffer`.

#### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| (a) Accept TTL bound, document | Meets spec 13; residual is the accepted spike class | Unchanged | No new RPC | Docs + test | **Chosen (P2-A)** |
| (b) One `eth_gasPrice`/`eth_call` after approval, before the lock | Narrows 60 s to RPC latency; wallet prompt and mempool window (up to 20 min) remain | Latency and a new refusal after approval | Extra provider-visible call timed to the approval click; `eth_call` re-sends from/to/calldata | New await before `check()` | Rejected: cost without meaningful gain |
| (c) Re-check inside the journal lock | Same as (b) | Lock held across network I/O | Same as (b) | Violates JRNL-L1 (`duplicateAttemptJournal.ts:102`) | Rejected |
| (d) Decode the buffer selector in `packages/tx-review` | Strongest independence | None | None | Package change, L-04 re-review | Deferred |
| (e) App-level buffer guard in `txGuard.ts` + value binding in `pay.ts` | Closes SI-P2-b/c | None | None | ~40 lines, no new i18n | **Chosen (P2-B)** |

#### Repair specification
`txGuard.ts`, replacing line 188; return type becomes `'reviewed' | 'reviewed-buffer'`. The only production caller ignores the return (`payExec.ts:335`).
Single dispatch design, on the decoded final bytes (no selector constant, no `refuseWith`). Add `decodePaymentCalldata` to the `@ghostpay/chain-adapters` import (`txGuard.ts:1`) and `type ReasonCode` to the `@ghostpay/tx-review` import (exported, `packages/tx-review/src/index.ts:19`).
```ts
let d: ReturnType<typeof decodePaymentCalldata> | undefined;
try { d = decodePaymentCalldata(tx, preview.chainId); } catch { d = undefined; }
if (d?.method !== 'payERC20WithBuffer') {
  // Includes decode failure. Existing guardTx(...) call, unchanged (expected.method = preview.method).
  // tx-review is the authority here: it refuses unknown selectors and the buffer selector
  // (BUFFER_PAYMENT_UNSUPPORTED, decode.ts:114) and reports a relabelled preview as MISMATCH_METHOD (review.ts:46).
  guardTx(/* as today */); return 'reviewed';
}
const policy = reviewPolicy(manifest, preview.chainId);
const eq = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();        // local helper; do not import tx-review internals
const same = (a: unknown, b: unknown): boolean => typeof a === 'string' && typeof b === 'string' ? eq(a, b) : a === b;
const token = d.token; let listed = false;
for (const t of policy.tokens.get(preview.chainId) ?? []) if (token !== 'native' && eq(t, token)) listed = true;
const reasons: ReasonCode[] = [];
if (!eq(tx.to, manifest.router) || !eq(preview.router, manifest.router)) reasons.push('UNKNOWN_TO');
if (!listed) reasons.push('TOKEN_NOT_ALLOWLISTED');
if (d.deadline <= BigInt(now)) reasons.push('DEADLINE_EXPIRED');
else if (d.deadline > BigInt(now) + BigInt(policy.maxDeadlineSeconds)) reasons.push('DEADLINE_BEYOND_POLICY');
if (d.fee * 10_000n > d.gross * BigInt(policy.feeCaps.maxFeeShareBps)) reasons.push('FEE_SHARE_ABOVE_CAP'); // parity with review.ts:94
const FIELD = { method: 'MISMATCH_METHOD', token: 'MISMATCH_TOKEN', stealth: 'MISMATCH_STEALTH', gross: 'MISMATCH_GROSS', minNet: 'MISMATCH_MIN_NET',
  fee: 'MISMATCH_FEE', deadline: 'MISMATCH_DEADLINE', metadata: 'MISMATCH_METADATA', ephemeralPublicKey: 'MISMATCH_EPHEMERAL_KEY' } as const; // spellings of review.ts:18-29
for (const k of Object.keys(FIELD) as (keyof typeof FIELD)[]) if (!same(d[k], preview[k])) reasons.push(FIELD[k]);
if (reasons.length > 0) refuse(new ReviewRefusedError(reasons)); // existing refuse(), txGuard.ts:53 -> error.txGuard.reviewRefused
return 'reviewed-buffer';
```
- Fail-closed rule: no path returns without either `guardTx` or the buffer checks having run; a decode failure never returns a success value.
- `chainId` is not in the compare loop: `decodePaymentCalldata(tx, preview.chainId)` copies its argument (`router.ts:222`), so the compare is tautological; chain binding stays at `pay.ts:443`.
- No `tx.value` range line: `decodePaymentCalldata` already refuses `value < 1` and `value > maxBufferWei` (`router.ts:253,301`), so such bytes fall to `guardTx` and are refused as `BUFFER_PAYMENT_UNSUPPORTED`.
- `FEE_SHARE_ABOVE_CAP` is unreachable today (`fee = routerFee(gross)`, `router.ts:297`; cap fixed by `reviewPolicy`); kept for parity with the non-buffer path, no killing test.
`pay.ts` `assertReadyToSend`, after line 447 (`pay.ts:42` already imports `txGuard`; the reverse import would be a cycle):
```ts
const quote = builtBufferQuotes.get(built);
if ((p.method === 'payERC20WithBuffer') !== (quote !== undefined)) throw blockedAmounts();
if (quote !== undefined) {
  if (built.tx.value !== quote.bufferWei || p.maxBufferWei !== quote.bufferWei) throw blockedAmounts();
  assertBufferWithinPolicy(built.tx.value, inv);
}
```
- `blockedAmounts` reuses `error.pay.blockedAmountsDifferFromTheReviewedAmounts`. `buildFinal` already sets `maxBufferWei = bufferWei` (`pay.ts:425`), so legitimate builds pass.
- `apps/web/DEVIATIONS.md` item 12: add that buffer payments are reviewed by an app-level guard because tx-review refuses the selector, and record SI-P2-a with the 60 s bound and the unbounded wallet-prompt residual.
- Reason codes above are the existing `ReasonCode` strings (`packages/tx-review/src/review.ts:18-29`, `types.ts:103-149`); no new code is introduced. Update the `guardRouterPayment` docstring (`txGuard.ts:172-178`) to drop `'skipped-buffer'`.

#### Ordering and atomicity guarantees
- No new `await`; both additions are synchronous.
- The `pay.ts` check runs in every `guard()`, including immediately before the provider call. The `txGuard` check runs once before disclosure (`payExec.ts:335`), as today for non-buffer payments. Between it and the copy made at `payExec.ts:347` (frozen at `wallet.ts:549`) there are two awaits (`:336`, `:338`); `built` is re-checked there only by `guard()` (`:337,339`): preview/calldata equality and, after this repair, the quote binding. Allowlist, fee-share and deadline-window are not re-run; in-realm mutation of `built` is out of scope, identical to the non-buffer path on main.
- Journal unchanged: a refusal before `beginAttempt` leaves no record; one inside `invoke` takes the existing `removeUnsentAttempt` path (`wallet.ts:612-620`).
- No interaction with INV-C04 or with #885's `guardPermit`.

#### Regression tests
- `txGuard.test.ts`: flip line 180 (native calldata, preview relabelled `payERC20WithBuffer`) to `toThrow(/MISMATCH_METHOD/)` and, on the same call, `not.toThrow(/TOKEN_NOT_ALLOWLISTED/)` (the call reaches `guardTx`, never the buffer branch).
- `txGuard.test.ts`, new "reviews a buffer payment's final bytes". Fixture: the describe's `setup()` (`txGuard.test.ts:145-151`) is native and `buildFinal` refuses a buffer for native (`pay.ts:411`); build as `pay.test.ts:604-607` does (`makeParsed()` ERC-20 + `createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest }), undefined, { nowSeconds: NOW })` + `buildFinal(ctx, { nowSeconds: NOW, buffer: q })`). Every refusing case is preceded by the unmodified build returning `'reviewed-buffer'`. Passing boundaries: `now = deadline - 1800` and `now = deadline - 1` return `'reviewed-buffer'`. Refusals, each asserted by its code: manifest router changed (`/UNKNOWN_TO/`), `now = deadline` (`/DEADLINE_EXPIRED/`), `now = deadline - 1801` (`/DEADLINE_BEYOND_POLICY/`), preview `stealth`/`gross`/`metadata` altered (`/MISMATCH_STEALTH/`, `/MISMATCH_GROSS/`, `/MISMATCH_METADATA/`), buffer calldata with preview relabelled `payERC20` (`/MISMATCH_METHOD/` and `not.toThrow(/BUFFER_PAYMENT_UNSUPPORTED/)`), `value: 0n` and calldata with the last byte altered (`/BUFFER_PAYMENT_UNSUPPORTED|MISMATCH_METADATA/`; the decoder refuses first and the bytes fall to `guardTx`), unlisted token built with `buildPaymentTx` and a `findTokenFn` override (`router.ts:83`), preview from the same build (`/TOKEN_NOT_ALLOWLISTED/`).
- `pay.test.ts`, new "binds the buffer value to its quote at send". All cases mutate in place the SAME `built` (and quote) objects returned by / passed to `buildFinal` (cast away `readonly`; nothing is frozen, `router.ts:200`). A spread copy is refused earlier at `pay.ts:437` and proves nothing. Each case first asserts the unmodified build passes, and asserts the refusal by `translation.key`, never bare `toThrow()`. Bumping `tx.value` alone is not a negative control (main refuses it at `router.ts:253`). Cases (i)-(iv) are expected to pass `assertReadyToSend` on current main; the implementer confirms red-before-green.
  - (i) value below quote: `built.tx.value = built.preview.value = q - 1n` (needs `q > 1n`), calldata and cap unchanged -> `error.pay.blockedAmountsDifferFromTheReviewedAmounts`.
  - (ii) cap above quote: re-encode `tx.data` with `maxBufferWei = q + 1n` (`encodeFunctionData`, `ghostPayRouterAbi`), `preview.maxBufferWei = q + 1n`, value unchanged -> same key.
  - (iii) iff: build an ERC-20 payment WITHOUT a buffer, then rewrite `tx.data`/`tx.value`/`preview.method`/`preview.value`/`preview.maxBufferWei` in place into a self-consistent `payERC20WithBuffer` -> same key.
  - (iv) policy at send: build with quote `q0`, then raise `q0.bufferWei`, `tx.value`, `preview.value`, `preview.maxBufferWei` and the calldata cap together to `MAX_BUFFER_WEI + 1n` -> `error.pay.theGasBufferExceedsTheSafetyCap`; v2 invoice with `maxWei = M`, all raised to `M + 1n` -> `error.pay.theGasBufferWouldExceedTheSellerSMaximumFor`. (`buildFinal` already refuses these at `pay.ts:413`; asserting there is vacuous.)
- Probe INV-C02: keep the two call-count equalities and relabel `[ACCEPTED LIMIT / SI-P2-a]`. Tighten `toBeGreaterThan` to `gasCallsAtPrompt - gasCallsBeforeDisclosure === 1` (the re-estimate ran once). Add a characterization sibling (TTL is already enforced, so it passes on current main by design; its falsifier is the mutant table, and `payExec.test.ts:1092-1118` already covers the same guard): advance 60 s (the `>=` boundary, `pay.ts:365`) before `ctrl.approve`, then `rejects.toMatchObject({ translation: { key: 'error.pay.theGasBufferQuoteExpiredBeforeSendingNothingWasSent' } })`, `wallet.sendCount() === 0`, and no attempt entry in the journal storage stubbed by `stubJournalWindow` (`test/locks.ts:71`).

#### Mutation controls
| Mutant | Killing test |
|---|---|
| Restore `return 'skipped-buffer'` (or only rename its literal) | Every refusing case of "reviews a buffer payment's final bytes" (all return without throwing on current main: negative control). Acceptance: `rg skipped-buffer apps packages` returns nothing. |
| Dispatch on `preview.method` | Refuse-equivalent mutant; bare `toThrow()` does not kill it. Killed by exact reasons: buffer calldata + preview relabelled `payERC20` -> `/MISMATCH_METHOD/` and not `/BUFFER_PAYMENT_UNSUPPORTED/` (fails on main and on the mutant); line-180 case -> `/MISMATCH_METHOD/` and not `/TOKEN_NOT_ALLOWLISTED/` |
| On decode failure return a success value | `value: 0n` and altered-last-byte cases; existing tampered-calldata case `txGuard.test.ts:176` |
| Drop the deadline upper bound / change `>` to `>=` | `DEADLINE_BEYOND_POLICY` case / `now = deadline - 1800` passing case |
| Change `<=` to `<` in the expiry check | `now = deadline` case |
| Drop a field from the compare map | `MISMATCH_STEALTH` / `MISMATCH_GROSS` / `MISMATCH_METADATA` cases (other fields: no dedicated test) |
| Drop the allowlist check | Unlisted-token case (`TOKEN_NOT_ALLOWLISTED`) |
| Drop `tx.value !== quote.bufferWei` | `pay.test.ts` case (i) |
| Drop `p.maxBufferWei !== quote.bufferWei` | `pay.test.ts` case (ii) |
| Drop the iff check | `pay.test.ts` case (iii) |
| Remove `assertBufferWithinPolicy` from `assertReadyToSend` | `pay.test.ts` case (iv) |
| Remove `assertPreparedBufferFresh` from `guard` | Existing `payExec.test.ts:1092` (`NOW + 60`) and `:1108`; +60 s probe sibling |
| Drop `FEE_SHARE_ABOVE_CAP` | None (unreachable through `guardRouterPayment`; parity only) |

#### Integration tests
- In-VM (jsdom), must stay green unchanged: `payExec.test.ts` "prepared gas buffer quote freshness at send (P2)" (`:1079-1134`; its `NOW + 59` case sends a real buffer build through `sendPayment` with exactly one `eth_sendTransaction`, the proof that the new guard does not refuse a legitimate buffer payment) and "gas buffer re-check before the wallet is asked (spec 13)" (`:64`).
- RPC-count regression: the relabelled INV-C02 probe (`eth_gasPrice`/`eth_call` equalities).
- Anvil only (not runnable in this VM; needs `ANVIL_BIN`, CI sets `REQUIRE_ANVIL=1`, a skip is not a pass): `erc20Flow.testutil.ts:81` `prepareAndSend(setup, buffer)` callers (`erc20Guards`/`erc20Recovery`/`erc20Interrupted` `.anvil.test.ts`) still send exactly once. The helper records no RPC counts.

#### Remaining risks and assumptions
- SI-P2-a residual: a spike inside the 60 s window or during the wallet prompt can underfund the seller's sweep (the documented spike class).
- State changes after simulation (allowance, balance) can cause an on-chain revert that costs the payer gas. The wallet's own estimate is the last check.
- The new guard shares `decodePaymentCalldata` with `assertReadyToSend`: it adds policy, not decoder independence.
- Assumption: SI-P2-a's 60 s is measured on `rt.nowSeconds()` only (`Pay.tsx:947`, derived from `services.nowMs()`; its source was not read). There is no monotonic cross-check as in `walletDisclosure.ts:236-237`, so a backward clock step between quote and send can extend the real quote age. Same accepted class (underfunded sweep, no loss); no repair in this unit.
- Not run: no tests executed by this review.

**Coordinator additions.**
- Dispatch: folded into the repair specification above (single design: branch on `decodePaymentCalldata(tx, …).method`; `preview.method` is only compared, never trusted; decode failure falls to `guardTx`, which refuses).
- Ownership: #885 (C06) owns `txGuard.ts`/`payExec.ts` (source: `FABLE_HANDOFF.md:33`, `evidence/FABLE-P2.md:6`; head `950112c0` not present in this clone, diff unverified). No record assigns `txGuard.test.ts` or `apps/web/DEVIATIONS.md`; they follow `txGuard.ts` subject to coordinator confirmation; the only `pay.ts` claim found is historical (`docs/ai/ACTIVE_WORK.md:2670`, 2026-11-16). Re-check open-PR heads for `pay.ts` before editing.
- P2-A wording for `apps/web/DEVIATIONS.md` and the release notes: "The gas-buffer quote is re-estimated before the wallet is asked and refused if older than 60 seconds. A gas-price rise after that point, including while the wallet prompt is open, can leave the seller's later sweep underfunded; the payment itself is unaffected and no funds are lost."


### FABLE-P3 — Vault copy is marked stored from a pre-scrypt read (`FABLE-INV-04` / `INV-C07`)
| Field | Value |
|---|---|
| Severity | Low — testnet beta; needs the user's own second tab to delete/replace the vault inside the 1-2 s scrypt window. Effect: `verified:true` with no copy in the browser, so "Done" shows and `BackupGate` opens invoicing. No silent wipe: all 5 wipe/replace call sites re-read through `loadedKeysRecoverable`, and `beforeunload` still warns for vault-only keys (`AppShell.tsx:352-355`). |
| Decision | FIX_BEFORE_BETA for the ordering defect (about 10 lines). ACCEPT_DOCUMENTED_LIMIT for a deletion after the confirming read. |
| Owner / boundary | Antigravity, as a standalone PR; not #914 (per handoff it does not touch these files). Changes: `apps/web/src/lib/session.ts` (`importKeystore`, `install`, `Origin`), `apps/web/src/lib/keyVault.ts` (`unlockEncryptedVault`, `authorizeEncryptedVault`), `apps/web/src/views/SellerKeys.tsx` (unlock result message and message kind), `apps/web/locales/{en,es,ja,ar}.json` and `apps/web/src/i18n/securityKeys.ts` (one new key `sellerKeys.vaultUnlockedUnconfirmed`, classified next to `sellerKeys.vaultUnlocked` at `securityKeys.ts:1327`; `securityKeys.test.ts:17-23` fails otherwise). Out of scope: INV-C06 (`session.ts:192`), Web Locks, cross-tab broadcast, `loadedKeysRecoverable`. |
| Affected source | `keyVault.ts:351,361`; second site `keyVault.ts:368-376` (`authorizeEncryptedVault`); `session.ts:303,578-595`; consumers of the summary: `SellerKeys.tsx:39`, `BackupPanel.tsx:41`, `AppShell.tsx:82,219` |

**Coordinator verification (all confirmed at current head):** unconditional `vaultStored: vault !== undefined` in `install` (`session.ts:301-304`); single pre-scrypt `store.get()` and no re-read (`keyVault.ts:351,361`); decrypt then revision check, no storage confirmation (`session.ts:578-595`); value-equality recoverability predicate (`keyVault.ts:392-399`); `BackupGate` passes children when `backup.verified` (`SellerKeys.tsx:39`) and gates invoice creation (`AppShell.tsx:80-82`); `beforeunload` still warns when no external copy exists (`AppShell.tsx:350-356`). The handoff's "status badges only" framing is too narrow: the stale flag also opens `BackupGate`.

#### Requirement and counterexample check
- Audit 24, L1-01 (`docs/audits/24-ai-assisted-security-audit-2026-10-28.md:65`): "The idle lock wipes keys only when a copy survives, otherwise it keeps them under a visible no-backup banner, and creating an invoice or publishing the meta-address waits for a backup."
- L1-02 (same file, `:68`): "The vault record is now bound to the session, and keystore export, a new vault save and deleting the loaded identity's vault all need its passphrase."
- GP-PAGES-02 (`session.ts:76-78`): `verified` means the copy is "proven".
- The counterexample is real: see Root cause.
- The handoff understates the reach. `verified` is not only a badge: `BackupGate` returns its children when `backup.verified` (`SellerKeys.tsx:39`), and it gates CreateInvoice (`AppShell.tsx:82`), the meta-address (`SellerKeys.tsx:604`), Registry and Policy. Those paths never re-read IndexedDB, so the stale value lasts until a destructive action or the idle lock.
- The five wipe/replace call sites re-read first through `loadedKeysRecoverable`: `SellerKeys.tsx:395` (unlock-replace) and `:436` (wipe), `AppShell.tsx:229` (idle lock), `StealthExportRecovery.tsx:158,179` (replace by recovered keys). `merchantTemplate.ts:71,84` also re-reads, to gate invoice-link issuance (non-destructive).

#### Root cause
`install` sets `vaultStored: vault !== undefined` unconditionally (`session.ts:303`), from a ciphertext read before scrypt (`keyVault.ts:351`), the longest await in the flow, and never confirms it. Storage changes do not bump `sessionRevision`.

#### Minimized failing trace
1. Tab 1: `unlockEncryptedVault` reads ciphertext C, then awaits `decryptKeystore` (`session.ts:583`).
2. Tab 2: `store.delete(C)`, or delete then `putIfEmpty(C')` for another key set.
3. Tab 1: revision unchanged (`session.ts:590`), so `install({from:'vault', record:C})` sets `vaultStored:true` and `verified:true`.
4. Tab 1: BackupPanel shows Done; `BackupGate` opens.

#### Required invariant
- **SI-P3-a**: `vaultStored` becomes true only from (i) a committed write by this session (`keyVault.ts:337`), (ii) a passphrase proof followed by a `store.get()` that resolved after that proof's scrypt and equals the tied record by exact string value (`authorizeKeyExport`, `keyVault.ts:275-276`; `authorizeEncryptedVault` after this repair. Today `keyVault.ts:375` sets `stored: true` from a pre-scrypt read, the same defect), or (iii) a `store.get()` that resolved after decryption and equals the installed record by exact string value.
- **SI-P3-b**: no observer sees `verified:true` for vault-origin keys before (iii). The transient must fail closed.
- **SI-P3-c**: if the record is absent, different or unreadable at (iii), the keys are still installed. Result: `backedUp:false`, `verified:false`, `vaultStepUp:true`, `sessionVaultRecord() === C`.
- **SI-P3-d**: abort, expiry and revision checks stay after the last await before `install`.

#### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| A. Handoff: after `importKeystore`, `store.get()`, then `forgetSessionVaultCopy` on mismatch | Stale `true` is published by `emit()` (`session.ts:304`) for the length of the read; must also forget on a read error | Done can flicker; gate opens for milliseconds | None | 4 lines, `keyVault.ts` only | Acceptable minimum; violates SI-P3-b |
| B. Install with `vaultStored:false`, then `armSessionVault(..., {stored:true})` after the re-read | Fail closed | An idle suspension in the window bumps the revision (`session.ts:156`); the guard throws and the keys stay unsaved though the vault exists, with no self-heal | None | Medium | Reject |
| **C. Confirm inside `importKeystore`, after decrypt and before the existing checks and `install`** | One atomic install with the right flag; no transient either way | No flicker; one extra IDB read | None | About 10 lines in 2 files | **Chosen** |
| D. Reject when the vault vanished | Discards what may be the only remaining copy of the keys | Destroys funds access | None | Low | Reject (Q2) |

#### Repair specification
`session.ts`:
```ts
type Origin = ... | { from: 'vault'; record: string; stored: boolean };
// install(), line 303: vaultStored: origin.from === 'vault' && origin.stored
export async function importKeystore(text, passphrase, signal?, from = 'file',
    vaultStillStored?: () => Promise<boolean>) {
  ...
  const secrets = await decryptKeystore(text, passphrase);
  try {
    // First statement in the existing try, so `finally` still zeroizes.
    // Wrap this await in asyncSecretCopies.add/delete for secrets.* (see Ordering).
    const stored = from === 'vault' && vaultStillStored !== undefined
      ? await vaultStillStored().catch(() => false) : false;
    assertOpen(); checkSessionExpiry();          // existing, unchanged
    if (sessionRevision !== revision) throw ...; // existing, unchanged
    ...
    return install(..., from === 'vault'
      ? { from: 'vault', record: text, stored } : { from: 'import' });
```
- Omitted callback means `stored:false`; `keyVault.ts:361` is the only `'vault'` caller in `apps/web/src`, tests included.

`keyVault.ts:361`:
```ts
return importKeystore(ciphertext, passphrase, signal, 'vault',
  async () => (await store.get()) === ciphertext);
```
- `===` on strings is value equality, the predicate `loadedKeysRecoverable` uses (`keyVault.ts:397`); `get` returns the stored string unchanged (`keyVault.ts:104-123`).
- Replaced vault (Q1): C' is not C, so `stored:false`. The keys from C have no copy in this browser, so `verified:false` is correct. The step-up stays bound to C, whose passphrase the user just typed.
- Q2: resolve with `SessionPublic`; never reject after a successful decrypt.
- Second site, same root cause, same PR: `authorizeEncryptedVault` (`keyVault.ts:368-376`, Sweep step-up). With `armed === undefined` it reads the store, awaits `verifyVaultForCurrentSession` (scrypt), then arms with `stored: true` and no re-read (`keyVault.ts:375`). Reachable when the loaded keys have no armed record and no verified external copy while the store holds a vault for the same keys. Replace line 375 with the `authorizeKeyExport` pattern (`keyVault.ts:275-276`):
```ts
if (armed === undefined) {
  // undefined when storage cannot be read: not proof of a copy, so stored stays false.
  const saved = await store.get().then((value) => ({ value }), () => undefined);
  armSessionVault(ciphertext, guard, { stored: saved?.value === ciphertext });
}
```
  The step-up is armed either way and the guard is still returned; `armSessionVault` runs `guard` first, so a session change during the new read rejects.
- `SellerKeys.tsx:417-420`: after `ownCompletion`, if `getSessionBackup()?.verified !== true`, call `refreshVault()` and show a warning in place of `sellerKeys.vaultUnlocked`. Widen the message state (`SellerKeys.tsx:64`) to `'ok' | 'warn' | 'error'` (`Notice` already takes `'warn'`, `Common.tsx:10`) and set `{ kind: 'warn', text: { key: 'sellerKeys.vaultUnlockedUnconfirmed' } }` with `app.announce`, not through `done()`/`fail()`. One neutral message for all three causes (deleted, replaced, read error); draft, subject to the wording review: "Seller keys are back in memory, but this browser could not confirm that the vault they came from is still saved here. Download and verify a keystore before closing this tab." Do not say the vault is gone and do not say "save again": with a replaced record the store holds another key set's vault and `saveEncryptedVault` refuses until it is deleted (`keyVault.ts:323,331`); with a read error the vault may be intact. New key in all four locales and `securityKeys.ts` (see Owner / boundary). Without it the global banner still appears (`AppShell.tsx:463-468`).
- Recovery. Empty store: `saveEncryptedVault` asks for the step-up passphrase the user knows (`keyVault.ts:325-328`). Replaced store: download and verify a keystore; never prompt deletion of C', which may be the only copy of another key set. Read error with the vault intact: a keystore export with the vault passphrase re-confirms the copy through `authorizeKeyExport` (`keyVault.ts:275-276`).

#### Ordering and atomicity guarantees
- Order: read C, decrypt, confirm read, then synchronous checks and `install` with no await between. "Confirm read after decrypt" is pinned by test 8 (wrong passphrase: exactly one `get()`); the checks after the last await by tests 5-5d.
- Residual: a deletion committed after the confirming read. The code already documents this tab-local staleness (`session.ts:65-66`, `AppShell.tsx:345-347`); the destructive paths re-read.
- The confirming read is the first await in `importKeystore` that holds decrypted bytes; today nothing is awaited after `decryptKeystore` (`session.ts:583-590`) and `importKeystore` registers nothing in `asyncSecretCopies`. Register them for that await only, as `exportKeystore` does (`session.ts:562-570`): `const copies = [secrets.spendingKey, secrets.viewingKey, secrets.signingKey]; asyncSecretCopies.add(copies); try { stored = await ... } finally { asyncSecretCopies.delete(copies); }`. `suspendSession` and `clearSession` bump `sessionRevision` before `wipeAsyncCopies()` (`session.ts:155-158`, `:535-537`), so the bytes are zeroed at once and the existing revision check throws before they are parsed; `finally` zeroizes again. No timeout is added: a read that never settles leaves the unlock pending, as the first read does today (`keyVault.ts:351`), but holds no plaintext after a suspend or clear.
- Q3: a Web Lock held across scrypt only delays Tab 2; deletion after release, site-data clearing and eviction bypass it, so the re-read is needed regardless. `IndexedDbKeyVaultStore` is self-contained in `keyVault.ts:48-140`, so #914's `appLock.ts`/`idbStore.ts` do not move the fix (#914 content unverified here).

#### Regression tests
`apps/web/src/lib/keyVault.test.ts`, with a small store defined in that file (wrap `MemoryKeyVaultStore`; do not import `test/system-invariants/harness`, which is not in `origin/main`). It counts `get()` calls (`getCalls`) and takes per-call hooks by call number: `afterGet(n, change)` applies a Tab 2 change right after call n has read its value, `holdGet(n)` gates call n, `failGet(n, err)` rejects call n. Get #1 is the unlock read (`keyVault.ts:351`) and get #2 the confirming read. Tests 1, 2 and 7 use `afterGet(1, ...)`; tests 3 and 5-5d use `failGet(2)` / `holdGet(2)`.
1. "unlock: vault deleted during scrypt installs keys as unsaved with step-up armed". After `await unlockP`: `verified === false`, `backedUp === false`, `vaultStepUp === true`, `sessionVaultRecord() === saved`, `getSessionPublic()` defined.
2. "unlock: vault replaced during scrypt". The store holds C' for other keys; same assertions.
3. "unlock: confirming read rejects". Resolves; `verified === false`.
   Tests 1-3 start with no keys loaded and register `subscribeSessionBackup(() => seen.push(getSessionBackup()?.verified))` before the unlock; `seen` never contains `true` (SI-P3-b).
4. "unlock: record unchanged". Start with no keys loaded (`clearSession()`), subscribe a backup listener, unlock. Every recorded `getSessionBackup()` is `undefined` or has `verified === true`; final `verified === true`, `backedUp === true`, `getCalls === 2`.
5. "unlock: session cleared during confirming read". Hold get #2, `clearSession()`, release. Rejects with `sellerKeysChangedWhileTheKeystoreWasUnlockingTryAgain`; nothing is installed.
   - 5b. "unlock: aborted during confirming read". Hold get #2, `controller.abort()`, release. Rejects with `error.session.theKeystoreImportWasClosed`; `getSessionPublic()` undefined.
   - 5c. "unlock: suspended during confirming read". Capture the object `decryptKeystore` resolved to (`vi.spyOn` on `./keystore`, calling through). Hold get #2, `suspendSession()`; before releasing, all three captured arrays are zero. Release: rejects with `sellerKeysChangedWhileTheKeystoreWasUnlockingTryAgain`.
   - 5d. "unlock: keys replaced during confirming read (sole copy)". Unsaved keys K0 loaded, unlock with `replaceUnsavedKeys: true`; hold get #2, `generateSession()` gives K1, release. Rejects; `getSessionPublic()` is K1.
   - 5-5d assert `getCalls === 2` so they cannot pass without a confirming read.
6. `session.test.ts`: `importKeystore(text, pass, undefined, 'vault')` without a callback gives `verified === false`, `vaultStepUp === true`.
7. "step-up: vault deleted during `authorizeEncryptedVault` scrypt". Keys generated; their `exportKeystore` text is put into the store directly (`putIfEmpty`), so no record is armed. The store drops the record after get #1. Resolves to a guard; `verified === false`, `vaultStepUp === true`. Positive control: record unchanged gives `verified === true`.
8. "unlock: wrong passphrase reads storage once". `unlockEncryptedVault` with a wrong passphrase rejects and `getCalls === 1`; a correct unlock ends with `getCalls === 2`. Pins the confirming read after a successful decrypt.

Probe flip in `interleavings.test.ts`, INV-C07 (`:360`): after `await unlockP` assert `verified === false`, `backedUp === false`, `vaultStepUp === true`. Register `subscribeSessionBackup` before the unlock and assert it never observed `verified === true` (SI-P3-b). Delete the two stale comments ("Actual origin/main behavior ...", "Next explicit recoverability check ... corrects"). The later three assertions stay; `loadedKeysRecoverable` now returns false at its `!backup.backedUp` guard (`keyVault.ts:387`). Retitle: `INV-C07 [FIXED / FABLE-INV-04]: cross-tab vault deletion during unlockEncryptedVault installs keys as unsaved`.

New probe `INV-C07b [ACCEPTED LIMIT]: vault deleted after unlock resolves stays verified until the next recoverability read`: unlock with the record intact (`verified === true`), set `store.ciphertext = undefined`, assert `verified` is still `true`, then `await loadedKeysRecoverable(store)` is `false`, `verified === false`, `vaultStepUp === true`.

Residual comment (A2), on the callback at `keyVault.ts:361`: "Confirms the copy once, after decryption. A deletion committed after this read is a documented limit: wipe and replace paths re-read through loadedKeysRecoverable."

`test/system-invariants/**` is not in `origin/main`. If the WP-3 PR base lacks it, the probe edits land with WP-7 on the mission branch.

#### Mutation controls
- `stored` hard-coded `true` (current main) → 1, 2, 3, 6, probe.
- `.catch(() => false)` → `true` → 3.
- Callback tests `!== undefined` → 2.
- Confirming read moved after all three checks (`assertOpen`, `checkSessionExpiry`, revision) → 5, 5b, 5c, 5d.
- Only `assertOpen()` left before the confirming read → 5b.
- Only the revision check left before the confirming read → 5, 5c, 5d.
- `vaultRecord` dropped when not stored → 1.
- Reject on mismatch → 1.
- Option A (install with `stored:true`, then post-install `store.get()` + `forgetSessionVaultCopy`) → 1, 2, 3, probe, via the listener assertion.
- Option B (install `stored:false`, then `armSessionVault(..., { stored: true })`) → 4.
- Confirming read issued before `decryptKeystore` (in `importKeystore` or in `unlockEncryptedVault`) → 8.
- `asyncSecretCopies.add` removed → 5c.
- `stored: true` restored in `authorizeEncryptedVault` → 7.

Negative controls on current main: 1, 2, 3 and 6 fail (6 after adapting to main's four-parameter signature), and 7 fails. 5-5d and 8's `getCalls === 2` half need the confirming read: on main they fail on `getCalls`, so they are fix-head and mutant controls only. 8's wrong-passphrase half passes on main.

#### Integration tests
`SellerKeys.test.tsx`: no keys loaded, vault saved with `{ N: 1 << 14 }` (pattern at `:44-60`), store set through `setKeyVaultStoreForTests` to a wrapper that can drop its record after the next `get()`. The page reads the store on mount (`SellerKeys.tsx:116-120`), so wait for the unlock form, then arm the drop, type the passphrase and click Unlock. With no keys loaded, `onUnlockVault` issues no `loadedKeysRecoverable` read (`SellerKeys.tsx:393`), so the next `get()` is the unlock read. Assert: `getSessionPublic()` is defined; the `sellerKeys.vaultUnlockedUnconfirmed` text is shown and the `sellerKeys.vaultUnlocked` text is not; the global backup banner (`AppShell.tsx:463-468`) is present; `BackupGate` children (meta-address share block) are not rendered. Positive control: the existing test at `:44-60` additionally asserts the `sellerKeys.vaultUnlocked` text. No e2e: the race is not deterministic in Playwright.

#### Remaining risks and assumptions
- Deletion after the confirming read stays a documented limit.
- A confirming read that fails transiently leaves the keys `verified:false` although the vault is intact (fail closed). It heals only through `authorizeKeyExport` (`keyVault.ts:275-276`) or a second unlock with the replace confirmation; `loadedKeysRecoverable` does not re-read when `backedUp` is false (`keyVault.ts:386-387`), and `readEncryptedVault` arms without `stored` (`keyVault.ts:248`).
- The probe harness gates are single-use (`harness/faults.ts:113-123`), so the INV-C07 probe's confirming `get()` is served ungated.
- The new string is a user-facing claim; it needs the wording review.


### FABLE-P4 — Bound receipt uses seller wall clock, not payment block time (`FABLE-INV-03` / `INV-C01`)
| Field | Value |
|---|---|
| Severity | Medium — no funds at risk. An on-time payment scanned after `expiresAt` can never get a bound receipt; in the lean profile no receipt at all (`ReceiptPanel.tsx:181`). The same check does nothing to stop a payment older than the invoice from being bound to it. |
| Decision | FIX_BEFORE_BETA for the block-time window. POLICY_CLARIFICATION_NEEDED for late-accepted payments; ship the refusal meanwhile. |
| Owner / boundary | C10 receipt owner (#898/#900) or Antigravity as a standalone PR. Changes: `apps/web/src/lib/receipts.ts`, `apps/web/src/components/ReceiptPanel.tsx` (2 call sites), catalog keys, and every test caller or fixture of `receiptBindingForInvoice`: `lib/receipts.test.ts:85,89,112,133`; `components/ReceiptPanel.invoice.test.tsx:37,87-94,196-198`; `test/system-invariants/harness/fixtures.ts` (optional `blockTimestamp`); `test/system-invariants/lifecycle.regressions.test.ts:220,475`; `test/system-invariants/interleavings.test.ts:165,171`; `lib/erc20Reconcile.anvil.test.ts:94,152,222,247,260`; `lib/erc20Recovery.anvil.test.ts:87`. Out of scope: receipt schema v1, `reconciliation-portable.ts` (no ux-vault change: `MATCH_CLOCK_SKEW_MS` and `readState()` are already exported), `Scan.tsx`. |
| Affected source | `receipts.ts:90,95`; `ReceiptPanel.tsx:161,192`; `packages/invoice-schema/src/expiry.ts:32` |

**Coordinator verification (all confirmed at current head):** wall-clock expiry inside the binding (`receipts.ts:90,95`); ADR-0026 window `[createdAt - 5 min, expiresAt)` by canonical block time, late acceptance is "a local association" (`ADR-0026-…:58-59,226-233`); receipt v1 payload has no time or late field (`packages/invoice-schema/src/receipts.ts:64`); router metadata has no invoice reference (`core-crypto/src/metadata.ts:18-25`); `createdAt` is `invoice.quote.timestamp` in seconds and the vault lower bound is `blockTimestamp*1000 >= createdAt*1000 - MATCH_CLOCK_SKEW_MS` (`reconciliation-portable.ts:279,302,323,352`); header re-check exists only inside `lateReview.verify` (`Scan.tsx:398-418`), not for matches handed to `ReceiptPanel` (`Scan.tsx:675-676`).

#### Requirement and counterexample check
- ADR-0026 (`docs/adr/ADR-0026-local-reconciliation-and-receipt-archive.md:58-59`): "The exact window is `[createdAt - 5 min, expiresAt)`, measured by canonical block timestamp. Late scans can still match when their verified payment block is before expiry."
- `:226`: "A transfer is late when the canonical block timestamp is at or after `expiresAt`."
- `:230-233`: a late transfer "can be accepted explicitly ... The decision establishes a local association." Receipts for late transfers are not mentioned.
- `receiptBindingForInvoice` contradicts this: `invoiceExpired` is `nowSeconds >= invoice.expiresAt` (`expiry.ts:32`) with `nowSeconds` from `Date.now()` (`ReceiptPanel.tsx:161,192`).
- Doc drift: `docs/user/reconciliation-and-receipts.md:17` still says "Matching uses observation time, not block time"; code uses block time (`reconciliation-portable.ts:392-395`).

#### Root cause
The binding asks whether the invoice is payable now; the approved question is whether the payment landed inside the invoice window. It also runs at validation and at signing, so an invoice validated just before expiry fails at signing.

#### Minimized failing trace
1. Fixed-token invoice with `expiresAt = E`.
2. Router payment is final at block time `E - 60`.
3. Seller scans at `E + 120`; `proposeInvoiceMatch` returns `exact`.
4. `receiptBindingForInvoice(..., E + 120)` throws `receipt.validation.invoiceExpired`.

Inverse, accepted today: a payment 7 days before `createdAt` with the same seller, chain, asset and net binds to a new invoice while `now < E`.

#### Required invariant
- **SI-P4-a**: a bound receipt requires `createdAt - 300 <= blockTimestamp < expiresAt`. `blockTimestamp` is `match.announcement.blockTimestamp`; `createdAt` is `invoice.quote.timestamp`, the mapping at `reconciliation-portable.ts:323`. The skew is the 5 minutes of `MATCH_CLOCK_SKEW_MS` (`:279`).
- **SI-P4-b**: an absent or malformed `blockTimestamp` refuses. It never falls back to wall clock.
- **SI-P4-c**: `blockTimestamp >= expiresAt` refuses, regardless of `lateAcceptedAt`, until the owner decides.
- **SI-P4-d**: the result is the same at validation and at signing; no wall-clock input.
- **SI-P4-e**: all other checks at `receipts.ts:92-94,96-106` unchanged (line 95 is the one replaced).

#### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| Upper bound only (`blockTimestamp < expiresAt`) | Admits payments older than the invoice once the wall-clock side effect is gone | Good | None | Low | Reject as incomplete |
| **Full ADR-0026 window, fail closed on missing time** | Matches the approved model | On-time payments bind at any later scan | No new RPC call, no new signed field | Low | **Chosen** |
| Re-verify headers in the receipt path (`Scan.tsx:411-417`) | Stronger against a lying primary | Async, new RPC calls | Extra provider metadata | Medium | Defer (Q1) |
| `lateAccepted` opt-in parameter | The receipt cannot express lateness; the vault link is not an input to binding | — | — | Medium | POLICY_CLARIFICATION_NEEDED |

#### Repair specification
`receipts.ts:90`: drop `nowSeconds` from the signature and replace line 95 with a check placed after the `completePayment` check at line 96.
```ts
const ts = match.announcement.blockTimestamp;
if (ts === undefined || !/^(0|[1-9][0-9]{0,15})$/.test(ts))
  throw new LocalizedTypeError({ key: 'receipt.validation.paymentTimeUnavailable' });
const paidAt = BigInt(ts);
if (paidAt >= BigInt(invoice.expiresAt))
  throw new LocalizedTypeError({ key: 'receipt.validation.paidAfterExpiry' });
// import { MATCH_CLOCK_SKEW_MS } from './reconciliationMatch'; same expression as reconciliation-portable.ts:352
if (paidAt * 1000n < BigInt(invoice.quote.timestamp * 1000 - MATCH_CLOCK_SKEW_MS))
  throw new LocalizedTypeError({ key: 'receipt.validation.paidBeforeInvoice' });
```
- Update `ReceiptPanel.tsx:161,192` to the 4-argument call (remove `Math.floor(Date.now() / 1000)`). In `receipts.ts:5` drop the now-unused `checkExpiry` import.
- Three new catalog keys are required: `receipt.validation.paymentTimeUnavailable`, `receipt.validation.paidAfterExpiry`, `receipt.validation.paidBeforeInvoice`, added to the catalog, `i18n/securityKeys.ts` and the `i18n-use` line at `receipts.ts:119`. Reuse of `invoiceExpired` or `completePayment` is not allowed: tests 2-4 and the no-regex mutant are distinguished by key. `receipt.validation.invoiceExpired` then has no caller in `receipts.ts` (only other reference: `i18n/securityKeys.ts`); remove it from the `i18n-use` line and follow the catalog tooling for the unused key. Catalog text not opened.
- **Q1, trust in `blockTimestamp`.** The scan fills it from the primary provider's `getBlock`, after checking that block's hash equals the log's `blockHash` (`logs.ts:455-463`). It is cross-checked against a secondary header only when a secondary is configured (`scanVerify.ts:155-161`). The header re-read at `Scan.tsx:404-417` is inside `lateReview.verify` only; it does not run for matches given to `ReceiptPanel` (`Scan.tsx:675-676`). The handoff overstates this.
- A lying single provider could back-date a late payment into a bound receipt, or forward-date one to deny it. That provider already decides whether the payment is `verified`, so no new trust class. The receipt carries no payment time, so it asserts nothing false about time. Acceptable for beta as a stated assumption.
- **Q2.** Receipt v1 has exactly `amountMinorUnits, asset, chainId, invoiceDigest, issuedAt, signerPublicKey, stealthAddress, txHash, version` (`packages/invoice-schema/src/receipts.ts:64`). It has no late marker, and ADR-0026 scopes late acceptance to "a local association". POLICY_CLARIFICATION_NEEDED.
  - Default: SI-P4-c. Non-lean sellers keep the unbound typed-digest receipt (`ReceiptPanel.tsx:300`).
  - Scope note (existing behaviour, unchanged): receipt v1 has no 'bound' marker. Outside the lean profile the typed-digest path signs `binding?.invoiceDigest ?? digest` (`ReceiptPanel.tsx:194`), and a payer's `bindReceiptToInvoice` (`packages/invoice-schema/src/receipts.ts:144-165`) accepts such a receipt when digest and terms match; it has no time check. SI-P4-a..c therefore constrain the validated-invoice path only and are end to end only in the lean profile (`ReceiptPanel.tsx:181`).
  - Owner question: "May a seller issue an invoice-bound signed receipt for a payment at or after invoice expiry once it is late-accepted in the reconciliation vault? If yes, must the receipt carry a signed late marker (schema v2), or is an unmarked v1 receipt acceptable?"
- **Q3.** The wall-clock check does refuse every late payment (`now >= blockTimestamp >= expiresAt` on a sane clock). SI-P4-c preserves that. It protects nothing else.

#### One-payment-many-receipts check
Possible today, and after this fix for invoices with overlapping windows.
- The binding compares the payment only to invoice terms and the seller's meta-address (`receipts.ts:92-106`); it takes no vault input (`:90`), so the reconciliation link is not consulted.
- Router metadata is `viewTag, kind, token, netAmount` (`packages/core-crypto/src/metadata.ts:18-25`). ADR-0026 `:224`: "The invoice reference is absent from the chain."
- `ReceiptPanel` blocks a second signature only by component state (`:311`), which loading another invoice clears (`:146`).
- The only dedupe is in the opt-in archive, keyed by signer, tx, stealth address and asset (`reconciliation-portable.ts:431-435`).
- SI-P4-a narrows it (an invoice created over 5 minutes after the payment cannot bind). Full prevention needs a durable issuance record or the vault link as input: a separate finding for the C10 owner.

Reorg: not surfaced. `ReceiptPanel.tsx` has no reorg or invalidation handling, and the vault's invalidation code never references `receipts`; `docs/user/reconciliation-and-receipts.md:73` says receipts are kept. Mitigation: `verified` requires finality depth (`scanClient.ts:44`).

#### Ordering and atomicity guarantees
`receiptBindingForInvoice` stays pure and synchronous over `(parsed, match, keys)`. `matchIdentity` (`ReceiptPanel.tsx:69-81`) does not include `announcement.blockTimestamp`, so `boundInvoice.identity` (`:184`) does not detect a changed block time; the guarantee comes from the sign-time re-bind against the current `match` (`:192`), which must stay. `createReceipt` becomes async because of P4-B and follows the P4-B implementation rules below.

#### Regression tests
0. Fixture and legacy-test migration (same PR; never make a missing time pass to keep an old test green).
   - `receipts.test.ts:85`: add `blockTimestamp: String(parsed.invoice.quote.timestamp + 60)` to the fixture announcement; `:89` drop the `now` parameter of `bind`; `:133` drop the fifth argument; replace `:112` (`bind(undefined, undefined, parsed.invoice.expiresAt)` expecting `/expired/`) with test 2.
   - `ReceiptPanel.invoice.test.tsx:37`: same `blockTimestamp` on the fixture match; replace `:87-94` ('rechecks expiry immediately before signing') with test 5; replace `:196-198` with: `Date.now` at `expiresAt`, validate, 'Validated invoice matches this scan' is shown.
   - `harness/fixtures.ts`: add opt `blockTimestamp?: string`; default stays absent. `lifecycle.regressions.test.ts:220,475` pass `String(parsed.invoice.quote.timestamp + 60)` and drop the fifth argument; `:220` asserts key `receipt.validation.sellerAmountMismatch` instead of a bare `toThrow()`.
   - Anvil callers: see Integration tests.

All refusal assertions compare the key, never a bare `toThrow()` or a message regex: `const keyOf = (fn: () => unknown) => { try { fn(); } catch (e) { return (e as { translation?: { key?: string } }).translation?.key; } return 'NO_THROW'; };` (idiom of `erc20Reconcile.anvil.test.ts:153`; `LocalizedTypeError.translation` is public, `lib/errors.ts:27`).

`apps/web/src/lib/receipts.test.ts`, with `m(ts)` = the fixture match with `announcement.blockTimestamp` replaced (`undefined` removes it), `createdAt = parsed.invoice.quote.timestamp`, `E = parsed.invoice.expiresAt`; keys below are `receipt.validation.<name>`:
1. "binds on-time payment with no clock input": `m(String(E - 60))` returns a binding through the 4-argument call (fixture: `createdAt = NOW`, `E = NOW + 86_400`, `test/invoiceFixtures.ts:5,17`). The function never read the clock itself, so `vi.setSystemTime` would prove nothing here; the wall-clock regression is test 5.
2. "refuses block time at expiry": `m(String(E))` throws `paidAfterExpiry`. `m(String(E - 1))` binds.
3. "refuses missing or malformed block time": `undefined`, `''`, `'0x10'`, `'-1'`, `'1e9'`, the 17-digit `'1' + '0'.repeat(16)`, and four malformed strings that `BigInt` would parse to the in-window time `T = E - 60`: `'0x' + T.toString(16)`, `' ' + T`, `'0' + T`, `T + '\n'`. Each has key `paymentTimeUnavailable`; a `SyntaxError` or any other key is a failure.
4. "refuses payment older than the invoice": `m(String(createdAt - 301))` throws `paidBeforeInvoice`. `m(String(createdAt - 300))` binds.
5. `apps/web/src/components/ReceiptPanel.invoice.test.tsx` (replaces 'rechecks expiry immediately before signing', `:87-94`): `validate()`, tick sign consent, `vi.mocked(Date.now).mockReturnValue((parsed.invoice.expiresAt + 86_400) * 1000)`, click 'Sign receipt'; no alert, 'Signed receipt JSON' is present and its parsed `invoiceDigest` equals `0x${bytesToHex(invoiceDigest(parsed.invoice))}`. Also: with `Date.now` already past `E` before `validate()`, validation succeeds.
6. SI-P4-e (`receipts.test.ts`): the existing tests 'refuses %s scan evidence' and 'refuses wrong chain, asset, amount, relabeled or unrelated recipient and a different seller' keep their assertions, with only the fixture gaining an in-window `blockTimestamp`. Add one ordering case: `{ ...m(String(E)), receipt: 'pending' }` has key `completePayment`.
7. Sign-time re-bind (`ReceiptPanel.invoice.test.tsx`): validate with an in-window time, rerender with the same match and `blockTimestamp = String(E)`, sign; nothing is signed and the alert is the `paidAfterExpiry` text (or `receipt.error.scanChanged` if the implementer adds `blockTimestamp` to `matchIdentity`).

SI-to-test map (A4): a → 1, 2, 4 and the agreement test; b → 3 and the probe; c → 2 (the binding has no vault parameter, so `lateAcceptedAt` cannot be an input); d → 5, 7; e → 6; f → the P4-B tests (detector only).

Probe flip, INV-C01. The harness fixture match carries no `blockTimestamp` by default (`harness/fixtures.ts:78-89`) and must stay that way: the probe's missing-time case depends on it, and callers that expect a binding (`lifecycle.regressions.test.ts:220,475`) pass the new `blockTimestamp` opt (step 0). So build `const onTime = { ...fixture.match, announcement: { ...fixture.match.announcement, blockTimestamp: String(inv.expiresAt - 60) } }`.
- Rename the probe (`interleavings.test.ts:132`) to `'INV-C01 [FIXED / FABLE-P4]: receiptBindingForInvoice binds an on-time payment at any scan time and refuses late or untimed payments'`; update the catalog entry at `model/invariants.ts:45-49` and the INV-C01 entries in `FINDINGS.md` to the fixed wording in the same PR.
- Replace the `.toThrow(/expired/i)` block with `expect(receiptBindingForInvoice(fixture.parsed, onTime, pub.signerPublicKey, s.keys).amountMinorUnits).toBe(fixture.expectedNet.toString())`.
- Replace the final success call with a late match (`blockTimestamp: String(inv.expiresAt)`) asserted by key: `expect(keyOf(...)).toBe('receipt.validation.paidAfterExpiry')`.
- Add `expect(keyOf(() => withSessionSecrets((s) => receiptBindingForInvoice(fixture.parsed, fixture.match, pub.signerPublicKey, s.keys)))).toBe('receipt.validation.paymentTimeUnavailable')` for the unmodified default `fixture.match` (missing time), after asserting `fixture.match.announcement.blockTimestamp` is `undefined`.

#### Mutation controls
- Restore wall-clock check → 1, 5, probe.
- `>=` → `>` at expiry → 2.
- Missing time passes → 3, probe.
- Lower bound removed, or skew replaced by a literal 0/3600 instead of `MATCH_CLOCK_SKEW_MS` → 4 and the agreement test.
- No regex before `BigInt` → 3.

Negative controls on pre-fix `origin/main`. A 4-argument call there throws `SchemaError('now')` for every input (`expiry.ts:30`), which proves nothing, so run the tests through a local shim that supplies the legacy fifth argument and record the key seen for each:
- Shim `now = createdAt + 1` (old check inert): 2 fails (`m(E)` binds, `NO_THROW`), 3 fails (every value binds), 4 fails (`createdAt - 301` binds), flipped probe fails (late and missing-time bind).
- Shim `now = E + 86_400`: 1 fails with key `receipt.validation.invoiceExpired`.
- Unmodified panel: 5 fails with the 'expired' alert at signing.

#### Integration tests
In `interleavings.test.ts`: for one observation, `exact` from `proposeInvoiceMatch` implies the binding succeeds; `late-observation` or `missing-block-time` implies it throws. `erc20Reconcile.anvil.test.ts:94,152,222,247,260` and `erc20Recovery.anvil.test.ts:87` call this function with `realNow()` as fifth argument; update them to the new arity. They are the only tests that feed a scan-produced `blockTimestamp` into the binding. Because the time check sits before `receipts.ts:97-103`, every one except `:247` (`completePayment`) now needs the Anvil block time inside `[quote.timestamp - 300, expiresAt)`: `:94` and `:87` to bind, `:152`, `:222`, `:260` to reach their expected keys. Add at `:94` `expect(match.announcement.blockTimestamp).toMatch(/^[1-9][0-9]*$/)`. Not verified here: the suite is `describe.skipIf(!erc20AnvilAvailable)` and no Anvil is available, so locally these are typecheck-only; they must run green with `REQUIRE_ANVIL=1` before merge (a skip is not a pass). Never make a missing time pass to keep a fixture green.

#### Remaining risks and assumptions
- With a single provider, block time is only as trustworthy as the payment evidence.
- Late-accepted payments get no bound receipt until the owner answers.
- New refusal (liveness): `createdAt` is the seller device clock at invoice creation (`invoiceCreate.ts:157`). If that clock ran more than 5 minutes fast, an on-time payment has `blockTimestamp < createdAt - 300` and fails `paidBeforeInvoice` permanently; today it binds. The vault already returns `none` for the same case (`reconciliation-portable.ts:352`). Lean sellers then have no receipt path (`ReceiptPanel.tsx:181`). The `paidBeforeInvoice` text must say that the payment's block time is earlier than the invoice creation time and suggest checking the device clock; no override is added (it would be a new policy).
- `invoice.quote.timestamp` is a required safe integer in `[0, MAX_INVOICE_TIME]` (`packages/invoice-schema/src/schema.ts:295-300`). The invoice schema does not enforce `expiresAt > quote.timestamp` (only `validateRegisteredInvoice` does, `reconciliation-portable.ts:302`); an empty window simply refuses.
- Rewrite the stale observation-time wording in `docs/user/reconciliation-and-receipts.md:13-14,17-22` to the ADR-0026 block-time window in the same PR, and state that an invoice-bound receipt needs the payment block inside `[created - 5 min, expiry)`.

**Coordinator additions.**
- Single source of truth for the window: import `MATCH_CLOCK_SKEW_MS` from `apps/web/src/lib/reconciliationMatch.ts:4` (the const at `reconciliation-portable.ts:279` is module-private and reaches the app only through that re-export) and compute the lower bound with the expression of `reconciliation-portable.ts:352`, as in the snippet above; never a literal 300. No ux-vault change. Do NOT reuse `matchesInvoiceEvidence` (`candidate`, `:346-354`): it passes a missing `blockTimestamp` and has no expiry bound. Add an agreement test: for `blockTimestamp` ∈ {`createdAt-301`, `createdAt-300`, `expiresAt-1`, `expiresAt`, absent}, with exactly one registered invoice (`registrationFromInvoice(inv, NOW * 1000)`), one unlinked verified live-scan record built as in the INV-C01 probe (`interleavings.test.ts:140-158`) and `context = [record]`, `proposeInvoiceMatch(...).kind === 'exact'` iff the binding for the same `blockTimestamp` does not throw. Required test, in `interleavings.test.ts`, named 'binding window agrees with proposeInvoiceMatch'. Expected pairs: `createdAt-301` => `none` / key `paidBeforeInvoice`; `createdAt-300` and `expiresAt-1` => `exact` / binds; `expiresAt` => `ambiguous` `late-observation` / `paidAfterExpiry`; absent => `ambiguous` `missing-block-time` / `paymentTimeUnavailable`. The equivalence is not claimed for contexts with several invoices, several payments, claimed invoices or ineligible records (`reconciliation-portable.ts:367,381-392`).
- **P4-B, one payment bound to several invoices (new, routed to C10 owner #898/#900; Medium; `FIX_BEFORE_BETA` for the available-evidence check, `POLICY_CLARIFICATION_NEEDED` for a new durable index).** The archive already defines one authoritative receipt per transfer (`reconciliation-portable.ts:429-435`: receipts that differ only in invoice for one transfer "would be conflicting authoritative receipts"), but signing never consults it (ADR-0026 `:72-73,219-220` keeps receipts out of matching and payment-evidence decisions; check (ii) below reads the archive only to refuse a conflicting second signature, never as payment evidence and never in matching; record that as an ADR-0026 amendment in `docs/adr/ADR-LOG.md` in the same PR, and if the amendment is rejected ship check (i) only), and `ReceiptPanel` only blocks a second signature through component state that loading another invoice clears (`ReceiptPanel.tsx:144-147,309-312`). Target invariant SI-P4-f (NOT established by the beta repair): at most one receipt invoice digest per `(signerPublicKey, txHash, stealthAddress, asset)`, the `receiptPayment` key (`reconciliation-portable.ts:434-435`). The beta repair is a best-effort detector over already persisted local state. Signing itself writes nothing durable (`ReceiptPanel.tsx:205-207`; archiving is a separate opt-in action, `:215-246`, ADR-0026 `:72`), so these traces stay open and are accepted residual risk until OD-2 is answered: (1) sign for A, do not archive, load B (`:146` clears the receipt), sign for B; (2) reload or crash between signing and archiving; (3) two tabs sign A and B concurrently (check-then-sign has no shared write to compare-and-swap on); (4) the archive write fails (`saturated`, capacity, CAS exhaustion). Closing them needs a durable record written before the signature is released (OD-2). Repair: before `createReceipt` signs, refuse when (i) the unlocked reconciliation vault links this observation to a different invoice digest, or (ii) the receipt archive (when enabled) holds a receipt with the same `receiptPayment` key and a different invoice digest. Because a clean check never proves absence, the panel states on every signature that a second receipt for the same payment cannot be ruled out unless the first was archived or the payment is linked; when the vault cannot be opened, unlocked or read it says the check could not run (never a silent 'no conflict'), and signing proceeds per the OD-2 default; whether to add a new durable issuance index for that case is an owner decision (it persists payment-to-invoice metadata locally, a retention question). Implementation rules: (1) No ux-vault change: one `readState()` snapshot (`reconciliation-portable.ts:906-912`) gives `records` and `receipts`; open with `createCurrentReconciliationVault(match.chainId, checkpointKeyId(...))` and `vault.lock()` in `finally`, as at `ReceiptPanel.tsx:229-233`. No network I/O. (2) The check runs in `createReceipt` for every signature, bound or typed-digest, against the digest that will be signed (`binding?.invoiceDigest ?? digest`); `receiptBindingForInvoice` stays vault-free. (3) After the await and before `withSessionSecrets`: re-check `boundInvoice.identity === currentIdentity.current`, `boundInvoice.guard()` and signer equality; one in-flight flag blocks a second click; do not start while `archiveWriteInFlight` is set. (4) Conflict (i): a record with the same `sellerKeyId`, `chainId`, `transactionHash`, `stealthAddress` whose `invoiceDigest` is defined, differs from the digest to sign, and whose state reserves its invoice (`:378-380`); `invalidated-after-reorg` records are ignored. (5) Conflict (ii): an archived receipt with equal `signerPublicKey`, `txHash`, `stealthAddress`, `asset` (`:434-435`) and a different `invoiceDigest`. (6) Outcomes: conflict => refuse with a new key (e.g. `receipt.error.paymentBoundElsewhere`) naming the other digest; clean snapshot => sign, standing notice shown; any open, unlock, decrypt or read error => 'check could not run' notice, never a silent pass (OD-2 default). Tests, `components/ReceiptPanel.invoice.test.tsx`: (a) 'refuses a second invoice for a linked payment': vault link to A, validate and sign B => conflict key, no 'Signed receipt JSON'; (b) 'refuses when the archive holds another invoice's receipt'; (c) positive control: same stores, invoice A signs; (d) positive control: empty vault and archive, B signs and the standing notice is rendered; (e) tombstoned (`invalidated-after-reorg`) link to A => B signs; (f) vault open rejects => 'check could not run' notice rendered, signing follows the OD-2 default; (g) typed-digest path with a digest differing from the archived receipt's => refused. Mutants: drop check (i) kills (a); drop check (ii) kills (b); refuse-always kills (c) and (d); count tombstones kills (e); treat read error as clean kills (f); skip the typed-digest path kills (g).
- Reorg after issuance: no surface today (agent finding, consistent with MR-10). Not a beta blocker because `verified` already requires finality depth; record as a remaining risk for C10.


### FABLE-P5 — Early `pending` hides a mined linked replacement on an inconsistent RPC (`FABLE-INV-05` / `INV-C03`)

| Field | Value |
|---|---|
| Severity | **Low** — stale but safe-direction status. The row reads "Pending" while a linked replacement already has a canonical receipt. It self-heals when the RPC catches up, and admission stays blocked either way. |
| Decision | `FIX_BEFORE_BETA` for the mined-replacement case (~6-line change at `attemptStatus.ts:166`). The both-pending `pending` answer is intentional and stays. The implementer may not downgrade: `ACCEPT_DOCUMENTED_LIMIT` applies only on an explicit owner decision recorded in the PR, and then A2 applies with this wording added to `docs/engineering/SECURITY_FINDINGS.md` next to REV-L4: "On an RPC that still serves the original as pending with `latest <= nonce`, a linked replacement that already has a canonical receipt is reported as Pending until the RPC catches up; admission stays blocked." and the `INV-C03` probe relabelled `[ACCEPTED LIMIT]`. Nothing unsafe ships either way. |
| Owner / boundary | PR #908 (C07) owner, or a small follow-up since #908 does not touch the file: `apps/web/src/lib/attemptStatus.ts`, `attemptStatus.test.ts`. Optional: `WalletAttempts.tsx`, `WalletAttempts.status.test.tsx`, `apps/web/locales/{en,es,ja,ar}.json`. Out of scope: `duplicateAttemptJournal.ts`, admission rules, `linkReplacement`. |
| Affected source | `attemptStatus.ts:126-145,147-175`; `WalletAttempts.tsx:16-36,100`; `duplicateAttemptJournal.ts:398,486-502` |

**Coordinator verification (all confirmed at current head):** early return before the replacement probe (`attemptStatus.ts:160-169`); `resolveReplacements` iterates linked hashes only, returns `mismatch` on a non-replacing hash, a mined `replaced` only with a canonical outcome, `unusable()` on an inclusion without receipt, otherwise a pending `replaced` (`attemptStatus.ts:126-145`); errors map to `rpc-error` (`attemptStatus.ts:181-186`); admission refuses any record with the same key whatever its resolution (`duplicateAttemptJournal.ts:395-398`), so the masked state cannot admit a duplicate payment. The handoff's first probe assertion (both pending ⇒ `pending`) is intended behaviour, not a defect.

#### Requirement and counterexample check
- SYS-08: `resolveAttempt` "verifies canonical block hash, tx/receipt field digest, nonce consumption, and same-sender/nonce/chain replacements" (`docs/handoffs/GP-SYSTEM-INVARIANTS/REQUIREMENTS.md:33`).
- REV-L4: a confirmed cancel must not read as the original confirming (`docs/engineering/SECURITY_FINDINGS.md:25`).
- Q1, both pending at one nonce: `pending` for the original is truthful. Either transaction can still be mined, and `replaced` before inclusion would overstate. The matching UI string says only "The RPC sees the transaction without a verified receipt" (`apps/web/locales/en.json:1192`). The probe's first assertion describes correct behaviour.
- Q2, lagging or load-balanced RPC: the node serves the original as pending and `latest` nonce `<= nonce`, while the replacement has a canonical receipt. Line 166 returns `pending` and never reaches `resolveReplacements` (line 169). This is the real defect: a canonical receipt for the same sender, nonce and chain proves the original cannot be mined in that chain, yet the row says pending.
- `'latest'` is the right tag (`attemptStatus.ts:87-89`): it counts mined transactions, so `latest > nonce` means consumed. `'pending'` would include the mempool and prove nothing. Keep it.
- Original not found with a replacement receipt: already handled (control reaches line 169).

#### Root cause
Line 166 treats "original visible and nonce not consumed per `latest`" as terminal, assuming one RPC answers consistently. The replacement probe is reachable only when the original has vanished or the nonce count has moved.

#### Minimized failing trace
1. Record: `hash = H`, `nonce = 7`, `replacements = [R]` (`addReplacement`, `duplicateAttemptJournal.ts:498`).
2. RPC: `getTransactionByHash(H)` returns pending; `getTransactionReceipt(H)` returns null; `getTransactionCount(account, 'latest')` returns 7.
3. Same RPC: `getTransactionByHash(R)` is included in block B, with a canonical receipt for R in B and head `>= B`.
4. `resolveAttempt` returns `{ state: 'pending', reorged: false, nonce: 7 }`.
5. Expected: `{ state: 'replaced', hash: R, kind, outcome: { state: 'confirmed' | 'reverted', ... } }`.

#### Required invariant
- **SI-P5-a**: when the original has no canonical receipt of its own (that case returns first at `attemptStatus.ts:163`, out of scope), linked replacements are evaluated in stored order and the first decisive answer wins, whatever the original's mempool visibility or the `latest` count: a hash failing `replaces` => `mismatch`; an unusable answer => `rpc-error`; a canonical receipt verified by `replaces` and `canonicalOutcome` => `replaced` with that mined outcome. Hashes that are pending, unknown to the RPC, or whose receipt sits in a non-canonical block are skipped. Precedence between SI-P5-a and SI-P5-c is therefore list order, unchanged from main (`:128-143`).
- **SI-P5-b**: while the original is visible, unmined, `eth_getTransactionCount(account, 'latest') <= nonce`, and no linked replacement is decisive under SI-P5-a (none has a canonical receipt, fails `replaces` or gives an unusable answer), the state is `pending`; in that branch it is never `replaced` with a pending outcome. When `latest > nonce` main's behaviour is unchanged: the `resolveReplacements` answer (including `replaced` + pending), else `nonce-consumed` (pinned by `attemptStatus.test.ts:166-169`).
- **SI-P5-c**: a linked replacement that fails `replaces`, or whose answers are unusable, yields `mismatch` (field `replacement`) or `rpc-error` whether or not the original is visible. Same result as after the original drops.
- **SI-P5-d**: no extra RPC call when the record has no replacements.

#### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| Keep as is | Safe direction | Stale "Pending" on a lagging RPC | None | 0 | Acceptable fallback only |
| Always return `resolveReplacements` first | Reports `replaced`/pending while the original can still be mined: false certainty | Confusing | Same calls | Small | Rejected (breaks SI-P5-b) |
| Consult replacements before returning `pending`; promote only a mined outcome | Receipt-backed only | Correct sooner | Extra `eth_getTransactionByHash` + `eth_getTransactionReceipt` per linked hash, plus `eth_getBlockByNumber` + `eth_blockNumber` per hash with a receipt (max 8 hashes), to the same RPC that already saw those hashes in `linkReplacement` (`attemptStatus.ts:212`), only on a user "check" click | ~6 lines, no type change | **Chosen** |
| Above plus optional `competing` field and one UI sentence | Same | Acknowledges the link | Same | Additive field, 4 locales | Optional |

#### Repair specification
Replace `attemptStatus.ts:166`:
```ts
if (await accountNonce(rpc, attempt.account) <= BigInt(nonce)) {
  // An inconsistent node can still show the original while a linked replacement already has a canonical receipt.
  const linked = await resolveReplacements(rpc, attempt, nonce);   // zero RPC calls when there are no replacements
  if (linked === undefined) return { state: 'pending', reorged, nonce };
  if (linked.state !== 'replaced' || linked.outcome.state !== 'pending') return linked; // mined replacement, or mismatch
  return { state: 'pending', reorged, nonce };                      // SI-P5-b
}
```
- `unusable()` thrown inside `resolveReplacements` still becomes `rpc-error` in `resolveAttempt` (`:184-186`).
- State transitions for original visible and unmined, `latest <= nonce`:

| Linked replacement answer | Before | After |
|---|---|---|
| None linked | `pending` | `pending` |
| Pending | `pending` | `pending` |
| Canonical receipt | `pending` | `replaced` + mined outcome |
| Fails `replaces` | `pending` | `mismatch` (`replacement`) |
| Included without receipt, or canonical receipt without transaction | `pending` | `rpc-error` |
| Not found | `pending` | `pending` |
| Transaction present, receipt in a block that is no longer canonical | `pending` | `pending` (`:141` skips it) |
| Any replacement read throws (transport error, timeout, malformed answer) | `pending` | `rpc-error` (accepted, fail-closed, same answer as after the original drops; do not catch and downgrade to `pending`) |

Rows are evaluated per linked hash in stored order; the first decisive row wins (SI-P5-a).

- UI: no change required. Every state is already rendered (`WalletAttempts.tsx:16-36`), including the hash line at `:100`.
- Optional indicator: add `readonly competing?: { readonly hash: Hex; readonly kind: 'same-call' | 'different-call' | 'unknown-call' }` to the `pending` variant, set only in the last branch from `linked.hash` and `linked.kind` (the first pending linked hash in stored order, `:142`). Append one sentence in `statusText` under a new key in all four locales. If it ships, the both-pending regression test and the first `INV-C03` assertion become `toEqual({ state: 'pending', reorged: false, nonce: 7, competing: { hash, kind } })`; otherwise they stay as written.
- Wording rules for that sentence: say that a linked replacement is also visible and unmined, and that only one of the two can be included. Do not say "replaced", "cancelled", "will", or that nothing was paid. Keep "check your wallet before retrying". Ship the field and the UI together or not at all.

#### Ordering and atomicity guarantees
- Read-only apart from the existing best-effort nonce save. No journal lock is involved.
- Interleaving: if the original is mined between its fetch and the replacement fetches, the replacement cannot gain a canonical receipt at the same nonce (barring a reorg), so the result is a stale `pending` that corrects on the next check. No false `replaced`.
- `canonicalOutcome` still requires block-hash equality at height and `tx.inclusion` equal to the receipt (`:78-85`).

#### Regression tests
Target `apps/web/src/lib/attemptStatus.test.ts`:
- "reports a mined linked replacement although the original is still served as pending" (negative control: `pending` pre-fix): `const c = chain(); c.txs.set(H, tx(H)); c.txs.set(R1, tx(R1, { to: ACCOUNT, input: '0x', value: '0x0' })); mined(c, R1, 95n);` keep `c.latestNonce = 7n` (`mined()` does not advance it); record `attempt({ nonce: 7, replacements: [R1] })`; `toEqual({ state: 'replaced', hash: R1, kind: 'different-call', outcome: { state: 'confirmed', blockNumber: 95n, blockHash: blockHash(95n), confirmations: 6n } })`. Repeat with `mined(c, R1, 95n, { status: '0x0' })` and expect `reverted`, and with `tx(R1)` and expect `kind: 'same-call'`.
- "keeps pending while the original and a linked replacement are both unmined" (pin): `c.txs.set(H, tx(H)); c.txs.set(R1, tx(R1))`, `latestNonce = 7n`, `replacements: [R1]`; `toEqual({ state: 'pending', reorged: false, nonce: 7 })`.
- "makes no extra RPC call when none are linked" (SI-P5-d; pin, passes on main): `c.txs.set(H, tx(H))`, record `attempt()`; expect `toEqual({ state: 'pending', reorged: false, nonce: 7 })` and `c.rpc.calls.map((x) => x.method)` `toEqual(['eth_getTransactionByHash', 'eth_getTransactionReceipt', 'eth_getTransactionCount'])`.
- "alarms on a mismatching linked replacement while the original is visible": `c.txs.set(H, tx(H)); c.txs.set(R1, tx(R1, { from: OTHER }))`, `latestNonce = 7n`; `{ state: 'mismatch', field: 'replacement' }`.
- "probes each linked replacement once per check" (pin): `c.txs.set(H, tx(H)); c.txs.set(R1, tx(R1)); c.latestNonce = 8n;` record `attempt({ nonce: 7, replacements: [R1] })`; expect `{ state: 'replaced', hash: R1, kind: 'same-call', outcome: { state: 'pending' } }` and `c.rpc.calls.filter((x) => x.method === 'eth_getTransactionByHash' && x.params[0] === R1).length === 1`.
- "treats a replacement reported mined without a receipt as rpc-error while the original is visible": `c.txs.set(H, tx(H)); c.txs.set(R1, tx(R1, { blockNumber: '0x5a', blockHash: blockHash(90n) }))`, `latestNonce = 7n`; `{ state: 'rpc-error' }`.
- "treats a canonical replacement receipt without its transaction as rpc-error while the original is visible and the nonce is not consumed": `c.txs.set(H, tx(H)); mined(c, R1, 90n)` (no R1 transaction), `latestNonce = 7n`, record `attempt({ nonce: 7, replacements: [R1] })`; `{ state: 'rpc-error' }`. Controls in the same test: `c.canonical.set(90n, blockHash(91n))`, then `c.receipts.delete(R1)` (replacement unknown): both `toEqual({ state: 'pending', reorged: false, nonce: 7 })`.
- "keeps pending when the replacement's receipt is in a non-canonical block": R1 transaction present, `mined(c, R1, 90n); c.canonical.set(90n, blockHash(91n))`, H visible, `latestNonce = 7n`; `toEqual({ state: 'pending', reorged: false, nonce: 7 })`.
- "evaluates linked replacements in stored order while the original is visible" (H visible, `latestNonce = 7n`, `replacements: [R2, R1]`): R2 pending, R1 mined => `{ state: 'replaced', hash: R1, outcome: { state: 'confirmed' } }`; R2 pending, R1 `from: OTHER` => `{ state: 'mismatch', field: 'replacement' }`; R2 `from: OTHER`, R1 mined => `{ state: 'mismatch', field: 'replacement' }`.
- "keeps the reorged flag with a linked pending replacement": `c.txs.set(H, tx(H)); mined(c, H, 90n); c.canonical.set(90n, blockHash(91n)); c.txs.set(R1, tx(R1))`, `replacements: [R1]`; `toEqual({ state: 'pending', reorged: true, nonce: 7 })`.
- Negative controls (must fail on the pre-fix head, with `pending`): mined-replacement, mismatch-while-visible, mined-without-receipt, receipt-without-transaction at `latestNonce = 7n`, the mined and mismatch order cases, probe step 3. Pins (pass before and after): both-unmined, no-extra-call, probes-once, non-canonical/unknown replacement, reorged flag.
- Probe INV-C03: keep both existing assertions unchanged and in place (the first becomes the SI-P5-b pin; relabel from CONFIRMED defect to intended). Append the third step AFTER the existing `resAfterDrop` assertion, not before `txs.delete(HASH_ORIG)`: a mined `HASH_REPL` would turn that assertion's `outcome: { state: 'pending' }` into a mined outcome (`attemptStatus.ts:137-138`). Step: re-insert the pending `HASH_ORIG` fixture; with `BH = '0x' + (250n).toString(16).padStart(64, '0')` set the `HASH_REPL` transaction to `blockNumber: '0xfa', blockHash: BH` and `synth.state.receipts.set(HASH_REPL, { transactionHash: HASH_REPL, to: SYNTHETIC_PAYER, status: '0x1', blockNumber: '0xfa', blockHash: BH })`; leave the nonce at 7; expect `toMatchObject({ state: 'replaced', hash: HASH_REPL, kind: 'different-call', outcome: { state: 'confirmed', blockNumber: 250n, confirmations: 51n } })`. Negative control: fails pre-fix with `pending`. `createSyntheticRpc` supports this (`harness/faults.ts:255,331-334` receipts; `:271,286-296` canonical default block hash `0x` + height in hex left-padded to 64 for any height `<= headBlock`, here 300). The receipt needs `transactionHash`, `to` equal to the transaction's `to`, `status`, `blockNumber`, and `blockHash` equal to both the transaction's `blockHash` and that default hash, else the result is `rpc-error` or the receipt is skipped (`attemptStatus.ts:66-73,80-83`). Fixture derived by reading; not executed.

#### Mutation controls
| Mutant | Killing test |
|---|---|
| Revert to the original line 166 | "reports a mined linked replacement..." (fails on current main: negative control) |
| Return `linked` unconditionally | "keeps pending while both are unmined" |
| Swallow `mismatch` (return pending) | "alarms on a mismatching linked replacement..." |
| Call `resolveReplacements` unconditionally before the nonce comparison (result-equivalent; duplicate probe when `latest > nonce`) | "probes each linked replacement once per check" |
| Drop the `linked === undefined` early return and fall through to `:169-174` | "makes no extra RPC call when none are linked" (second `eth_getTransactionCount`) |
| Wrap the new `resolveReplacements` call in `try/catch` returning `pending` | "treats a replacement reported mined without a receipt as rpc-error while the original is visible" |
| Hardcode `reorged: false` in the SI-P5-b return | "keeps the reorged flag with a linked pending replacement" |

#### Integration tests
- No new `WalletAttempts.status.test.tsx` test. That file stubs `resolveAttempt` (`:15-19`), so it cannot see whether the original is still served; the REV-L4 wording pin (`:67-74`) and the replacement-hash pin (`:87-97`) already exist and stay unchanged. The repair is covered by `attemptStatus.test.ts` and the `INV-C03` probe step. Touch the file only if the optional `competing` sentence ships: then add one case with `{ state: 'pending', reorged: false, nonce, competing: {...} }`.

#### Remaining risks and assumptions
- Q3, duplicate payment: the masked state does not push toward a second payment. Admission refuses any existing record for the key regardless of resolution (`duplicateAttemptJournal.ts:398`). The only path to a retry is the "clear" button, behind `walletAttempts.confirmClear` (`en.json:1205`), identical for every state.
- The fix surfaces "different call ... original action did not run in this transaction; check your wallet before retrying" earlier, but only on a canonical receipt, and the UI holds at "Included" until `finalityDepth` (`WalletAttempts.tsx:22-25`). A reorg that un-mines the replacement remains possible below that depth, as on main.
- Not addressed: an RPC that reports both the original and the replacement as mined at one nonce returns the original's outcome at line 164 without looking at replacements.
- Extra RPC calls per check are bounded by `MAX_REPLACEMENTS` (8): at most 8 x (`eth_getTransactionByHash`, `eth_getTransactionReceipt`, `eth_getBlockByNumber`, `eth_blockNumber`) = 32, serial.
- Behaviour change (liveness): while the original is visible and unmined, a failing or inconsistent linked-replacement read now yields `rpc-error` (UI `walletAttempts.unresolved`, `WalletAttempts.tsx:34`) where main returned `pending`. On a flaky RPC the row can alternate between the two. Accepted: SI-P5-c requires it, and admission stays blocked in both states.
- Baseline at this head: the `attemptStatus.test.ts` `resolveAttempt` block and probe `INV-C03` pass (37 passed, filter `-t "resolveAttempt|INV-C03"`). No existing `resolveAttempt` test has the original visible, `latest <= nonce` and a non-empty `replacements` list (`:172-245` either omit H or set `latestNonce = 8n`), so all are expected to pass unchanged after the repair. Post-fix run not executed by this review.


### FABLE-P6 — Fresh-scan floor clamp is safe; retry pin is an unbounded, invisible liveness cost (`FABLE-INV-06`)
| Field | Value |
|---|---|
| Severity | **Q1 Low** — no record is dropped; worst case a quarantined payment's re-verification is deferred to the next anchored resume. **Q2 Medium (availability/metadata)** — a record that never re-verifies holds the checkpoint at `h` on every resume; once `h..head` exceeds the per-run budget, payments past that horizon are not discovered (visibly, via `limitReached`). Testnet beta, fail-closed, no wrong credit. |
| Decision | **Q1: ACCEPT_DOCUMENTED_LIMIT** (proof below) + non-blocking hardening R1. **Q2: FIX_BEFORE_BETA** for visibility only (R2: surface the pin); pin itself stays. User dismissal: **POLICY_CLARIFICATION_NEEDED**, default = no dismissal, pin retained. |
| Owner / boundary | Core-scanner owner: `apps/web/src/lib/scanClient.ts`, `apps/web/src/views/Scan.tsx`. Vault owner: `packages/ux-vault/src/reconciliation-portable.ts` (the logic is here; `apps/web/src/lib/reconciliationVault.ts:6` only re-exports). Out of scope: INV-C05 fix, LATE-M1 redo, stopped products. |
| Affected source | `scanClient.ts:276,613-623,641-644,663,782-819,899-906,957-966`; `reconciliation-portable.ts:1066-1096,1099-1109,1201-1206`; `Scan.tsx:89,259-266,328,489-492,509`; `packages/chain-adapters/src/logs.ts:482-513`; `packages/chain-adapters/src/rpc.ts:187,308` |

**Coordinator verification (all confirmed at current head):** logic lives in ux-vault (`reconciliationVault.ts:1-6` re-exports `@ghostpay/ux-vault/portable`); fresh pages skip below-`from` quarantined records and resumed pages request them (`reconciliation-portable.ts:1085-1086,1096`); linked records are replayable unconditionally, unlinked ones only while a candidate invoice exists (`reconciliation-portable.ts:1073-1074`), and `removeInvoice` edits registrations only (`:1201-1206`); retry clamp then floor clamp (`scanClient.ts:797-798`); anchorless cursors at `scanClient.ts:799-800,818` and fresh `{ nextBlock: start }` (`Scan.tsx:259-265`); in-document-only CAS with the residual cross-tab race conceded in code (`scanClient.ts:957-966`); lowercase-only hash validation in the production RPC client (`rpc.ts:187,306-309`).

#### Requirement and counterexample check
R: a possibly-valid incoming payment recorded in the vault must never become permanently unretried without an explicit, visible state.

Facts:
- Checkpoint is one slot per `(chainId, keyId)` (`scanClient.ts:936,957-966`); no range key, no merge. A fresh scan passes `checkpointSeen: checkpoint ?? null` (`Scan.tsx:328`), owns the slot and **overwrites** it (`scanClient.ts:658-663`), including with a start above the old checkpoint (`Scan.tsx:259-265`: `resume` unticked ⇒ `cursor = {nextBlock: start}`).
- Quarantine is persisted in the encrypted vault as `evidenceStatus: 'unverified-at-scan'` (`reconciliation-portable.ts:1099-1109`); independent of the checkpoint.
- The vault never emits the questioned call: for `!page.resumed` a record with `height < page.from` is skipped unless it lacks depth (`:1078-1086`). So `retryFrom(h)` with `h < floor ∧ h ≤ finalizedThrough ∧ !resumed` does not occur from the shipped consumer; `scanClient.ts:620` is defence in depth for the same rule.
- A later resumed run does emit `retryFrom(h)` for `h < page.from` (`:1085`, `resumed` true), `:620` lowers `persistenceFloor` to `h`, `persistable` saves `next = h` anchored at `h-1` (`:797-798,808-819`).

No counterexample found for anchored checkpoints. One conditional gap: `resumed` is inferred from `p.cursor.last !== undefined` (`scanClient.ts:613`), not from caller intent.

#### Root cause (or proof that none exists)
Q1: none for safety. The clamp is intentionally scoped: a fresh scan does not revisit below its start. The vault-side skip (`reconciliation-portable.ts:1085`) is characterised at `reconciliationVault.invoices.test.ts:738-741` ("A fresh (not resumed) scan that starts above the record does not revisit it, as for linked records."); the `scanClient.ts:798` clamp is covered by new test 2 below. Gap: an **anchorless** stored checkpoint makes a true resume look fresh, suppressing below-cursor retries for that run. Anchorless checkpoints arise when (a) a fresh scan processes no block: start in `(head, head+finalityDepth+1]` (`logs.ts:340,482,513` → `persistable` returns the cursor unchanged, `scanClient.ts:799-800`); a start further above fails the run at `logs.ts:307` (RPC_FAILURE) and saves nothing; (b) `getBlock(height)` returns null without a second provider (`:818`); (c) `nextBlock 0` (`:806`, harmless); (d) INV-C05: `parseCursor` drops a non-lowercase hash (`:899-904`). (d) is latent only: the production RPC client rejects non-lowercase hashes (`rpc.ts:187,308`).

Q2: `replayable` (`reconciliation-portable.ts:1073-1074`) has no terminal state except re-verification, block replacement, or (unlinked only) invoice removal (`:1201-1206`). Unlinked records are replayable only if `evidenceSource === 'verified-router-scan'` and a candidate invoice exists; linked records always. `retryHeight` is exempt from the A5 "one replay" rule that bounds `checks.failed` (`scanClient.ts:795` vs `:797`). `runScan`'s inline return type (`scanClient.ts:186`; there is no named result type) does not expose the pin, so the UI cannot explain it.

#### Minimized failing trace (or proof sketch)
**Q1 proof sketch.** Let P be a live-scan record at `h`, `unverified-at-scan`, replayable.
1. Fresh scan at `S > h`: vault skips P (`:1085`); checkpoint becomes `C' ≥ S`. P is unchanged in the vault (no write path in `:989-1094` deletes a record; status only moves to `unverified`/`invalidated`).
2. Next run from the stored checkpoint with `last` set: `resumed = true`; every page emits `retryFrom(h)`; saved checkpoint = `{nextBlock: h, last: h-1}`.
3. Following run starts at `h`, re-observes P.
Non-resumed completeness: `page.from = pageFrom ≥ persistenceFloor` always (`scanClient.ts:369-374`), so any non-resumed retry is `≥ persistenceFloor` or `> finalizedThrough` (then `:620` lowers the floor). Line 798 therefore never discards a vault-emitted retry. ∎

**Q1 gap trace (deferred, not lost).** Checkpoint `{400, last}`; P quarantined at 300. Head H, `finalityDepth` D. User unticks Resume and enters S with H < S ≤ H+D+1 (a larger S fails the run at `logs.ts:307`, nothing saved). No block is processed; `persistable` returns the cursor unchanged (`scanClient.ts:799-800`); slot becomes `{nextBlock: S}` (no anchor). `onPageMatches` still runs (`scanClient.ts:611-615`) but with `resumed = false`, so the vault skips P (`:1085`). The next resume is again `resumed = false`; once head ≥ S it processes blocks and saves an anchored cursor (`:808-819`), and the run after that retries P. Deferral is bounded by about D+1 blocks plus one run, unless cause (b) (`getBlock` null, `:818`) repeats. With R1 the first resume already retries P. P stays visible as unverified (UI rendering unverified).

**Q2 trace.** P verified at 300, then quarantined; provider can no longer verify it (pruned receipts, changed RPC; or a wrong-view-tag record, which only a deep scan can re-observe — the `:1004-1005` excuse applies only while still `verified-at-scan`). Every resume: `retryFrom(300)` → checkpoint 300 → next run re-reads `300..head` and re-queries P's transaction. A fresh scan from higher advances the slot, and the next resume moves it back to 300.

#### Required invariant
- **SI-P6-a (no silent drop):** a replayable `unverified-at-scan` record is never deleted or excused by checkpoint movement; only verification, confirmed block replacement, or an explicit recorded user act ends its retry obligation.
- **SI-P6-b (resume classification):** a run whose cursor was taken from the stored checkpoint is `resumed`, with or without an anchor.
- **SI-P6-c (floor monotonicity):** `persistenceFloor` only decreases within a run; a saved checkpoint is `≥ persistenceFloor`. In a resumed run, or for a retry above `finalizedThrough`, it is also `≤` the lowest retry height requested in that run. In a fresh run a finalized retry below the run's start does not lower the checkpoint (accepted, Q1; `scanClient.ts:620,798`); the vault record carries the obligation to the next resumed run (SI-P6-a, SI-P6-b). Tests: R1 test 1 (upper bound), "fresh scan never saves below its start" (lower bound).
- **SI-P6-d (visible pin):** whenever a run ends with an unresolved retry height at or below the finalized boundary (`<= finalizedThrough` of the emitting page), the result reports that height and the UI states it. A retry inside the finality tail is not a pin and is not reported.

#### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| Keep pin, no change | Holds | Unexplained restarts; horizon stall | Repeated fixed-start range + same-tx lookups | 0 | Reject (invisible) |
| Keep pin + surface it (R2) | Holds | Explained; user can fix RPC / deep scan / remove invoice (unlinked records only) | Unchanged | Small | **Adopt for beta** |
| Pin + user hold (R3) | Holds if recorded, reversible, never credits | Bounded | Stops repeats | Medium, schema field | Owner policy |
| Automatic retry cap → `unresolved` | Record kept, but obligation ends with no user act | Bounded | Good | Medium | Reject for beta |
| Time-based expiry | Same, clock-dependent | Bounded | Good | Medium | Reject |
| Lower floor for fresh scans too | Holds | Fresh manual range dragged back; contradicts `:738` test | Worse | Small | Reject |

#### Repair specification (or exact documented-limit wording)
**R1 (Q1, non-blocking, scanner owner).** Add `readonly resumed?: boolean` to `ScanParams`; `scanClient.ts:613` becomes `p.resumed ?? p.cursor.last !== undefined`. `Scan.tsx` passes `resumed: (resume || append) && checkpoint !== undefined`. No vault change.

**R2 (Q2, before beta, scanner owner).** Add `readonly pinnedAt?: bigint` to `runScan`'s inline return type (`scanClient.ts:186`) = the lowest `retry` passed to `retryFrom` with `retry <= finalizedThrough` of the page that emitted it (track it in the closure at `scanClient.ts:617-622`). Do NOT reuse `retryHeight`: the vault also calls `retryFrom` for every linked or candidate record above `finalizedThrough` (`reconciliation-portable.ts:1078-1087`), the normal confirmation tail, which lowers no checkpoint (`scanClient.ts:784-787,797`) and is not a pin. `Scan.tsx` shows a warn notice (new i18n key `scan.pinned`): "A payment recorded at block {block} could not be re-verified. Resumed scans restart from that block until it verifies or its block is replaced. Try a different RPC, or a deep scan if it was found by one. To look for newer payments meanwhile, untick Resume and scan from a later block." The text does not promise release by invoice removal: that holds for unlinked records only (`reconciliation-portable.ts:1073-1074,1200-1206`). Auto-rescan: a run that reports `pinnedAt` and started above it (`p.cursor.nextBlock > pinnedAt`: replay not yet attempted) re-arms normally, so the next tick performs the replay. A run that started at or below `pinnedAt` and still reports it (replay attempted, failed) stops auto-rescan as an error does: no re-arm, and `scan.autoRescan.stopped` shown together with `scan.pinned` (extend `Scan.tsx:524` to `error !== undefined || pinStopped`). `autoArmed` (`Scan.tsx:115`) is derived state: the checkbox must never stay ticked while silently idle. Unattended repetition is thereby bounded to one replay per pin.

**R3 (POLICY_CLARIFICATION_NEEDED; default: not built).** Owner question: "May a seller explicitly stop automatic retries for a once-verified payment that no longer verifies, leaving it visible as unverified, never credited, still reserving its invoice, with 'retry now' restoring the pin — and does this apply to linked payments?" If yes: optional `retryHeldAt?: number` on `VaultRecord`; `replayable` returns false while set; cleared on any verifying observation or user undo; exported/imported with the record.

**Documented limit (SECURITY_FINDINGS, new row `SCAN-PIN-1`, Medium availability, status "Accepted (pin retained); visibility fix R2 required before beta; user hold pending OD-3"):** "A previously verified payment that can no longer be verified keeps the scan checkpoint at its block. Each resumed scan re-reads from there and repeats that payment's lookups at the RPC. If more than 100,000 announcements lie between that block and the head, resumed scans stop at the limit and do not reach newer payments; a scan started from a later typed block does. No payment is credited without verification and no recorded payment is deleted. A scan started from a typed block does not revisit earlier quarantined payments; the next resumed scan does. A linked payment in this state is released only by re-verification, block replacement or clearing records."

#### Ordering and atomicity guarantees
O1: vault write (`change`, CAS) completes before `retryFrom` is invoked (`:1095-1096`). O2: `retryFrom` runs before `persistable` in the same page (`scanClient.ts:614-641`). O3: slot write is read-compare-write in one synchronous step (`:659-663`). Tests: O1, new ux-vault test "retryFrom is not called when the CAS guard throws" (`actionGuard` throws ⇒ `retryFrom` spy not called, document unchanged); O2, R1 test 1 (a retry issued in `onPageMatches` is reflected in the same page's saved cursor); O3, existing `scanClient.checkpointOwnership.test.ts` (PRIV-06 F1 cases, e.g. `:88`). R1/R2 add no new write. R3's hold must be written inside the same CAS as status changes.

#### Regression tests
- `scanClient.checkpoint.test.ts` — "R1: an anchorless stored checkpoint resumed explicitly honours a retry below the cursor": cursor `{nextBlock: 500n}`, `resumed: true`, `onPageMatches` calls `retryFrom(300n)` (≤ finalizedThrough) ⇒ saved `nextBlock === 300n`, `last.number === 299n`.
- `Scan.test.tsx` — "R1 wiring": (i) store pre-set to anchorless `{ nextBlock: head + 1 }`, Resume ticked ⇒ `runScan` called with `resumed: true`; (ii) same store, Resume unticked and a typed start ⇒ `resumed: false`, and the stored checkpoint ends `>=` the typed start even with a quarantined record below it. Seed the record through the vault API over the test's store (`registerInvoice`, `observeInvoicePayments([p])`, `quarantineInvoicePayments(300n)`, as `reconciliationVault.replay.fuzz.test.ts:374-381`) before render.
- same file — "fresh scan never saves below its start": no `resumed`, same retry ⇒ saved `nextBlock >= 500n`. Characterisation: passes on pre-fix `origin/main`.
- same file — "R2: reports pinnedAt": result `pinnedAt === 300n`; absent when no retry.
- same file — "R2: a depth-lacking retry is not a pin": `onPageMatches` calls only `retryFrom(finalizedThrough + 1n)` ⇒ `pinnedAt === undefined`.
- `Scan.autoRescan.test.tsx` — "a payment inside the finality tail shows no pin notice and auto-rescan re-arms": registered invoice + matching payment at head-1 ⇒ no `scan.pinned` text, `runner` called ≥ 2 times.
- `reconciliationVault.replay.fuzz.test.ts` — "fresh-then-resumed recovers": quarantine at 300; same vault instance, observations `[]`, `through: from + 50n`, `finalizedThrough: from + 45n`, `canonicalHash: () => Promise.resolve(p.blockHash)` (as `reconciliationVault.invoices.test.ts:733-741`); page `{from:1000, resumed:false}` ⇒ asks `[]`, record still `unverified-at-scan`; page `{from:1050, resumed:true}` ⇒ asks `[300]`. Characterisation: passes pre-fix. Pre-fix expectation (A1): only the R1 anchorless test, "R1 wiring", the R2 `pinnedAt` tests and the notice tests fail on `origin/main`.
- `Scan.test.tsx` — notice rendered with block.
- `Scan.autoRescan.test.tsx` (25 ms delay mock, `:41-44`) — "a failed replay stops auto-rescan": auto-rescan ticked, a run that started at or below `pinnedAt` reports it ⇒ `scan.autoRescan.stopped` and `scan.pinned` shown, `runner.mock.calls.length` unchanged after 300 ms (pattern `:153-155`). Positive control, same file: same setup without the quarantined record reaches ≥ 2 runs.

#### Mutation controls
- `:613` → `false` constant ⇒ killed by R1 test 1. `→ true` ⇒ killed by test 2.
- `Scan.tsx` drops the `resumed` argument ⇒ killed by "R1 wiring" (i); `Scan.tsx` passes `resumed: true` unconditionally ⇒ killed by (ii).
- delete `:798` ⇒ killed by test 2.
- delete `resumed ||` at `:620` ⇒ killed by R1 test 1.
- vault `:1085` `(height < page.from && !page.resumed)` → `(height < page.from)` ⇒ killed by existing `reconciliationVault.invoices.test.ts:736-737` (`retries` equals `[height]`). Delete the clause `(height < page.from && !page.resumed) ||` ⇒ killed by `:739-741` (`retries` equals `[]`).
- R2 mutants: never set `pinnedAt` ⇒ killed by "R2: reports pinnedAt"; `pinnedAt` = raw `retryHeight` ⇒ killed by "R2: a depth-lacking retry is not a pin"; `Scan.tsx` ignores `pinnedAt` for auto-rescan ⇒ killed by "a failed replay stops auto-rescan"; vault-derived notice removed ⇒ killed by "vault-derived pin notice without a run"; outstanding-retry query drops the `replayable` filter ⇒ killed by a new ux-vault test "outstanding retry ignores never-verified claimed records" (fixture as `reconciliationVault.replay.fuzz.test.ts:356-367`, expect undefined).
- Negative control: characterisation `:369-396` must still pass unchanged (pin retained).

#### Integration tests
`Scan.autoRescan.test.tsx`: quarantined record + fresh scan above it; run 2 (auto, resumed) ⇒ stored checkpoint `nextBlock` equals the record's block, notice shown, auto-rescan still armed; run 3 (auto) verifies ⇒ notice clears. Variant: run 3 fails again ⇒ auto-rescan stopped, stopped notice shown. The anchored path here passes before R1 (`resumed` inferred, `scanClient.ts:613`): characterisation, not an R1 control.

#### Cross-tab checkpoint CAS
**Verdict: limit (safe, conditional on SI-P6-b).** The slot write is compare-and-swap only within one document (`scanClient.ts:957-966`; the code comment there concedes a stale cross-tab write can land) and the run's ownership check re-reads the same possibly stale cache (`:659-668`). So tab B can overwrite tab A's lower checkpoint (A's pin at `h`, or A's post-rollback position). This loses no observation, because the checkpoint is not the source of truth for either hazard:
- **Pin / quarantine:** held in the IDB vault (`reconciliation-portable.ts:1099-1109`) and re-derived on every page of every resumed run (`:1085,1096`), which lowers the slot to `h` again (`scanClient.ts:620,797`). If B is itself resumed it computes the same `retryFrom(h)` and saves `h`. If B is fresh above `h`, the outcome equals the single-tab fresh overwrite proved above.
- **Reorg anchor:** every saved cursor is self-consistent (`last = nextBlock-1`, `:808-819`). If B's stale cursor sits on a replaced fork, the next resume sees the hash mismatch and rolls back to genesis (`logs.ts:295-299`); if the reorg is above B's anchor, B's cursor is below it.
- **In-memory `pending` tail:** not vault-backed, but any tab scanning the same range derives the same `checks.pending` bound (`scanClient.ts:641-644,789`).

The single failure mode is the Q1 gap: a stale write of an **anchorless** cursor makes the next resume `resumed = false`, so the pin is not re-requested and an old-fork position is not detected. R1 closes the pin half. No `min(existing, proposed)` rule is recommended: it would block legitimate forward progress and contradict PRIV-06 F1 yielding. Moving the slot under the vault's IDB transaction is not warranted for beta. Test: `scanClient.checkpointOwnership.test.ts` — "a foreign anchorless write over a pinned checkpoint is pulled back by the next explicitly resumed run": store overwritten out of band with `{ nextBlock: 1000n }` (no `last`) over a pinned `{300, last 299}`; run B starts with `cursor = checkpointSeen = { nextBlock: 1000n }`, `resumed: true`, `onPageMatches` calls `retryFrom(300n)` ⇒ saved `nextBlock === 300n`, `last.number === 299n`. Negative control: the same run without `resumed` saves `nextBlock >= 1000n` (current behaviour, the Q1 gap). The anchored variant (store `{1000, last}`) is a characterisation that passes pre-fix.

#### Remaining risks and assumptions
- Unverified: whether the ledger UI visibly lists `unverified-at-scan` records; exact `candidate()` criteria (whether a third party can cheaply create a pinning record); what #742 changed for linked records.
- Linked pinned records have no release path short of `clearRecords` (`:1329`).
- Horizon stall depends on `maxAnnouncementsPerScan` (default 100,000, `scanClient.ts:150,423`).
- Anchorless checkpoint + replaced fork (cross-tab or single-tab) has no reorg detection on the next resume; pre-existing, out of P6 scope, route with INV-C05.
- INV-C05 fix makes gap (d) unreachable; R1 makes it irrelevant to this invariant.

**Coordinator addition to R2 (required).** A run-derived `pinnedAt` can be empty while a pin obligation exists: on view load (no run); when the run fails before its first page (fetch failure, including a stored cursor more than `finalityDepth` above head, `logs.ts:307`); on provider disagreement or the announcement limit on the first page; and after a fresh scan above a quarantined record, which the vault does not ask to replay (`:1085`). (A cursor in `(head, head+finalityDepth+1]` does reach `onPageMatches`, `scanClient.ts:611-615`; with R1 that run reports the pin.) The notice must therefore also be derived from the vault: after every run, and on Scan view load, compute the lowest block of live-scan records that are `unverified-at-scan` and `replayable` (same predicate as `reconciliation-portable.ts:1073-1074`, exposed read-only by ux-vault) and show it when (i) the last run in this view reported `pinnedAt`, or (ii) it lies below the stored checkpoint's `nextBlock`, or (iii) it equals the stored `nextBlock` and no run in this view has returned a result since (view load, failed run). The steady pinned state stores exactly `{nextBlock: h, last: h-1}` (`scanClient.ts:797,808-819`), so `<` alone misses it; equality is not used after a returned run because a fresh scan started inside the finality tail can save `nextBlock` at a tail record (`:620`), which is not a pin. No stored checkpoint ⇒ no notice. The vault read is one open, read, lock (as `Scan.tsx:296-302`), only while no scan runs, with no network call while the vault is open. If the vault cannot be opened or decrypted, show the `ledger.late.persistence` text as a warning without blocking a scan; never treat an unreadable vault as "no pin". Tests (`Scan.test.tsx`): (a) "vault-derived pin notice without a run": stored checkpoint `{1000, last}`, quarantined replayable record at 300, view mounted, no run ⇒ notice names block 300. (b) "survives a failed run": same store, `runScan` rejects (RPC_FAILURE) ⇒ error shown, notice still names block 300. (c) "steady pin": stored `{300, last 299}`, record at 300, view mounted ⇒ notice names block 300. (d) vault open fails on mount ⇒ persistence text shown, no pin notice, scan still startable.


## 3. Preliminary model review — targeted corrections

Scope: `SYSTEM_MODEL.md`, `INVARIANTS.md`, `model/{types,transitions,invariants}.ts`. Corrections only; the model is not rebuilt. Each item names the gap class requested by the mission.

| ID | Gap class | Evidence | Correction for Antigravity | Linked |
|---|---|---|---|---|
| MR-01 | Circular verification; missing uncertainty state | `resolve_attempt_outcome` takes `outcome` and `canonicalBlockMatches` from the driver (`transitions.ts:666-686`); `INV-15` (`invariants.ts:256-264`) re-checks that same flag, so a wrong outcome classification (the `INV-C03` class) can never be detected. `link_replacement` likewise trusts the driver flag `sameSenderNonceChain` (`transitions.ts:652`); the `(chainId, account, nonce)` binding in `INVARIANTS.md` `INV-14` is not checked (`invariants.ts:242-254`). | Add a pure reference classifier over an abstract *observed* per-nonce view `{orig, repl[], latestNonce}`: `orig` and each ordered `repl[i]` take one of `absent`, `pending`, `included-no-receipt`, `receipt-canonical(confirmed|reverted)`, `receipt-noncanonical`, `receipt-without-tx`, `field-mismatch`; `latestNonce` is relative to the nonce. It returns the expected `AttemptResolution` `state`, `kind` and `outcome.state` (including `rpc-error`, `mismatch`, `nonce-consumed`, `not-found`), honouring `repl[]` order: the FABLE-P5 transition table plus the unchanged paths of `attemptStatus.ts:160-174`. Provider lag is not a classifier input; it is modelled by generating inconsistent views (`orig=pending`, `repl[0]=receipt-canonical`, `latestNonce <= nonce`). The both-pending case classifies as plain `pending`; the optional `competing` field is compared only if it ships. Enumerate all views with `repl.length <= 2` exhaustively; the lagging views must fail on pre-fix code. Drive production `resolveAttempt` with RPC fixtures generated from the same view and assert equality (differential test). Keep the input-driven action only for downstream-transition unit tests. | FABLE-P5 |
| MR-02 | Unrealistic persistence and atomicity | The model is one linearizable global state; `begin_sweep` writes and broadcasts in one step (`transitions.ts:824-877`); `crash_and_restart` keeps every sweep lock (`transitions.ts:923-962`); `SYSTEM_MODEL.md` §2 calls them "durable `localStorage` sweep locks". Browsers keep per-process `localStorage` caches with no storage mutex and flush writes to disk lazily, so cross-tab admission is not linearizable and very recent writes can be lost on a browser or OS crash (engine-specific timing unverified). | Model the adopted (post-repair) design; the pre-fix behaviour is a mutant. Sweep journal and attempt journal: an `authority` (IndexedDB `durability: 'strict'` under a Web Lock; the only linearizable, crash-durable store) plus a `localStorage` mirror modelled as `shared` plus a per-tab `cache`. Local scan checkpoint (`defaultServices.ts:42`) has no IndexedDB authority: `shared` plus per-tab `cache` only. Add `tab: 'A' \| 'B'` to the sweep admission/resolve actions and `scan_page` (today none carries a tab, `types.ts:257-261`), an explicit `sync_tab_cache(tab)` action and `crash_and_restart({ dropUnflushedLocalStorage })`. Sweep admission and resolve read `authority` only (SI-P1-f). Add mutant `sweepAdmissionReadsTabCache`, killed by the MR-03 step invariant on the two-tab stale-cache trace (FABLE-P1 mutation control 1). `INV-20`: see MR-06. `SYSTEM_MODEL.md` §2: in the `begin_sweep` row and the crash row replace "durable `localStorage` sweep lock(s)" with "IndexedDB-authoritative sweep lock(s); `localStorage` mirror is cache only". | FABLE-P1, FABLE-P6 |
| MR-03 | Missing financial (duplicate-effect) invariant | No state-level check of "at most one unresolved sweep lock per `(chainId, owner)`"; `begin_sweep` looks up the caller-supplied `action.key` (`transitions.ts:832`), so two keys for one owner are admitted. | Derive the key inside the transition as `${chainId}:${owner.toLowerCase()}`; add the FABLE-P1 admission invariant as a transition check in the style of `INV-19` (`invariants.ts:302`), because `sweepLocks` is a `Record` keyed by that key (`types.ts:196`) and can never hold two locks for one owner, so a state check cannot fail: an accepted admit for key K while `prev` holds an unresolved lock for K fails unless it is the replacement (direct, same nonce, `unknown-after-handoff`, new hash, fewer than 3 `otherHashes`). Add mutant `disableSweepAdmissionCheck`, killed by admit(K, h1) → admit(K, h2, other nonce), with its `expectedInvariant` recorded in `mutation.test.ts`. | FABLE-P1 |
| MR-04 | Missing states; invalid (over-atomic) transition | `begin_sweep` is one atomic write+broadcast and sets `submitted` directly (`transitions.ts:824-877`), so a crash between durable admission and handoff cannot be represented. The pre-handoff durable record is the existing `unknown-after-handoff` (`types.ts:160-167`); no new `SweepLockStatus` is added (FABLE-P1 state transitions). | Split into admit → handoff → resolve actions with the FABLE-P1 states; a crash between admit and handoff leaves a blocking record that only chain evidence or confirmed review clears. | FABLE-P1 |
| MR-05 | Uncertainty lost across crash | `providerInvoked` is carried through `crash_and_restart` (`transitions.ts:923-944`) and gates `remove_unsent_attempt` (`transitions.ts:604-616`); production cannot observe after a reload whether the wallet received or approved the request. | On crash, after the `unsavedReturnedHash` downgrade (`transitions.ts:928-938`), set `providerInvoked: true` on every attempt whose post-crash status is `unknown` (uncertain is treated as invoked), so only a confirmed `clear_attempt` removes it; `INV-12`/`INV-13` then cover the case. Model test: begin(`invokeProvider: false`) → finish(`persistFails: true`) → crash → `remove_unsent_attempt` is refused (`finish_payment_attempt` does not set `providerInvoked`, `transitions.ts:569-590`). | INV-09/12/13 |
| MR-06 | False negatives (durability) | `INV-11` (`invariants.ts:213-223`) and `INV-14` (`invariants.ts:242-254`) exempt every record on crash; `INV-20` (`invariants.ts:311-319`) only checks the vault. | Narrow both exemptions to records with `prev.unsavedReturnedHash === true`; extend `INV-20` on `crash_and_restart`: (a) attempt id set unchanged; (b) every attempt with `prev.unsavedReturnedHash === false` is identical except `providerInvoked`, which may only go false → true (MR-05); (c) every attempt with `prev.unsavedReturnedHash === true` becomes exactly `status: 'unknown'`, `hash`/`nonce` undefined, `replacements: []`, `observedOutcome: 'no-hash'`, `unsavedReturnedHash: false`, `providerInvoked: true` (`transitions.ts:928-938` plus MR-05); (d) `observations` (including `linkedInvoiceDigest`), `receipts` and `persistedVault` identical; (e) subject to MR-02: sweep-lock `authority` records identical; the scanner checkpoint is identical or, with `dropUnflushedLocalStorage`, an earlier committed value, never higher. For `invoices`, `tombstones`, `sweepJournalBroken` and `recoveryExports` state per field whether it is durable and cite the production store; assert nothing without a cite. | — |
| MR-07 | Cross-session authorization invariant weaker than the transition | `INV-08` (`invariants.ts:176-189`) checks only clock bounds; it does not re-check approval id, revision, `aborted` or mount/presentation that `isApprovalValid` enforces (`transitions.ts:81-92`), nor the connected-account/chain match enforced at `transitions.ts:520-522`. No mutation toggle removes the revision check, so that regression passes every invariant. | `INV-08` must independently assert `appr.id === action.approvalId`, `appr.revision === prev.walletAuth.revision`, `!appr.aborted`, `mounted && presentationAllowed`, `prev.walletAuth.connectedAccount !== undefined` and `connectedChainId === invoice.chainId`; add mutant `disableApprovalRevisionBinding`. Killing witness: `approve_disclosure` → `wallet_account_changed` (revision +1, `lastApproval` kept, `transitions.ts:491-500`) → `begin_payment_attempt` must report `INV-08`. | — |
| MR-08 | Missing states; transition differs from production | `ModelScannerState` (`types.ts:141-146`) has no retry pin, resume flag, `finalizedThrough` or vault-readability (`LATE-M1`); `scan_page` refuses to move when `nextBlock < persistenceFloor` (`transitions.ts:715`), whereas production clamps `next` to `retryHeight` then up to `floor` (`scanClient.ts:797-798`). No invariant ties the checkpoint to unresolved quarantined observations. | Add the fields and an exact reference of `persistable`; add SI-P6-a..c as worded in the FABLE-P6 section (the SI-P6-c upper bound is conditional on `resumed` or a retry above `finalizedThrough`). | FABLE-P6 |
| MR-09 | Over-atomic transition | `unlock_vault` (`transitions.ts:275-306`) is one step, so the scrypt window of `INV-C07` is unrepresentable. | Split into `unlock_vault_begin` (keeps the `no_vault`, sole-copy and passphrase checks; stores `pendingUnlock = { record: persistedVault, sessionRevision }`) and `unlock_vault_finish`. Add `external_vault_change { next }` for another tab: it replaces `persistedVault` only, with no passphrase check and no change to `session` (the model's `delete_vault`, `transitions.ts:308-331`, and `save_vault`, `:236-243`, are same-session and cannot express it). `unlock_vault_finish`: refuse when `session.revision !== pendingUnlock.sessionRevision` (SI-P3-d); otherwise always install the snapshot keys with `vaultRecordId = pendingUnlock.record.id` and `vaultStored = (persistedVault` equals `pendingUnlock.record)`; never refuse because the record vanished or changed (SI-P3-c; refusing is rejected option D). Step invariant on an accepted `unlock_vault_finish` only: `vaultStored === true` ⇒ the pre-step `persistedVault` equals the installed record, and `vaultRecordId` is set in both outcomes. Not a global state invariant: `external_vault_change` after finish leaves `vaultStored` true (the accepted limit). Mutant `disableUnlockConfirmRead` (finish sets `vaultStored: true` unconditionally, today's `session.ts:303`) must be killed by begin → `external_vault_change(undefined)` → finish and by the replace variant. | FABLE-P3 |
| MR-10 | Missing receipt-evidence invariants | `issue_bound_receipt` (`transitions.ts:784-822`) does not require `obs.linkedInvoiceDigest === inv.digest` and keys receipts by `${digest}:${txHash}`; `reorg_from` (`transitions.ts:725-748`) tombstones observations but never flags receipts; `INV-18` (`invariants.ts:286-299`) checks terms only; expiry uses wall clock (`transitions.ts:799-802`). | Per FABLE-P4: replace the wall-clock check and the `allowExpiredSettled` action flag (`transitions.ts:799-802`) with `createdAt - 300 <= obs.blockTimestamp < inv.expiresAt`, refusing when the observation has no block time (SI-P4-a..c); add toggles `disableReceiptBlockTimeWindow` and `disableReceiptPaymentUniqueness`, each killed by a named `model.test.ts` case (late observation refused; second invoice digest for one observation refused) and listed in `mutation.test.ts`; the uniqueness state invariant takes the next free `INV-*` number; one `txHash` binds at most one invoice digest across receipts; receipts whose settlement observation is tombstoned are flagged (model-only `evidenceInvalidated`) and never presented as valid. | FABLE-P4 |
| MR-11 | Missing financial conservation | `begin_payment_attempt` carries only `txDigest` (`types.ts:236-245`); sweeps carry no amounts, so the `INV-C02` calldata-guard gap and relayer-fee bounds are invisible to the model. | Add `{recipient, token, gross, fee, bufferWei, quotePreparedAtMs}` to payment actions and `{destination, gross, relayerFee, quotedMaxFee}` to sweeps; invariants: broadcast terms equal reviewed terms, relayer fee at most the quoted maximum, destination receives gross minus fee, at the `begin_payment_attempt` provider-call step, buffer quote not expired (SI-P2-a; compare in whole seconds as `pay.ts:365` `nowSeconds >= expiresAt`) and `value === bufferWei === maxBufferWei` when a buffer is present, `bufferWei` absent otherwise (SI-P2-c). Quote age at on-chain inclusion is NOT an invariant (accepted limit P2-A). | FABLE-P2 |
| MR-12 | Spec text looser than code and model | `INVARIANTS.md` states `INV-10` per `(chainId, account, actionKey)`; production refuses a duplicate globally by key (`duplicateAttemptJournal.ts:398`), and the payment key is `paymentAttemptKey(chainId, invoiceScope)`: chain embedded, account deliberately not (`wallet.ts:454-457,465`; non-payment keys embed the account or `'logical-relayer'`, `wallet.ts:466-469`). The model check is global by `actionKey` (`invariants.ts:205-211`, `transitions.ts:529`) and already matches production. | Do not compare the triple: it would let two accounts hold an attempt for one invoice. Correct `INVARIANTS.md` `INV-10` to "at most one attempt record per `actionKey`, global; the payment key embeds `chainId` and the invoice scope, not the account". Add a model regression: same `actionKey`, different `connectedAccount` ⇒ `duplicate_attempt`; mutant `disableDuplicateAttemptBlock` must fail it. | — |
| MR-13 | Self-referential check | `INV-09` (`invariants.ts:191-198`) checks ordering inside the model's own effect list, which proves model self-consistency only. | Keep, label as model self-consistency (effect order is fixed at `transitions.ts:554-559`). Production evidence for commit-before-broadcast is `apps/web/src/lib/walletJournal.test.ts:11-14` (reads the journal inside the `eth_sendTransaction` handler). The multi-tab barrier test (`interleavings.test.ts:82-131`) evidences at-most-one admission (`INV-10`), not ordering. `INV-09` covers `begin_payment_attempt` only; add the SI-P1-c step check for sweeps once MR-04 splits `begin_sweep`. | — |
| MR-14 | Probe does not exercise production admission | `INV-C08` (`interleavings.test.ts:389-408`) calls `readSweepAttempts`/`writeSweepAttempt` on an emulated lagging mirror; it never calls `beginSweepAttempt` (`state.tsx`) or the `Sweep.tsx` flow, so it demonstrates the harness property, not production behaviour. | After the FABLE-P1 repair the acceptance probe must drive production `beginSweepAttempt` from two simulated tabs that share one lock manager and one IndexedDB but not module memory: `state.tsx:77-80` keeps `sweepAttempts`, `sweepJournalHydrated` and `sweepJournalBroken` as module singletons, so a second call through the same module instance is rejected by memory (`state.tsx:104,143`) whatever the admission authority is. Each tab is a separate module instance (`vi.resetModules()` + dynamic import per tab, with that tab's storage, lock manager and IndexedDB injected), or the injected access object carries the map and latch. Required assertions: tab B rejects with `UserFacingError` `translation.key === 'error.sweepState.pending'` (not `SweepJournalUnavailableError`); the IndexedDB snapshot holds exactly tab A's lock; handoff spy count 1; tab B's journal-broken latch stays false. Negative control (record SHA and failing assertion): admission reading tab B's lagging mirror instead of the snapshot must fail the probe on error identity or send count. | FABLE-P1 |
| MR-15 | Circular verification; missing fail-closed input | `resolve_sweep` copies the driver-supplied `status` (`transitions.ts:879-890`): no evidence, no CAS on the starting lock, `refused` allowed for direct locks, unresolved ↔ unresolved allowed. Sweep admission and `discard_sweep_journal` (`transitions.ts:896-902`) have no storage/lock-failure input. | `resolve_sweep` takes `{ key, from: {status, expectedHash, otherHashes}, evidence }` with `evidence` limited to the FABLE-P1 release proofs (direct: receipt success/revert, nonce final for another hash, node accepted ⇒ `submitted`; relayed: pre-broadcast refusal, order `nonceUsed`, deadline + margin) and derives the status; it refuses when the stored lock differs from `from` (ordering 4); `refused` only for relayed. Add `journalUnavailable?: boolean` to admit, resolve and discard: admit refuses with no effects, resolve leaves the record unresolved, discard returns not-ok (SI-P1-e). Step invariant: a lock leaves the unresolved set only via an evidence-bearing resolve, a same-execution `abandon_sweep` (MR-04) or a confirmed discard (SI-P1-d). | FABLE-P1 |
| MR-15 | Circular release; missing release-evidence invariant | `resolve_sweep` takes the terminal status from the driver for any mode (`transitions.ts:879-889`); `INV-19` (`invariants.ts:301-309`) checks only the latch and the `otherHashes` cap. | `resolve_sweep` carries `evidence: 'not-handed-off-same-tab' \| 'relayer-pre-broadcast-refusal' \| 'chain'`; step invariant (SI-P1-d): an unresolved lock becomes terminal only with evidence; `refused` only for `mode === 'relayed'` with `relayer-pre-broadcast-refusal`; `included`/`reverted`/`replaced`/`expired` only with `chain`; `not-handed-off-same-tab` is unavailable after `crash_and_restart`. `discard_sweep_journal` with `confirmedReview` stays the only evidence-free release. Mutant `releaseSweepWithoutEvidence`. | FABLE-P1 |
| MR-16 | Missing lost-update invariant | No check that a sweep-journal write leaves other keys' records untouched. | With MR-02's shared/cache split: for every accepted `begin_sweep` or `resolve_sweep` on key K, every lock with key ≠ K in the authoritative store is identical before and after (SI-P1-b); `discard_sweep_journal` is exempt. Mutant `writeSweepJournalFromTabCache`, killed by: tab A begins owner1, lagging tab B begins owner2. | FABLE-P1 |

## 4. Implementation instructions for Antigravity

Rules for every package:
- Claim first in `docs/ai/ACTIVE_WORK.md` on the task branch. Never push to a peer PR branch (#885, #898/#900, #908, #914, #920): open a stacked or follow-up draft PR, or hand the section to that owner.
- Test-first: add the section's regression tests, show the listed negative controls fail on the pre-fix head (record SHA and the failing assertion), then implement.
- Probe flips: the `INV-C0x` probes assert today's behaviour. If #925 has merged, flip the probe in the fix PR; otherwise flip it on #925 when rebasing onto a `main` that contains the fix. Never flip before the fix, never leave a probe asserting a defect `main` no longer has.
- Per change: `node scripts/agent/affected.mjs --run --checks typecheck,lint,test`, then full CI on the PR (affected checks never replace it). Apply the `ghostpay-security-invariants` checklist to every production change. New user-facing strings go to all locale catalogs and through wording review.

| WP | Finding | Files | Route | Depends on |
|---|---|---|---|---|
| WP-1 | FABLE-P1 | `lib/sweepAttemptJournal.ts`, `lib/attemptJournalStorage.ts` (database parameter only), `state.tsx` sweep section, `views/Sweep.tsx` (6 call sites + discard), `lib/sweep.ts` (await `onBeforeHandoff`, `onHandoffAbandoned`), sweep journal tests, Playwright two-page test, `docs/audits/fund-recovery-register-20261203.md` REC-P1-03 row | PR stacked on #920 after the C12 owner acknowledges | #920 |
| WP-4 | FABLE-P4 + P4-B | `lib/receipts.ts`, `components/ReceiptPanel.tsx`, locale keys (catalog, `i18n/securityKeys.ts`), `lib/receipts.test.ts`, `components/ReceiptPanel.invoice.test.tsx`, `test/system-invariants/harness/fixtures.ts`, `test/system-invariants/lifecycle.regressions.test.ts`, `test/system-invariants/interleavings.test.ts`, `lib/erc20Reconcile.anvil.test.ts`, `lib/erc20Recovery.anvil.test.ts`, `docs/user/reconciliation-and-receipts.md:13-14,17-22` (stale observation-time wording), ADR-LOG entry for the archive read (P4-B); no ux-vault change | C10 owner (#898/#900) or standalone | none |
| WP-6 | FABLE-P6 R1, R2 + limit | `lib/scanClient.ts` (`ScanParams.resumed`, result `pinnedAt`), `views/Scan.tsx` (pass `resumed`, notice, no auto-rescan re-arm), ux-vault read-only outstanding-retry query, scanner tests, `docs/engineering/SECURITY_FINDINGS.md` row `SCAN-PIN-1` | core scanner + ux-vault owners | none |
| WP-2 | FABLE-P2-B (+P2-A wording) | `lib/txGuard.ts`, `txGuard.test.ts`, `lib/pay.ts` (`assertReadyToSend`), `pay.test.ts`, `apps/web/DEVIATIONS.md` | #885 (C06) owner; re-check `pay.ts` heads | #885 |
| WP-3 | FABLE-P3 | `lib/session.ts` (`importKeystore`, `install`, `Origin`), `lib/keyVault.ts:361` and `:375` (`authorizeEncryptedVault`), `views/SellerKeys.tsx` (unlock result message, `'warn'` kind), `locales/{en,es,ja,ar}.json` + `i18n/securityKeys.ts` (new key `sellerKeys.vaultUnlockedUnconfirmed`), `keyVault.test.ts`, `session.test.ts`, `SellerKeys.test.tsx`, `test/system-invariants/interleavings.test.ts` (INV-C07 flip, INV-C07b; with WP-7 if the PR base lacks that tree) | standalone PR; #914 does not touch `session.ts`/`keyVault.ts` per FABLE_HANDOFF.md:22 (not re-verified); rebase if #914 or an `INV-C06` fix lands in `session.ts` first | none |
| WP-5 | FABLE-P5 | `lib/attemptStatus.ts:166`, `attemptStatus.test.ts` (the `INV-C03` probe step lands with WP-7; `WalletAttempts.tsx`, `WalletAttempts.status.test.tsx` and locales only if the optional `competing` sentence ships) | #908 (C07) owner or small follow-up | none |
| WP-7 | Model + probes | `apps/web/src/test/system-invariants/**` (MR-01..MR-15, mutants `disableSweepAdmissionCheck`, `sweepAdmissionReadsTabCache` and `disableApprovalRevisionBinding`, probe relabels, 61 s sibling), `SYSTEM_MODEL.md`, `INVARIANTS.md` (mark `FABLE-INV-01..06` resolved with links here) | Antigravity (owned paths) | none for the model; start now. The MR-01 known-divergence case (P5 class) and the MR-14 probe flip only after WP-5 and WP-1 respectively, under the probe-flip rule above |

Suggested order by severity: WP-1, WP-4, WP-6, WP-2, WP-3, WP-5; WP-7 in parallel. The packages touch disjoint functions; the only shared file pair is `session.ts` (WP-3 vs `INV-C06` on #914).

## 5. Acceptance criteria

- **A1 (fixes):** for every `FIX_BEFORE_BETA` item, the section's regression tests pass on the fix head; its negative controls fail on pre-fix `origin/main` (SHA and failing assertion recorded; WP-1 exception: recorded on the seam-only commit, whose behaviour is identical to `origin/main`, because the per-tab API does not exist on `origin/main`; a control that fails with any error other than the named assertion does not count); every listed mutant is killed (command and result recorded); the probe is flipped or relabelled as specified.
- **A2 (limits):** for every `ACCEPT_DOCUMENTED_LIMIT`, the exact wording lands in the named document (P2-A: `apps/web/DEVIATIONS.md`; P6 Q1: `SECURITY_FINDINGS.md` `SCAN-PIN-1`; P3 residual: code comment on the confirming read in `unlockEncryptedVault`'s callback, `keyVault.ts:361`) and the probe is relabelled `[ACCEPTED LIMIT]` (P3: `INV-C07` itself becomes `[FIXED]` under A1; the residual is carried by the new probe `INV-C07b`).
- **A3 (owner decisions):** each fail-closed default in §6 is implemented and tested before the owner answers.
- **A4 (ordering):** each numbered ordering guarantee and each `SI-*` invariant in the sections maps to at least one named test.
- **A5 (model):** MR-01..MR-15 implemented; the new mutants are killed; `model.test.ts`, `mutation.test.ts` and `mutation.mjs` updated; fuzz and stress suites re-run once at their recorded seeds.
- **A6 (checks):** affected checks green locally, full CI green on each PR; the WP-1 Playwright two-page test passes on the desktop project; Anvil-dependent items reported `BLOCKED_ENV_NO_FOUNDRY`, never `PASS`.
- **A7 (integration):** owners review their files; no merge to `main` outside the integration authority (#380/#907); no deployment.

## 6. Unresolved owner decisions

| ID | Finding | Exact owner question | Fail-closed default shipped meanwhile |
|---|---|---|---|
| OD-1 | FABLE-P4 | May a seller issue an invoice-bound signed receipt for a payment at or after invoice expiry once it is late-accepted in the reconciliation vault? If yes, must the receipt carry a signed late marker (schema v2), or is an unmarked v1 receipt acceptable? | Bound receipt refused at or after expiry (SI-P4-c). Context for the owner: a non-lean seller can already sign an unmarked v1 receipt carrying any typed invoice digest (`ReceiptPanel.tsx:194`), which a payer's `bindReceiptToInvoice` accepts; the default constrains the validated-invoice path and the lean profile only. |
| OD-2 | FABLE-P4-B | Signing a receipt writes nothing durable, so a second receipt for the same payment and another invoice is undetectable whenever the first was neither archived nor linked (also after a reload, from a second tab, after a failed archive write, or when the vault is unreadable). May GhostPay write a durable local issuance record (signer, transaction, stealth address, asset to invoice digest) before releasing every receipt signature, given the retention controls? Should an unreadable vault refuse signing instead of warning? | No new store. Signing is refused when a readable vault link or archived receipt names a different digest; otherwise the panel states on every signature that a second receipt cannot be ruled out, and that the check could not run when the vault is unreadable. SI-P4-f is documented as not enforced. |
| OD-3 | FABLE-P6 (R3) | May a seller explicitly stop automatic retries for a once-verified payment that no longer verifies, leaving it visible as unverified, never credited and still reserving its invoice, with "retry now" restoring the pin? Does this apply to linked payments? | No dismissal; pin retained and made visible (R2). |

Product choice, not policy: the optional P5 `competing` indicator ships with its UI sentence or not at all.

## 7. Remaining risks and external limitations

- `BLOCKED_ENV_NO_FOUNDRY`: Anvil buffer-payment end-to-end (P2), relayed sweep execution (P1) and `erc20Reconcile` Anvil coverage need a Foundry runner (`foundry v1.8.5`, `solc 0.8.28`).
- The pre-fix cross-process `localStorage` race cannot be forced in a real browser; acceptance rests on the Vitest injected-lag tests plus the Playwright stale-mirror two-page test (red on the pre-fix head; if the init-script injection cannot be made to work, say so in the PR and rely on Vitest).
- Web Locks and IndexedDB in private modes are unverified per engine; the new sweep path refuses there (availability cost, fail closed). Old-build tabs open during an upgrade write `localStorage` only until reloaded (mitigated by the P1 reconcile rule).
- Single-provider trust: block timestamps (P4), attempt outcomes (P5) and quarantine re-verification (P6) rely on the configured RPC; a secondary cross-check runs only when configured.
- Not surfaced today: receipts whose settlement was later reorged (P4, MR-10); release of pinned linked records short of clearing records (P6); reorg detection from an anchorless checkpoint on a replaced fork (route with `INV-C05`).
- Relayer-side per-owner dedupe was not inspected. #918 (financial oracle) is unmerged, so `harness/oracleBridge.ts` is not wired to it.
- This is an AI-assisted specialist review, not an independent audit. Beyond reproducing the 11 probes, no tests were run for this resolution.
