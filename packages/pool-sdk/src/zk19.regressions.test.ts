import { createServer, type Server } from 'node:http';
import { describe, expect, it } from 'vitest';
import { estimatePoolCrowd } from './crowd.js';
import { PoolSdkError } from './errors.js';
import { MAX_VALUE } from './field.js';
import { buildWithdrawInputs } from './inputs.js';
import { commitment, deriveNoteSecrets, noteCommitment, nullifierHash, precommitment, type WithSeed } from './notes.js';
import { recoverNotes } from './recover.js';
import { PoolRelayerClient, type FetchLike } from './relayerClient.js';
import { sealNotes } from './store.js';
import { SyncedPool, syncPool, type DepositEvt, type PoolEvt, type PoolRpc, type WithdrawEvt } from './sync.js';
import { PoolTree } from './tree.js';
import { parseProofWire } from './wire.js';

const CHAIN = 31337;
const POOL = '0x1000000000000000000000000000000000000001' as const;
const OTHER = '0x2000000000000000000000000000000000000002' as const;
const TX = `0x${'ab'.repeat(32)}` as const;
const TEST_SEED = new Uint8Array(32).fill(7);
const withTestSeed: WithSeed = (f) => f(TEST_SEED);

function depositEvt(leaf: bigint, blockNumber: bigint, logIndex = 0, label = 11n, value = 100n, pre = 1n): DepositEvt {
  return { kind: 'deposit', blockNumber, logIndex, txHash: TX, depositor: OTHER, commitment: leaf, label, value, precommitment: pre };
}

function withdrawEvt(spentNullifier: bigint, newCommitment: bigint, blockNumber: bigint, logIndex = 0, value = 0n): WithdrawEvt {
  return {
    kind: 'withdraw',
    blockNumber,
    logIndex,
    txHash: TX,
    recipient: OTHER,
    value,
    relayerFee: 0n,
    spentNullifier,
    newCommitment,
    aspPublisher: '0x0000000000000000000000000000000000000000',
    aspRoot: 0n,
  };
}

