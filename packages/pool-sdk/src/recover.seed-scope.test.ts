import { describe, expect, it } from 'vitest';
import { dep, POOL, synced, wd, withOther, withSeed } from './fixtures.testutil.js';
import { commitment, deriveNoteSecrets, nullifierHash, precommitment } from './notes.js';
import { recoverNotes } from './recover.js';

describe('recoverNotes seed scope', () => {
  it('does not mix seed identities across indices in one recovery', () => {
    const mirror = synced([
      dep(withSeed, 0, 1000n, 77n, 1n),
      dep(withOther, 1, 300n, 99n, 2n),
      dep(withSeed, 2, 700n, 88n, 3n),
    ], 3n);
    const expected = recoverNotes(withSeed, mirror, 4);
    let accesses = 0;
    const actual = recoverNotes((f) => (++accesses === 1 ? withSeed : withOther)(f), mirror, 4);
    expect(accesses).toBe(1);
    expect(actual).toEqual(expected);
    expect(actual.notes.map((n) => n.index)).toEqual([0, 2]);
    expect(actual.nextIndex).toBe(3);
  });

  it('recovers the change note under the same seed scope', () => {
    const original = deriveNoteSecrets(withSeed, 31337, POOL, 0);
    const change = deriveNoteSecrets(withSeed, 31337, POOL, 3);
    const mirror = synced([
      dep(withSeed, 0, 1000n, 77n, 1n),
      wd(nullifierHash(original.nullifier), 400n, commitment(600n, 77n, precommitment(change)), 2n),
    ], 2n);
    let accesses = 0;
    const actual = recoverNotes((f) => (++accesses === 1 ? withSeed : withOther)(f), mirror, 4);
    expect(accesses).toBe(1);
    expect(actual).toEqual(recoverNotes(withSeed, mirror, 4));
    expect(actual.notes[0]?.spent).toBe(true);
    expect(actual.notes[1]).toMatchObject({ index: 3, value: 600n, spent: false, ...change });
    expect(actual.nextIndex).toBe(4);
  });

  it('rejects an invalid scan bound before opening the seed scope', () => {
    const mirror = synced([], 1n);
    let accesses = 0;
    expect(() => recoverNotes((f) => { accesses++; return withSeed(f); }, mirror, 0)).toThrow(/maxIndex/);
    expect(accesses).toBe(0);
  });
});
