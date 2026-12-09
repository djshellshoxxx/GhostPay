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

Method: one specialist reasoning pass per finding (bounded reads of the cited ranges, no repository-wide scan), then coordinator verification of every load-bearing code claim at `file:line` before inclusion, then integration and the model review in §3. Not done here: production edits, full suite, fuzz or stress campaigns, Foundry/Anvil runs, peer-PR inspection (pre-audited in the handoff).

Decision vocabulary: `FIX_BEFORE_BETA` (repair required before the testnet beta gate), `ACCEPT_DOCUMENTED_LIMIT` (ship with the exact wording given), `POLICY_CLARIFICATION_NEEDED` (owner decides; the fail-closed default stated here ships meanwhile).

## 1. Summary

| Finding | Severity | Decision | Owner route | Acceptance flip |
|---|---|---|---|---|
| FABLE-P1 (`INV-C08`) sweep journal | Medium | `FIX_BEFORE_BETA` | follow-up PR stacked on #920 (C12) | `INV-C08`: tab B's production `beginSweepAttempt` rejects `error.sweepState.pending`; lagging tab keeps other owners' locks |
| FABLE-P2 (`INV-C02`) | _pending_ | | #885 (C06) | |
| FABLE-P3 (`INV-C07`) | _pending_ | | #914 (C03) | |
| FABLE-P4 (`INV-C01`) | _pending_ | | #898/#900, #907 lane B | |
| FABLE-P5 (`INV-C03`) | _pending_ | | #908 (C07) | |
| FABLE-P6 (`FABLE-INV-06`) scanner pin | Q1 Low; Q2 Medium (availability) | Q1 `ACCEPT_DOCUMENTED_LIMIT` (+R1 hardening); Q2 `FIX_BEFORE_BETA` visibility only (R2); dismissal `POLICY_CLARIFICATION_NEEDED` | core scanner + ux-vault owners | characterisation `reconciliationVault.replay.fuzz.test.ts:369-396` unchanged; new R1/R2 tests |

## 2. Findings

_Sections FABLE-P1 … FABLE-P6 follow in priority order._

## FABLE-P1 — Sweep lock journal: lost updates and non-linearizable admission across tabs (`FABLE-INV-01` / `INV-C08`)
| Field | Value |
|---|---|
| Severity | **Medium** (testnet beta). No double spend or third-party theft: every signature pays a destination the user chose, relayer fee is inside `amount` (`GhostPaySweepRelayer.sol:117-133`). Worst case: an unresolved lock is silently erased (also for a *different* stealth address), a second sweep is signed while the first is live, wasted gas on a reverting `nonce+1` ERC-20 transfer, funds land at tab B's destination, UI says "replaced"/"no pending sweep" for a live transaction. |
| Decision | **FIX_BEFORE_BETA** (the approved requirement says "across tabs"; the repo already has the pattern). Until merged, the REC-P1-03 recorded limit stands; no policy question open. |
| Owner / boundary | Follow-up PR stacked on #920 (C12 owner). Changes: `apps/web/src/lib/sweepAttemptJournal.ts`, `lib/attemptJournalStorage.ts` (database-name parameter only), `state.tsx` sweep section (66-280), `views/Sweep.tsx` (6 call sites + discard at 546), `lib/sweep.ts` (262, 681: await the callback), tests, register row. Out of scope: wallet journal semantics, relayer, contracts, stopped products. |
| Affected source | `sweepAttemptJournal.ts:10-13,168-187`; `state.tsx:95-110,140-171,174-184,213-219,255-269`; `Sweep.tsx:308-315,323,334,381-387,393,434,546`; `sweep.ts:169,262,304,564,681-684` |

**Coordinator verification (all confirmed at current head):** whole-array read-modify-write in `writeSweepAttempt` (`sweepAttemptJournal.ts:168-187`); foreign lock adopted silently, throw only on a missing unresolved key (`state.tsx:99-104`); synchronous unlocked begin and resolve (`state.tsx:140-171,213-219`); synchronous `onBeforeHandoff` immediately before `submitSweep` / `eth_sendRawTransaction` (`sweep.ts:262-263,681-684`); relayed lock written pre-handoff as `unknown-after-handoff` (`Sweep.tsx:308-315`); random order nonce and 20-minute deadline (`sweep.ts:190,199`); `pending` nonce (`sweep.ts:564`); fee inside `amount` (`GhostPaySweepRelayer.sol:117-133`); bounded fail-closed Web Locks (`duplicateAttemptJournal.ts:91-110`); hard-coded wallet database with `durability: 'strict'` (`attemptJournalStorage.ts:2,34`); CAS rollback pattern (`wallet.ts:612-620`); pre-broadcast refusal rule (`relayerClient.ts:56-58`).

### Requirement and counterexample check
Requirement (evidence bundle): at most one unresolved sweep per `(chainId, stealthOwner)` across tabs and restarts, except same-nonce replacement (≤3 `otherHashes`). The counterexample holds and is wider than the handoff states: the journal is one `localStorage` key holding all owners (`sweepAttemptJournal.ts:19,173,179`), so every write is a whole-array read-modify-write from this process's view. A lagging tab that writes drops records for **other** owners too, and `resolveSweepAttempt`→`recordSweepAttempt` (`state.tsx:174-184`) has the same lost update.