describe('ZK19 pool-sdk bug-hunt regressions', () => {
  it('BH-04: SyncedPool.append rejects zero commitment leaves and unknown event kinds before mutating mirror', () => {
    const s = new SyncedPool(CHAIN, POOL, 1n);
    const valid = depositEvt(123n, 1n, 0);
    s.append([valid], 1n);
    const rootBefore = s.tree.root();

    expect(() => s.append([depositEvt(456n, 2n, 0), depositEvt(0n, 2n, 1)], 2n)).toThrow(PoolSdkError);
    expect(() => s.append([withdrawEvt(1n, 0n, 2n, 0)], 2n)).toThrow(PoolSdkError);
    const unknownEvt = { kind: 'unknown', blockNumber: 2n, logIndex: 0, txHash: TX } as unknown as PoolEvt;
    expect(() => s.append([valid, unknownEvt], 2n)).toThrow(PoolSdkError);

    expect(s.lastBlock).toBe(1n);
    expect(s.events).toEqual([valid]);
    expect(s.tree.root()).toBe(rootBefore);
  });

  it('BH-05: syncPool locks prior mirror, verifies pre-head snapshot, and stages reorg rewinds atomically', async () => {
    const e1 = depositEvt(101n, 1n, 0);
    const e2 = depositEvt(202n, 2n, 0);
    const e2Replacement = depositEvt(303n, 2n, 0);
    const s = new SyncedPool(CHAIN, POOL, 1n);
    s.append([e1, e2], 2n);
    const rootBefore = s.tree.root();

    await expect(syncPool({
      getChainId: () => Promise.resolve(CHAIN),
      getBlockNumber: () => Promise.resolve(2n),
      getPoolEvents: () => Promise.resolve([]),
      isKnownRoot: () => Promise.resolve(true),
    }, POOL, 1n, { prior: s, reorgDepth: -1n })).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // Reentrancy lock while sync in flight
    let releaseHead!: () => void;
    const headGate = new Promise<void>((r) => { releaseHead = r; });
    const slowRpc: PoolRpc = {
      getChainId: () => Promise.resolve(CHAIN),
      getBlockNumber: async () => {
        await headGate;
        return 2n;
      },
      getPoolEvents: () => Promise.resolve([]),
      isKnownRoot: () => Promise.resolve(true),
    };
    const first = syncPool(slowRpc, POOL, 1n, { prior: s });
    await expect(syncPool(slowRpc, POOL, 1n, { prior: s })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });
    releaseHead();
    await expect(first).resolves.toBe(s);

    // Pre-head snapshot check detects mutation during getBlockNumber
    await expect(syncPool({
      getChainId: () => Promise.resolve(CHAIN),
      getBlockNumber: () => {
        s.append([depositEvt(404n, 3n, 0)], 3n);
        return Promise.resolve(3n);
      },
      getPoolEvents: () => Promise.resolve([]),
      isKnownRoot: () => Promise.resolve(true),
    }, POOL, 1n, { prior: s })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });

    // Rollback to block 2 state before staged reorg tests
    s.rollbackTo(2n);
    const preReorgRoot = s.tree.root();

    // Failed getPoolEvents during reorgDepth > 0 preserves original mirror intact
    await expect(syncPool({
      getChainId: () => Promise.resolve(CHAIN),
      getBlockNumber: () => Promise.resolve(2n),
      getPoolEvents: () => Promise.reject(new Error('rpc-timeout')),
      isKnownRoot: () => Promise.resolve(true),
    }, POOL, 1n, { prior: s, reorgDepth: 1n })).rejects.toThrow('rpc-timeout');
    expect(s.lastBlock).toBe(2n);
    expect(s.events).toEqual([e1, e2]);
    expect(s.tree.root()).toBe(preReorgRoot);
    expect(rootBefore).toBe(preReorgRoot);

    // Concurrent external mutation during staged reorg fetch throws ROOT_MISMATCH without clobbering
    await expect(syncPool({
      getChainId: () => Promise.resolve(CHAIN),
      getBlockNumber: () => Promise.resolve(3n),
      getPoolEvents: () => {
        s.append([depositEvt(505n, 3n, 0)], 3n);
        return Promise.resolve([e2Replacement]);
      },
      isKnownRoot: () => Promise.resolve(true),
    }, POOL, 1n, { prior: s, reorgDepth: 1n })).rejects.toMatchObject({ code: 'ROOT_MISMATCH' });

    // Clean reorgDepth > 0 rewind exceeding lastBlock (back < 0n clamp) commits atomically
    await expect(syncPool({
      getChainId: () => Promise.resolve(CHAIN),
      getBlockNumber: () => Promise.resolve(2n),
      getPoolEvents: ({ fromBlock }) => Promise.resolve(fromBlock <= 1n ? [e1, e2Replacement] : [e2Replacement]),
      isKnownRoot: () => Promise.resolve(true),
    }, POOL, 1n, { prior: s, reorgDepth: 5n })).resolves.toBe(s);
    expect(s.events).toEqual([e1, e2Replacement]);
    expect(s.lastBlock).toBe(2n);
    expect(s.tree.root()).not.toBe(preReorgRoot);
  });

  it('BH-10 & BH-16(3): PoolRelayerClient validates options/timeoutMs and rejects non-object JSON or malformed info entries', async () => {
    expect(() => new PoolRelayerClient('https://relayer.example', null as unknown as Record<string, never>)).toThrow(PoolSdkError);
    expect(() => new PoolRelayerClient('https://relayer.example', [] as unknown as Record<string, never>)).toThrow(PoolSdkError);
    for (const badTimeout of [0, -1, 1.5, 300_001, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new PoolRelayerClient('https://relayer.example', { timeoutMs: badTimeout })).toThrow(PoolSdkError);
    }

    for (const badBody of ['null', '[]', '"ok"', '42']) {
      const client = new PoolRelayerClient('https://relayer.example', {
        fetch: () => Promise.resolve(new Response(badBody, { status: 200 })),
      });
      await expect(client.info()).rejects.toMatchObject({ code: 'RELAYER_ERROR' });
    }

    const baseInfo = {
      chainIds: [CHAIN],
      relayer: POOL,
      feeTo: OTHER,
      maxFeeBps: 500,
      version: '1.0.0',
    };
    const sparseChains = new Array(1);
    const badInfoPayloads: unknown[] = [
      { ...baseInfo, chainIds: sparseChains, pools: [{ chainId: CHAIN, pool: POOL }] },
      { ...baseInfo, pools: [null] },
      { ...baseInfo, pools: [[]] },
      { ...baseInfo, pools: [{ chainId: 'bad', pool: POOL }] },
    ];
    for (const payload of badInfoPayloads) {
      const client = new PoolRelayerClient('https://relayer.example', {
        fetch: () => Promise.resolve(new Response(JSON.stringify(payload), { status: 200 })),
      });
      await expect(client.info()).rejects.toMatchObject({ code: 'RELAYER_ERROR' });
    }
  });

  it('BH-11: sealNotes rejects sparse record arrays instead of skipping empty slots', async () => {
    const sparse = new Array(2) as Parameters<typeof sealNotes>[1];
    (sparse as unknown[])[0] = { chainId: CHAIN, pool: POOL, index: 0, value: '10', label: '1', spent: false };
    await expect(sealNotes(withTestSeed, sparse)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('BH-13: estimatePoolCrowd rejects NaN, Infinity, and overflow block windows', () => {
    const s = new SyncedPool(CHAIN, POOL, 1n);
    for (const w of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => estimatePoolCrowd(s, 1n, w)).toThrow(PoolSdkError);
    }
    expect(() => estimatePoolCrowd(s, 1n, Number.MAX_VALUE, { blockTimeSec: 1e-10 })).toThrow(PoolSdkError);
  });

  it('BH-14: buildWithdrawInputs rejects out-of-range note.value above MAX_VALUE or below 0', () => {
    const s0 = deriveNoteSecrets(withTestSeed, CHAIN, POOL, 0);
    const s1 = deriveNoteSecrets(withTestSeed, CHAIN, POOL, 1);
    const tree = new PoolTree();
    tree.insert(1n);
    for (const badVal of [-1n, MAX_VALUE + 1n]) {
      expect(() => buildWithdrawInputs({
        note: { chainId: CHAIN, pool: POOL, index: 0, value: badVal, label: 11n, nullifier: s0.nullifier, secret: s0.secret },
        tree,
        withdrawnValue: 1n,
        newNote: s1,
        context: 1n,
      })).toThrow(PoolSdkError);
    }
  });

  it('BH-15: recoverNotes breaks cyclic 0-value chains with composite visited key and recovers reused-index change notes', () => {
    const s0 = deriveNoteSecrets(withTestSeed, CHAIN, POOL, 0);
    const s1 = deriveNoteSecrets(withTestSeed, CHAIN, POOL, 1);
    const p0 = precommitment(s0);
    const p1 = precommitment(s1);
    const c0 = commitment(100n, 11n, p0);
    const c1 = commitment(100n, 11n, p1);
    const nh0 = nullifierHash(s0.nullifier);
    const nh1 = nullifierHash(s1.nullifier);

    const synced = new SyncedPool(CHAIN, POOL, 1n);
    synced.append([
      depositEvt(c0, 1n, 0, 11n, 100n, p0),
      // 0-value withdrawal from index 0 chaining to index 1 and back to index 0
      withdrawEvt(nh0, c1, 2n, 0, 0n),
      withdrawEvt(nh1, c0, 3n, 0, 0n),
    ], 3n);

    const rec = recoverNotes(withTestSeed, synced, 5);
    expect(rec.notes).toHaveLength(2);
    expect(rec.notes.map((n) => n.index)).toEqual([0, 1]);

    // Also recover change at an index already used by a separate deposit (same index, distinct commitment)
    const depAt1Val = 50n;
    const depAt1 = commitment(depAt1Val, 22n, p1);
    const chgAt1 = commitment(40n, 11n, p1);
    const syncedReused = new SyncedPool(CHAIN, POOL, 1n);
    syncedReused.append([
      depositEvt(depAt1, 1n, 0, 22n, depAt1Val, p1),
      depositEvt(c0, 1n, 1, 11n, 100n, p0),
      withdrawEvt(nh0, chgAt1, 2n, 0, 60n),
    ], 2n);
    const recReused = recoverNotes(withTestSeed, syncedReused, 5);
    expect(recReused.notes.some((n) => n.index === 1 && n.value === 40n && n.label === 11n)).toBe(true);
    expect(noteCommitment(recReused.notes.find((n) => n.index === 1 && n.value === 40n)!)).toBe(chgAt1);
  });

  it('wire: parseProofWire rejects sparse pubSignals array', () => {
    const sparse = new Array<string>(9);
    sparse[0] = '1';
    expect(() => parseProofWire({
      pA: ['1', '2'],
      pB: [['1', '2'], ['3', '4']],
      pC: ['5', '6'],
      pubSignals: sparse,
    }, 9)).toThrow(PoolSdkError);
  });
});

