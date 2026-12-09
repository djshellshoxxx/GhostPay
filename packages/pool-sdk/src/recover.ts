import { fail } from './errors.js';
import { commitment, deriveNoteSecrets, noteCommitment, nullifierHash, precommitment, type Note, type NoteSecrets, type WithSeed } from './notes.js';
import type { SyncedPool, WithdrawEvt } from './sync.js';

/** Result of {@link recoverNotes}. */
export interface RecoveredNotes {
  /** Every note found (spent or not), zero-value change notes excluded. */
  readonly notes: Note[];
  /** First derivation index that is unused (use for the next deposit or change note). */
  readonly nextIndex: number;
}

/** Unused derivation indices that must follow the highest used index before recovery stops (GPZK-04). */
export const RECOVERY_GAP = 20;
/** Most derivation indices one recovery scans (work bound); notes past it fail with `RECOVERY_INCOMPLETE`. */
export const RECOVERY_SCAN_LIMIT = 65_536;

/** Scan tuning for {@link recoverNotes}. */
export interface RecoverOptions {
  /** Unused indices required past the highest used one (default {@link RECOVERY_GAP}). */
  readonly gap?: number;
  /** Ceiling on scanned indices, `maxIndex..RECOVERY_SCAN_LIMIT` (default {@link RECOVERY_SCAN_LIMIT}). */
  readonly scanLimit?: number;
}

/**
 * Rebuilds all of the user's notes from the seed and the chain after wiping local state (SP-SDK-1).
 *
 * Finds deposits by their `precommitment`, then follows each spent note's `Withdrawn.newCommitment` to
 * its change note (value = old value - withdrawn value) among the derived indices.
 *
 * @param withSeed Scoped seed accessor.
 * @param synced Synced pool mirror.
 * The scan covers at least `maxIndex` indices and keeps extending until `gap` unused indices follow the highest used
 * one (GPZK-04: a fixed window silently dropped notes past it and returned an index already in use as `nextIndex`).
 * Indices allocated out of order with a larger hole than `gap` are not found; pass a larger `gap` for those.
 *
 * @param withSeed Scoped seed accessor.
 * @param synced Synced pool mirror.
 * @param maxIndex Minimum number of derivation indices to scan (default 200).
 * @param opts Gap and work bound, see {@link RecoverOptions}.
 * @throws PoolSdkError `RECOVERY_INCOMPLETE` if notes continue up to `scanLimit` (never a possibly used `nextIndex`).
 * @security Returned notes hold spending secrets.
 */
export function recoverNotes(withSeed: WithSeed, synced: SyncedPool, maxIndex = 200, opts: RecoverOptions = {}): RecoveredNotes {
  const gap = opts.gap ?? RECOVERY_GAP;
  const scanLimit = opts.scanLimit ?? RECOVERY_SCAN_LIMIT;
  if (!Number.isInteger(maxIndex) || maxIndex < 1) fail('INVALID_INPUT', 'maxIndex must be >= 1');
  if (!Number.isInteger(gap) || gap < 1) fail('INVALID_INPUT', 'gap must be >= 1');
  if (!Number.isInteger(scanLimit) || scanLimit < maxIndex || scanLimit > RECOVERY_SCAN_LIMIT) fail('INVALID_INPUT', 'scanLimit out of range');
  // One seed access for the whole scan: a rotating accessor must not mix seed identities across windows.
  return withSeed((seed) => {
    const scoped: WithSeed = (f) => f(seed);
    const derived: NoteSecrets[] = [];
    const byPre = new Map<bigint, number>();
    for (let limit = maxIndex; ; ) {
      for (let i = derived.length; i < limit; i++) {
        const s = deriveNoteSecrets(scoped, synced.chainId, synced.pool, i);
        derived.push(s);
        byPre.set(precommitment(s), i);
      }
      const { notes, maxUsed } = scanDerived(synced, derived, byPre);
      if (maxUsed + gap < limit) return { notes, nextIndex: maxUsed + 1 };
      if (limit >= scanLimit) fail('RECOVERY_INCOMPLETE', `notes continue up to the scan limit (${String(scanLimit)} indices)`);
      limit = Math.min(scanLimit, maxUsed + gap + 1);
    }
  });
}

/** One recovery pass over the indices derived so far. */
function scanDerived(synced: SyncedPool, derived: readonly NoteSecrets[], byPre: ReadonlyMap<bigint, number>): { notes: Note[]; maxUsed: number } {
  const spentBy = new Map<bigint, WithdrawEvt>();
  for (const w of synced.withdrawals) spentBy.set(w.spentNullifier, w);
  const ragequit = new Set(synced.ragequits.map((r) => r.commitment));

  const notes: Note[] = [];
  const used = new Set<number>();
  const visited = new Set<string>();
  const queue: Note[] = [];
  for (const d of synced.deposits) {
    const idx = byPre.get(d.precommitment);
    const s = idx === undefined ? undefined : derived[idx];
    if (idx === undefined || s === undefined) continue;
    queue.push({ chainId: synced.chainId, pool: synced.pool, index: idx, value: d.value, label: d.label, nullifier: s.nullifier, secret: s.secret });
  }
  for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
    const c = noteCommitment(n);
    const visitKey = `${String(n.index)}:${c.toString()}`;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);
    const nPre = precommitment(n);
    const leafIndex = synced.leafIndexOf(c);
    const w = spentBy.get(nullifierHash(n.nullifier));
    const spent = w !== undefined || ragequit.has(c) || synced.ragequits.some((r) => commitment(r.value, r.label, nPre) === r.commitment);
    used.add(n.index);
    notes.push({ ...n, ...(leafIndex >= 0 ? { leafIndex } : {}), spent });
    if (w === undefined) continue;
    const rem = n.value - w.value;
    if (rem < 0n) continue;
    for (let j = 0; j < derived.length; j++) {
      const s = derived[j];
      /* c8 ignore next */
      if (s === undefined || j === n.index) continue;
      if (commitment(rem, n.label, precommitment(s)) === w.newCommitment) {
        // A zero-value change note still consumed its index: never reuse it.
        if (rem === 0n) used.add(j);
        else {
          const nextKey = `${String(j)}:${w.newCommitment.toString()}`;
          if (!visited.has(nextKey)) {
            queue.push({ chainId: synced.chainId, pool: synced.pool, index: j, value: rem, label: n.label, nullifier: s.nullifier, secret: s.secret });
          }
        }
        break;
      }
    }
  }
  let maxUsed = -1;
  for (const idx of used) if (idx > maxUsed) maxUsed = idx;
  return { notes, maxUsed };
}