### Root cause
`beginSweepAttempt` checks and writes synchronously against per-process `localStorage` (`state.tsx:141-163`); no cross-process mutual exclusion, no authoritative store. `loadSweepAttempts` accepts a foreign lock replacing its own unresolved lock without disarming (`state.tsx:99-104` throws only when the key is *missing*). Cross-process lag: asserted in `SECURITY_FINDINGS.md:10` (JRNL-M2) and `attemptJournalStorage.ts:1`; browser internals **unverified** here (from memory: HTML spec drops the storage mutex; Chromium caches DOM storage per renderer).

### Minimized failing trace
1. Tab A `beginSweepAttempt(L_A{owner1})` → shared `[L_A]`; A broadcasts.
2. Tab B (stale cache `[]`) `beginSweepAttempt(L_B{owner1 or owner2})`: check passes, `writeSweepAttempt` writes `[L_B]` — `L_A` erased.
3. Same owner: B's `eth_getTransactionCount(owner,'pending')` (`sweep.ts:564`) returns N (same nonce, one mines) or N+1 (ERC-20 `transfer` reverts after A mines, gas burned). A's memory silently adopts `L_B`; A's resolve CAS returns false (`state.tsx:216-217`). If A's tx mines, `L_B` reconciles `replaced` (`sweep.ts:481`).
4. Different owner: after reload owner1 has no lock while its tx/order is live; a third signature is admitted. Relayed: order nonces are random per order (`sweep.ts:199`); a second order cannot execute unless the address is refunded ≥ `amount` before its 20-minute deadline (`sweep.ts:190`).

### Required invariant
- **SI-P1-a (linearizable admission):** for each `(chainId, owner)`, no signed bytes leave any tab unless that tab committed its lock to the authoritative store while holding the sweep Web Lock, having read no unresolved lock there (or the exact lock it replaces, same nonce, ≤3 `otherHashes`).
- **SI-P1-b (no lost update):** no journal write removes or alters another key's record; every write is read-modify-write of the authoritative snapshot under the lock.
- **SI-P1-c (durable before handoff):** the IndexedDB `strict` transaction has completed before `eth_sendRawTransaction` / `POST /v1/sweep`.
- **SI-P1-d (release only on proof):** a lock leaves the unresolved set only by (i) same-tab proof nothing was handed off, (ii) relayer pre-broadcast refusal (`relayerClient.ts:56-58`), (iii) chain evidence via `reconcileSweepLock`, (iv) explicit user discard.
- **SI-P1-e (fail closed):** no Web Locks, no IndexedDB, lock timeout, blocked/aborted transaction, malformed snapshot or mirror ⇒ no signing.
- **SI-P1-f:** `localStorage`, `storage` events and in-memory map are cache/notification only; never the admission authority.

### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| Accept documented limit | violates approved requirement; lost update hits other owners | best | none | none | Reject |
| Web Lock only, keep `localStorage` | lock holder may still read a stale cache (JRNL-M2) | good | none | low | Reject |
| Reuse `ATTEMPT_JOURNAL_LOCK` + wallet DB | safe | sweeps wait behind wallet prompts (≤20 s, `duplicateAttemptJournal.ts:19,101-102`); needs DB version bump that breaks old-build tabs | same | medium | Reject |
| **Own Web Lock + own IDB snapshot (`strict`), `localStorage` mirror** | meets SI-P1-a..f | async begin; refuses without Locks/IDB | same fields as today (`sweepAttemptJournal.ts:13-14`), second local store | medium, existing pattern | **Adopt** |

### Repair specification
**Storage.** `attemptJournalStorage.ts`: `updateJournalSnapshot(update, database = DATABASE)`; thread into `openJournal`. Sweep database `ghostpay-sweep-attempt-journal`. Snapshot value = today's journal text (same codec and caps).

**Lock.** `SWEEP_JOURNAL_LOCK = 'ghostpay:durable-sweep-attempts:v1'` through `browserAttemptLocks()` (bounded 20 s, `duplicateAttemptJournal.ts:91-110`). Never nested with `ATTEMPT_JOURNAL_LOCK`: `Sweep.tsx` calls neither `sendViaWallet` nor `withAttemptJournal` (grep: none), so no ordering/deadlock exists; forbid nesting by comment and test. Lock body = one IDB transaction + synchronous mirror write only; no RPC, relayer or signing inside (JRNL-L1).

**Core (`sweepAttemptJournal.ts`), mirrors `updateBrowserJournal` (`duplicateAttemptJournal.ts:310-353`):**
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
`reconcile` per key (IDB = authority): IDB missing → adopt local (pre-upgrade or evicted IDB; never lose a lock). Same attempt (same `order`, or same `nonce` and local `expectedHash` ∈ IDB `{expectedHash}∪otherHashes`) → IDB wins. Different attempt: local resolved → IDB wins; local unresolved and IDB resolved → adopt local (old-build tab; re-blocks); both unresolved → throw `SweepJournalUnavailableError`. Legacy keeps `migrateLegacySweepJournal` rules (`:207-212`).

