import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeAnnouncementLog } from './abi.js';
import { runCli } from './cli.js';
import { ConfigError, parseConfig } from './config.js';
import { ANNOUNCER, FakeChain, fakeAnn, hx, rawLog } from './fake.testutil.js';
import { Indexer } from './ingest.js';
import { buildPage } from './page.js';
import type { ChainHeader, ChainReader } from './rpc.js';
import { JsonRpcChainReader, RpcError } from './rpc.js';
import { LogStore, StoreError } from './store.js';
import { ENVELOPE_RESERVE_BYTES, MAX_BLOCK_NUMBER, type Hex } from './wire.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const word = (n: bigint | number): string => BigInt(n).toString(16).padStart(64, '0');
const BASE_ENV = {
  GHOSTPAY_INDEXER_RPC_URL: 'https://sepolia.example.org/v3/secretkey',
  GHOSTPAY_INDEXER_CHAIN_ID: '11155111',
  GHOSTPAY_INDEXER_ANNOUNCER: '0x55649E01B5Df198D18D95b5cc5051630cfD45564',
  GHOSTPAY_INDEXER_START_BLOCK: '0',
};

describe('abi decoding hardening', () => {
  it('returns undefined without throwing on non-hex schemeTopic or log data', () => {
    const b: ChainHeader = { number: 1n, hash: hx(1, 32), parentHash: hx(0, 32) };
    const good = rawLog(b, 0, fakeAnn(1));
    expect(() =>
      decodeAnnouncementLog({
        ...good,
        topics: [good.topics[0]!, `0x${'zz'.repeat(32)}`, good.topics[2]!, good.topics[3]!],
      }),
    ).not.toThrow();
    expect(
      decodeAnnouncementLog({
        ...good,
        topics: [good.topics[0]!, `0x${'zz'.repeat(32)}`, good.topics[2]!, good.topics[3]!],
      }),
    ).toBeUndefined();

    expect(() =>
      decodeAnnouncementLog({
        ...good,
        data: `0x${'zz'.repeat(96)}`,
      }),
    ).not.toThrow();
    expect(decodeAnnouncementLog({ ...good, data: `0x${'zz'.repeat(96)}` })).toBeUndefined();
    expect(decodeAnnouncementLog({ ...good, data: '0x123' })).toBeUndefined();
  });

  it('rejects head-word offset aliasing (< 64 bytes)', () => {
    const b: ChainHeader = { number: 1n, hash: hx(1, 32), parentHash: hx(0, 32) };
    const good = rawLog(b, 0, fakeAnn(1));
    // Construct payload where head word 0 points to offset 0 and head word 1 points to offset 32,
    // which aliases the two 32-byte offset words themselves if offset < 64n is allowed.
    const maliciousData: Hex = `0x${word(0)}${word(0)}${'00'.repeat(32)}`;
    expect(decodeAnnouncementLog({ ...good, data: maliciousData })).toBeUndefined();
    const aliasSecondWord: Hex = `0x${word(32)}${word(32)}${word(0)}${'00'.repeat(32)}`;
    expect(decodeAnnouncementLog({ ...good, data: aliasSecondWord })).toBeUndefined();
  });
});

