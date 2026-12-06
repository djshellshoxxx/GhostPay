/** Bounded, seeded local scanner composition tests. Providers and headers are synthetic; no RPC or indexer runs. */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  createIndexerSource,
  createLightSource,
  createQuorumSource,
  createRangeSource,
  createScanSource,
  describeScanEvidence,
  type FetchRequest,
  type Head,
  type Hex,
  type HttpTransport,
  type LightClient,
} from './index.js';
import { blockHash, fakeBackend, headOf, rawAnn, ZERO } from './testutil.js';

const CHAIN = 31337;
const FORK: Hex = `0x${'fc'.repeat(32)}`;

function rangeWithHead(head: Head) {
  return createRangeSource({
    chainId: CHAIN,
    backend: fakeBackend([rawAnn(41, 0)], head),
    windowBlocks: 16,
  });
}

function wire(from: number, span: number, announcements: readonly unknown[]) {
  return {
    announcements,
    headers: Array.from({ length: span }, (_, i) => ({
      number: String(from + i),
      hash: blockHash(BigInt(from + i)),
      parentHash: from + i === 0 ? ZERO : blockHash(BigInt(from + i - 1)),
    })),
  };
}

function bodyTransport(doc: unknown, calls: Parameters<HttpTransport['request']>[0][] = []): HttpTransport {
  return {
    request: (request) => {
      calls.push(request);
      return Promise.resolve({ status: 200, body: new TextEncoder().encode(JSON.stringify(doc)) });
    },
  };
}

describe('scan-source security: quorum disagreement is independent of provider ordering', () => {
  it.each([
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0],
  ])('refuses conflicting equal-height heads with source order %i,%i,%i', async (...order) => {
    const sources = [
      rangeWithHead(headOf(1000n)),
      rangeWithHead(headOf(1001n)),
      rangeWithHead({ number: 1001n, hash: FORK }),
    ];
    const quorum = createQuorumSource(order.map((i) => sources[i]!), 2);
    await expect(quorum.fetch({ chainId: CHAIN, fromBlock: 40n, toBlock: 47n })).rejects.toMatchObject({ code: 'SOURCE_DISAGREE' });
  });

  it('selects the highest agreeing head under 32 seeded provider permutations and retains the common coverage', async () => {
    await fc.assert(fc.asyncProperty(
      fc.shuffledSubarray([0, 1, 2, 3], { minLength: 4, maxLength: 4 }),
      async (order) => {
        const sources = [rangeWithHead(headOf(1000n)), rangeWithHead(headOf(1001n)), rangeWithHead(headOf(1001n)), rangeWithHead(headOf(1002n))];
        const result = await createQuorumSource(order.map((i) => sources[i]!), 3).fetch({ chainId: CHAIN, fromBlock: 40n, toBlock: 47n });
        expect(result.head).toEqual(headOf(1002n));
        expect(result.coverage).toEqual({ fromBlock: 32n, toBlock: 47n });
        expect(result.announcements.map((a) => a.id)).toEqual([`${blockHash(41n)}:0`]);
      },
    ), { seed: 0x5ca0001, numRuns: 32, endOnFailure: true });
  });
});