**`state.tsx`.**
- `beginSweepAttempt(attempt, replaces?): Promise<SweepLock>` — move the checks at `:145-159` unchanged into `op` against `base`; then set memory, notify. Any failure before commit: nothing recorded, throw. Mirror failure after commit: set `sweepJournalBroken`, **throw** (caller aborts before handoff; durable lock stays — fail closed).
- `resolveSweepAttempt(from, next): Promise<boolean>` — CAS (`sameLock`) inside `op`. On lock/IDB failure: durable record unchanged (still unresolved), set broken, return false. Safe because the pre-handoff record already carries `expectedHash` or `order`.
- New `abandonSweepAttempt(lock, previous?: SweepLock): Promise<void>` — CAS: stored == `lock` ⇒ restore `previous` (the lock replaced) or delete the key. Pattern: `removeUnsentAttempt` (`wallet.ts:615-620`). Failure ⇒ record stays.
- `discardSweepJournalAfterReview(): Promise<boolean>` — under the lock, delete IDB snapshot and both mirrors. If Locks/IDB are unavailable it returns false.
- `loadSweepAttempts`: also throw when an in-memory unresolved lock is replaced by a different attempt that is not its same-nonce successor. `getSweepAttempt`/hooks stay synchronous (advisory). `hydrate` additionally fires one `withSweepJournal(() => undefined)` to migrate and repair the mirror.

**`sweep.ts`.** `onBeforeHandoff?: (x) => void | Promise<void>`; new `onHandoffAbandoned?: () => Promise<void>`. At 262 and 681:
```
await i.onBeforeHandoff?.(x);
try { assertCurrent(); checkQuote?.(); } catch (e) { await i.onHandoffAbandoned?.().catch(() => undefined); throw e; }
// next statement is the network call; nothing may throw in between
```
**`Sweep.tsx`.** 311/384: `handoff.lock = await beginSweepAttempt(...)`; pass `onHandoffAbandoned: () => abandonSweepAttempt(handoff.lock, replaces)`; 323/334/393/434/546: `await`. `assertNoUnresolvedAttempt` stays as an early advisory check.

**State transitions.** `∅|resolved → unknown-after-handoff` (begin, durable) → handoff → `submitted` | stays `unknown-after-handoff` (throw/timeout/5xx/409/hash mismatch) | `refused` (relayer pre-broadcast only). Crash anywhere after begin: record stays `unknown-after-handoff`; "never handed off" is indistinguishable from "handed off", so it blocks until chain evidence (direct: receipt, same-nonce re-sign, or nonce final ⇒ `replaced`; relayed: `nonceUsed` or deadline+margin ⇒ `expired`). No new status.

### Ordering and atomicity guarantees
1. Two concurrent begins for one key: exactly one resolves; the other rejects `error.sweepState.pending`; one handoff.
2. Concurrent begins for different keys both succeed and both records persist.
3. No network call while the lock is held; handoff never starts before the IDB transaction `complete`.
4. A resolve never overwrites a lock it did not start from, and never drops another key.
5. Replacement: same nonce, CAS on the exact lock, >3 `otherHashes` refused (unchanged).
6. Tab killed between begin and resolve: reload in any tab shows the lock unresolved.

### Regression tests
`state.sweep.test.ts` (with `createMultiTabOrigin`, shared `fake-indexeddb` + locks):
- "two tabs, lagging mirror, same owner: one admission" — `allSettled` 1 fulfilled/1 rejected; send spy count 1.
- "lagging tab begin for owner2 keeps owner1 lock" — snapshot has both.
- "lagging resolve keeps other tab's new lock".
- "post-admission review change abandons": send count 0, key absent (or previous lock restored for re-sign).
- "send throws ⇒ stays unknown-after-handoff"; "relayer 503/409/timeout stays; 4xx pre-broadcast ⇒ refused".
- "upgrade: unresolved localStorage-only lock blocks begin and is copied to IDB".
- "no navigator.locks / IDB open error / blocked ⇒ begin rejects, no send".
INV-C08 probe (`interleavings.test.ts:389-409`): keep 402 as the documented mirror property; add after it `await expect(beginSweepAttempt({chainId:84532, owner, nonce:0, expectedHash:HASH_OTHER, status:'unknown-after-handoff'})).rejects…` from tab B with A's lock committed via the new API; retitle `[FIXED]`.

### Mutation controls
| Mutant | Killed by |
|---|---|
| admission reads `localStorage` instead of snapshot | two-tab same-owner (fails on current main) |
| lock request removed | two-tab barrier test |
| write built from mirror array | owner2-keeps-owner1 (fails on current main) |
| `durability` dropped / handoff before `oncomplete` | ordering spy test |
| abandon without CAS | abandon-vs-foreign-lock test |
| any post-handoff error releases | send-throws test |
| missing Locks degrades to sync path | fallback test |

