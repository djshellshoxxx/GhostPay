import { describe, expect, it } from 'vitest';
import { describeScanEvidence } from './evidence.js';
import { createIndexerSource } from './indexer.js';
import { createQuorumSource } from './quorum.js';
import { createRangeSource } from './range.js';
import { blockHash, fakeBackend, fakeIndexer, fakeSecond, headOf, rawAnn } from './testutil.js';
import type { FetchResult, Hex, PublicLogSource, ScanAnnouncement } from './types.js';
import { parseAnnouncement } from './validate.js';

// Scan-source audit 2026-12-16 regressions. All data synthetic; no network.

const CHAIN = 31337;
const REQ = { chainId: CHAIN, fromBlock: 1200n, toBlock: 1700n } as const;
const HEAD = headOf();

const ann = (block: number, logIndex = 0): ScanAnnouncement => {
  const a = parseAnnouncement(rawAnn(block, logIndex));
  if (a === undefined) throw new Error('fixture');
  return a;
};

const stub = (over: Partial<FetchResult>): PublicLogSource => ({
  kind: 'indexer',
  integrity: 'unverified',
  fetch: () => Promise.resolve({ announcements: [], head: HEAD, coverage: { fromBlock: 1000n, toBlock: 1999n }, skipped: 0, ...over }),
});

describe('quorum keeps the evidence of missing records (A-1)', () => {
  it('a source that reports rejected records is not silenced by the composition', async () => {
    const q = createQuorumSource([stub({ rejected: 2 }), stub({})], 2);
    const r = await q.fetch(REQ);
    expect(r.rejected).toBe(2);
  });

  it('sums rejected over every answering source', async () => {
    const r = await createQuorumSource([stub({ rejected: 1 }), stub({ rejected: 3 }), stub({})], 2).fetch(REQ);
    expect(r.rejected).toBe(4);
  });

  it('keeps posted records once per log, inside the common coverage, in chain order', async () => {
    const p1 = ann(1500, 3);
    const p2 = ann(1300, 1);
    const outside = ann(2500, 0);
    const r = await createQuorumSource([stub({ posted: [p1, p2] }), stub({ posted: [p1, outside] }), stub({})], 2).fetch(REQ);
    expect(r.posted?.map((a) => a.id)).toEqual([p2.id, p1.id]);
  });

  it('a clean answer carries neither field', async () => {
    const r = await createQuorumSource([stub({}), stub({})], 2).fetch(REQ);
    expect(r.rejected).toBeUndefined();
    expect(r.posted).toBeUndefined();
  });
});

describe('quorum needs distinct sources (A-2)', () => {
  it('one source listed twice is not a quorum', () => {
    const s = stub({});
    expect(() => createQuorumSource([s, s], 2)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });
});

describe('range source refuses a self-contradicting answer (A-3)', () => {
  const fetchWith = (raw: unknown[], head = HEAD) =>
    createRangeSource({ chainId: CHAIN, backend: fakeBackend(raw, head) }).fetch({ chainId: CHAIN, fromBlock: 1000n, toBlock: 1999n });
  const other: Hex = `0x${'ee'.repeat(32)}`;

  it('two block hashes for one block (a fork mixed into one answer) fail closed', async () => {
    const forked = { ...rawAnn(1500, 1), blockHash: other };
    await expect(fetchWith([rawAnn(1500, 0), forked])).rejects.toMatchObject({ code: 'HEAD_MISMATCH' });
  });

  it('a record at the head block under another hash than the head fails closed', async () => {
    const head = { number: 1500n, hash: blockHash(1500n) };
    const stale = { ...rawAnn(1500, 0), blockHash: other };
    await expect(fetchWith([stale], head)).rejects.toMatchObject({ code: 'HEAD_MISMATCH' });
  });

  it('a record at the head block under the head hash (any case) is accepted', async () => {
    const head = { number: 1500n, hash: blockHash(1500n).toUpperCase().replace('0X', '0x') as Hex };
    const r = await fetchWith([rawAnn(1500, 0)], head);
    expect(r.announcements).toHaveLength(1);
  });
});

describe('indexer cross-checks the block of every record it returns (A-4)', () => {
  const postedOnly = { ...rawAnn(1300, 9), ephemeralPublicKey: '0x' };

  it('a posted record whose block hash the second source does not confirm fails closed', async () => {
    const wrong = blockHash(99_999n);
    const src = createIndexerSource({
      chainId: CHAIN,
      baseUrl: 'https://i.example.org',
      transport: fakeIndexer({ extraRaw: [postedOnly] }),
      secondSource: fakeSecond(HEAD, (n) => (n === 1300n ? wrong : undefined)),
    });
    await expect(src.fetch(REQ)).rejects.toMatchObject({ code: 'HEAD_MISMATCH' });
  });
});

describe('indexer enforces its own response cap (A-5)', () => {
  it('a body over maxBytes is refused even when the transport did not enforce it', async () => {
    const inner = fakeIndexer();
    const src = createIndexerSource({
      chainId: CHAIN,
      baseUrl: 'https://i.example.org',
      transport: { request: (r) => inner.request(r) },
      secondSource: fakeSecond(HEAD),
      maxBytes: 64,
    });
    await expect(src.fetch(REQ)).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('evidence never upgrades an unknown source kind (A-6)', () => {
  it('an unrecognised kind reports every axis unverified', () => {
    const e = describeScanEvidence({ kind: 'bogus' as never, integrity: 'proof' });
    expect(e).toStrictEqual({ blockIdentity: 'unverified', recordInclusion: 'unverified', intervalCompleteness: 'unverified' });
  });
});
