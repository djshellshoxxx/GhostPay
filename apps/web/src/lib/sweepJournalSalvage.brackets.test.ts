import { describe, expect, it } from 'vitest';
import type { SweepLock } from './sweep';
import { salvageSweepJournal } from './sweepJournalSalvage';

const owner = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;
const hash = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;
const lock = (n: number, status: SweepLock['status']): SweepLock => ({
  chainId: 84532,
  owner: owner(n),
  nonce: n,
  expectedHash: hash(n),
  status,
});
const text = (l: SweepLock): string => JSON.stringify(l);

describe('salvageSweepJournal bracket-stack splitting', () => {
  const A = lock(1, 'unknown-after-handoff');
  const B = lock(2, 'submitted');
  const DECOY = lock(9, 'submitted');

  it('keeps a valid sibling lock when an earlier corrupt record leaves [ unclosed before }', () => {
    expect(salvageSweepJournal(`[{"a":[},${text(B)}]`)).toEqual([B]);
    expect(salvageSweepJournal(`[{"a":[},${text(A)}]`)).toEqual([A]);
    expect(salvageSweepJournal(`[{"a":[[},${text(B)}]`)).toEqual([B]);
    expect(salvageSweepJournal(`[${text(A)},{"a":[}]`)).toEqual([A]);
  });

  it('keeps a valid sibling lock when a corrupt record contains a stray ] inside an object', () => {
    expect(salvageSweepJournal(`[{"a":1]},${text(B)}]`)).toEqual([B]);
    expect(salvageSweepJournal(`[{"a":{]}},${text(B)}]`)).toEqual([B]);
  });

  it('fails closed when a stray ] leaves an inner { unclosed or when } has no open {', () => {
    expect(salvageSweepJournal(`[{"a":{]},${text(B)}]`)).toEqual([]);
    expect(salvageSweepJournal(`[[},${text(B)}]`)).toEqual([]);
    expect(salvageSweepJournal(`[${text(A)}},${text(B)}]`)).toEqual([]);
  });

  it('ignores mismatched brackets inside strings and never leaks nested objects as siblings', () => {
    expect(salvageSweepJournal(`[{"a":"[}"},${text(B)}]`)).toEqual([B]);
    expect(salvageSweepJournal(`[{"a":[{"x":[},${text(DECOY)}]},${text(B)}]`)).toEqual([B]);
  });

  it('handles valid nested objects and arrays, trailing commas, unclosed arrays and trailing garbage', () => {
    expect(salvageSweepJournal(`[{"a":[1,{"b":[2,3]}]},${text(B)}]`)).toEqual([B]);
    expect(salvageSweepJournal(`[${text(A)},${text(B)},]`)).toEqual([A, B]);
    expect(salvageSweepJournal(`[${text(A)},${text(B)}`)).toEqual([]);
    expect(salvageSweepJournal(`[${text(A)}]x`)).toEqual([]);
    expect(salvageSweepJournal(`[${text(A)}]]`)).toEqual([]);
  });

  it('handles many unmatched ] inside deeply nested { in linear time without throwing', () => {
    const hostile = `[${'{'.repeat(250_000)}${']'.repeat(250_000)}]`;
    expect(salvageSweepJournal(hostile)).toEqual([]);
  });
});