describe('scan-source seeded parsing and resource stress', () => {
  it('normalizes 64 reordered indexer responses while retaining rejected-record evidence and bounded cross-checks', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: 15 }),
      fc.shuffledSubarray([0, 1, 2, 3, 4, 5, 6, 7], { minLength: 8, maxLength: 8 }),
      async (window, order) => {
        const from = window * 32;
        const valid = [rawAnn(from + 3, 0), rawAnn(from + 9, 1), rawAnn(from + 21, 2)];
        const raw = [
          ...valid, valid[0], valid[2], null,
          { ...rawAnn(from + 12, 3), blockHash: FORK },
          { ...rawAnn(from + 15, 4), schemeId: '99' },
        ];
        const calls: Parameters<HttpTransport['request']>[0][] = [];
        const checked: bigint[] = [];
        const source = createIndexerSource({
          chainId: CHAIN,
          baseUrl: 'https://synthetic-indexer.example',
          transport: bodyTransport(wire(from, 32, order.map((i) => raw[i])), calls),
          secondSource: {
            head: () => Promise.resolve(headOf(BigInt(from + 31))),
            blockHash: (n) => { checked.push(n); return Promise.resolve(blockHash(n)); },
          },
          windowBlocks: 32,
          maxCrossChecks: 5,
          maxBytes: 65536,
        });
        const result = await source.fetch({ chainId: CHAIN, fromBlock: BigInt(from), toBlock: BigInt(from + 31) });
        expect(result.announcements.map((a) => a.id)).toEqual([3, 9, 21].map((offset, i) => `${blockHash(BigInt(from + offset))}:${String(i)}`));
        expect(result.skipped).toBe(5);
        expect(result.rejected).toBe(2);
        expect(checked).toHaveLength(5);
        expect(new Set(checked)).toEqual(new Set([0, 31, 3, 9, 21].map((n) => BigInt(from + n))));
        expect(calls).toHaveLength(1);
        expect(calls[0]!.maxBytes).toBe(65536);
        const url = new URL(calls[0]!.url);
        expect([...url.searchParams.keys()].sort()).toEqual(['chainId', 'from', 'pageSize', 'to']);
        expect(source.integrity).toBe('unverified');
      },
    ), { seed: 0x5ca0002, numRuns: 64, endOnFailure: true });
  });

  it('refuses 72 seeded header discontinuities and independently observed reorgs without returning a partial window', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: 15 }),
      fc.integer({ min: 1, max: 30 }),
      fc.constantFrom('missing', 'parent', 'reorg'),
      async (window, offset, fault) => {
        const from = window * 32;
        const block = from + offset;
        const doc = wire(from, 32, [rawAnn(block, 0)]);
        if (fault === 'missing') doc.headers.splice(offset, 1);
        if (fault === 'parent') doc.headers[offset]!.parentHash = FORK;
        const source = createScanSource({
          mode: 'indexer-tor', chainId: CHAIN,
          baseUrl: 'https://synthetic-indexer.example',
          transport: bodyTransport(doc),
          secondSource: {
            head: () => Promise.resolve(headOf(BigInt(from + 31))),
            blockHash: (n) => Promise.resolve(fault === 'reorg' && n === BigInt(block) ? FORK : blockHash(n)),
          },
          windowBlocks: 32,
        });
        await expect(source.fetch({ chainId: CHAIN, fromBlock: BigInt(from), toBlock: BigInt(from + 31) })).rejects.toMatchObject({
          code: fault === 'reorg' ? 'HEAD_MISMATCH' : 'CONTINUITY',
        });
        expect(source.kind).toBe('indexer');
      },
    ), { seed: 0x5ca0003, numRuns: 72, endOnFailure: true });
  });

  it('stops a 2048-record burst at the log budget before requesting the next chunk', async () => {
    const calls: FetchRequest[] = [];
    const source = createRangeSource({
      chainId: CHAIN, windowBlocks: 8, maxLogs: 256,
      backend: {
        getHead: () => Promise.resolve(headOf()),
        getAnnouncements: (req) => {
          calls.push(req);
          return Promise.resolve(Array.from({ length: 2048 }, (_, i) => rawAnn(Number(req.fromBlock), i)));
        },
      },
    });
    await expect(source.fetch({ chainId: CHAIN, fromBlock: 32n, toBlock: 63n })).rejects.toMatchObject({ code: 'TRUNCATED' });
    expect(calls).toEqual([{ chainId: CHAIN, fromBlock: 32n, toBlock: 39n }]);
  });

  it('isolates 16 concurrent scans under 12 seeded cancellation orders when the supplied backend honors AbortSignal', async () => {
    await fc.assert(fc.asyncProperty(
      fc.shuffledSubarray(Array.from({ length: 16 }, (_, i) => i), { minLength: 16, maxLength: 16 }),
      async (order) => {
        const controllers = Array.from({ length: 16 }, () => new AbortController());
        const releases: (() => void)[] = [];
        const callCounts = Array.from({ length: 16 }, () => 0);
        let started = 0;
        let releaseBarrier!: () => void;
        const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
        const requests = controllers.map((controller, i) => {
          const source = createRangeSource({
            chainId: CHAIN, windowBlocks: 8,
            backend: {
              getHead: () => Promise.resolve(headOf()),
              getAnnouncements: (req, signal) => {
                expect(signal).toBe(controller.signal);
                callCounts[i] = callCounts[i]! + 1;
                const answer = [rawAnn(Number(req.fromBlock), 0)];
                if (callCounts[i] !== 1) return Promise.resolve(answer);
                return new Promise<readonly unknown[]>((resolve, reject) => {
                  const abort = () => reject(new DOMException('synthetic cancellation', 'AbortError'));
                  signal!.addEventListener('abort', abort, { once: true });
                  releases[i] = () => { signal!.removeEventListener('abort', abort); resolve(answer); };
                  if (++started === 16) releaseBarrier();
                });
              },
            },
          });
          return source.fetch({ chainId: CHAIN, fromBlock: BigInt(i * 32), toBlock: BigInt(i * 32 + 31) }, controller.signal);
        });
        const completion = Promise.allSettled(requests);
        await barrier;
        const cancelled = new Set(order.slice(0, 8));
        for (const i of cancelled) controllers[i]!.abort();
        for (const i of order) releases[i]!();
        const results = await completion;
        for (const [i, result] of results.entries()) {
          if (cancelled.has(i)) {
            expect(result.status).toBe('rejected');
            if (result.status === 'rejected') expect(result.reason).toMatchObject({ name: 'AbortError' });
            expect(callCounts[i]).toBe(1);
          } else {
            expect(result.status).toBe('fulfilled');
            if (result.status === 'fulfilled') expect(result.value.announcements).toHaveLength(4);
            expect(callCounts[i]).toBe(4);
          }
        }
      },
    ), { seed: 0x5ca0004, numRuns: 12, endOnFailure: true });
  });

  it('checks every distinct block under 48 seeded light-wrapper result layouts and refuses a missing header', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 2, max: 24 }),
      fc.integer({ min: 0, max: 23 }),
      async (blockCount, absentIndex) => {
        const from = 64;
        const raw = Array.from({ length: blockCount }, (_, i) => [rawAnn(from + i, 0), rawAnn(from + i, 1)]).flat();
        const inner = createRangeSource({ chainId: CHAIN, backend: fakeBackend(raw, headOf(95n)), windowBlocks: 32 });
        const checked: bigint[] = [];
        let absent: bigint | undefined = undefined;
        const lc: LightClient = {
          verifiesLogs: true,
          head: () => Promise.resolve(headOf(95n)),
          blockHash: (n) => { checked.push(n); return Promise.resolve(n === absent ? undefined : blockHash(n)); },
          getBalance: () => { throw new Error('unexpected balance lookup'); },
          getTransactionCount: () => { throw new Error('unexpected account lookup'); },
          getCode: () => { throw new Error('unexpected code lookup'); },
          getStorageAt: () => { throw new Error('unexpected storage lookup'); },
        };
        const source = createLightSource({ chainId: CHAIN, inner, lc });
        const req = { chainId: CHAIN, fromBlock: 64n, toBlock: 95n };
        const result = await source.fetch(req);
        expect(result.announcements).toHaveLength(blockCount * 2);
        expect(checked).toHaveLength(blockCount + 1);
        expect(new Set(checked).size).toBe(checked.length);
        expect(describeScanEvidence(source)).toEqual({ blockIdentity: 'verified', recordInclusion: 'unverified', intervalCompleteness: 'unverified' });
        checked.length = 0;
        absent = BigInt(from + absentIndex % blockCount);
        await expect(source.fetch(req)).rejects.toMatchObject({ code: 'HEAD_MISMATCH' });
        expect(checked.at(-1)).toBe(absent);
        expect(source.integrity).toBe('unverified');
      },
    ), { seed: 0x5ca0005, numRuns: 48, endOnFailure: true });
  });
});
