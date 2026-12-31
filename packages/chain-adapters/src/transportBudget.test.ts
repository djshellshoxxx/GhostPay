import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChainAdapterError } from './errors.js';
import { FAKE, SEPOLIA } from './fixtures.testutil.js';
import {
  RpcHttpError,
  createClient,
  fetchTransport,
  requestWithFallbackCheck,
  rpcFailure,
} from './rpc.js';
import { FakeRpcError, fakeTransport, noSleep } from './rpc.testutil.js';
import { compareProviders } from './scanVerify.js';

const RPC_URL = 'https://rpc.example.test';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('fetchTransport deadline, validation, redirect, and cancel hardening', () => {
  it('rejects invalid timeoutMs and maxBytes with INVALID_INPUT', async () => {
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
      await expect(fetchTransport.send(RPC_URL, '{}', { timeoutMs, maxBytes: 1024 })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    }
    for (const maxBytes of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(fetchTransport.send(RPC_URL, '{}', { timeoutMs: 1000, maxBytes })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    }
  });

  it('rejects non-cooperative fetch ignoring AbortSignal on timeout and cancels late body', async () => {
    vi.useFakeTimers();
    let lateCancelled = false;
    let resolveLate: ((r: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((resolve) => {
          resolveLate = resolve;
        }),
    );

    const pending = fetchTransport.send(RPC_URL, '{}', { timeoutMs: 25, maxBytes: 1024 });
    const caught = pending.then(
      () => undefined,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(25);
    const err = await caught;
    expect(err).toMatchObject({ code: 'RPC_FAILURE' });
    expect(rpcFailure(err)).toEqual({ kind: 'timeout' });

    resolveLate?.(
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            lateCancelled = true;
          },
        }),
        { status: 200 },
      ),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(lateCancelled).toBe(true);
  });

  it('rejects non-cooperative reader.read() on timeout without awaiting hanging cancel()', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => undefined);
      },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => undefined);
      },
    });
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(stalled, { status: 200 })));

    const pending = fetchTransport.send(RPC_URL, '{}', { timeoutMs: 25, maxBytes: 1024 });
    const caught = pending.then(
      () => undefined,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(25);
    const err = await caught;
    expect(err).toMatchObject({ code: 'RPC_FAILURE' });
    expect(rpcFailure(err)).toEqual({ kind: 'timeout' });
    expect(cancelled).toBe(true);
  });

  it('fails closed with RESPONSE_TOO_LARGE even when reader.cancel() never settles', async () => {
    let cancelled = false;
    const oversize = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => undefined);
      },
    });
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(oversize, { status: 200 })));

    await expect(fetchTransport.send(RPC_URL, '{}', { timeoutMs: 1000, maxBytes: 32 })).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
    expect(cancelled).toBe(true);
  });

  it('refuses redirected responses and cancels their bodies', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const redirected = { ok: true, status: 200, redirected: true, headers: new Headers(), body } as unknown as Response;
    vi.stubGlobal('fetch', () => Promise.resolve(redirected));

    const err = await fetchTransport.send(RPC_URL, '{}', { timeoutMs: 1000, maxBytes: 1024 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: 'RPC_FAILURE' });
    expect(rpcFailure(err)).toEqual({ kind: 'network' });
    expect(cancelled).toBe(true);
  });

  it('cancels non-2xx response bodies before throwing RpcHttpError', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(body, { status: 500 })));

    await expect(fetchTransport.send(RPC_URL, '{}', { timeoutMs: 1000, maxBytes: 1024 })).rejects.toBeInstanceOf(
      RpcHttpError,
    );
    expect(cancelled).toBe(true);
  });
});

describe('rawRequest UTF-8 cap and stableStringify depth guard', () => {
  it('rejects a non-conforming transport response whose UTF-8 byte length exceeds maxResponseBytes', async () => {
    const client = await createClient(SEPOLIA, RPC_URL, {
      maxResponseBytes: 64,
      retries: 0,
      transport: {
        send(_url, body) {
          const id = (JSON.parse(body) as { id: number }).id;
          if (body.includes('eth_chainId')) {
            return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id, result: '0xaa36a7' }));
          }
          // 25 three-byte CJK chars = 25 UTF-16 code units (JSON length 61 <= 64) but 111 UTF-8 bytes (> 64).
          const payload = JSON.stringify({ jsonrpc: '2.0', id, result: '漢'.repeat(25) });
          expect(payload.length).toBeLessThanOrEqual(64);
          expect(new TextEncoder().encode(payload).byteLength).toBeGreaterThan(64);
          return Promise.resolve(payload);
        },
      },
    });
    await expect(client.request('custom_echo', [])).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });

  it('fails with ChainAdapterError instead of RangeError on deeply nested JSON responses', async () => {
    let nested: unknown = 1;
    for (let i = 0; i < 80; i++) nested = [nested];
    const mk = async () =>
      createClient(SEPOLIA, RPC_URL, {
        retries: 0,
        transport: fakeTransport((method) => (method === 'eth_chainId' ? '0xaa36a7' : nested)),
      });
    const [a, b] = await Promise.all([mk(), mk()]);
    const err = await requestWithFallbackCheck(a, b, 'eth_call', []).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ChainAdapterError);
    expect((err as ChainAdapterError).code).toBe('RPC_FAILURE');
  });
});

