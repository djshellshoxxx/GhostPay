# SP-D2: shielded-pool note-index nonreuse (design note)

Status: **proposal for owner decision**. Docs only: no code, schema, circuit or contract change. Experimental, dormant
feature; nothing here activates it. Author: Claude Code subagent for the lead, 2026-12-03. Source state: #816 candidate
(`packages/pool-sdk` at the head the lead integrates); open item 2 in
[`SHIELDED_PROVER_RECOVERY_20261202.md`](../handoffs/SHIELDED_PROVER_RECOVERY_20261202.md).

## 1. Problem

Each note's secrets come from the seed and a 32-bit **index**:
`deriveNoteSecrets(seed, chainId, pool, index)` (`packages/pool-sdk/src/notes.ts`, spec SP-SDK-1). Two notes that
share an index therefore share the same `nullifier`. The pool accepts one spend per nullifier hash, so
**reusing an index permanently loses the funds of whichever note is not spent first**. Recovery cannot repair this: once
the other note's nullifier is spent, the second note can never be spent.

Indices are assigned by the caller:

- Deposits use the index the client picks. The chain later shows it only through the deposit's `precommitment`.
- Change notes use `PrepareWithdrawArgs.newIndex`. The documented contract is "a never-used index, see
  `recoverNotes().nextIndex`".

`recoverNotes` (`recover.ts`) learns which indices are used only from the public log. It matches deposit
precommitments, then follows each spent note's `Withdrawn.newCommitment` to its change note.
`prepareWithdrawal` (`flows.ts`) adds partial guards: it refuses a change index whose nullifier is already spent, that
matches a ragequit, or that already holds a deposit.

## 2. When an index can be reused today

| # | Situation | Why the existing checks miss it |
|---|---|---|
| R1 | A withdrawal or deposit was prepared, proved or submitted but is **not yet mined or synced**. The client restarts, crashes or retries with a fresh `recoverNotes()`. | The in-flight index has no public trace yet, so `nextIndex` hands it out again. |
| R2 | **Stale restore.** A backup of the note store or seed is restored on a device whose latest operations happened after the backup. | Same as R1 for unmined work; for mined work, see R4. |
| R3 | **Two devices share one seed** and allocate concurrently. | Each device's `nextIndex` reflects only what it has synced. |
| R4 | An index above the recovery **scan window** (`maxIndex = 200`) is in use. | `recoverNotes` never derives it, so `nextIndex` can be lower than a used index. |
| R5 | A **zero-value change note** occupies an index. | `recoverNotes` marks it used (correct), but `prepareWithdrawal`'s own guard cannot see it. A change later written to that index is also skipped by recovery. A probe confirmed this case is not recovered (handoff item 2). |
| R6 | A caller passes a **wrong `newIndex`** (a bug, or a UI that skips `recoverNotes`). | Only deposit, spent and ragequit collisions are checked. |

R1 to R3 are ordinary failures for a browser wallet: closed tabs, crashes, restored backups, a phone plus a laptop.
They are the main risk. R4 to R6 come from limits of the current implementation.

## 3. Requirements

1. **N1 (MUST).** Never derive spendable secrets that another note, past or concurrent, already uses.
2. **N2 (MUST).** Every note stays recoverable from the seed and the chain alone (SP-SDK-1), including after a stale
   restore or on a fresh device.
3. **N3 (MUST).** Every existing v1 note record, seed backup and derivation stays openable and recoverable
   (sole-copy rule; see pool-sdk DEVIATIONS 12).
4. **N4 (SHOULD).** No new public metadata that links notes, devices or the user. Index choices are private; the chain
   sees only commitments and nullifier hashes.
5. **N5 (SHOULD).** Bounded recovery cost, with an honest completeness status (overlaps SP-D3).

## 4. Options

### O1. Derive the change secrets from the parent note (recommended for change notes)

Derive a change note's secrets from the note it spends, not from a counter, for example:
`changeSecrets = HKDF-Expand(poolSeed, "c" || be256(parent.nullifier), …)` in a new **v2 change domain**. The exact
encoding would be fixed in review with test vectors.

- **Removes R1 to R6 for change notes.** A parent note can be spent once on chain, so its change secrets are unique.
  A retried or duplicated preparation for the same parent yields the same change note. At most one of those
  transactions can be mined, because they spend the same parent nullifier.
- **Recovery becomes direct.** For each spent note, derive one candidate and compare it with `w.newCommitment`. That is
  O(1) per spend, with no scan window for change chains, and the R5 skip rule disappears.
