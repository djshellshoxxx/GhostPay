import { describe, expect, it } from 'vitest';
import type { SweepLock } from './sweep';
import { MAX_SWEEP_ATTEMPTS } from './sweepAttemptJournal';
import { encodeSalvagedJournal, salvageSweepJournal } from './sweepJournalSalvage';

const owner = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
const lock = (n: number, status: SweepLock['status']): SweepLock => ({ chainId: 84532, owner: owner(n), nonce: n, expectedHash: hash(n), status });
const journal = (...records: readonly string[]): string => `[${records.join(',')}]`;
const text = (l: SweepLock): string => JSON.stringify(l);
/** Raw text of a lock for owner 3 with `nonce` and `tail` spliced in; the caller picks what makes it unreadable. */
const raw = (nonce: string, tail = ''): string =>
  `{"chainId":84532,"owner":"${owner(3)}","nonce":${nonce},"expectedHash":"${hash(3)}","status":"submitted"${tail}}`;

describe('salvageSweepJournal keeps every readable lock when one record is unreadable', () => {
  const A = lock(1, 'unknown-after-handoff');
  const B = lock(2, 'submitted');

  // Each record is unreadable to the journal's decoder and also makes the strict JSON parser refuse the WHOLE text.
  it.each([
    ['a negative number', raw('-1')],
    ['a fraction', raw('1.5')],
    ['an exponent', raw('1e3')],
    ['a number above 2^53-1', raw('9007199254740993')],
    ['a repeated key', raw('3', ',"status":"included"')],
    ['a __proto__ key', raw('3', ',"__proto__":{}')],
    ['nesting deeper than the strict parser allows', raw('3', ',"x":[[[[[[[[1]]]]]]]]')],
  ])('%s', (_name, bad) => {
    expect(salvageSweepJournal(journal(text(A), bad, text(B)))).toEqual([A, B]);
  });
});

describe('salvageSweepJournal record splitting', () => {
  const A = lock(1, 'unknown-after-handoff');
  const B = lock(2, 'submitted');

  it('keeps a well-formed journal whole, in order, whatever the whitespace', () => {
    expect(salvageSweepJournal(` \n[ ${text(A)} ,\n${text(B)} ]\r\n`)).toEqual([A, B]);
  });

  it('never splits inside a string: quotes, brackets, commas and escapes in an unreadable record leak no lock', () => {
    const decoy = text(lock(9, 'submitted'));
    const bad = JSON.stringify({ note: `\\",${decoy}],[${decoy}\\\\` });
    expect(salvageSweepJournal(journal(text(A), bad, text(B)))).toEqual([A, B]);
  });

  it.each([
    ['not an array', `{"a":[${text(A)}]}`],
    ['not closed', `[${text(A)},${text(B)}`],
    ['a closing brace with no opener', `[${text(A)}},${text(B)}]`],
    ['text after the array', `[${text(A)}]x`],
    ['text before the array', `x[${text(A)}]`],
    ['empty text', ''],
  ])('has nothing separable to keep when the text is %s', (_name, rawText) => {
    expect(salvageSweepJournal(rawText)).toEqual([]);
  });

  it('judges a record with a missing comma unreadable, and keeps the readable ones beside it', () => {
    expect(salvageSweepJournal(`[${text(A)},${text(lock(3, 'submitted'))}${text(lock(4, 'submitted'))},${text(B)}]`)).toEqual([A, B]);
  });
});

describe('salvageSweepJournal journal cap', () => {
  it('preserves every distinct hash for one owner nonce across copies, preferring a submitted transaction', () => {
    const first = { ...lock(1, 'unknown-after-handoff'), otherHashes: [hash(2)] };
    const submitted = { ...lock(1, 'submitted'), expectedHash: hash(3), otherHashes: [hash(2)] };
    const kept = salvageSweepJournal(journal(text(first)), journal(text(submitted)), journal(text(first)));
    expect(kept).toEqual([{ ...submitted, otherHashes: [hash(2), hash(1)] }]);
    expect(JSON.parse(encodeSalvagedJournal(kept))).toEqual(kept);
  });

  it('refuses recovery when all pending hashes for one nonce cannot fit without losing evidence', () => {
    const first = { ...lock(1, 'submitted'), otherHashes: [hash(2), hash(3), hash(4)] };
    const next = { ...lock(1, 'unknown-after-handoff'), expectedHash: hash(5) };
    expect(() => salvageSweepJournal(journal(text(first)), journal(text(next)))).toThrow();
  });

  it('never puts an unrelated owner nonce in the replacement hash list', () => {
    const first = lock(1, 'unknown-after-handoff');
    const different = { ...first, nonce: 2, expectedHash: hash(2) };
    expect(salvageSweepJournal(journal(text(first)), journal(text(different)))).toEqual([first]);
  });

  it('keeps every unresolved lock when more than the journal cap are readable, dropping resolved ones first', () => {
    const resolved = Array.from({ length: MAX_SWEEP_ATTEMPTS }, (_v, i) => lock(i + 1, 'included'));
    const pending = [lock(1001, 'submitted'), lock(1002, 'unknown-after-handoff')];
    const kept = salvageSweepJournal(journal(...[...resolved, ...pending].map(text)));
    expect(kept).toHaveLength(MAX_SWEEP_ATTEMPTS);
    expect(kept).toEqual(expect.arrayContaining(pending));
    expect(kept.filter((l) => l.status === 'included')).toEqual(resolved.slice(2));
    expect(() => encodeSalvagedJournal(kept)).not.toThrow();
  });

  it('never drops an unresolved lock to fit the cap: too many pending means the discard is refused', () => {
    const pending = Array.from({ length: MAX_SWEEP_ATTEMPTS + 1 }, (_v, i) => lock(i + 1, 'submitted'));
    const kept = salvageSweepJournal(journal(...pending.map(text)));
    expect(kept).toEqual(pending);
    expect(() => encodeSalvagedJournal(kept)).toThrow();
  });
});
