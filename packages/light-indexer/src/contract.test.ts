import { ScanSourceError, createIndexerSource, type IndexerSourceOptions } from '@ghostpay/scan-source';
import { afterEach, describe, expect, it } from 'vitest';
import { ANNOUNCER, FakeChain, fakeAnn, fetchTransport, hx, serve } from './fake.testutil.js';
import { Indexer } from './ingest.js';
import { LogStore } from './store.js';
import type { ServiceOptions } from './server.js';

// Contract tests: the existing, unmodified reference client (`createIndexerSource`) against this service over real
// loopback HTTP. The synthetic chain doubles as the client's independent second source (its own RPC). The anvil
// variant with the compiled ERC5564Announcer and real JSON-RPC is contract.anvil.test.ts.

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const anns = (n: bigint) => (n === 1500n ? [fakeAnn(1), fakeAnn(2), fakeAnn(3)] : n % 47n === 3n ? [fakeAnn(Number(n), 20 + Number(n % 5n))] : []);

async function setup(o: Partial<ServiceOptions> = {}, blocks = 2999) {
  const chain = new FakeChain();
  chain.mine(blocks, anns);
  const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
  const ix = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 1000, maxReorgDepth: 1000 });
  const sync = async (): Promise<void> => {
    for (;;) {
      const k = (await ix.syncOnce()).kind;
      if (k === 'idle') return;
      if (k === 'halted') throw new Error('halted');
    }
  };
  await sync();
  const svc = await serve({ store, chainId: 31337, announcer: ANNOUNCER, ...o });
  cleanups.push(() => store.close(), () => svc.close());
  const urls: string[] = [];
  const client = (extra: Partial<IndexerSourceOptions> = {}, rewrite?: (b: Record<string, unknown>) => void) =>
    createIndexerSource({ chainId: 31337, baseUrl: `${svc.url}/`, transport: fetchTransport(urls, rewrite), secondSource: chain.headSource(), ...extra });
  return { chain, store, ix, sync, svc, urls, client };
}
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof ScanSourceError ? e.code : `other:${String(e)}`;
  }
};
const REQ = { chainId: 31337, fromBlock: 1200n, toBlock: 1700n } as const;

