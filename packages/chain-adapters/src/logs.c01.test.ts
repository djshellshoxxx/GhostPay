import { deriveStealthPayment, encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { encodeAbiParameters, getAddress } from 'viem/utils';
import { describe, expect, it, vi } from 'vitest';
import { createEvmAdapter } from './adapter.js';
import { validateManifest } from './deployments.js';
import { ChainAdapterError } from './errors.js';
import { FAKE, SEPOLIA, USDC_SEPOLIA, manifestJson, payment, recipient } from './fixtures.testutil.js';
import { ANNOUNCEMENT_TOPIC, fetchAnnouncements, validateAnnouncementLog, type ScanCursor } from './logs.js';
import { createClient, type RpcClient, type RpcLog, type RpcTransport } from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';
import type { Hex } from './types.js';

const ANN = FAKE.announcer;
const OTHER = getAddress('0x00000000000000000000000000000000000000ee');
const word = (a: string): Hex => `0x${a.replace('0x', '').toLowerCase().padStart(64, '0')}`;
const bh = (n: number, fork = 0): Hex => `0x${(n + 1000 * fork).toString(16).padStart(64, '0')}`;
const PAY = payment(recipient().meta);
const ephHex = (): Hex => `0x${Buffer.from(PAY.ephemeralPublicKey).toString('hex')}`;
const CHAIN = { ...SEPOLIA, getLogsMaxRange: 10, finalityDepth: 5 };

function mkLog(over: Partial<RpcLog> & { eph?: string; metadata?: string; topics?: string[] } = {}, block = 5, index = 0): RpcLog {
  const data = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [(over.eph ?? ephHex()) as Hex, (over.metadata ?? `0x${'ab'}${'00'.repeat(56)}`) as Hex]);
  return {
    address: ANN,
    topics: over.topics ?? [ANNOUNCEMENT_TOPIC, word('0x1'), word(PAY.stealthAddress), word(FAKE.router)],
    data,
    blockNumber: `0x${block.toString(16)}`,
    blockHash: bh(block),
    logIndex: `0x${index.toString(16)}`,
    ...over,
  };
}

interface ChainWorld {
  head: number;
  fork: number;
  logs: RpcLog[];
}

function mkClient(world: ChainWorld, overrides: Partial<Record<string, (p: unknown[]) => unknown>> = {}): Promise<RpcClient> {
  return createClient(CHAIN, 'https://rpc.example.test', {
    sleep: noSleep,
    retries: 0,
    transport: fakeTransport((m, p) => {
      const o = overrides[m];
      if (o) return o(p);
      if (m === 'eth_chainId') return '0xaa36a7';
      if (m === 'eth_blockNumber') return `0x${world.head.toString(16)}`;
      if (m === 'eth_getBlockByNumber') {
        const n = Number(BigInt(p[0] as string));
        if (n > world.head) return null;
        return { number: p[0], hash: bh(n, world.fork), parentHash: bh(Math.max(0, n - 1), world.fork), timestamp: `0x${(n + 100).toString(16)}` };
      }
      if (m === 'eth_getLogs') {
        const f = p[0] as { fromBlock: string; toBlock: string; topics: (string | null)[] };
        const from = BigInt(f.fromBlock);
        const to = BigInt(f.toBlock);
        const caller = f.topics[3];
        return world.logs.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to && (caller == null || l.topics[3]?.toLowerCase() === caller.toLowerCase()));
      }
      return null;
    }),
  });
}