### Integration tests
Playwright, one context, two pages, real IndexedDB and Web Locks, mocked RPC and relayer routes. Same stealth address armed in both, click both: assert exactly one `eth_sendRawTransaction` (or `POST /v1/sweep`) request, the other page shows `sweep.pendingBlocksSigning`/pending error; close page A before its response, reload B: lock still shown. Repeat with two different addresses: both sent, both locks present.

### Remaining risks and assumptions
- Old-build tabs still open write `localStorage` only; mitigated by the reconcile rule, not eliminated until they reload.
- A crash before handoff blocks a relayed address until deadline + margin (fail closed, by design).
- Browser support for Locks/IDB in private modes is **unverified**; behaviour there is refusal with the journal-unavailable message (new i18n key may be needed).
- Relayer-side per-owner in-flight dedupe was not inspected (**unverified**); the analysis relies on contract balance/allowance limits only.

**Coordinator additions.**
- Test seam: the new journal API takes an injectable access object (storage, lock manager, database name or IndexedDB factory), as `withAttemptJournal(…, access)` already does (`wallet.ts:619`), so two simulated tabs share one lock manager and one IndexedDB in one Vitest process. Without it the INV-C08 acceptance probe cannot drive production admission (MR-14).
- Ordering 7: `abandonSweepAttempt` may run only in the execution that committed the lock and only before the network-call statement; any error raised from or after that statement never abandons or resolves to `refused` (except the relayer pre-broadcast rule).
- Ordering 8: no `await` other than the IndexedDB transaction runs inside the sweep lock; signing, quote, simulation and RPC reads stay outside.

<!-- P2 -->

<!-- P3 -->

<!-- P4 -->

<!-- P5 -->

## FABLE-P6 — Fresh-scan floor clamp is safe; retry pin is an unbounded, invisible liveness cost (`FABLE-INV-06`)
| Field | Value |
|---|---|
| Severity | **Q1 Low** — no record is dropped; worst case a quarantined payment's re-verification is deferred to the next anchored resume. **Q2 Medium (availability/metadata)** — a record that never re-verifies holds the checkpoint at `h` on every resume; once `h..head` exceeds the per-run budget, payments past that horizon are not discovered (visibly, via `limitReached`). Testnet beta, fail-closed, no wrong credit. |
| Decision | **Q1: ACCEPT_DOCUMENTED_LIMIT** (proof below) + non-blocking hardening R1. **Q2: FIX_BEFORE_BETA** for visibility only (R2: surface the pin); pin itself stays. User dismissal: **POLICY_CLARIFICATION_NEEDED**, default = no dismissal, pin retained. |
| Owner / boundary | Core-scanner owner: `apps/web/src/lib/scanClient.ts`, `apps/web/src/views/Scan.tsx`. Vault owner: `packages/ux-vault/src/reconciliation-portable.ts` (the logic is here; `apps/web/src/lib/reconciliationVault.ts:6` only re-exports). Out of scope: INV-C05 fix, LATE-M1 redo, stopped products. |
| Affected source | `scanClient.ts:276,613-623,641-644,663,782-819,899-906,957-966`; `reconciliation-portable.ts:1066-1096,1099-1109,1201-1206`; `Scan.tsx:89,259-266,328,489-492,509`; `packages/chain-adapters/src/logs.ts:482-513`; `packages/chain-adapters/src/rpc.ts:187,308` |

**Coordinator verification (all confirmed at current head):** logic lives in ux-vault (`reconciliationVault.ts:1-6` re-exports `@ghostpay/ux-vault/portable`); fresh pages skip below-`from` quarantined records and resumed pages request them (`reconciliation-portable.ts:1085-1086,1096`); linked records are replayable unconditionally, unlinked ones only while a candidate invoice exists (`reconciliation-portable.ts:1073-1074`), and `removeInvoice` edits registrations only (`:1201-1206`); retry clamp then floor clamp (`scanClient.ts:797-798`); anchorless cursors at `scanClient.ts:799-800,818` and fresh `{ nextBlock: start }` (`Scan.tsx:259-265`); in-document-only CAS with the residual cross-tab race conceded in code (`scanClient.ts:957-966`); lowercase-only hash validation in the production RPC client (`rpc.ts:187,306-309`).

### Requirement and counterexample check
R: a possibly-valid incoming payment recorded in the vault must never become permanently unretried without an explicit, visible state.

Facts:
- Checkpoint is one slot per `(chainId, keyId)` (`scanClient.ts:936,957-966`); no range key, no merge. A fresh scan passes `checkpointSeen: checkpoint ?? null` (`Scan.tsx:328`), owns the slot and **overwrites** it (`scanClient.ts:658-663`), including with a start above the old checkpoint (`Scan.tsx:259-265`: `resume` unticked ⇒ `cursor = {nextBlock: start}`).
- Quarantine is persisted in the encrypted vault as `evidenceStatus: 'unverified-at-scan'` (`reconciliation-portable.ts:1099-1109`); independent of the checkpoint.
- The vault never emits the questioned call: for `!page.resumed` a record with `height < page.from` is skipped unless it lacks depth (`:1078-1086`). So `retryFrom(h)` with `h < floor ∧ h ≤ finalizedThrough ∧ !resumed` does not occur from the shipped consumer; `scanClient.ts:620` is defence in depth for the same rule.
- A later resumed run does emit `retryFrom(h)` for `h < page.from` (`:1085`, `resumed` true), `:620` lowers `persistenceFloor` to `h`, `persistable` saves `next = h` anchored at `h-1` (`:797-798,808-819`).

