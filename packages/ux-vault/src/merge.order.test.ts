import { describe, expect, it } from 'vitest';
import { type AddressBook } from './contacts.js';
import { mergeBooks } from './merge.js';
import { validateBook } from './schema.js';

type C = AddressBook['contacts'][number];
const X = 'a'.repeat(32);
const Y = 'b'.repeat(32);
const W = '0x' + '1'.repeat(40);
const Z = '0x' + '2'.repeat(40);
const c = (id: string, address: string, over: Partial<C> = {}): C => ({
  id, label: id === X ? 'Payee X' : 'Payee Y', address, network: 'eth', tags: [], note: '', createdAt: 100, updatedAt: 100, ...over,
});
const book = (...contacts: C[]): AddressBook => ({ contacts });
const byId = (b: AddressBook, id: string): C | undefined => b.contacts.find((x) => x.id === id);

// A backup in which contact X moved from W to Z, and a NEW contact Y now holds the address W that X vacated.
const local = book(c(X, W, { tags: ['local'] }));
const backup = book(c(Y, W, { tags: ['from-y'], updatedAt: 200 }), c(X, Z, { updatedAt: 200 }));

describe('mergeBooks does not depend on the order of the backup', () => {
  it('incoming: an address X vacates is free for the backup contact Y that holds it, in either order', () => {
    for (const incoming of [backup, book(...[...backup.contacts].reverse())]) {
      const { book: merged, report } = mergeBooks(local, incoming, { mode: 'merge', onConflict: 'incoming' });
      expect(byId(merged, X)?.address).toBe(Z);
      expect(byId(merged, Y)).toMatchObject({ address: W, tags: ['from-y'] });
      // Y's tags are Y's own: they are not folded into X, which no longer holds W.
      expect(byId(merged, X)?.tags).toEqual(['local']);
      expect(report.added).toEqual([Y]);
      expect(report.conflicts).toEqual([{ kind: 'address-changed', localId: X, incomingId: X, resolution: 'took-incoming' }]);
      expect(() => validateBook(merged)).not.toThrow();
    }
  });

  it('incoming: applies a chain of moves in dependency order without dropping the new holder', () => {
    const thirdId = 'c'.repeat(32);
    const target = '0x' + '3'.repeat(40);
    const before = book(c(X, W), c(Y, Z));
    const moves = [c(X, Z), c(Y, target), c(thirdId, W)];
    for (const incoming of [book(...moves), book(...moves.reverse())]) {
      const { book: merged } = mergeBooks(before, incoming, { mode: 'merge', onConflict: 'incoming' });
      expect(byId(merged, X)?.address).toBe(Z);
      expect(byId(merged, Y)?.address).toBe(target);
      expect(byId(merged, thirdId)?.address).toBe(W);
      expect(() => validateBook(merged)).not.toThrow();
    }
  });

  it('incoming: never permits a cycle to swap occupied addresses', () => {
    const before = book(c(X, W), c(Y, Z));
    const { book: merged } = mergeBooks(before, book(c(X, Z), c(Y, W)), { mode: 'merge', onConflict: 'incoming' });
    expect(merged).toEqual(before);
  });

  it('incoming: importing the same backup twice changes nothing the second time', () => {
    const once = mergeBooks(local, backup, { mode: 'merge', onConflict: 'incoming' }).book;
    expect(mergeBooks(once, backup, { mode: 'merge', onConflict: 'incoming' }).book).toEqual(once);
  });

  it('newer and local: X keeps W, so Y is the same payee as X and folds into it (unchanged rule 3)', () => {
    for (const onConflict of ['newer', 'local'] as const) {
      const { book: merged, report } = mergeBooks(local, backup, { mode: 'merge', onConflict });
      expect(merged.contacts).toEqual([{ ...c(X, W, { tags: ['local', 'from-y'] }) }]);
      expect(report.added).toEqual([]);
    }
  });
});