describe('ingest reorg, concurrency, and lifecycle hardening', () => {
  it('detects mid-sync reorg before commit even when the winning fork has zero logs', async () => {
    const chain = new FakeChain();
    chain.mine(5);
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    const bootstrap = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 10 });
    while ((await bootstrap.syncOnce()).kind !== 'idle') {
      // commit blocks 0..5 first
    }

    // Fork A has an announcement at block 6.
    chain.mine(1, () => [fakeAnn(42)], 'forkA');
    const inner = chain;
    let reorged = false;
    const racingReader: ChainReader = {
      chainId: () => inner.chainId(),
      blockNumber: () => inner.blockNumber(),
      header: (n) => inner.header(n),
      async announcerLogs(from, to, announcer) {
        const logs = await inner.announcerLogs(from, to, announcer);
        if (!reorged) {
          reorged = true;
          // While announcerLogs was in-flight, chain reorged block 6 to Fork B with NO logs!
          inner.reorg(1, 1, () => [], 'forkB');
          return [];
        }
        return logs;
      },
    };
    const ix = new Indexer({ store, reader: racingReader, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 10 });
    const first = await ix.syncOnce();
    expect(first).toEqual({ kind: 'retry' });
    expect(store.tip()?.number).toBe(5n);
  });

  it('serializes concurrent syncOnce calls without duplicate append or StoreError', async () => {
    const chain = new FakeChain();
    chain.mine(4, (n) => [fakeAnn(Number(n))]);
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());

    const delayed: ChainReader = {
      chainId: () => chain.chainId(),
      blockNumber: async () => {
        await new Promise((r) => setTimeout(r, 10));
        return chain.blockNumber();
      },
      header: async (n) => {
        await new Promise((r) => setTimeout(r, 5));
        return chain.header(n);
      },
      announcerLogs: (f, t, a) => chain.announcerLogs(f, t, a),
    };
    const ix = new Indexer({ store, reader: delayed, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 10 });
    const [r1, r2] = await Promise.all([ix.syncOnce(), ix.syncOnce()]);
    expect(r1.kind).toBe('advanced');
    expect(r2.kind).toBe('idle');
    expect(store.tip()?.hash).toBe(chain.head.hash);
  });

  it('re-checks store.halted before committing and rejects invalid constructor/run inputs', async () => {
    const chain = new FakeChain();
    chain.mine(3);
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());

    expect(
      () => new Indexer({ store, reader: chain, chainId: 1, announcer: ANNOUNCER }),
    ).toThrow(RangeError);
    expect(
      () => new Indexer({ store, reader: chain, chainId: 31337, announcer: '0x1234' }),
    ).toThrow(RangeError);

    const haltingReader: ChainReader = {
      chainId: () => chain.chainId(),
      blockNumber: () => chain.blockNumber(),
      header: (n) => chain.header(n),
      async announcerLogs(f, t, a) {
        const res = await chain.announcerLogs(f, t, a);
        store.halt();
        return res;
      },
    };
    const ix = new Indexer({ store, reader: haltingReader, chainId: 31337, announcer: ANNOUNCER });
    await expect(ix.syncOnce()).resolves.toEqual({ kind: 'halted' });
    expect(store.tip()).toBeUndefined();

    await expect(ix.run({ intervalMs: -1, signal: new AbortController().signal })).rejects.toThrow(RangeError);
    await expect(ix.run({ intervalMs: Number.NaN, signal: new AbortController().signal })).rejects.toThrow(RangeError);
  });

  it('run() resolves immediately when signal becomes aborted on an idle step instead of sleeping intervalMs', async () => {
    const chain = new FakeChain();
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    store.appendBlocks([{ header: { ...chain.blocks[0]!, omitted: 0 }, announcements: [] }]);
    const ctl = new AbortController();
    const reader: ChainReader = {
      chainId: () => chain.chainId(),
      blockNumber: () => {
        ctl.abort();
        return Promise.resolve(0n);
      },
      header: (n) => chain.header(n),
      announcerLogs: (f, t, a) => chain.announcerLogs(f, t, a),
    };
    const ix = new Indexer({ store, reader, chainId: 31337, announcer: ANNOUNCER });
    const t0 = Date.now();
    await ix.run({ intervalMs: 2500, signal: ctl.signal });
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('normalizes uppercase hex log fields and validates schemeTopic strictly', async () => {
    const chain = new FakeChain();
    chain.mine(1, () => [fakeAnn(1)]);
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());

    chain.logFilter = (logs) =>
      logs.map((l) => ({
        ...l,
        address: l.address.toUpperCase().replace('0X', '0x') as Hex,
        blockHash: l.blockHash.toUpperCase().replace('0X', '0x') as Hex,
        transactionHash: l.transactionHash.toUpperCase().replace('0X', '0x') as Hex,
      }));
    const ix = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER });
    const res = await ix.syncOnce();
    expect(res.kind).toBe('advanced');
    const saved = store.announcements(0n, 1n, 10);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.blockHash).toBe(chain.blocks[1]!.hash);
    expect(saved[0]!.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('buildPage bounds and O(budget) heap DoS hardening', () => {
  it('rejects malformed query spans and option bounds without crashing', () => {
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    store.appendBlocks([
      { header: { number: 0n, hash: hx(1, 32), parentHash: hx(0, 32), omitted: 0 }, announcements: [] },
      { header: { number: 1n, hash: hx(2, 32), parentHash: hx(1, 32), omitted: 0 }, announcements: [] },
    ]);

    expect(() =>
      buildPage(store, { chainId: 31337, from: 1n, to: 0n, pageSize: 10 }, { announcer: ANNOUNCER, maxResponseBytes: 64 * 1024 }),
    ).not.toThrow();
    expect(
      buildPage(store, { chainId: 31337, from: 1n, to: 0n, pageSize: 10 }, { announcer: ANNOUNCER, maxResponseBytes: 64 * 1024 }),
    ).toEqual({ ok: false, code: 'BAD_REQUEST' });
    expect(
      buildPage(store, { chainId: 31337, from: 0n, to: 1n, pageSize: 0 }, { announcer: ANNOUNCER, maxResponseBytes: 64 * 1024 }),
    ).toEqual({ ok: false, code: 'PAGE_SIZE_OUT_OF_RANGE' });
    expect(() =>
      buildPage(store, { chainId: 31337, from: 0n, to: 1n, pageSize: 10 }, { announcer: ANNOUNCER, maxResponseBytes: ENVELOPE_RESERVE_BYTES }),
    ).toThrow(RangeError);
    expect(() =>
      buildPage(store, { chainId: 31337, from: 0n, to: 1n, pageSize: 10 }, { announcer: '0xbad', maxResponseBytes: 64 * 1024 }),
    ).toThrow(RangeError);
  });

  it('bounds announcement fetches per page instead of loading q.pageSize+1 rows ahead on tight byte budgets', async () => {
    const chain = new FakeChain();
    chain.mine(50, (n) => Array.from({ length: 5 }, (_, i) => fakeAnn(Number(n) * 10 + i, 2000)));
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    const ix = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 100 });
    while ((await ix.syncOnce()).kind !== 'idle') {
      // drain until idle
    }

    const spy = vi.spyOn(store, 'announcements');
    const res = buildPage(
      store,
      { chainId: 31337, from: 0n, to: 50n, pageSize: 100_000 },
      { announcer: ANNOUNCER, maxResponseBytes: 64 * 1024 },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.page.next).not.toBeNull();
    const totalReturnedByCalls = spy.mock.results.reduce((acc, r) => acc + ((r.value as unknown[] | undefined)?.length ?? 0), 0);
    expect(totalReturnedByCalls).toBeLessThan(80);
  });

  it('serves a dense single block spanning > 64 logs completely via blockAnnouncementsAfter', async () => {
    const chain = new FakeChain();
    chain.mine(3, (n) => (n === 2n ? Array.from({ length: 90 }, (_, i) => fakeAnn(i, 4)) : []));
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    const ix = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 10 });
    while ((await ix.syncOnce()).kind !== 'idle') {
      // drain until idle
    }

    const full = buildPage(
      store,
      { chainId: 31337, from: 0n, to: 3n, pageSize: 200 },
      { announcer: ANNOUNCER, maxResponseBytes: 1024 * 1024 },
    );
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.page.announcements).toHaveLength(90);

    const capped = buildPage(
      store,
      { chainId: 31337, from: 0n, to: 3n, pageSize: 80 },
      { announcer: ANNOUNCER, maxResponseBytes: 1024 * 1024 },
    );
    expect(capped).toMatchObject({ ok: true, page: { next: '2', coverage: { fromBlock: '0', toBlock: '1' } } });
  });
});