No counterexample found for anchored checkpoints. One conditional gap: `resumed` is inferred from `p.cursor.last !== undefined` (`scanClient.ts:613`), not from caller intent.

### Root cause (or proof that none exists)
Q1: none for safety. The clamp is intentionally scoped ("fresh scan does not revisit below its start"; characterised at `reconciliationVault.invoices.test.ts:738-740`). Gap: an **anchorless** stored checkpoint makes a true resume look fresh, suppressing below-cursor retries for that run. Anchorless checkpoints arise when (a) a fresh scan processes no block, e.g. start > head (`logs.ts:482,513` → `persistable` returns the cursor unchanged, `scanClient.ts:799-800`); (b) `getBlock(height)` returns null without a second provider (`:818`); (c) `nextBlock 0` (`:806`, harmless); (d) INV-C05: `parseCursor` drops a non-lowercase hash (`:899-904`). (d) is latent only: the production RPC client rejects non-lowercase hashes (`rpc.ts:187,308`).

Q2: `replayable` (`reconciliation-portable.ts:1070-1071`) has no terminal state except re-verification, block replacement, or (unlinked only) invoice removal (`:1201-1206`). `retryHeight` is exempt from the A5 "one replay" rule that bounds `checks.failed` (`scanClient.ts:795` vs `:797`). `ScanResult` does not expose the pin, so the UI cannot explain it.

### Minimized failing trace (or proof sketch)
**Q1 proof sketch.** Let P be a live-scan record at `h`, `unverified-at-scan`, replayable.
1. Fresh scan at `S > h`: vault skips P (`:1085`); checkpoint becomes `C' ≥ S`. P is unchanged in the vault (no write path in `:989-1094` deletes a record; status only moves to `unverified`/`invalidated`).
2. Next run from the stored checkpoint with `last` set: `resumed = true`; every page emits `retryFrom(h)`; saved checkpoint = `{nextBlock: h, last: h-1}`.
3. Following run starts at `h`, re-observes P.
Non-resumed completeness: `page.from = pageFrom ≥ persistenceFloor` always (`scanClient.ts:369-374`), so any non-resumed retry is `≥ persistenceFloor` or `> finalizedThrough` (then `:620` lowers the floor). Line 798 therefore never discards a vault-emitted retry. ∎

**Q1 gap trace (deferred, not lost).** Checkpoint `{400, last}`; P quarantined at 300. User unticks Resume, enters 99999999 (> head). Slot becomes `{nextBlock: 99999999}` (no anchor). Every later "resume" has `resumed = false`; P is never retried until head passes that block or the user clears the checkpoint. P stays visible as unverified (UI rendering unverified).

**Q2 trace.** P verified at 300, then quarantined; provider can no longer verify it (pruned receipts, changed RPC; or a wrong-view-tag record, which only a deep scan can re-observe — the `:1004-1005` excuse applies only while still `verified-at-scan`). Every resume: `retryFrom(300)` → checkpoint 300 → next run re-reads `300..head` and re-queries P's transaction. A fresh scan from higher advances the slot, and the next resume moves it back to 300.

### Required invariant
- **SI-P6-a (no silent drop):** a replayable `unverified-at-scan` record is never deleted or excused by checkpoint movement; only verification, confirmed block replacement, or an explicit recorded user act ends its retry obligation.
- **SI-P6-b (resume classification):** a run whose cursor was taken from the stored checkpoint is `resumed`, with or without an anchor.
- **SI-P6-c (floor monotonicity):** `persistenceFloor` only decreases within a run; a saved checkpoint is `≥ persistenceFloor` and `≤` the lowest outstanding retry height.
- **SI-P6-d (visible pin):** whenever a run ends with a retry height below its fetched position, the result reports that height and the UI states it.

### Alternatives considered
| Option | Safety | Liveness/UX | Privacy/metadata | Complexity | Verdict |
|---|---|---|---|---|---|
| Keep pin, no change | Holds | Unexplained restarts; horizon stall | Repeated fixed-start range + same-tx lookups | 0 | Reject (invisible) |
| Keep pin + surface it (R2) | Holds | Explained; user can fix RPC / deep scan / remove invoice | Unchanged | Small | **Adopt for beta** |
| Pin + user hold (R3) | Holds if recorded, reversible, never credits | Bounded | Stops repeats | Medium, schema field | Owner policy |
| Automatic retry cap → `unresolved` | Record kept, but obligation ends with no user act | Bounded | Good | Medium | Reject for beta |
| Time-based expiry | Same, clock-dependent | Bounded | Good | Medium | Reject |
| Lower floor for fresh scans too | Holds | Fresh manual range dragged back; contradicts `:738` test | Worse | Small | Reject |

