import { describe, expect, it } from 'vitest';
import { createIndexerSource } from './indexer.js';
import { createQuorumSource } from './quorum.js';
import { createRangeSource } from './range.js';
import { blockHash, fakeBackend, fakeSecond, headOf, rawAnn } from './testutil.js';
import type { PublicLogSource } from './types.js';
import { padWindow } from './window.js';

describe('scan-source hardening regressions (2026-12-27)', () => {
  it('padWindow computes large minSpan in O(1) with exact grid alignment', () => {
    const w = padWindow(5n, 6n, 10, 10_000_000);
    expect(w).toEqual({ from: 0n, to: 9_999_999n });
    const w2 = padWindow(0n, 0n, 1, 10_000_000);
    expect(w2).toEqual({ from: 0n, to: 9_999_999n });
  });

  it('createIndexerSource validates numeric bounds and rejects bad page-1 metadata', async () => {
    const baseOpts = {
      chainId: 11155111,
      baseUrl: 'https://idx.example///',
      secondSource: fakeSecond(headOf(10n)),
      transport: {
        request: () =>
          Promise.resolve({
            status: 200,
            body: new TextEncoder().encode(
              JSON.stringify({ version: 2, chainId: 11155111, headers: [], announcements: [] }),
            ),
          }),
      },
    };
    expect(() => createIndexerSource({ ...baseOpts, maxBytes: Number.NaN })).toThrow();
    expect(() => createIndexerSource({ ...baseOpts, maxCrossChecks: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => createIndexerSource({ ...baseOpts, timeoutMs: 0 })).toThrow();

    const src = createIndexerSource(baseOpts);
    await expect(src.fetch({ chainId: 11155111, fromBlock: 0n, toBlock: 10n })).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
    });
  });

  it('createQuorumSource snapshots sources and tolerates a synchronous throw from one source', async () => {
    const goodResult = {
      announcements: [],
      head: { number: 10n, hash: blockHash(10n) },
      coverage: { fromBlock: 0n, toBlock: 10n },
      skipped: 0,
    };
    const s1: PublicLogSource = { kind: 'range', integrity: 'unverified', fetch: () => Promise.resolve(goodResult) };
    const s2: PublicLogSource = { kind: 'range', integrity: 'unverified', fetch: () => Promise.resolve(goodResult) };
    const s3: PublicLogSource = {
      kind: 'range',
      integrity: 'unverified',
      fetch: () => {
        throw new Error('sync boom');
      },
    };
    const sources: PublicLogSource[] = [s1, s2, s3];
    const q = createQuorumSource(sources, 2);
    sources[1] = s1;
    const out = await q.fetch({ chainId: 11155111, fromBlock: 0n, toBlock: 10n });
    expect(out.coverage).toEqual({ fromBlock: 0n, toBlock: 10n });
  });

  it('createRangeSource enforces maxLogs during window iteration', async () => {
    const rows = [rawAnn(1, 0), rawAnn(2, 0), rawAnn(3, 0)];
    const src = createRangeSource({
      chainId: 11155111,
      backend: fakeBackend(rows, headOf(10n)),
      maxLogs: 2,
      windowBlocks: 10,
    });
    await expect(src.fetch({ chainId: 11155111, fromBlock: 0n, toBlock: 9n })).rejects.toMatchObject({
      code: 'TRUNCATED',
    });
  });
});