describe('LogStore security and invariant hardening', () => {
  it('refuses appendBlocks and rollbackTo once halted', () => {
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    store.appendBlocks([{ header: { number: 0n, hash: hx(1, 32), parentHash: hx(0, 32), omitted: 0 }, announcements: [] }]);
    store.halt();

    expect(() =>
      store.appendBlocks([{ header: { number: 1n, hash: hx(2, 32), parentHash: hx(1, 32), omitted: 0 }, announcements: [] }]),
    ).toThrow(StoreError);
    expect(() => store.rollbackTo(-1n)).toThrow(StoreError);
    expect(store.tip()?.number).toBe(0n);
  });

  it('rejects mainnet/invalid chainId, bad announcer, rollbackTo > MAX_BLOCK_NUMBER, and bad batch inputs', () => {
    expect(() => LogStore.open(':memory:', { chainId: 1, announcer: ANNOUNCER, indexedFrom: 0n })).toThrow(StoreError);
    expect(() => LogStore.open(':memory:', { chainId: 31337, announcer: '0x123', indexedFrom: 0n })).toThrow(StoreError);

    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    expect(() => store.rollbackTo(MAX_BLOCK_NUMBER + 1n)).toThrow(StoreError);
    expect(() =>
      store.appendBlocks([{ header: { number: 0n, hash: '0xbad', parentHash: hx(0, 32), omitted: 0 }, announcements: [] }]),
    ).toThrow(StoreError);
  });

  it('does not mask inner error when SQLite transaction is already inactive during catch', () => {
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    const db = (store as unknown as { db: DatabaseSync }).db;
    expect(() =>
      (store as unknown as { tx: (fn: () => void) => void }).tx(() => {
        db.exec('ROLLBACK');
        throw new StoreError('inner failure');
      }),
    ).toThrow('inner failure');
  });
});