describe('contract: scan-source createIndexerSource against the light-indexer service', () => {
  it('returns every announcement of the padded window, with matching coverage, head and ids', async () => {
    const { chain, client, urls } = await setup();
    const r = await client().fetch(REQ);
    expect(urls).toEqual([expect.stringMatching(/\/v1\/logs\?chainId=31337&from=1000&to=1999&pageSize=1000$/)]);
    expect(r.coverage).toEqual({ fromBlock: 1000n, toBlock: 1999n });
    expect(r.head).toEqual({ number: 1999n, hash: chain.blocks[1999]?.hash });
    expect(r.skipped).toBe(0);
    const want = chain.blocks.filter((b) => b.number >= 1000n && b.number <= 1999n).flatMap((b) => b.logs.map((l) => `${l.blockHash}:${String(l.logIndex)}`));
    expect(r.announcements.map((a) => a.id)).toEqual(want);
    expect(r.announcements.every((a) => a.transactionHash !== undefined)).toBe(true);
    const tail = await client().fetch({ chainId: 31337, fromBlock: 2500n, toBlock: 2999n });
    expect(tail.coverage).toEqual({ fromBlock: 2000n, toBlock: 2999n });
  });
  it('reorg fixture: a stale index is rejected by the client cross-check, then served correctly after rollback', async () => {
    const { chain, client, sync, store } = await setup();
    chain.reorg(600, 600, (n) => (n % 10n === 0n ? [fakeAnn(Number(n) + 7)] : []), 'reorg'); // blocks 2400..2999 replaced
    expect(await code(client().fetch({ chainId: 31337, fromBlock: 2000n, toBlock: 2999n }))).toBe('HEAD_MISMATCH');
    await sync();
    expect(store.tip()?.hash).toBe(chain.head.hash);
    const r = await client().fetch({ chainId: 31337, fromBlock: 2000n, toBlock: 2999n });
    const want = chain.blocks.filter((b) => b.number >= 2000n).flatMap((b) => b.logs.map((l) => `${l.blockHash}:${String(l.logIndex)}`));
    expect(r.announcements.map((a) => a.id)).toEqual(want);
    expect(r.announcements.some((a) => a.blockNumber >= 2400n)).toBe(true);
  });
  it('header gap: a response with a missing header fails CONTINUITY in the client', async () => {
    const { client } = await setup();
    const drop = (b: Record<string, unknown>): void => {
      b['headers'] = (b['headers'] as { number: string }[]).filter((h) => h.number !== '1300');
    };
    expect(await code(client({}, drop).fetch(REQ))).toBe('CONTINUITY');
  });
  it('an index behind the client second source fails CONTINUITY (never reported as complete)', async () => {
    const { chain, client } = await setup({}, 1800);
    chain.mine(150, anns);
    expect(await code(client().fetch(REQ))).toBe('CONTINUITY');
  });
  it('a window cut by the record cap is read page by page and returns every announcement', async () => {
    const { chain, client, urls } = await setup({ maxPageSize: 5, defaultPageSize: 5 });
    const r = await client({ pageSize: 5 }).fetch(REQ);
    const window = chain.blocks.filter((b) => b.number >= 1000n && b.number <= 1999n);
    expect(r.announcements.map((a) => a.id)).toEqual(window.flatMap((b) => b.logs.map((l) => `${l.blockHash}:${String(l.logIndex)}`)));
    expect(r.coverage).toEqual({ fromBlock: 1000n, toBlock: 1999n });
    // Pages hold whole blocks: each next one starts at the block that did not fit.
    const cursors: bigint[] = [];
    let onPage = 0;
    for (const b of window) {
      if (onPage + b.logs.length > 5) {
        cursors.push(b.number);
        onPage = 0;
      }
      onPage += b.logs.length;
    }
    expect(cursors.length).toBeGreaterThan(2);
    const first = urls[0] ?? '';
    expect(first).toMatch(/\/v1\/logs\?chainId=31337&from=1000&to=1999&pageSize=5$/);
    expect(urls).toEqual([first, ...cursors.map((c) => `${first}&cursor=${c.toString()}`)]);
  });
  it('one block with more records than the server page cap still fails closed (client sees TRANSPORT)', async () => {
    const { client, urls } = await setup({ maxPageSize: 2, defaultPageSize: 2 }); // block 1500 holds three
    expect(await code(client({ pageSize: 2 }).fetch(REQ))).toBe('TRANSPORT');
    expect(urls.at(-1)).toMatch(/&cursor=1500$/);
  });
  it('what anyone can post is served: odd lengths come back as `posted`, other schemes are skipped, nothing is `rejected`', async () => {
    const chain = new FakeChain();
    chain.mine(1999, (n) =>
      n === 1100n
        ? [
            fakeAnn(1),
            { ...fakeAnn(2), meta: hx(0xcd, 5000) }, // metadata over the client's 4096-byte limit
            { ...fakeAnn(3), pk: `0x02${'11'.repeat(31)}` }, // 32-byte ephemeral key
            { ...fakeAnn(4), schemeId: 2n }, // another scheme
            { ...fakeAnn(5), schemeId: 1n << 64n }, // a scheme id wider than 64 bits
          ]
        : [],
    );
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    const ix = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 1000 });
    while ((await ix.syncOnce()).kind !== 'idle');
    const svc = await serve({ store, chainId: 31337, announcer: ANNOUNCER });
    cleanups.push(() => store.close(), () => svc.close());
    const r = await createIndexerSource({ chainId: 31337, baseUrl: svc.url, transport: fetchTransport(), secondSource: chain.headSource() }).fetch(REQ);
    expect(r.announcements.map((a) => a.logIndex)).toEqual([0]);
    expect(r.posted?.map((a) => a.logIndex)).toEqual([1, 2]);
    expect(r.rejected).toBeUndefined();
    expect(r.skipped).toBe(4);
  });
  it('oversized window, oversized page size and off-grid windows are rejected (client sees TRANSPORT)', async () => {
    const { client } = await setup();
    expect(await code(client({ windowBlocks: 3000 }).fetch(REQ))).toBe('TRANSPORT');
    expect(await code(client({ pageSize: 5000 }).fetch(REQ))).toBe('TRANSPORT');
    const other = await setup({ alignBlocks: 500, maxWindowBlocks: 500 });
    expect(await code(other.client().fetch(REQ))).toBe('TRANSPORT'); // 1000-block client window over a 500-block service
    expect(await code(other.client({ windowBlocks: 500 }).fetch({ chainId: 31337, fromBlock: 1200n, toBlock: 1400n }))).toBe('ok');
  });
});
