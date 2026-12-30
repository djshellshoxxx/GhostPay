import { describe, expect, it } from 'vitest';
import { createQuorumSource } from './quorum.js';
import { createRangeSource } from './range.js';
import { RAW, headOf, inRange, rawAnn } from './testutil.js';
import type { FetchResult, Head, RangeBackend } from './types.js';

// The range source reports `rejected` by the same rule as the indexer source: a record of this scheme that cannot be
// placed or read, or that contradicts the answer, may be a payment missing from the result. What anyone can post to the
// announcer, exact copies, and records outside the requested range are only skipped. All data synthetic.

const REQ = { chainId: 31337, fromBlock: 1200n, toBlock: 2100n } as const;

/** Serves the fake chain per window, plus `extra(from)` for the window that starts at `from`. */
const backend = (extra: (from: bigint) => readonly unknown[], head: Head = headOf()): RangeBackend => ({
  getHead: () => Promise.resolve(head),
  getAnnouncements: (r) => Promise.resolve([...inRange(r.fromBlock, r.toBlock), ...extra(r.fromBlock)]),
});
const fetch = (extra: (from: bigint) => readonly unknown[], head?: Head): Promise<FetchResult> =>
  createRangeSource({ chainId: 31337, backend: backend(extra, head) }).fetch(REQ);
/** One extra record in the answer for blocks 1000..1999. */
const withRecord = (record: unknown): Promise<FetchResult> => fetch((from) => (from === 1000n ? [record] : []));

describe('range records the client cannot use', () => {
  it('a clean answer reports none', async () => {
    const r = await fetch(() => []);
    expect(r).not.toHaveProperty('rejected');
    expect(r.skipped).toBe(0);
  });

  it.each([
    ['a second, different record for one log', { ...rawAnn(1500, 1), metadata: '0xcdcd' }],
    ['a malformed field', { ...rawAnn(1300, 9), logIndex: '9' }],
    ['no readable block number', { junk: 1 }],
    ['a value that is not a record', null],
    ['a key that is not hex', { ...rawAnn(1300, 9), ephemeralPublicKey: '0xzz' }],
    ['an unreadable scheme id', { ...rawAnn(1300, 9), schemeId: 'x' }],
    ['a record of another window that its own window did not return', rawAnn(2050, 9)],
  ])('rejects %s in the requested range', async (_name, record) => {
    const clean = await fetch(() => []);
    const r = await withRecord(record);
    expect(r.rejected).toBe(1);
    expect(r.skipped).toBe(1);
    // The first copy still stands: the count, not a changed set, tells the caller not to move past this answer.
    expect(r.announcements).toEqual(clean.announcements);
  });

  it.each([
    ['an exact copy', rawAnn(1500, 1)],
    ['another scheme', { ...rawAnn(1300, 9), schemeId: '2' }],
    ['a scheme id beyond 64 bits', { ...rawAnn(1300, 9), schemeId: (1n << 64n).toString() }],
    ['empty metadata, which anyone can post', { ...rawAnn(1300, 9), metadata: '0x' }],
    ['an ephemeral key of the wrong length, which anyone can post', { ...rawAnn(1300, 9), ephemeralPublicKey: `0x${'02'.repeat(32)}` }],
    ['a malformed record before the requested range', { ...rawAnn(1100, 9), logIndex: '9' }],
    ['a malformed record after the requested range', { ...rawAnn(2200, 9), logIndex: '9' }],
    ['a record far outside the requested range', rawAnn(5000, 0)],
  ])('only skips %s', async (_name, record) => {
    const r = await withRecord(record);
    expect(r).not.toHaveProperty('rejected');
    expect(r.skipped).toBe(1);
  });

  it('only skips the other windows of a backend that ignores the range', async () => {
    const all: RangeBackend = { getHead: () => Promise.resolve(headOf()), getAnnouncements: () => Promise.resolve(RAW) };
    const r = await createRangeSource({ chainId: 31337, backend: all }).fetch(REQ);
    expect(r).not.toHaveProperty('rejected');
    expect(r.skipped).toBeGreaterThan(0);
    expect(r.announcements).toEqual((await fetch(() => [])).announcements);
  });

  it('rejects a record that contradicts the copy its own window returned', async () => {
    const r = await withRecord({ ...inRange(2000n, 2100n)[0], metadata: '0xcdcd' });
    expect(r.rejected).toBe(1);
  });

  it('only skips records beyond the observed head', async () => {
    const r = await fetch((from) => (from === 1000n ? [{ ...rawAnn(1600, 9), logIndex: '9' }] : []), headOf(1500n));
    expect(r.coverage.toBlock).toBe(1500n);
    expect(r).not.toHaveProperty('rejected');
    expect(r.skipped).toBe(1);
  });

  it('a quorum of range sources that agree still carries the count of the one that saw a conflict', async () => {
    const conflicting = createRangeSource({ chainId: 31337, backend: backend((from) => (from === 1000n ? [{ ...rawAnn(1500, 1), metadata: '0xcdcd' }] : [])) });
    const clean = createRangeSource({ chainId: 31337, backend: backend(() => []) });
    expect((await createQuorumSource([conflicting, clean], 2).fetch(REQ)).rejected).toBe(1);
  });
});