- **Costs.**
  - It changes the derivation format, so it needs new test vectors and a pinned domain separator.
  - `NoteRecord` needs a way to locate a v2 change note. A parent reference, or "derived from note X", replaces `index`
    for those notes. That is a store-schema decision: v1 records must still open (N3).
  - Recovery must try v2 first and then the v1 scan, so that existing v1 change notes are still found.
- No contract or circuit change: the circuit already takes `newNullifier`/`newSecret` as private inputs.

### O2. Durable reservation journal plus gap policy (needed for deposits under any option)

Deposits have no parent, so they keep a counter.

- **Journal.** Before deriving deposit secrets, write a reservation `{index, purpose, createdAt, state}` to the
  encrypted note store. `state` is `reserved → submitted(txHash) → mined | abandoned`. `nextIndex` becomes
  `max(chain-recovered, journal high-water) + 1`.
- **Indices are never released.** An abandoned reservation stays used; gaps are acceptable. This removes R1 on a single
  device.
- **Restore gap (R2).** After any restore, or a recovery without the journal, start allocating at
  `max(recovered, backup high-water) + G`, where `G` is the restore gap (proposed 20). Require a complete sync before
  the first allocation.
- **Gap-limit scan (R4, N5).** Replace the fixed `maxIndex` with "scan until `G` consecutive unused indices past the
  highest used index", the same idea as wallet gap limits. Report `complete: false` when a resource cap stops the scan
  (shared with SP-D3).
- **Multi-device (R3).** Out of scope for beta, documented as unsupported. Long term, either reserve disjoint
  per-device ranges (for example `index = slot·2^20 + n`, with the slot stored in the seed backup), or extend O1-style
  derivation to deposits using a random 32-bit index with a wider scan. The first leaks nothing on chain; the second
  costs recovery work.

### O3. Recovery-layer rescue only

Let `recoverNotes` match change commitments at indices it has already used (drop the `used.has(j)` skip) and report
duplicates. This makes R5 notes visible. It **cannot** make them spendable once a sibling with the same nullifier is
spent, so it fails N1. It is useful only as a diagnostic, and depends on the SP-D3 duplicate and conflict design.

### O4. Status quo plus stronger caller checks

Keep counters and add more `prepareWithdrawal` guards. This cannot see in-flight or other-device use (R1 to R3), so it
does not meet N1.

## 5. Recommendation

| Notes | Approach |
|---|---|
| Change notes | **O1**: v2 parent-bound derivation. It removes the whole class of change-index reuse. |
| Deposits | **O2**: journal with never-released indices, a restore gap, and a gap-limit scan with completeness status. |
| Multi-device | Unsupported for beta, stated in the UI and docs. |
| Diagnostic | O3 as a read-only "possible duplicate note" warning, once SP-D3 lands. |

Keep the current `prepareWithdrawal` guards as defence in depth.

Order of work:

1. O2 journal and restore gap, since deposits need them anyway.
2. O1 v2 change derivation, with dual-mode recovery.
3. Gap-limit scan and completeness status (with SP-D3).
4. The O3 diagnostic.

## 6. Owner decisions needed

1. **D-SP2-a.** Accept a v2 change-derivation domain (O1) and the matching `NoteRecord` locator for v2 change notes.
   This is a store-format change; v1 import stays unchanged.
2. **D-SP2-b.** The restore gap `G` and the gap-limit scan policy (proposed 20), and whether a recovery that is not
   known to be complete may allocate at all.
3. **D-SP2-c.** Multi-device: declare it unsupported for beta, or fund per-device ranges now.
4. **D-SP2-d.** Whether the journal lives only in the encrypted local store (sole copy, covered by the restore gap) or
   is also included in the encrypted backup export.

## 7. Verification plan (for the implementation PR, not done here)

- **Derivation.** Golden vectors for v2 change derivation and the domain separator. A test that v1 vectors are
  unchanged.
- **Regressions from the existing probe.** Change at a reused zero-change index (R5). A crash between prepare and mine
  followed by recovery (R1). A stale-backup restore (R2). A used index above 200 (R4). Each must show no nullifier
  collision and full recovery.
- **Model tests.** Seeded model-based tests that interleave prepare, crash, restore, mine and re-sync, extending
  `recovery.adversarial.test.ts`. Invariant: no two live or spent notes share a nullifier; every mined note is
  recovered from seed plus chain.
- **Local chain.** Partial withdrawal, crash before mine, restore from an older backup, then a second withdrawal: both
  change notes are spendable.
- **Compatibility.** Every committed v1 fixture and backup (including the legacy 65,537-record and 2048-byte-seed
  regressions) still opens and recovers.

## 8. Non-goals

- No change to the pool contract, the circuits or public events.
- No hosted index service or any other server-side state.
- No activation, release or user-facing claim.