describe('JsonRpcChainReader security hardening', () => {
  it('validates timeoutMs, maxResponseBytes, and URL credentials in constructor', () => {
    expect(() => new JsonRpcChainReader({ url: 'https://user:pass@rpc.invalid' })).toThrow(RpcError);
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Infinity, 1_000_000]) {
      expect(() => new JsonRpcChainReader({ url: 'http://127.0.0.1:8545', timeoutMs })).toThrow(RpcError);
    }
    for (const maxResponseBytes of [0, -1, 1.5, Number.NaN, Infinity, 200 * 1024 * 1024]) {
      expect(() => new JsonRpcChainReader({ url: 'http://127.0.0.1:8545', maxResponseBytes })).toThrow(RpcError);
    }
  });

  it('cancels response body stream on non-2xx HTTP status and wraps stream read failures in RpcError', async () => {
    let canceled = false;
    const body = new ReadableStream({
      cancel() {
        canceled = true;
      },
    });
    const r = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      fetchImpl: () => Promise.resolve(new Response(body, { status: 502 })),
    });
    await expect(r.blockNumber()).rejects.toThrow('rpc http error');
    expect(canceled).toBe(true);

    const errStream = new ReadableStream({
      pull() {
        return Promise.reject(new Error('secret internal socket error'));
      },
    });
    const r2 = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      fetchImpl: () => Promise.resolve(new Response(errStream, { status: 200 })),
    });
    await expect(r2.blockNumber()).rejects.toSatisfy((e: unknown) => e instanceof RpcError && !e.message.includes('secret'));
  });

  it('accepts JSON-RPC error: null with own result, rejects inherited result/id, sparse arrays, and non-Uint8Array chunks', async () => {
    const rNullErr = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: null, result: '0x2a' }), { status: 200 })),
    });
    expect(await rNullErr.blockNumber()).toBe(42n);

    const rNoOwnResult = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: null }), { status: 200 })),
    });
    await expect(rNoOwnResult.blockNumber()).rejects.toThrow('malformed rpc response');

    const proto = Object.prototype as Record<string, unknown>;
    proto['result'] = '0x99';
    try {
      await expect(rNoOwnResult.blockNumber()).rejects.toThrow('malformed rpc response');
    } finally {
      delete proto['result'];
    }

    const rNoOwnId = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      fetchImpl: () => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', result: '0x2a' }), { status: 200 })),
    });
    proto['id'] = 1;
    try {
      await expect(rNoOwnId.blockNumber()).rejects.toThrow('malformed rpc response');
    } finally {
      delete proto['id'];
    }

    // Sparse arrays from JSON mocks / non-JSON fetch shims and non-Uint8Array body chunks fail closed.
    const goodHeader: ChainHeader = { number: 1n, hash: hx(1, 32), parentHash: hx(0, 32) };
    const log = rawLog(goodHeader, 0, fakeAnn(1));
    const rpcLog = {
      address: log.address,
      topics: [...log.topics],
      data: log.data,
      blockNumber: '0x1',
      blockHash: log.blockHash,
      logIndex: '0x0',
      transactionHash: log.transactionHash,
    };
    const origParse = JSON.parse;
    try {
      const sparseLogs = new Array(2);
      sparseLogs[1] = rpcLog;
      vi.spyOn(JSON, 'parse').mockReturnValueOnce({ jsonrpc: '2.0', id: 1, result: sparseLogs });
      await expect(rNullErr.announcerLogs(1n, 1n, ANNOUNCER)).rejects.toThrow('malformed rpc response');

      const sparseTopics = new Array(4);
      sparseTopics[0] = rpcLog.topics[0];
      sparseTopics[2] = rpcLog.topics[2];
      sparseTopics[3] = rpcLog.topics[3];
      vi.spyOn(JSON, 'parse').mockReturnValueOnce({
        jsonrpc: '2.0',
        id: 2,
        result: [{ ...rpcLog, topics: sparseTopics }],
      });
      await expect(rNullErr.announcerLogs(1n, 1n, ANNOUNCER)).rejects.toThrow('malformed rpc response');
    } finally {
      vi.restoreAllMocks();
      expect(JSON.parse).toBe(origParse);
    }

    const badChunkStream = new ReadableStream({
      start(controller) {
        controller.enqueue('not-a-uint8array');
        controller.close();
      },
    });
    const rBadChunk = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      fetchImpl: () => Promise.resolve({ ok: true, body: badChunkStream } as unknown as Response),
    });
    await expect(rBadChunk.blockNumber()).rejects.toThrow('rpc request failed');
  });

  it('does not retain per-call abort wrappers on a long-lived stopSignal and honors both abort and timeout', async () => {
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    let collected = 0;
    const reg = new FinalizationRegistry(() => {
      collected++;
    });

    // Patch id sequentially so JSON-RPC id check passes cleanly
    let nextId = 0;
    const readerSeq = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      timeoutMs: 60_000,
      fetchImpl: (_url, init) => {
        nextId++;
        if (init?.signal !== undefined && init.signal !== null) {
          reg.register(init.signal, undefined);
        }
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: nextId, result: '0x1' }), { status: 200 }),
        );
      },
    });

    const longLivedStop = new AbortController();
    for (let i = 0; i < 200; i++) {
      expect(await readerSeq.blockNumber(longLivedStop.signal)).toBe(1n);
    }
    for (let attempt = 0; attempt < 25 && collected < 190; attempt++) {
      gc();
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(collected).toBeGreaterThanOrEqual(190);
    expect(longLivedStop.signal.aborted).toBe(false);

    // Caller abort propagates before/during fetch, and timeout aborts fetch signal cleanly.
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    let seenPreAborted = false;
    const rAbort = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      timeoutMs: 5_000,
      fetchImpl: (_url, init) => {
        seenPreAborted = init?.signal?.aborted === true;
        return Promise.reject(new DOMException('aborted', 'AbortError'));
      },
    });
    await expect(rAbort.blockNumber(alreadyAborted.signal)).rejects.toThrow('rpc request failed');
    expect(seenPreAborted).toBe(true);

    const midFlight = new AbortController();
    const rMidFlight = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      timeoutMs: 5_000,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
          midFlight.abort();
        }),
    });
    await expect(rMidFlight.blockNumber(midFlight.signal)).rejects.toThrow('rpc request failed');

    const rTimeout = new JsonRpcChainReader({
      url: 'http://127.0.0.1:8545',
      timeoutMs: 25,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('timed out', 'TimeoutError')),
            { once: true },
          );
        }),
    });
    await expect(rTimeout.blockNumber(longLivedStop.signal)).rejects.toThrow('rpc request failed');
  });
});