describe('logs.ts hardening (C01)', () => {
  it('accepts uppercase and mixed-case transactionHash and normalizes to lowercase', () => {
    const upperTx = `0x${'AB'.repeat(16)}${'cd'.repeat(16)}`;
    const a = validateAnnouncementLog(mkLog({ transactionHash: upperTx }, 7, 2), ANN, 1n, 0n, 100n);
    expect(a?.transactionHash).toBe(upperTx.toLowerCase());
  });

  it('rejects conflicting duplicate logs at the same blockHash:logIndex while deduping identical duplicates', async () => {
    const baseTx = `0x${'aa'.repeat(32)}`;
    const otherTx = `0x${'bb'.repeat(32)}`;
    const base = mkLog({ transactionHash: baseTx }, 3, 1);

    // Identical duplicate (even with uppercase vs lowercase txHash) is safely deduped.
    const sameUpper = mkLog({ transactionHash: baseTx.toUpperCase().replace('0X', '0x') }, 3, 1);
    const okRes = await fetchAnnouncements({
      chain: CHAIN,
      client: await mkClient({ head: 9, fork: 0, logs: [base, sameUpper] }),
      announcer: ANN,
      cursor: { nextBlock: 0n },
    });
    expect(okRes.announcements).toHaveLength(1);
    expect(okRes.announcements[0]?.transactionHash).toBe(baseTx);

    // Conflicting metadata / caller / transactionHash / skipped-vs-valid / conflicting skipped -> INVALID_LOG.
    const conflictingCases: RpcLog[][] = [
      [base, mkLog({ transactionHash: otherTx }, 3, 1)],
      [base, mkLog({ transactionHash: baseTx, metadata: `0x${'ff'.repeat(57)}` }, 3, 1)],
      [base, mkLog({ transactionHash: baseTx, topics: [ANNOUNCEMENT_TOPIC, word('0x1'), word(PAY.stealthAddress), word(OTHER)] }, 3, 1)],
      [base, mkLog({ transactionHash: baseTx, metadata: '0x' }, 3, 1)],
      [mkLog({ metadata: '0x' }, 3, 1), base],
      [mkLog({ metadata: '0x' }, 3, 1), mkLog({ metadata: '0x12' }, 3, 1)],
    ];
    for (const logs of conflictingCases) {
      await expect(
        fetchAnnouncements({
          chain: CHAIN,
          client: await mkClient({ head: 9, fork: 0, logs }),
          announcer: ANN,
          cursor: { nextBlock: 0n },
        }),
      ).rejects.toMatchObject({ code: 'INVALID_LOG' });
    }
  });

  it('trims skipped count to < w.from on mid-fetch reorg rollback', async () => {
    // Window 0: [0..9] has 2 skipped logs; Window 1: [10..19] has 3 skipped logs and reorgs on recheck;
    // Window 2: [20..25] has 4 skipped logs. Rollback at w1.from = 10n must report skipped === 2!
    const logs: RpcLog[] = [
      mkLog({ metadata: '0x' }, 2, 0),
      mkLog({ metadata: '0x' }, 5, 0),
      mkLog({}, 6, 1),
      mkLog({ metadata: '0x' }, 11, 0),
      mkLog({ metadata: '0x' }, 12, 0),
      mkLog({ metadata: '0x' }, 13, 0),
      mkLog({}, 14, 1),
      mkLog({ metadata: '0x' }, 21, 0),
      mkLog({ metadata: '0x' }, 22, 0),
      mkLog({ metadata: '0x' }, 23, 0),
      mkLog({ metadata: '0x' }, 24, 0),
    ];
    let readsAt19 = 0;
    const c = await mkClient(
      { head: 25, fork: 0, logs },
      {
        eth_getBlockByNumber: (p) => {
          const n = Number(BigInt(p[0] as string));
          const fork = n === 19 && ++readsAt19 > 1 ? 1 : 0;
          return { number: p[0], hash: bh(n, fork), parentHash: bh(Math.max(0, n - 1), fork) };
        },
      },
    );
    const res = await fetchAnnouncements({ chain: CHAIN, client: c, announcer: ANN, cursor: { nextBlock: 0n } });
    expect(res.reorg).toEqual({ rolledBackTo: 10n });
    expect(res.cursor).toEqual({ nextBlock: 10n, last: { number: 9n, hash: bh(9) } });
    expect(res.announcements.map((a) => a.blockNumber)).toEqual([6n]);
    expect(res.skipped).toBe(2);

    // If the very first window [0..9] reorgs on recheck, skipped trims to 0.
    let readsAt9 = 0;
    const c0 = await mkClient(
      { head: 25, fork: 0, logs },
      {
        eth_getBlockByNumber: (p) => {
          const n = Number(BigInt(p[0] as string));
          const fork = n === 9 && ++readsAt9 > 1 ? 1 : 0;
          return { number: p[0], hash: bh(n, fork), parentHash: bh(Math.max(0, n - 1), fork) };
        },
      },
    );
    const res0 = await fetchAnnouncements({ chain: CHAIN, client: c0, announcer: ANN, cursor: { nextBlock: 0n } });
    expect(res0.reorg).toEqual({ rolledBackTo: 0n });
    expect(res0.announcements).toEqual([]);
    expect(res0.skipped).toBe(0);
  });

  it('sorts returned announcements deterministically by (blockNumber, logIndex)', async () => {
    const unordered = [mkLog({}, 8, 3), mkLog({}, 2, 5), mkLog({}, 8, 1), mkLog({}, 2, 0), mkLog({}, 15, 0)];
    const res = await fetchAnnouncements({
      chain: CHAIN,
      client: await mkClient({ head: 20, fork: 0, logs: unordered }),
      announcer: ANN,
      cursor: { nextBlock: 0n },
    });
    expect(res.announcements.map((a) => [a.blockNumber, a.logIndex])).toEqual([
      [2n, 0],
      [2n, 5],
      [8n, 1],
      [8n, 3],
      [15n, 0],
    ]);
  });

  it('throws RESPONSE_TOO_LARGE instead of a zero-progress truncated loop when window === 1n, routerFallback === true, !processed, and budget is exhausted', async () => {
    const spam = Array.from({ length: 12 }, (_, i) => mkLog({}, 7, i));
    const c = await createClient(CHAIN, 'https://rpc.example.test', {
      sleep: noSleep,
      retries: 0,
      maxResponseBytes: 2000,
      transport: fakeTransport((m, p) => {
        if (m === 'eth_chainId') return '0xaa36a7';
        if (m === 'eth_blockNumber') return '0x9';
        if (m === 'eth_getBlockByNumber') {
          const n = Number(BigInt(p[0] as string));
          return { number: p[0], hash: bh(n), parentHash: bh(Math.max(0, n - 1)) };
        }
        return spam;
      }),
    });
    // maxRange: 1, maxRequests: 1 -> single block overflows response cap, !processed, routerFallback=true, requests+1 > maxRequests
    await expect(
      fetchAnnouncements({ chain: CHAIN, client: c, announcer: ANN, router: FAKE.router, cursor: { nextBlock: 7n }, maxRange: 1, maxRequests: 1 }),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });

    // Same for provider -32602 result-count limit at window === 1n with exhausted maxRequests
    const c32602 = await mkClient(
      { head: 9, fork: 0, logs: [] },
      {
        eth_getLogs: () => {
          throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32602');
        },
      },
    );
    await expect(
      fetchAnnouncements({ chain: CHAIN, client: c32602, announcer: ANN, router: FAKE.router, cursor: { nextBlock: 7n }, maxRange: 1, maxRequests: 1 }),
    ).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });

  it('threads AbortSignal through fetchAnnouncements RPC calls and rechecks before/after awaits', async () => {
    const pre = new AbortController();
    pre.abort();
    const blockCalls = vi.fn(() => Promise.resolve(10n));
    const plainPre: RpcClient = {
      chainId: CHAIN.chainId,
      request: () => Promise.resolve(null),
      blockNumber: blockCalls,
      getBlock: () => Promise.resolve(null),
      getLogs: () => Promise.resolve([]),
    };
    await expect(
      fetchAnnouncements({ chain: CHAIN, client: plainPre, announcer: ANN, cursor: { nextBlock: 0n }, signal: pre.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(blockCalls).not.toHaveBeenCalled();

    // Mid-flight eth_getLogs hang cancelled immediately by signal
    const mid = new AbortController();
    const transport: RpcTransport = {
      send(_u, body, init) {
        const req = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
        const ok = (result: unknown) => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        if (req.method === 'eth_chainId') return ok('0xaa36a7');
        if (req.method === 'eth_blockNumber') return ok('0x14');
        if (req.method === 'eth_getBlockByNumber') {
          const num = Number(BigInt((req.params?.[0] as string) ?? '0x14'));
          return ok({ number: `0x${num.toString(16)}`, hash: bh(num), parentHash: bh(Math.max(0, num - 1)) });
        }
        return new Promise<string>((_res, rej) => {
          init.signal?.addEventListener('abort', () => { rej(new Error('aborted')); }, { once: true });
          setTimeout(() => { mid.abort(); }, 5);
        });
      },
    };
    const c = await createClient(CHAIN, 'https://rpc.example.test', { transport, retries: 0 });
    await expect(
      fetchAnnouncements({ chain: CHAIN, client: c, announcer: ANN, cursor: { nextBlock: 0n }, signal: mid.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    await expect(
      fetchAnnouncements({ chain: CHAIN, client: plainPre, announcer: ANN, cursor: { nextBlock: -1n } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('adapter.ts forward progress & cancellation (C01)', () => {
  const deployment = validateManifest(manifestJson(), 11155111);

  it('throws scan made no forward progress when batch 2+ fails to advance cursor.nextBlock', async () => {
    const mine = generateKeySet();
    const meta = encodeMetaAddress(mine);
    const p = deriveStealthPayment(meta);
    const metaHex = `0x${Buffer.from(p.metadataPrefix).toString('hex')}a9059cbb${USDC_SEPOLIA.slice(2).toLowerCase()}${(9_975_000n).toString(16).padStart(64, '0')}`;
    const log = {
      address: ANN,
      topics: [ANNOUNCEMENT_TOPIC, word('0x1'), word(p.stealthAddress), word(FAKE.router)],
      data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [`0x${Buffer.from(p.ephemeralPublicKey).toString('hex')}`, metaHex as Hex]),
      blockNumber: '0x0',
      blockHash: bh(0),
      logIndex: '0x0',
    };
    let headReads = 0;
    const client = await createClient(SEPOLIA, 'https://rpc.example.test', {
      sleep: noSleep,
      retries: 0,
      transport: fakeTransport((m, params) => {
        if (m === 'eth_chainId') return '0xaa36a7';
        if (m === 'eth_blockNumber') return ++headReads === 1 ? '0x14' : '0x5';
        if (m === 'eth_getBlockByNumber') {
          const n = Number(BigInt(params[0] as string));
          return { number: params[0], hash: bh(n), parentHash: bh(Math.max(0, n - 1)) };
        }
        return [log];
      }),
    });
    const adapter = createEvmAdapter({ chain: SEPOLIA, deployment, client });
    const collect = async (): Promise<unknown[]> => {
      const out: unknown[] = [];
      for await (const item of adapter.scan({ fromBlock: 0n }, { viewingSecret: mine.viewingSecret, spendingPublicKey: mine.spendingPublicKey }, new AbortController().signal)) {
        out.push(item);
      }
      return out;
    };
    await expect(collect()).rejects.toThrow(/node head fell below the scan range/);
  });

  it('ends adapter.scan quietly when AbortSignal cancels an in-flight RPC call and rethrows non-abort failures', async () => {
    const mine = generateKeySet();
    const ac = new AbortController();
    let getLogsCalls = 0;
    const transport: RpcTransport = {
      send(_u, body, init) {
        const req = JSON.parse(body) as { id: number; method: string; params: unknown[] };
        const ok = (result: unknown) => Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
        if (req.method === 'eth_chainId') return ok('0xaa36a7');
        if (req.method === 'eth_blockNumber') return ok('0x14');
        if (req.method === 'eth_getBlockByNumber') {
          const n = Number(BigInt(req.params[0] as string));
          return ok({ number: req.params[0], hash: bh(n), parentHash: bh(Math.max(0, n - 1)) });
        }
        getLogsCalls++;
        return new Promise<string>((_res, rej) => {
          init.signal?.addEventListener('abort', () => { rej(new Error('aborted')); }, { once: true });
          setTimeout(() => { ac.abort(); }, 5);
        });
      },
    };
    const client = await createClient(SEPOLIA, 'https://rpc.example.test', { transport, retries: 0 });
    const adapter = createEvmAdapter({ chain: SEPOLIA, deployment, client });
    const out: unknown[] = [];
    for await (const item of adapter.scan({ fromBlock: 0n }, { viewingSecret: mine.viewingSecret, spendingPublicKey: mine.spendingPublicKey }, ac.signal)) {
      out.push(item);
    }
    expect(out).toEqual([]);
    expect(getLogsCalls).toBe(1);

    // Non-abort error from fetchAnnouncements rethrows; checkpoint getBlock abort ends quietly; checkpoint non-abort rethrows
    const failLogsClient = await createClient(SEPOLIA, 'https://rpc.example.test', {
      sleep: noSleep,
      retries: 0,
      transport: fakeTransport((m, params) => {
        if (m === 'eth_chainId') return '0xaa36a7';
        if (m === 'eth_blockNumber') return '0x14';
        if (m === 'eth_getBlockByNumber') {
          const n = Number(BigInt(params[0] as string));
          return { number: params[0], hash: bh(n), parentHash: bh(Math.max(0, n - 1)) };
        }
        throw new Error('logs down');
      }),
    });
    const failLogsAdapter = createEvmAdapter({ chain: SEPOLIA, deployment, client: failLogsClient });
    const runFailLogs = async (): Promise<void> => {
      for await (const item of failLogsAdapter.scan({ fromBlock: 0n }, { viewingSecret: mine.viewingSecret, spendingPublicKey: mine.spendingPublicKey }, new AbortController().signal)) {
        expect(item).toBeDefined();
      }
    };
    await expect(runFailLogs()).rejects.toThrow();

    // Checkpoint getBlock abort + non-abort error (checkpoint check happens at block 1 when head is 1 and scan succeeded)
    const cpAc = new AbortController();
    let getBlockCalls = 0;
    const cpAbortClient = await createClient(SEPOLIA, 'https://rpc.example.test', {
      sleep: noSleep,
      retries: 0,
      transport: fakeTransport((m, params) => {
        if (m === 'eth_chainId') return '0xaa36a7';
        if (m === 'eth_blockNumber') return '0x1';
        if (m === 'eth_getBlockByNumber') {
          getBlockCalls++;
          // call 1 = headRef, call 2 = ref(doneThrough), call 3 = adapter checkpoint re-check
          if (getBlockCalls === 3) cpAc.abort();
          const n = Number(BigInt(params[0] as string));
          return { number: params[0], hash: bh(n), parentHash: bh(Math.max(0, n - 1)) };
        }
        return [];
      }),
    });
    const cpOut: unknown[] = [];
    for await (const item of createEvmAdapter({ chain: SEPOLIA, deployment, client: cpAbortClient }).scan({ fromBlock: 0n }, { viewingSecret: mine.viewingSecret, spendingPublicKey: mine.spendingPublicKey }, cpAc.signal)) {
      cpOut.push(item);
    }
    expect(cpOut).toEqual([]);

    let getBlockCalls2 = 0;
    const cpErrClient = await createClient(SEPOLIA, 'https://rpc.example.test', {
      sleep: noSleep,
      retries: 0,
      transport: fakeTransport((m, params) => {
        if (m === 'eth_chainId') return '0xaa36a7';
        if (m === 'eth_blockNumber') return '0x1';
        if (m === 'eth_getBlockByNumber') {
          getBlockCalls2++;
          if (getBlockCalls2 === 3) throw new Error('checkpoint rpc down');
          const n = Number(BigInt(params[0] as string));
          return { number: params[0], hash: bh(n), parentHash: bh(Math.max(0, n - 1)) };
        }
        return [];
      }),
    });
    const runCpErr = async (): Promise<void> => {
      for await (const item of createEvmAdapter({ chain: SEPOLIA, deployment, client: cpErrClient }).scan({ fromBlock: 0n }, { viewingSecret: mine.viewingSecret, spendingPublicKey: mine.spendingPublicKey }, new AbortController().signal)) {
        expect(item).toBeDefined();
      }
    };
    await expect(runCpErr()).rejects.toThrow();

    const _: ScanCursor = { nextBlock: 0n };
    expect(_).toBeDefined();
    expect(ChainAdapterError).toBeDefined();
  });
});