describe('ZK20 security audit regressions', () => {
  it('SEC-01: PoolRelayerClient enforces strict fetch options, rejects redirects, and caps response size at 64 KiB', async () => {
    let seenInit: Parameters<FetchLike>[1] | undefined;
    const okInfo = { chainIds: [CHAIN], pools: [{ chainId: CHAIN, pool: POOL }], relayer: POOL, feeTo: OTHER, maxFeeBps: 500, version: '1.0.0' };
    const streamClient = new PoolRelayerClient('https://relayer.example', {
      fetch: (_url, init) => {
        seenInit = init;
        return Promise.resolve(new Response(JSON.stringify(okInfo), { status: 200 }));
      },
    });
    await expect(streamClient.info()).resolves.toMatchObject({ version: '1.0.0' });
    expect(seenInit?.redirect).toBe('error');
    expect(seenInit?.credentials).toBe('omit');
    expect(seenInit?.referrerPolicy).toBe('no-referrer');
    expect(seenInit?.cache).toBe('no-store');

    const redirectedClient = new PoolRelayerClient('https://relayer.example', {
      fetch: () => Promise.resolve({ status: 200, redirected: true, text: () => Promise.resolve(JSON.stringify(okInfo)) }),
    });
    await expect(redirectedClient.info()).rejects.toMatchObject({ code: 'RELAYER_ERROR' });

    const chunk = new TextEncoder().encode('a'.repeat(33 * 1024));
    let cancelled = false;
    let pulls = 0;
    const bigStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        pulls += 1;
        if (pulls <= 4) ctrl.enqueue(chunk);
        else ctrl.close();
      },
      cancel() { cancelled = true; },
    });
    const bigStreamClient = new PoolRelayerClient('https://relayer.example', {
      fetch: () => Promise.resolve(new Response(bigStream, { status: 200 })),
    });
    await expect(bigStreamClient.info()).rejects.toMatchObject({ code: 'RELAYER_ERROR' });
    await expect(new PoolRelayerClient('https://relayer.example', {
      fetch: () => Promise.resolve(new Response('x'.repeat(65 * 1024), { status: 200 })),
    }).info()).rejects.toThrow(/too large/);
    expect(cancelled).toBe(true);

    const bigJson = JSON.stringify({ pad: 'a'.repeat(65 * 1024) });
    const bigTextClient = new PoolRelayerClient('https://relayer.example', {
      fetch: () => Promise.resolve({ status: 200, body: null, text: () => Promise.resolve(bigJson) }),
    });
    await expect(bigTextClient.info()).rejects.toThrow(/too large/);

    // Live loopback HTTP 307 redirect refusal
    let targetHits = 0;
    const listen = async (srv: Server): Promise<string> => {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => { srv.off('error', reject); resolve(); });
      });
      const addr = srv.address();
      if (addr === null || typeof addr === 'string') throw new Error('bad addr');
      return `http://127.0.0.1:${String(addr.port)}`;
    };
    const close = async (srv: Server): Promise<void> => {
      if (!srv.listening) return;
      await new Promise<void>((resolve, reject) => {
        srv.close((e) => { if (e !== undefined) reject(e); else resolve(); });
        srv.closeAllConnections();
      });
    };
    const target = createServer((_rq, rs) => { targetHits += 1; rs.end('{}'); });
    let dest = '';
    const source = createServer((_rq, rs) => { rs.writeHead(307, { Location: `${dest}/v1/info` }); rs.end(); });
    try {
      dest = await listen(target);
      const origin = await listen(source);
      await expect(new PoolRelayerClient(origin).info()).rejects.toMatchObject({ code: 'RELAYER_ERROR' });
      expect(targetHits).toBe(0);
    } finally {
      await Promise.all([close(source), close(target)]);
    }
  });

  it('SEC-05: recoverNotes computes nextIndex cleanly on empty and populated histories', () => {
    const empty = new SyncedPool(CHAIN, POOL, 1n);
    expect(recoverNotes(withTestSeed, empty, 5)).toEqual({ notes: [], nextIndex: 0 });

    const s0 = deriveNoteSecrets(withTestSeed, CHAIN, POOL, 0);
    const p0 = precommitment(s0);
    const c0 = commitment(100n, 11n, p0);
    const populated = new SyncedPool(CHAIN, POOL, 1n);
    populated.append([depositEvt(c0, 1n, 0, 11n, 100n, p0)], 1n);
    const rec = recoverNotes(withTestSeed, populated, 5);
    expect(rec.nextIndex).toBe(1);
    expect(rec.notes).toHaveLength(1);
  });
});
