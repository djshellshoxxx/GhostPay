/** Writes what the chain shows into the vault: one note per commitment, and state only forward. */
import type { NoteState, PoolNote, Vault } from '@ghostpay/external-pools';
import { withVault } from './locks.js';
import { decodeNoteData } from './note-data.js';

/** `exiting` is never written by this package; a vault from elsewhere may hold it. `lost-sync` is left to the user. */
const RANK: Record<NoteState, number> = { pending: 0, confirmed: 1, exiting: 2, exited: 3, ragequit: 3, 'lost-sync': -1 };

export const isFinished = (s: NoteState): boolean => s === 'exited' || s === 'ragequit';

const advances = (from: NoteState, to: NoteState): boolean => from !== 'lost-sync' && !isFinished(from) && RANK[to] > RANK[from];

function sameDeposit(a: PoolNote, b: PoolNote): boolean {
  if (a.routeId !== b.routeId || a.chainId !== b.chainId) return false;
  const x = decodeNoteData(a.adapterData);
  const y = decodeNoteData(b.adapterData);
  return x.pool === y.pool && x.commitment === y.commitment;
}

/** Moves a stored note forward; anything else is ignored. @returns whether it moved. */
export function advanceNote(vault: Vault, noteId: string, to: NoteState): Promise<boolean> {
  return withVault(vault, async () => {
    const note = await vault.getNote(noteId);
    if (note === undefined || !advances(note.state, to)) return false;
    await vault.setState(noteId, to);
    return true;
  });
}

/**
 * Stores a note found on chain, or advances the stored note of the same deposit, whatever id that one has: recovery
 * without logs cannot know the log index that {@link PoolNote.noteId} was first computed from.
 *
 * @returns The stored id and state, and whether anything was written.
 */
export function storeNote(vault: Vault, found: PoolNote): Promise<{ noteId: string; state: NoteState; changed: boolean }> {
  return withVault(vault, async () => {
    const old = (await vault.listNotes()).find((n) => sameDeposit(n, found));
    if (old === undefined) {
      await vault.putNote(found);
      return { noteId: found.noteId, state: found.state, changed: true };
    }
    if (!advances(old.state, found.state)) return { noteId: old.noteId, state: old.state, changed: false };
    await vault.setState(old.noteId, found.state);
    return { noteId: old.noteId, state: found.state, changed: true };
  });
}