describe('compareProviders request budget (Audit 24 AR2)', () => {
  it('stops with secondary_error once maxRequests is reached on repeated -32005 refusals', async () => {
    let logCalls = 0;
    const sec = await createClient(SEPOLIA, RPC_URL, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_blockNumber') return '0x7d0';
        if (method === 'eth_getBlockByNumber') {
          return {
            number: params[0],
            hash: `0x${BigInt(params[0] as string).toString(16).padStart(64, '0')}`,
            parentHash: `0x${'0'.repeat(64)}`,
          };
        }
        logCalls++;
        const f = params[0] as { topics?: readonly (string | null)[] };
        if (f.topics?.[3] != null) return [];
        throw new FakeRpcError(-32005);
      }),
    });
    const res = await compareProviders({
      chain: SEPOLIA,
      secondary: sec,
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 1000n,
      primaryAnnouncements: [],
      primarySkipped: 0,
      router: FAKE.router,
      maxRequests: 12,
    });
    expect(res.discrepancies.map((d) => d.kind)).toEqual(['secondary_error']);
    expect(logCalls).toBe(12);
  });

  it('has no default cap: a -32005 secondary is walked to the end of a 5001-block range unless maxRequests is set', async () => {
    let logCalls = 0;
    const sec = await createClient(SEPOLIA, RPC_URL, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_blockNumber') return '0x2710';
        logCalls++;
        const f = params[0] as { topics?: readonly (string | null)[] };
        if (f.topics?.[3] != null) return [];
        throw new FakeRpcError(-32005);
      }),
    });
    const request = {
      chain: SEPOLIA,
      secondary: sec,
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 5000n,
      primaryAnnouncements: [],
      primarySkipped: 0,
      router: FAKE.router,
    };

    const capped = await compareProviders({ ...request, maxRequests: 50 });
    expect(capped.discrepancies.map((d) => d.kind)).toEqual(['secondary_error']);
    expect(logCalls).toBe(50);

    logCalls = 0;
    const res = await compareProviders(request);
    expect(res.discrepancies).toEqual([]);
    // Every block ends on its router lane, so the walk visits each of them and then stops.
    expect(logCalls).toBeGreaterThanOrEqual(5001);
    expect(logCalls).toBeLessThanOrEqual(4 * 5001);
  });

  // Each of these needed more calls than the former default cap, which turned a readable page into secondary_error.
  it.each([
    { label: 'range limit 100 over 5000 blocks', totalBlocks: 5_000n, refused: (from: bigint, to: bigint) => to - from + 1n > 100n },
    { label: 'range limit 100 over 50000 blocks', totalBlocks: 50_000n, refused: (from: bigint, to: bigint) => to - from + 1n > 100n },
    { label: 'range limit 10 over 1000 blocks', totalBlocks: 1_000n, refused: (from: bigint, to: bigint) => to - from + 1n > 10n },
    {
      label: 'three spam blocks above the result cap',
      totalBlocks: 5_000n,
      refused: (from: bigint, to: bigint) => [100n, 2_000n, 4_000n].some((b) => b >= from && b <= to),
    },
  ])('compares the whole page by default against a secondary with $label', async ({ totalBlocks, refused }) => {
    let logCalls = 0;
    const served: (readonly [bigint, bigint])[] = [];
    const sec = await createClient(SEPOLIA, RPC_URL, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_blockNumber') return `0x${(totalBlocks + 10n).toString(16)}`;
        logCalls++;
        const f = params[0] as { fromBlock: string; toBlock: string; topics: readonly (string | null)[] };
        const from = BigInt(f.fromBlock);
        const to = BigInt(f.toBlock);
        if (f.topics[3] == null && refused(from, to)) throw new FakeRpcError(-32602);
        served.push([from, to]);
        return [];
      }),
    });
    const res = await compareProviders({
      chain: SEPOLIA,
      secondary: sec,
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: totalBlocks - 1n,
      primaryAnnouncements: [],
      primarySkipped: 0,
      router: FAKE.router,
    });
    expect(res.discrepancies).toEqual([]);
    expect(logCalls).toBeGreaterThan(50);
    // The served ranges cover the page without a gap.
    let next = 0n;
    for (const [from, to] of served) {
      expect(from).toBe(next);
      next = to + 1n;
    }
    expect(next).toBe(totalBlocks);
  });

  it('grows a kept window back after a dense stretch instead of walking the rest of the page with it', async () => {
    const totalBlocks = 50_000n;
    let logCalls = 0;
    let next = 0n;
    const sec = await createClient(SEPOLIA, RPC_URL, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_blockNumber') return `0x${(totalBlocks + 10n).toString(16)}`;
        logCalls++;
        const f = params[0] as { fromBlock: string; toBlock: string };
        const from = BigInt(f.fromBlock);
        const to = BigInt(f.toBlock);
        // A result cap: blocks below 200 are dense, and a range holding more than 20 of them is refused.
        const dense = from >= 200n ? 0n : (to < 200n ? to : 199n) - from + 1n;
        if (dense > 20n) throw new FakeRpcError(-32005);
        expect(from).toBe(next);
        next = to + 1n;
        return [];
      }),
    });
    const res = await compareProviders({
      chain: SEPOLIA,
      secondary: sec,
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: totalBlocks - 1n,
      primaryAnnouncements: [],
      primarySkipped: 0,
      router: FAKE.router,
    });
    expect(res.discrepancies).toEqual([]);
    expect(next).toBe(totalBlocks);
    // The window left by the dense stretch is 15 blocks: kept for the whole page it would take over 3000 calls, and with
    // a first try only after 256 windows it took over 300. Doubling after every success, as on main, takes 83.
    expect(logCalls).toBeLessThan(100);
  });

  it('tries a larger window after 4 kept windows, then waits twice as long, up to 32, and starts again after a served try', async () => {
    // Two stretches where a request may hold at most 10 dense blocks: 1000 blocks, then 400 blocks.
    const stretches = [
      [0n, 999n],
      [20_000n, 20_399n],
    ] as const;
    let served = 0;
    let lastSpan = 0n;
    // For each refused try (a request twice the size just served), the windows served since the refusal before it.
    const waits: { from: bigint; served: number }[] = [];
    const sec = await createClient(SEPOLIA, RPC_URL, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_blockNumber') return '0x9c40';
        const f = params[0] as { fromBlock: string; toBlock: string };
        const from = BigInt(f.fromBlock);
        const to = BigInt(f.toBlock);
        if (stretches.some(([first, last]) => (to < last ? to : last) - (from > first ? from : first) + 1n > 10n)) {
          if (to - from + 1n === 2n * lastSpan) waits.push({ from, served });
          served = 0;
          throw new FakeRpcError(-32602);
        }
        served++;
        lastSpan = to - from + 1n;
        return [];
      }),
    });
    const res = await compareProviders({
      chain: SEPOLIA,
      secondary: sec,
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: 29_999n,
      primaryAnnouncements: [],
      primarySkipped: 0,
    });
    expect(res.discrepancies).toEqual([]);
    expect(waits.filter((w) => w.from < 10_000n).map((w) => w.served)).toEqual([4, 8, 16, 32, 32, 32]);
    // The last three in the second stretch: after the served try that ended the first, the wait is 4 again, not 32. (One
    // earlier refused doubling on the way in comes from the rule shared with fetchAnnouncements, not from a try.)
    expect(waits.filter((w) => w.from >= 10_000n).map((w) => w.served).slice(-3)).toEqual([4, 8, 16]);
  });

  // A fixed limit costs the halvings at the start plus one refused try after 4, 12, 28, 60 and then every 32 kept
  // windows: 5 tries in 100 windows and 8 in 200. Doubling after every success, as on main, takes 100, 199, 199 and 400.
  it.each([
    { label: '500/500 (50k blocks, cap 500)', cap: 500, totalBlocks: 50_000n, limit: 500n, maxExpectedCalls: 100 },
    { label: '500/500 (50k blocks, cap 1000)', cap: 1000, totalBlocks: 50_000n, limit: 500n, maxExpectedCalls: 106 },
    { label: '1000/999 (50k blocks, cap 1000)', cap: 1000, totalBlocks: 50_000n, limit: 999n, maxExpectedCalls: 106 },
    { label: '2000/800 (100k blocks, cap 2000)', cap: 2000, totalBlocks: 100_000n, limit: 800n, maxExpectedCalls: 210 },
  ])('completes a full page against a secondary with fixed range limit $label', async ({ cap, totalBlocks, limit, maxExpectedCalls }) => {
    let logCalls = 0;
    const sec = await createClient({ ...SEPOLIA, getLogsMaxRange: cap }, RPC_URL, {
      retries: 0,
      sleep: noSleep,
      transport: fakeTransport((method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_blockNumber') return `0x${(totalBlocks + 10n).toString(16)}`;
        logCalls++;
        const f = params[0] as { fromBlock: string; toBlock: string };
        const span = BigInt(f.toBlock) - BigInt(f.fromBlock) + 1n;
        if (span > limit) throw new FakeRpcError(-32602);
        return [];
      }),
    });
    const res = await compareProviders({
      chain: { ...SEPOLIA, getLogsMaxRange: cap },
      secondary: sec,
      announcer: FAKE.announcer,
      fromBlock: 0n,
      toBlock: totalBlocks - 1n,
      primaryAnnouncements: [],
      primarySkipped: 0,
      router: FAKE.router,
    });
    expect(res.discrepancies).toEqual([]);
    expect(logCalls).toBeLessThanOrEqual(maxExpectedCalls);
  });
});