describe('parseConfig hardening', () => {
  it('clamps default MAX_WINDOW_BLOCKS to 1_000_000 when ALIGN_BLOCKS is high', () => {
    const cfg = parseConfig({ ...BASE_ENV, GHOSTPAY_INDEXER_ALIGN_BLOCKS: '900000' });
    expect(cfg.maxWindowBlocks).toBe(1_000_000);
  });

  it('rejects embedded URL credentials in GHOSTPAY_INDEXER_RPC_URL without echoing them', () => {
    try {
      parseConfig({ ...BASE_ENV, GHOSTPAY_INDEXER_RPC_URL: 'https://alice:hunter2@sepolia.example.org' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as Error).message).toBe('invalid or missing GHOSTPAY_INDEXER_RPC_URL');
      expect((e as Error).message).not.toMatch(/alice|hunter2/);
    }
  });
});

describe('CLI halted serving lifecycle', () => {
  it('keeps HTTP server serving 503 HALTED with exitCode 1 until shutdown signal when reorg halts store', async () => {
    let blockCalls = 0;
    const rpcServer: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        const j = JSON.parse(body) as { id: number; method: string; params: unknown[] };
        const send = (result: unknown) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result }));
        };
        if (j.method === 'eth_chainId') return send('0x7a69');
        if (j.method === 'eth_blockNumber') {
          blockCalls++;
          return send(blockCalls >= 2 ? '0x2' : '0x1');
        }
        const forkMode = blockCalls >= 2;
        if (j.method === 'eth_getBlockByNumber') {
          const n = BigInt(j.params[0] as string);
          if (n === 0n) return send({ number: '0x0', hash: hx(forkMode ? 0xf0 : 0xa0, 32), parentHash: hx(0, 32) });
          if (n === 1n) {
            return send({
              number: '0x1',
              hash: hx(forkMode ? 0xf1 : 0xa1, 32),
              parentHash: hx(forkMode ? 0xf0 : 0xa0, 32),
            });
          }
          return send({ number: '0x2', hash: hx(0xf2, 32), parentHash: hx(0xf1, 32) });
        }
        return send([]);
      });
    });
    await new Promise<void>((r) => rpcServer.listen(0, '127.0.0.1', r));
    cleanups.push(async () => {
      rpcServer.closeAllConnections();
      await new Promise((r) => rpcServer.close(r));
    });

    const rpcPort = (rpcServer.address() as AddressInfo).port;
    const stop = new AbortController();
    const logs: string[] = [];
    let boundUrl = '';
    const prevExit = process.exitCode;
    cleanups.push(() => {
      process.exitCode = prevExit;
    });

    const done = runCli(
      {
        GHOSTPAY_INDEXER_RPC_URL: `http://127.0.0.1:${String(rpcPort)}`,
        GHOSTPAY_INDEXER_CHAIN_ID: '31337',
        GHOSTPAY_INDEXER_ANNOUNCER: ANNOUNCER,
        GHOSTPAY_INDEXER_START_BLOCK: '0',
        GHOSTPAY_INDEXER_DB: ':memory:',
        GHOSTPAY_INDEXER_PORT: '0',
        GHOSTPAY_INDEXER_POLL_MS: '100',
        GHOSTPAY_INDEXER_MAX_REORG_DEPTH: '1',
      },
      {
        signal: stop.signal,
        say: (line) => logs.push(line),
        onListening: (addr) => {
          boundUrl = `http://127.0.0.1:${String(addr.port)}`;
        },
      },
    );

    await vi.waitFor(() => expect(logs.some((l) => l.includes('halted:'))).toBe(true), { timeout: 5000 });
    expect(boundUrl).not.toBe('');

    const r = await fetch(`${boundUrl}/v1/logs?chainId=31337&from=0&to=999`);
    expect(r.status).toBe(503);
    const body = (await r.json()) as { error: { code: string } };
    expect(body.error.code).toBe('HALTED');

    stop.abort();
    await done;
    expect(process.exitCode).toBe(1);
  });
});

