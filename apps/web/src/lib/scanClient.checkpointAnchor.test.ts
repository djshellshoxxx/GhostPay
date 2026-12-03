// Lead decision 2026-12-03 (fail closed on damaged local state, like the sweep journal): a checkpoint slot whose reorg
// anchor `last` is present but malformed is untrusted as a whole, so the scan restarts from the user's chosen block
// instead of resuming without its reorg check. A slot with no `last` still restores exactly.
import { describe, expect, it } from 'vitest';
import { localCheckpointStore } from './scanClient';
import { checkpointSlot, type ViewingKeyLender } from './scanCursorSlot';

const CHAIN = 84532;
const KEY_ID = 'cd'.repeat(32);
const VK = new Uint8Array(32).fill(7);
const lender: ViewingKeyLender = (_keyId, use) => use(VK.slice());
const HASH = '0x' + 'ab'.repeat(32);

function load(value: unknown): unknown {
  const data = new Map<string, string>([[checkpointSlot(VK, CHAIN, KEY_ID), JSON.stringify(value)]]);
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
  return localCheckpointStore(storage, lender).load(CHAIN, KEY_ID);
}

describe('scan checkpoint reorg anchor', () => {
  it.each([
    ['null', null], ['a string', 'x'], ['a number', 1], ['an array', []], ['an empty object', {}],
    ['a missing hash', { number: '100' }], ['a missing number', { hash: HASH }], ['a numeric number', { number: 100, hash: HASH }],
    ['an uppercase hash', { number: '100', hash: '0x' + 'AB'.repeat(32) }], ['a negative number', { number: '-1', hash: HASH }],
    ['a short hash', { number: '100', hash: '0x' + 'ab'.repeat(31) }], ['a non-ASCII digit', { number: '١', hash: HASH }],
  ])('a present but malformed anchor (%s) makes the whole slot untrusted', (_name, last) => {
    expect(load({ nextBlock: '101', last })).toBeUndefined();
  });

  it('a slot without an anchor, and a well-formed anchored slot, restore exactly', () => {
    expect(load({ nextBlock: '0' })).toEqual({ nextBlock: 0n });
    expect(load({ nextBlock: '7' })).toEqual({ nextBlock: 7n });
    expect(load({ nextBlock: '101', last: { number: '100', hash: HASH } })).toEqual({ nextBlock: 101n, last: { number: 100n, hash: HASH } });
  });
});
