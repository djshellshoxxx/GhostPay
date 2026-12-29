import { describe, expect, it } from 'vitest';
import { buildPage } from './page.js';
import { createLogsHandler } from './server.js';
import type { LogStore, StoredHeader } from './store.js';
import type { Hex } from './wire.js';

const hex32 = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const ANNOUNCER: Hex = '0x55649e01b5df198d18d95b5cc5051630cfd45564';

describe('light-indexer hardening regressions (2026-12-27)', () => {
  it('buildPage stops reading headers once maxCandidateHeaders is reached', () => {
    const requested: [bigint, bigint][] = [];
    const headerAt = (n: bigint): StoredHeader => ({
      number: n,
      hash: hex32(Number(n) + 1),
      parentHash: hex32(Number(n)),
      omitted: 0,
    });
    const fakeStore = {
      halted: false,
      indexedFrom: 0n,
      tip: () => headerAt(10_000n),
      header: (n: bigint) => headerAt(n),
      headers: (lo: bigint, hi: bigint): StoredHeader[] => {
        requested.push([lo, hi]);
        const out: StoredHeader[] = [];
        for (let i = lo; i <= hi; i++) out.push(headerAt(i));
        return out;
      },
      announcements: () => [],
    } as unknown as LogStore;

    const maxResponseBytes = 10_000;
    const result = buildPage(
      fakeStore,
      { chainId: 11155111, from: 0n, to: 10_000n, pageSize: 100 },
      { announcer: ANNOUNCER, maxResponseBytes },
    );
    expect(result.ok).toBe(true);
    expect(requested.length).toBe(1);
    const maxEnd = requested[0]![1];
    expect(maxEnd).toBeLessThan(200n);
  });

  it('createLogsHandler rejects non-HTTP(S) allowedOrigins', () => {
    const fakeStore = {
      halted: false,
      indexedFrom: 0n,
      tip: () => undefined,
      header: () => undefined,
      headers: () => [],
      announcements: () => [],
    } as unknown as LogStore;

    expect(() =>
      createLogsHandler({
        store: fakeStore,
        chainId: 11155111,
        announcer: ANNOUNCER,
        allowedOrigins: ['ftp://example.org'],
      }),
    ).toThrow(RangeError);
  });
});