describe('pagination, store, and ingest boundary coverage regressions', () => {
  it('covers buildPage cursor bounds, missing parent header, multi-chunk continuity, and header-budget cuts', () => {
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    const h256 = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
    const batch = [];
    for (let i = 0; i < 2055; i++) {
      batch.push({
        header: {
          number: BigInt(i),
          hash: h256(i + 1),
          parentHash: h256(i),
          omitted: 0,
        },
        announcements: [],
      });
    }
    store.appendBlocks(batch);

    // Out-of-range cursors fail closed with BAD_REQUEST
    expect(
      buildPage(store, { chainId: 31337, from: 5n, to: 10n, pageSize: 10, cursor: 5n }, { announcer: ANNOUNCER, maxResponseBytes: 64 * 1024 }),
    ).toEqual({ ok: false, code: 'BAD_REQUEST' });
    expect(
      buildPage(store, { chainId: 31337, from: 5n, to: 10n, pageSize: 10, cursor: 11n }, { announcer: ANNOUNCER, maxResponseBytes: 64 * 1024 }),
    ).toEqual({ ok: false, code: 'BAD_REQUEST' });

    // Header-only byte budget cuts cleanly at second header (budget = 256 fits 1 header ~172B, not 2)
    const tightHeaderPage = buildPage(
      store,
      { chainId: 31337, from: 0n, to: 5n, pageSize: 10 },
      { announcer: ANNOUNCER, maxResponseBytes: ENVELOPE_RESERVE_BYTES + 256 },
    );
    expect(tightHeaderPage).toMatchObject({ ok: true, page: { next: '1', coverage: { fromBlock: '0', toBlock: '0' } } });

    // Multi-chunk (> 2048 blocks) continuity scan succeeds when contiguous
    const wide = buildPage(
      store,
      { chainId: 31337, from: 0n, to: 2054n, pageSize: 50 },
      { announcer: ANNOUNCER, maxResponseBytes: 1024 * 1024 },
    );
    expect(wide.ok).toBe(true);
    if (wide.ok) {
      expect(wide.page.headers).toHaveLength(2055);
      expect(wide.page.next).toBeNull();
    }

    // Missing parent header for cursor > indexedFrom fails closed with STORE_INCONSISTENT
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.exec('DELETE FROM headers WHERE number = 0');
    expect(
      buildPage(store, { chainId: 31337, from: 0n, to: 10n, pageSize: 10, cursor: 1n }, { announcer: ANNOUNCER, maxResponseBytes: 64 * 1024 }),
    ).toEqual({ ok: false, code: 'STORE_INCONSISTENT' });
  });

  it('serves > 128 logs in one block across multiple blockAnnouncementsAfter batches and fails closed on corrupt tails', async () => {
    const chain = new FakeChain();
    chain.mine(3, (n) => (n === 2n ? Array.from({ length: 140 }, (_, i) => fakeAnn(i, 4)) : []));
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    const ix = new Indexer({ store, reader: chain, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 10 });
    while ((await ix.syncOnce()).kind !== 'idle') {
      // drain
    }

    // First refill fetches 64 logs; second and third blockAnnouncementsAfter batches fetch remaining logs up to 140
    const all = buildPage(store, { chainId: 31337, from: 0n, to: 3n, pageSize: 200 }, { announcer: ANNOUNCER, maxResponseBytes: 1024 * 1024 });
    expect(all.ok).toBe(true);
    if (all.ok) expect(all.page.announcements).toHaveLength(140);

    // Cut inside the second blockAnnouncementsAfter iteration (limit 135 reached while fetching logs > 128)
    const cutTail = buildPage(store, { chainId: 31337, from: 0n, to: 3n, pageSize: 135 }, { announcer: ANNOUNCER, maxResponseBytes: 1024 * 1024 });
    expect(cutTail).toMatchObject({ ok: true, page: { next: '2', coverage: { fromBlock: '0', toBlock: '1' } } });

    // Corrupt block_hash at logIndex = 80 (in blockAnnouncementsAfter batch, not initial refill) -> STORE_INCONSISTENT
    const db = (store as unknown as { db: DatabaseSync }).db;
    db.exec(`UPDATE announcements SET block_hash = '${hx(0xee, 32)}' WHERE block_number = 2 AND log_index = 80`);
    expect(buildPage(store, { chainId: 31337, from: 0n, to: 3n, pageSize: 200 }, { announcer: ANNOUNCER, maxResponseBytes: 1024 * 1024 })).toEqual({
      ok: false,
      code: 'STORE_INCONSISTENT',
    });
  });

  it('validates blockAnnouncementsAfter cursors and appendBlocks announcement invariants', () => {
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());
    expect(() => store.blockAnnouncementsAfter(0n, 1.5, 10)).toThrow(StoreError);
    expect(() => store.blockAnnouncementsAfter(0n, 0, -1)).toThrow(StoreError);

    expect(() =>
      store.appendBlocks([
        {
          header: { number: 0n, hash: hx(1, 32), parentHash: hx(0, 32), omitted: 0 },
          announcements: [
            {
              blockNumber: 0n,
              logIndex: -1,
              blockHash: hx(1, 32),
              transactionHash: hx(2, 32),
              schemeId: 1n,
              stealthAddress: hx(3, 20),
              caller: hx(4, 20),
              ephemeralPublicKey: hx(5, 33),
              metadata: hx(6, 4),
            },
          ],
        },
      ]),
    ).toThrow(StoreError);
  });

  it('handles queued signal aborts, first-failure recovery, oversized remoteHead, and rollback halted races cleanly', async () => {
    const chain = new FakeChain();
    chain.mine(1);
    const store = LogStore.open(':memory:', { chainId: 31337, announcer: ANNOUNCER, indexedFrom: 0n });
    cleanups.push(() => store.close());

    let rejectFirst!: (err: Error) => void;
    let callNum = 0;
    const gate = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const slowReader: ChainReader = {
      chainId: () => Promise.resolve(31337),
      blockNumber: async () => {
        callNum++;
        if (callNum === 1) await gate;
        return chain.blockNumber();
      },
      header: (n) => chain.header(n),
      announcerLogs: (f, t, a) => chain.announcerLogs(f, t, a),
    };
    const ix = new Indexer({ store, reader: slowReader, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 5 });

    const ac = new AbortController();
    const p1 = ix.syncOnce();
    const pAbortedQueued = ix.syncOnce(ac.signal);
    const pSucceededQueued = ix.syncOnce();
    ac.abort();
    rejectFirst(new RpcError('transient upstream error'));

    await expect(p1).rejects.toThrow('transient upstream error');
    await expect(pAbortedQueued).rejects.toThrow('aborted');
    expect(await pSucceededQueued).toMatchObject({ kind: 'advanced', from: 0n, to: 1n });

    // remoteHead > MAX_BLOCK_NUMBER throws IngestError
    const hugeReader: ChainReader = {
      chainId: () => Promise.resolve(31337),
      blockNumber: () => Promise.resolve(MAX_BLOCK_NUMBER + 1n),
      header: (n) => chain.header(n),
      announcerLogs: () => Promise.resolve([]),
    };
    const ixHuge = new Indexer({ store, reader: hugeReader, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 5 });
    await expect(ixHuge.syncOnce()).rejects.toThrow('block number out of range');

    // store.halt() during rollback lookup returns halted cleanly instead of mutating
    chain.mine(1);
    await ix.syncOnce();
    const rollbackHaltingReader: ChainReader = {
      chainId: () => Promise.resolve(31337),
      blockNumber: () => chain.blockNumber(),
      header: (n) => {
        if (n === 0n) store.halt();
        return Promise.resolve({ number: n, hash: hx(0xfe, 32), parentHash: hx(0xfd, 32) });
      },
      announcerLogs: () => Promise.resolve([]),
    };
    const ixHaltedRollback = new Indexer({ store, reader: rollbackHaltingReader, chainId: 31337, announcer: ANNOUNCER, batchBlocks: 5 });
    expect(await ixHaltedRollback.syncOnce()).toEqual({ kind: 'halted' });
  });
});