### Repair specification (or exact documented-limit wording)
**R1 (Q1, non-blocking, scanner owner).** Add `readonly resumed?: boolean` to `ScanParams`; `scanClient.ts:613` becomes `p.resumed ?? p.cursor.last !== undefined`. `Scan.tsx` passes `resumed: (resume || append) && checkpoint !== undefined`. No vault change.

**R2 (Q2, before beta, scanner owner).** Add `pinnedAt?: bigint` to the scan result = final `retryHeight` when defined. `Scan.tsx` shows a warn notice (new i18n key `scan.pinned`): "A payment recorded at block {block} could not be re-verified. Scans restart from that block until it verifies, its block is replaced, or its invoice is removed. Try a different RPC, or a deep scan if it was found by one." Suppress auto-rescan re-arm while `pinnedAt` is set (stops unattended repetition).

**R3 (POLICY_CLARIFICATION_NEEDED; default: not built).** Owner question: "May a seller explicitly stop automatic retries for a once-verified payment that no longer verifies, leaving it visible as unverified, never credited, still reserving its invoice, with 'retry now' restoring the pin — and does this apply to linked payments?" If yes: optional `retryHeldAt?: number` on `VaultRecord`; `replayable` returns false while set; cleared on any verifying observation or user undo; exported/imported with the record.

**Documented limit (SECURITY_FINDINGS, new row `SCAN-PIN-1`, Medium availability, Accepted):** "A previously verified payment that can no longer be verified keeps the scan checkpoint at its block. Each resumed scan re-reads from there and repeats that payment's lookups at the RPC. Nothing is credited or dropped. A scan started from a typed block does not revisit earlier quarantined payments; the next resumed scan does."

### Ordering and atomicity guarantees
Vault write (`change`, CAS) completes before `retryFrom` is invoked (`:1095-1096`); `retryFrom` runs before `persistable` in the same page (`scanClient.ts:614-641`); slot write is read-compare-write in one synchronous step (`:659-663`). R1/R2 add no new write. R3's hold must be written inside the same CAS as status changes.

### Regression tests
- `scanClient.checkpoint.test.ts` — "R1: an anchorless stored checkpoint resumed explicitly honours a retry below the cursor": cursor `{nextBlock: 500n}`, `resumed: true`, `onPageMatches` calls `retryFrom(300n)` (≤ finalizedThrough) ⇒ saved `nextBlock === 300n`, `last.number === 299n`.
- same file — "fresh scan never saves below its start": no `resumed`, same retry ⇒ saved `nextBlock >= 500n`.
- same file — "R2: reports pinnedAt": result `pinnedAt === 300n`; absent when no retry.
- `reconciliationVault.replay.fuzz.test.ts` — "fresh-then-resumed recovers": quarantine at 300; page `{from:1000, resumed:false}` ⇒ asks `[]`, record still `unverified-at-scan`; page `{from:1050, resumed:true}` ⇒ asks `[300]`.
- `Scan.test.tsx` — notice rendered with block; auto-rescan not armed.

### Mutation controls
- `:613` → `false` constant ⇒ killed by R1 test 1. `→ true` ⇒ killed by test 2.
- delete `:798` ⇒ killed by test 2.
- delete `resumed ||` at `:620` ⇒ killed by R1 test 1.
- vault `:1085` drop `!page.resumed` ⇒ killed by existing `invoices.test.ts:738-740`.
- Negative control: characterisation `:369-396` must still pass unchanged (pin retained).

### Integration tests
`Scan.autoRescan.test.tsx`: quarantined record + fresh scan above it + resumed run ⇒ stored checkpoint `nextBlock` equals the record's block, notice shown, third run verifies and notice clears.

### Cross-tab checkpoint CAS
**Verdict: limit (safe, conditional on SI-P6-b).** The slot write is compare-and-swap only within one document (`scanClient.ts:957-966`; the code comment there concedes a stale cross-tab write can land) and the run's ownership check re-reads the same possibly stale cache (`:659-668`). So tab B can overwrite tab A's lower checkpoint (A's pin at `h`, or A's post-rollback position). This loses no observation, because the checkpoint is not the source of truth for either hazard:
- **Pin / quarantine:** held in the IDB vault (`reconciliation-portable.ts:1099-1109`) and re-derived on every page of every resumed run (`:1085,1096`), which lowers the slot to `h` again (`scanClient.ts:620,797`). If B is itself resumed it computes the same `retryFrom(h)` and saves `h`. If B is fresh above `h`, the outcome equals the single-tab fresh overwrite proved above.
- **Reorg anchor:** every saved cursor is self-consistent (`last = nextBlock-1`, `:808-819`). If B's stale cursor sits on a replaced fork, the next resume sees the hash mismatch and rolls back to genesis (`logs.ts:295-299`); if the reorg is above B's anchor, B's cursor is below it.
- **In-memory `pending` tail:** not vault-backed, but any tab scanning the same range derives the same `checks.pending` bound (`scanClient.ts:641-644,789`).

