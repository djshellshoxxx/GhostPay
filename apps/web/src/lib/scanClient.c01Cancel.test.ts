import {
  CHAINS,
  ChainAdapterError,
  type Address,
  type ChainConfig,
  type Hex,
  type RpcClient,
  type RpcLog,
  type ScanCursor,
} from '@ghostpay/chain-adapters';
import { generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKE_ANNOUNCER, FAKE_ROUTER, fakeManifest } from '../test/fakeManifest';
import { InlineWorker } from '../test/inlineWorker';
import { mockRpc } from '../test/mockRpc';
import {
  clearScanWindowCache,
  createWindowedScanClient,
  openScanClients,
  type ScanPlan,
} from './scanPrivacy';
import { checkpointKeyId, runScan } from './scanClient';

const hoisted = vi.hoisted(() => ({
  fetchOverride: undefined as
    | ((...args: unknown[]) => Promise<unknown>)
    | undefined,
}));

vi.mock('@ghostpay/chain-adapters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ghostpay/chain-adapters')>();
  return {
    ...actual,
    fetchAnnouncements: (...args: Parameters<typeof actual.fetchAnnouncements>) => {
      if (hoisted.fetchOverride !== undefined) {
        return hoisted.fetchOverride(...args) as ReturnType<typeof actual.fetchAnnouncements>;
      }
      return actual.fetchAnnouncements(...args);
    },
  };
});

// Block numbers in this file are laid out for a depth of 100, whatever the network's configured depth is.
const chain: ChainConfig = { ...(CHAINS.find((c) => c.chainId === 84532) as ChainConfig), finalityDepth: 100 };
const manifest = fakeManifest(84532);
const blockHash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

beforeEach(() => {
  hoisted.fetchOverride = undefined;
});

function withSignalAwareRpc(
  base: RpcClient,
  observedSignals: AbortSignal[],
): RpcClient {
  const wrap = (signal?: AbortSignal): RpcClient => {
    if (signal !== undefined) observedSignals.push(signal);
    const guard = (): void => {
      if (signal?.aborted === true) throw new ChainAdapterError('ABORTED', 'request aborted');
    };
    return {
      chainId: base.chainId,
      withSignal: (next) => wrap(signal === undefined ? next : AbortSignal.any([signal, next])),
      request: (m, p, opts) => {
        guard();
        return base.request(m, p, opts);
      },
      blockNumber: async () => {
        guard();
        const n = await base.blockNumber();
        guard();
        return n;
      },
      getBlock: async (n) => {
        guard();
        const b = await base.getBlock(n);
        guard();
        return b;
      },
      getLogs: async (f) => {
        guard();
        const l = await base.getLogs(f);
        guard();
        return l;
      },
    };
  };
  return wrap();
}

