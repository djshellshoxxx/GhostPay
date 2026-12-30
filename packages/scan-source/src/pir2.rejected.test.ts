import { PirServer, leafHash, merkleRoot, packPages, type Manifest } from '@ghostpay/pir-two-server';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { createPir2Source } from './pir2.js';
import { CHAIN_HEAD, RAW, blockHash, pirTransport, rawAnn } from './testutil.js';
import type { FetchResult } from './types.js';

// Both PIR servers can agree on pages that contradict themselves: the page hashes only bind the pages to the manifest.
// Such records follow the same rule as in the indexer and range sources. All data synthetic.

const REQ = { chainId: 31337, fromBlock: 1400n, toBlock: 1600n } as const;
/** Placeholder log index: `packPages` refuses two records for one log, so the pages are rewritten after packing. */
const MARK = 0xdeadbe01;

function shard(extra: readonly Record<string, unknown>[], logIndex?: number): { pages: Uint8Array[]; manifest: Manifest } {
  const anns = [...RAW, ...extra].map((r) => ({
    schemeId: BigInt(r['schemeId'] as string),
    stealthAddress: r['stealthAddress'] as string,
    caller: r['caller'] as string,
    ephemeralPublicKey: r['ephemeralPublicKey'] as string,
    metadata: r['metadata'] as string,
    blockNumber: BigInt(r['blockNumber'] as string),
    blockHash: r['blockHash'] as string,
    logIndex: r['logIndex'] as number,
  }));
  const { pages, manifest } = packPages(anns, { chainId: 31337, fromBlock: 0n, toBlock: CHAIN_HEAD, headHash: blockHash(CHAIN_HEAD) }, 512);
  if (logIndex === undefined) return { pages, manifest };
  let rewritten = 0;
  for (const page of pages) {
    const view = new DataView(page.buffer, page.byteOffset, page.length);
    for (let i = 0; i + 4 <= page.length; i++) {
      if (view.getUint32(i) === MARK) { view.setUint32(i, logIndex); rewritten++; }
    }
  }
  expect(rewritten).toBe(1);
  const leaves = pages.map(leafHash);
  return { pages, manifest: { ...manifest, root: `0x${bytesToHex(merkleRoot(leaves))}`, leafHashes: leaves.map((l) => `0x${bytesToHex(l)}`) } };
}

function fetch(extra: readonly Record<string, unknown>[], logIndex?: number): Promise<FetchResult> {
  const s = shard(extra, logIndex);
  const t = pirTransport({ 'pir-a.example.org': new PirServer(s.pages, s.manifest), 'pir-b.example.net': new PirServer(s.pages, s.manifest) });
  return createPir2Source({
    chainId: 31337, servers: ['https://pir-a.example.org', 'https://pir-b.example.net'], transport: [t, t],
    thirdSourceBlockHash: (n) => Promise.resolve(blockHash(n)), epoch: { pagesPerEpoch: 40 },
  }).fetch(REQ);
}

describe('pir2 records the client cannot use', () => {
  it('a clean shard reports none', async () => {
    const r = await fetch([]);
    expect(r).not.toHaveProperty('rejected');
    expect(r.announcements.some((a) => a.blockNumber === 1500n)).toBe(true);
  });

  it('rejects a second, different record for one log in the requested range and keeps the first', async () => {
    const clean = await fetch([]);
    const r = await fetch([{ ...rawAnn(1500, MARK), metadata: '0xcdcd' }], 1);
    expect(r.rejected).toBe(1);
    expect(r.announcements).toEqual(clean.announcements);
  });

  it('only skips an exact copy', async () => {
    const r = await fetch([{ ...rawAnn(1500, 1), logIndex: MARK }], 1);
    expect(r).not.toHaveProperty('rejected');
  });

  it.each([
    ['another scheme', { ...rawAnn(1500, 9), schemeId: '2' }],
    ['empty metadata, which anyone can post', { ...rawAnn(1500, 9), metadata: '0x' }],
  ])('only skips %s', async (_name, record) => {
    const clean = await fetch([]);
    const r = await fetch([record]);
    expect(r).not.toHaveProperty('rejected');
    expect(r.skipped).toBeGreaterThan(0);
    expect(r.announcements).toEqual(clean.announcements);
  });

  it('refuses a shard that gives two hashes for one block of the window', async () => {
    const forked = { ...rawAnn(1500, 9), blockHash: `0x${'11'.repeat(32)}` };
    await expect(fetch([forked])).rejects.toMatchObject({ code: 'PIR_INTEGRITY' });
  });
});