The single failure mode is the Q1 gap: a stale write of an **anchorless** cursor makes the next resume `resumed = false`, so the pin is not re-requested and an old-fork position is not detected. R1 closes the pin half. No `min(existing, proposed)` rule is recommended: it would block legitimate forward progress and contradict PRIV-06 F1 yielding. Moving the slot under the vault's IDB transaction is not warranted for beta. Test: `scanClient.checkpointOwnership.test.ts` — "a foreign higher write over a pinned checkpoint is pulled back by the next resumed run" (store pre-set to `{1000, last}`, `onPageMatches` calls `retryFrom(300n)` ⇒ saved `nextBlock === 300n`).

### Remaining risks and assumptions
- Unverified: whether the ledger UI visibly lists `unverified-at-scan` records; `fetchAnnouncements` behaviour for start > head; exact `candidate()` criteria (whether a third party can cheaply create a pinning record); what #742 changed for linked records.
- Linked pinned records have no release path short of `clearRecords` (`:1329`).
- Horizon stall depends on `maxAnnouncementsPerScan` (default 100,000, `scanClient.ts:150,423`).
- Anchorless checkpoint + replaced fork (cross-tab or single-tab) has no reorg detection on the next resume; pre-existing, out of P6 scope, route with INV-C05.
- INV-C05 fix makes gap (d) unreachable; R1 makes it irrelevant to this invariant.

**Coordinator addition to R2 (required).** A cursor above the head fetches no page, so `onPageMatches` and `retryFrom` never run and a run-derived `pinnedAt` stays empty (the Q1 gap trace). The notice must therefore also be derived from the vault: after every run, and on Scan view load, compute the lowest block of live-scan records that are `unverified-at-scan` and `replayable` (same predicate as `reconciliation-portable.ts:1073-1074`, exposed read-only by ux-vault) and show it whenever it lies below the stored checkpoint's `nextBlock`. Test: checkpoint `{ nextBlock: 99999999 }`, quarantined record at 300, resumed run fetches no page ⇒ notice still names block 300.


## 3. Preliminary model review — targeted corrections

Scope: `SYSTEM_MODEL.md`, `INVARIANTS.md`, `model/{types,transitions,invariants}.ts`. Corrections only; the model is not rebuilt. Each item names the gap class requested by the mission.