describe('C01 scanClient & scanPrivacy cancellation boundaries', () => {
  it('createWindowedScanClient aborts immediately during jitter sleep without issuing extra eth_getLogs', async () => {
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_blockNumber') return '0x12c'; // 300
      if (method === 'eth_getLogs') return [] as RpcLog[];
      throw new Error(`unexpected ${method}`);
    });
    const ctl = new AbortController();
    let sleepCalls = 0;
    const sleep = (): Promise<void> => {
      sleepCalls += 1;
      ctl.abort();
      // Deliberately never resolves so only abortableSleep's abort listener can wake the call.
      return new Promise<void>(() => undefined);
    };
    const windowed = createWindowedScanClient(rpc, {
      chain,
      announcer: FAKE_ANNOUNCER,
      router: FAKE_ROUTER,
      policy: { windowBlocks: 100, jitterMs: [5000, 5000] },
      sleep,
      signal: ctl.signal,
    });

    await expect(
      windowed.getLogs({
        address: FAKE_ANNOUNCER,
        topics: [
          '0x5f0eab8057630ba7676c49b4f21a0231414e79474595be8e4c432fbf6bf0f4e7',
          '0x0000000000000000000000000000000000000000000000000000000000000001',
        ],
        fromBlock: 0n,
        toBlock: 250n,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    expect(sleepCalls).toBe(1);
    const getLogCalls = rpc.calls.filter((c) => c.method === 'eth_getLogs');
    expect(getLogCalls).toHaveLength(1);
    await expect(windowed.blockNumber()).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('openScanClients aborts custom endpoint handshake with ABORTED, and leaving base usable after opening completes', async () => {
    const readyPlan: Extract<ScanPlan, { kind: 'ready' }> = {
      kind: 'ready',
      endpoint: 'https://private-rpc.test',
      allowLoopbackHttp: false,
      useSecondary: false,
      indexerUrl: undefined,
      window: { windowBlocks: 100, jitterMs: [0, 0] },
    };

    // 1) Abort during eth_chainId handshake rejects directly with ChainAdapterError('ABORTED')
    const handshakeCtl = new AbortController();
    let handshakeStarted = false;
    const hangingFetch = (_url: string, init: RequestInit): Promise<Response> => {
      handshakeStarted = true;
      return new Promise<Response>((_resolve, reject) => {
        if (init.signal?.aborted === true) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        init.signal?.addEventListener(
          'abort',
          () => {
            reject(new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    };
    const pendingOpen = openScanClients({
      plan: readyPlan,
      chain,
      announcer: FAKE_ANNOUNCER,
      router: FAKE_ROUTER,
      appRpc: () => Promise.resolve(undefined),
      fetchImpl: hangingFetch,
      sleep: () => Promise.resolve(),
      signal: handshakeCtl.signal,
    });
    await vi.waitFor(() => {
      expect(handshakeStarted).toBe(true);
    });
    handshakeCtl.abort();
    await expect(pendingOpen).rejects.toMatchObject({ code: 'ABORTED' });

    // 2) After opening, aborting scan signal stops clients.scan while keeping clients.base usable
    const postOpenCtl = new AbortController();
    let routeValid = true;
    const okFetch = (_url: string, init: RequestInit): Promise<Response> => {
      const parsed = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as { id?: number; method?: string };
      const result = parsed.method === 'eth_chainId' ? '0x14a34' : parsed.method === 'eth_blockNumber' ? '0x64' : [];
      return Promise.resolve(
        new Response(JSON.stringify({ jsonrpc: '2.0', id: parsed.id ?? 1, result }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    };
    const clients = await openScanClients({
      plan: readyPlan,
      chain,
      announcer: FAKE_ANNOUNCER,
      router: FAKE_ROUTER,
      appRpc: () => Promise.resolve(undefined),
      fetchImpl: okFetch,
      sleep: () => Promise.resolve(),
      assertCurrent: () => {
        if (!routeValid) throw new Error('route changed');
      },
      signal: postOpenCtl.signal,
    });
    expect(clients).toBeDefined();
    postOpenCtl.abort();

    await expect(
      clients!.scan.getLogs({
        address: FAKE_ANNOUNCER,
        topics: [
          '0x5f0eab8057630ba7676c49b4f21a0231414e79474595be8e4c432fbf6bf0f4e7',
          '0x0000000000000000000000000000000000000000000000000000000000000001',
        ],
        fromBlock: 0n,
        toBlock: 10n,
      }),
    ).rejects.toMatchObject({ code: 'ABORTED' });

    await expect(clients!.base.blockNumber()).resolves.toBe(100n);
    routeValid = false;
    await expect(clients!.base.blockNumber()).rejects.toThrow();
  });

  it('runScan propagates signal through withSignal to primary and secondary clients and stops cleanly', async () => {
    const keys = generateKeySet();
    const ctl = new AbortController();
    const primarySignals: AbortSignal[] = [];
    const secondarySignals: AbortSignal[] = [];
    let secondaryBlocked = false;
    let releaseSecondary!: () => void;
    const secondaryGate = new Promise<void>((resolve) => {
      releaseSecondary = resolve;
    });

    const rawPrimary = mockRpc(84532, (method) => {
      if (method === 'eth_blockNumber') return '0x64';
      if (method === 'eth_getBlockByNumber') return { hash: blockHash(100), parentHash: blockHash(99) };
      if (method === 'eth_getLogs') return [];
      throw new Error(`unexpected ${method}`);
    });
    const rawSecondary: RpcClient = {
      chainId: 84532,
      request: () => Promise.resolve('0x64'),
      blockNumber: async () => {
        secondaryBlocked = true;
        await secondaryGate;
        return 100n;
      },
      getBlock: () => Promise.resolve(null),
      getLogs: () => Promise.resolve([]),
    };

    const primary = withSignalAwareRpc(rawPrimary, primarySignals);
    const secondary = withSignalAwareRpc(rawSecondary, secondarySignals);
    const worker = new InlineWorker();
    const onDiscrepancy = vi.fn();

    const scanPromise = runScan({
      chain,
      manifest,
      client: primary,
      secondaryClient: secondary,
      cursor: { nextBlock: 0n },
      viewingKey: unsafeRevealSecret(keys.viewingSecret),
      spendingPublicKeyHex: hexOf(keys.spendingPublicKey),
      keyId: checkpointKeyId(hexOf(keys.spendingPublicKey), hexOf(keys.viewingPublicKey)),
      createWorker: () => worker,
      signal: ctl.signal,
      onDiscrepancy,
    });

    await vi.waitFor(() => {
      expect(secondaryBlocked).toBe(true);
    });
    ctl.abort();
    releaseSecondary();
    const res = await scanPromise;

    expect(primarySignals.some((s) => s.aborted)).toBe(true);
    expect(secondarySignals.some((s) => s.aborted)).toBe(true);
    expect(onDiscrepancy).not.toHaveBeenCalled();
    expect(res.discrepancies).toHaveLength(0);
    expect(worker.terminated).toBe(true);
  });

  it('runScan breaks zero-progress truncated loops cleanly with limitReached: true', async () => {
    const keys = generateKeySet();
    const progressCalls: { nextBlock: bigint; limitReached?: boolean }[] = [];
    let fetchCount = 0;
    hoisted.fetchOverride = () => {
      fetchCount += 1;
      return Promise.resolve({
        announcements: [],
        skipped: 0,
        cursor: { nextBlock: 100n } satisfies ScanCursor,
        head: 200n,
        truncated: true,
      });
    };

    const primary = mockRpc(84532, () => {
      throw new Error('should not hit raw rpc when mocked');
    });
    const secondary = mockRpc(84532, (m) => {
      if (m === 'eth_blockNumber') return '0xc8';
      throw new Error(`unexpected ${m}`);
    });

    const res = await runScan({
      chain,
      manifest,
      client: primary,
      secondaryClient: secondary,
      cursor: { nextBlock: 100n },
      viewingKey: unsafeRevealSecret(keys.viewingSecret),
      spendingPublicKeyHex: hexOf(keys.spendingPublicKey),
      keyId: checkpointKeyId(hexOf(keys.spendingPublicKey), hexOf(keys.viewingPublicKey)),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      maxPages: 50,
      onProgress: (p) => {
        progressCalls.push(p);
      },
    });

    expect(fetchCount).toBe(1);
    expect(res.limitReached).toBe(true);
    expect(res.cursor.nextBlock).toBe(100n);
    expect(progressCalls.at(-1)?.limitReached).toBe(true);
    expect(secondary.calls.filter((c) => c.method === 'eth_getLogs')).toHaveLength(0);
  });

  it('runScan clears windowed cache on res.reorg and skips compareProviders when res.cursor.last.number < pageFrom', async () => {
    const keys = generateKeySet();
    let getLogRpcHits = 0;
    const rawPrimary = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_blockNumber') return '0x1f4'; // 500
      if (method === 'eth_getLogs') {
        getLogRpcHits += 1;
        return [] as RpcLog[];
      }
      if (method === 'eth_getBlockByNumber') {
        const n = Number(params[0]);
        return { hash: blockHash(n), parentHash: blockHash(Math.max(0, n - 1)) };
      }
      throw new Error(`unexpected ${method}`);
    });
    const windowedPrimary = createWindowedScanClient(rawPrimary, {
      chain,
      announcer: FAKE_ANNOUNCER,
      router: FAKE_ROUTER,
      policy: { windowBlocks: 100, jitterMs: [0, 0] },
      sleep: () => Promise.resolve(),
    });
    const filter = {
      address: FAKE_ANNOUNCER as Address,
      topics: [
        '0x5f0eab8057630ba7676c49b4f21a0231414e79474595be8e4c432fbf6bf0f4e7',
        '0x0000000000000000000000000000000000000000000000000000000000000001',
      ] as readonly Hex[],
      fromBlock: 0n,
      toBlock: 99n,
    };
    // Populate cache for finalized window [0, 99] while head=500.
    await windowedPrimary.getLogs(filter);
    await windowedPrimary.getLogs(filter);
    expect(getLogRpcHits).toBe(1);

    let secondaryGetLogsHits = 0;
    const secondary = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_blockNumber') return '0x1f4';
      if (method === 'eth_getBlockByNumber') {
        const n = Number(params[0]);
        return { hash: blockHash(n), parentHash: blockHash(Math.max(0, n - 1)) };
      }
      if (method === 'eth_getLogs') {
        secondaryGetLogsHits += 1;
        return [];
      }
      throw new Error(`unexpected ${method}`);
    });

    // cursor starts at nextBlock: 120, reorg rolledBackTo: 120, but cursor.last is at block 119 (< pageFrom 120).
    hoisted.fetchOverride = () => Promise.resolve({
      announcements: [],
      skipped: 0,
      cursor: { nextBlock: 120n, last: { number: 119n, hash: blockHash(119) } } satisfies ScanCursor,
      head: 500n,
      truncated: false,
      reorg: { rolledBackTo: 120n },
    });

    const onReorg = vi.fn().mockResolvedValue(undefined);
    const res = await runScan({
      chain,
      manifest,
      client: windowedPrimary,
      secondaryClient: secondary,
      cursor: { nextBlock: 120n, last: { number: 120n, hash: blockHash(999) } },
      viewingKey: unsafeRevealSecret(keys.viewingSecret),
      spendingPublicKeyHex: hexOf(keys.spendingPublicKey),
      keyId: checkpointKeyId(hexOf(keys.spendingPublicKey), hexOf(keys.viewingPublicKey)),
      createWorker: () => new InlineWorker(),
      signal: new AbortController().signal,
      onReorg,
    });

    expect(onReorg).toHaveBeenCalledTimes(1);
    // compareProviders must not run with fromBlock(120) > toBlock(119), which would throw INVALID_INPUT.
    expect(secondaryGetLogsHits).toBe(0);
    expect(res.discrepancies).toHaveLength(0);

    // Cache inside windowedPrimary must have been cleared by res.reorg, forcing a fresh eth_getLogs call.
    await windowedPrimary.getLogs(filter);
    expect(getLogRpcHits).toBe(2);

    // Direct helper clearScanWindowCache clears cached window explicitly too.
    clearScanWindowCache(windowedPrimary);
    await windowedPrimary.getLogs(filter);
    expect(getLogRpcHits).toBe(3);
  });
});