| ID | Gap class | Evidence | Correction for Antigravity | Linked |
|---|---|---|---|---|
| MR-01 | Circular verification; missing uncertainty state | `resolve_attempt_outcome` takes `outcome` and `canonicalBlockMatches` from the driver (`transitions.ts:666-686`); `INV-15` (`invariants.ts:256-264`) re-checks that same flag, so a wrong outcome classification (the `INV-C03` class) can never be detected. | Add a pure reference classifier over an abstract per-nonce chain view `{orig, repl[], latestNonce, providerLagging}` implementing the FABLE-P5 truth table, including the competing-replacement state. Drive production `resolveAttempt` with RPC fixtures generated from the same view and assert equality (differential test). Keep the input-driven action only for downstream-transition unit tests. | FABLE-P5 |
| MR-02 | Unrealistic persistence and atomicity | The model is one linearizable global state; `begin_sweep` writes and broadcasts in one step (`transitions.ts:824-877`); `crash_and_restart` keeps every sweep lock (`transitions.ts:923-962`); `SYSTEM_MODEL.md` §2 calls them "durable `localStorage` sweep locks". Browsers keep per-process `localStorage` caches with no storage mutex and flush writes to disk lazily, so cross-tab admission is not linearizable and very recent writes can be lost on a browser or OS crash (engine-specific timing unverified). | Model every `localStorage`-backed store (sweep journal, local scan checkpoint, attempt mirror) as `shared` plus a per-tab `cache`, with an explicit `sync_tab_cache(tab)` action and `crash_and_restart({ dropUnflushedLocalStorage })`. Model only IndexedDB transactions committed with `durability: 'strict'` under a Web Lock as linearizable and crash-durable. Restate `INV-20` and the `SYSTEM_MODEL.md` crash row accordingly. | FABLE-P1, FABLE-P6 |
| MR-03 | Missing financial (duplicate-effect) invariant | No state-level check of "at most one unresolved sweep lock per `(chainId, owner)`"; `begin_sweep` looks up the caller-supplied `action.key` (`transitions.ts:832`), so two keys for one owner are admitted. | Derive the key inside the transition as `${chainId}:${owner.toLowerCase()}`; add the FABLE-P1 admission invariant as a state check (replacement exception: direct, same nonce, `unknown-after-handoff`, at most 3 `otherHashes`); add mutant `disableSweepAdmissionCheck`. | FABLE-P1 |
| MR-04 | Missing states; invalid (over-atomic) transition | `SweepLockStatus` (`types.ts:160-167`) has no pre-handoff durable state; `begin_sweep` is one atomic write+broadcast. A crash between durable admission and handoff cannot be represented. | Split into admit → handoff → resolve actions with the FABLE-P1 states; a crash between admit and handoff leaves a blocking record that only chain evidence or confirmed review clears. | FABLE-P1 |
| MR-05 | Uncertainty lost across crash | `providerInvoked` is carried through `crash_and_restart` (`transitions.ts:923-944`) and gates `remove_unsent_attempt` (`transitions.ts:604-616`); production cannot observe after a reload whether the wallet received or approved the request. | On crash set every surviving `status: 'unknown'` record to `providerInvoked: true` (uncertain is treated as invoked), so only a confirmed `clear_attempt` removes it; `INV-12`/`INV-13` then cover the case. | INV-09/12/13 |
| MR-06 | False negatives (durability) | `INV-11` (`invariants.ts:213-223`) and `INV-14` (`invariants.ts:242-254`) exempt every record on crash; `INV-20` (`invariants.ts:311-319`) only checks the vault. | Narrow both exemptions to records with `prev.unsavedReturnedHash === true`; extend `INV-20` to committed attempts, observations and links, receipts, scanner checkpoint and (subject to MR-02) sweep locks. | — |
| MR-07 | Cross-session authorization invariant weaker than the transition | `INV-08` (`invariants.ts:176-189`) checks only clock bounds; it does not re-check approval id, revision, `aborted`, mount/presentation or chain match that `isApprovalValid` enforces (`transitions.ts:81-92`). No mutation toggle removes the revision check, so that regression passes every invariant. | `INV-08` must independently assert `appr.id === action.approvalId`, `appr.revision === prev.walletAuth.revision`, `!appr.aborted`, `mounted && presentationAllowed`, and `connectedChainId === invoice.chainId`; add mutant `disableApprovalRevisionBinding`. | — |
| MR-08 | Missing states; transition differs from production | `ModelScannerState` (`types.ts:141-146`) has no retry pin, resume flag, `finalizedThrough` or vault-readability (`LATE-M1`); `scan_page` refuses to move when `nextBlock < persistenceFloor` (`transitions.ts:715`), whereas production clamps `next` to `retryHeight` then up to `floor` (`scanClient.ts:797-798`). No invariant ties the checkpoint to unresolved quarantined observations. | Add the fields and an exact reference of `persistable`; add the FABLE-P6 checkpoint invariant. | FABLE-P6 |
| MR-09 | Over-atomic transition | `unlock_vault` (`transitions.ts:275-306`) is one step, so the scrypt window of `INV-C07` is unrepresentable. | Split into `unlock_vault_begin` (snapshot record) and `unlock_vault_finish`, allowing cross-tab `delete_vault` or replacement in between; add the FABLE-P3 invariant. | FABLE-P3 |
| MR-10 | Missing receipt-evidence invariants | `issue_bound_receipt` (`transitions.ts:784-822`) does not require `obs.linkedInvoiceDigest === inv.digest` and keys receipts by `${digest}:${txHash}`; `reorg_from` (`transitions.ts:725-748`) tombstones observations but never flags receipts; `INV-18` (`invariants.ts:286-299`) checks terms only; expiry uses wall clock (`transitions.ts:799-802`). | Per FABLE-P4: expiry basis and late-acceptance rule; one `txHash` binds at most one invoice digest across receipts; receipts whose settlement observation is tombstoned are flagged (model-only `evidenceInvalidated`) and never presented as valid. | FABLE-P4 |
| MR-11 | Missing financial conservation | `begin_payment_attempt` carries only `txDigest` (`types.ts:236-245`); sweeps carry no amounts, so the `INV-C02` calldata-guard gap and relayer-fee bounds are invisible to the model. | Add `{recipient, token, gross, fee, bufferWei, quotePreparedAtMs}` to payment actions and `{destination, gross, relayerFee, quotedMaxFee}` to sweeps; invariants: broadcast terms equal reviewed terms, relayer fee at most the quoted maximum, destination receives gross minus fee, buffer quote age below TTL at broadcast. | FABLE-P2 |
| MR-12 | False-positive risk | `INVARIANTS.md` states `INV-10` per `(chainId, account, actionKey)`; the check is global by `actionKey` (`invariants.ts:205-211`). | Compare the triple, or document that production `actionKey` already embeds chain and account (cite where). | — |
| MR-13 | Self-referential check | `INV-09` (`invariants.ts:191-198`) checks ordering inside the model's own effect list, which proves model self-consistency only. | Keep, label as model self-consistency; production evidence is the multi-tab barrier test (`interleavings.test.ts:82-131`) and the attempt-journal tests. | — |
| MR-14 | Probe does not exercise production admission | `INV-C08` (`interleavings.test.ts:389-409`) calls `readSweepAttempts`/`writeSweepAttempt` on an emulated lagging mirror; it never calls `beginSweepAttempt` (`state.tsx`) or the `Sweep.tsx` flow, so it demonstrates the harness property, not production behaviour. | After the FABLE-P1 repair the acceptance probe must drive the production admission API from two simulated tabs sharing one lock manager and one IndexedDB. | FABLE-P1 |

## 4. Implementation instructions for Antigravity

_Filled after all findings._

## 5. Acceptance criteria

_Filled after all findings._

## 6. Unresolved owner decisions

_Filled after all findings._

## 7. Remaining risks and external limitations

_Filled after all findings._
