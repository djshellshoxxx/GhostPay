// Tor-like network conditions for the EVM RPC client (W4 / B4.1): cancellation, Retry-After, capped jittered
// back-off, and the rule that a transaction submission is never sent twice by the client. Fake transports and
// injected sleeps only: no network, no timers. Node results here are NOT Tor Browser evidence.
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChainAdapterError } from './errors.js';
import { SEPOLIA } from './fixtures.testutil.js';
import { RpcHttpError, createClient, createReconciledClient, fetchTransport, isRpcCancelled, isSubmissionMethod, parseRetryAfter, type RpcTransport } from './rpc.js';
import { FakeRpcError, fakeTransport, noSleep } from './rpc.testutil.js';

const URL_OK = 'https://rpc.example.test/v1';
const CHAIN_OK = JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0xaa36a7' });

/** A node that answers `eth_chainId` and whatever `answer` returns; `fail` decides per call whether the send fails. */
function scripted(opts: {
  readonly fail?: (n: number, method: string) => unknown;
  readonly answer?: (method: string) => unknown;
  readonly seen?: { method: string; signal: AbortSignal | undefined; timeoutMs: number }[];
}): { transport: RpcTransport; sends: () => string[] } {
  const methods: string[] = [];
  const base = fakeTransport((m) => (m === 'eth_chainId' ? '0xaa36a7' : opts.answer === undefined ? '0x10' : opts.answer(m)));
  return {
    sends: () => methods,
    transport: {
      send(u, body, init) {
        const method = (JSON.parse(body) as { method: string }).method;
        methods.push(method);
        opts.seen?.push({ method, signal: init.signal, timeoutMs: init.timeoutMs });
        const failure = opts.fail?.(methods.length, method);
        if (failure !== undefined) return Promise.reject(failure instanceof Error ? failure : new Error('boom'));
        return base.send(u, body, init);
      },
    },
  };
}

const base = { sleep: noSleep, random: () => 0.5, chainRecheckMs: 0 } as const;

describe('cancellation (AbortSignal)', () => {
  it('an already-aborted signal sends nothing and reports a cancellation', async () => {
    const node = scripted({});
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base });
    const before = node.sends().length;
    const ctl = new AbortController();
    ctl.abort();
    const err: unknown = await c.request('eth_blockNumber', [], { signal: ctl.signal }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainAdapterError);
    expect(isRpcCancelled(err)).toBe(true);
    expect(node.sends().length).toBe(before);
  });

  it('passes the signal to the transport and a mid-flight abort ends the request without retries', async () => {
    const seen: { method: string; signal: AbortSignal | undefined; timeoutMs: number }[] = [];
    const ctl = new AbortController();
    let calls = 0;
    const hangs: RpcTransport = {
      send(u, body, init) {
        calls++;
        if ((JSON.parse(body) as { method: string }).method === 'eth_chainId') return Promise.resolve(CHAIN_OK);
        seen.push({ method: 'x', signal: init.signal, timeoutMs: init.timeoutMs });
        // A transport that never settles on its own, as a Tor circuit that stalls would.
        return new Promise(() => undefined);
      },
    };
    const c = await createClient(SEPOLIA, URL_OK, { transport: hangs, ...base });
    const pending = c.request('eth_blockNumber', [], { signal: ctl.signal });
    ctl.abort();
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(isRpcCancelled(err)).toBe(true);
    expect(seen[0]?.signal).toBe(ctl.signal);
    expect(calls).toBe(2); // eth_chainId + one blockNumber send: no retry after a cancel
  });

  it('accepts a bare AbortSignal as the third argument, like the other GhostPay RPC surfaces (paymentKeyExport, solana-stealth)', async () => {
    const node = scripted({});
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base });
    const ctl = new AbortController();
    ctl.abort();
    expect(isRpcCancelled(await c.request('eth_blockNumber', [], ctl.signal).catch((e: unknown) => e))).toBe(true);
    expect(isRpcCancelled(await c.blockNumber(ctl.signal).catch((e: unknown) => e))).toBe(true);
    expect(await c.request('eth_blockNumber', [], new AbortController().signal)).toBe('0x10');
  });

  it('a cancel is not evidence of a changed backend: the next request needs no extra chain check', async () => {
    const node = scripted({});
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base });
    const ctl = new AbortController();
    ctl.abort();
    await c.request('eth_blockNumber', [], { signal: ctl.signal }).catch(() => undefined);
    const before = node.sends().length;
    await c.blockNumber();
    expect(node.sends().slice(before)).toEqual(['eth_blockNumber']);
  });

  it('abort during the back-off sleep stops at once and does not send again', async () => {
    const ctl = new AbortController();
    let sleeping = false;
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' ? new RpcHttpError(503) : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, {
      transport: node.transport, ...base, retries: 3,
      sleep: () => { sleeping = true; return new Promise(() => undefined); }, // never wakes by itself
    });
    const pending = c.request('eth_blockNumber', [], { signal: ctl.signal });
    await vi.waitFor(() => { expect(sleeping).toBe(true); });
    ctl.abort();
    expect(isRpcCancelled(await pending.catch((e: unknown) => e))).toBe(true);
    expect(node.sends().filter((m) => m === 'eth_blockNumber')).toHaveLength(1);
  });

  it('a cancel that lands while a failure is being handled wins over the retry', async () => {
    const ctl = new AbortController();
    let sends = 0;
    const t: RpcTransport = {
      send: (u, b) => {
        if ((JSON.parse(b) as { method: string }).method === 'eth_chainId') return Promise.resolve(CHAIN_OK);
        sends++;
        ctl.abort(); // the person leaves just as the answer fails
        return Promise.reject(new RpcHttpError(503));
      },
    };
    const c = await createClient(SEPOLIA, URL_OK, { transport: t, ...base, retries: 3 });
    const err: unknown = await c.request('eth_blockNumber', [], { signal: ctl.signal }).catch((e: unknown) => e);
    expect(isRpcCancelled(err)).toBe(true);
    expect(sends).toBe(1);
  });

  it('createClient itself can be cancelled before any request', async () => {
    const node = scripted({});
    const ctl = new AbortController();
    ctl.abort();
    const err: unknown = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, signal: ctl.signal }).catch((e: unknown) => e);
    expect(isRpcCancelled(err)).toBe(true);
    expect(node.sends()).toEqual([]);
  });

  it('a per-request timeout overrides the client default and is validated', async () => {
    const seen: { method: string; signal: AbortSignal | undefined; timeoutMs: number }[] = [];
    const node = scripted({ seen });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, timeoutMs: 10_000 });
    await c.request('eth_blockNumber', [], { timeoutMs: 45_000 });
    await c.request('eth_blockNumber', [], { timeoutMs: Number.NaN });
    await c.request('eth_blockNumber', [], { timeoutMs: -1 });
    await c.request('eth_blockNumber', []);
    expect(seen.filter((s) => s.method === 'eth_blockNumber').map((s) => s.timeoutMs)).toEqual([45_000, 10_000, 10_000, 10_000]);
  });
});

describe('fetchTransport timeout versus cancellation versus network failure', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const stalls = (): void => {
    vi.stubGlobal('fetch', vi.fn((_u: string, i: RequestInit) => new Promise((_r, rej) => { i.signal?.addEventListener('abort', () => { rej(new Error('aborted')); }); })));
  };
  const kindOf = (e: unknown): unknown => (e instanceof ChainAdapterError ? e.failure?.kind : undefined);

  it('labels our own deadline a timeout', async () => {
    stalls();
    const err: unknown = await fetchTransport.send(URL_OK, '{}', { timeoutMs: 5, maxBytes: 10 }).catch((e: unknown) => e);
    expect(kindOf(err)).toBe('timeout');
  });
  it('labels a caller abort a cancellation, not a timeout, and stops the fetch', async () => {
    stalls();
    const ctl = new AbortController();
    const pending = fetchTransport.send(URL_OK, '{}', { timeoutMs: 60_000, maxBytes: 10, signal: ctl.signal });
    ctl.abort();
    const err: unknown = await pending.catch((e: unknown) => e);
    expect(kindOf(err)).toBe('cancelled');
    expect(isRpcCancelled(err)).toBe(true);
  });
  it('rejects at once when the signal is already aborted, without calling fetch', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    const ctl = new AbortController();
    ctl.abort();
    const err: unknown = await fetchTransport.send(URL_OK, '{}', { timeoutMs: 1000, maxBytes: 10, signal: ctl.signal }).catch((e: unknown) => e);
    expect(isRpcCancelled(err)).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });
  it('labels a rejected fetch as a network failure and never echoes its text', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('NetworkError when attempting to fetch https://user:pw@secret.example/key'))));
    const err: unknown = await fetchTransport.send(URL_OK, '{}', { timeoutMs: 1000, maxBytes: 10 }).catch((e: unknown) => e);
    expect(kindOf(err)).toBe('network');
    expect((err as Error).message).not.toMatch(/secret|user|pw/);
  });
  it('a response whose headers cannot be read still maps to its status', async () => {
    const hostile = { ok: false, status: 429, get headers(): Headers { throw new Error('hostile getter'); } };
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(hostile)));
    await expect(fetchTransport.send(URL_OK, '{}', { timeoutMs: 1000, maxBytes: 10 })).rejects.toMatchObject({ status: 429, retryAfterMs: undefined });
  });
  it('reads Retry-After from a 429 and from a 503 and keeps the status', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('no', { status: 429, headers: { 'retry-after': '7' } }))));
    await expect(fetchTransport.send(URL_OK, '{}', { timeoutMs: 1000, maxBytes: 10 })).rejects.toMatchObject({ status: 429, retryAfterMs: 7000 });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('no', { status: 503, headers: { 'retry-after': '2' } }))));
    await expect(fetchTransport.send(URL_OK, '{}', { timeoutMs: 1000, maxBytes: 10 })).rejects.toMatchObject({ status: 503, retryAfterMs: 2000 });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('no', { status: 429 }))));
    const none: unknown = await fetchTransport.send(URL_OK, '{}', { timeoutMs: 1000, maxBytes: 10 }).catch((e: unknown) => e);
    expect((none as RpcHttpError).retryAfterMs).toBeUndefined();
  });
});

describe('parseRetryAfter (hostile input)', () => {
  const NOW = Date.parse('2026-12-16T12:00:00Z');
  it('reads delta-seconds and HTTP-dates', () => {
    expect(parseRetryAfter('0', NOW)).toBe(0);
    expect(parseRetryAfter('120', NOW)).toBe(120_000);
    expect(parseRetryAfter(' 5 ', NOW)).toBe(5_000);
    expect(parseRetryAfter('Wed, 16 Dec 2026 12:00:30 GMT', NOW)).toBe(30_000);
  });
  it('rejects anything else instead of guessing', () => {
    for (const bad of [null, '', '-1', '1.5', '1e3', '0x10', 'soon', 'NaN', 'Infinity', '9'.repeat(40), 'Wed, 16 Dec 2026 11:00:00 GMT']) {
      const v = parseRetryAfter(bad, NOW);
      expect(v === undefined || v === 0, String(bad)).toBe(true);
    }
    expect(parseRetryAfter('Wed, 16 Dec 2026 11:00:00 GMT', NOW)).toBeUndefined(); // already past
  });
  it('never returns a negative, fractional, NaN or absurd wait, for any text', () => {
    fc.assert(fc.property(fc.string({ maxLength: 80 }), fc.integer({ min: 0, max: 4_102_444_800_000 }), (s, now) => {
      const v = parseRetryAfter(s, now);
      if (v === undefined) return true;
      return Number.isInteger(v) && v >= 0 && v <= 24 * 3_600_000;
    }), { numRuns: 500 });
  });
});

describe('Retry-After and capped, jittered back-off', () => {
  const rateLimited = (retryAfterMs?: number): RpcHttpError => new RpcHttpError(429, retryAfterMs);

  it('waits at least Retry-After before the retry, then succeeds', async () => {
    const sleeps: number[] = [];
    let limited = 1;
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' && limited-- > 0 ? rateLimited(4000) : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, baseDelayMs: 100, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
    expect(await c.blockNumber()).toBe(16n);
    expect(sleeps[0]).toBeGreaterThanOrEqual(4000);
    expect(sleeps).toHaveLength(1);
  });

  it('gives up without waiting when Retry-After exceeds what a person should be made to wait, and says how long', async () => {
    const sleeps: number[] = [];
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' ? rateLimited(600_000) : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
    const err = await c.blockNumber().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainAdapterError);
    expect((err as ChainAdapterError).failure).toMatchObject({ kind: 'rate-limited', httpStatus: 429, retryAfterMs: 600_000, attempts: 1 });
    expect(sleeps).toEqual([]);
    expect(node.sends().filter((m) => m === 'eth_blockNumber')).toHaveLength(1);
  });

  it('maxRetryAfterMs is configurable', async () => {
    const sleeps: number[] = [];
    let limited = 1;
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' && limited-- > 0 ? rateLimited(600_000) : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, maxRetryAfterMs: 900_000, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
    expect(await c.blockNumber()).toBe(16n);
    expect(sleeps[0]).toBeGreaterThanOrEqual(600_000);
  });

  it('a 429 without Retry-After still backs off with jitter and keeps the retry bound', async () => {
    const sleeps: number[] = [];
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' ? rateLimited() : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, retries: 2, baseDelayMs: 100, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
    const err = await c.blockNumber().catch((e: unknown) => e);
    expect((err as ChainAdapterError).failure).toMatchObject({ kind: 'rate-limited', attempts: 3 });
    expect(node.sends().filter((m) => m === 'eth_blockNumber')).toHaveLength(3);
    expect(sleeps).toHaveLength(2);
  });

  it('maxDelayMs caps the exponential growth', async () => {
    const sleeps: number[] = [];
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' ? new RpcHttpError(503) : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }, random: () => 0.999999, chainRecheckMs: 0, retries: 5, baseDelayMs: 1000, maxDelayMs: 1500 });
    await c.blockNumber().catch(() => undefined);
    expect(sleeps.length).toBeGreaterThan(0);
    for (const s of sleeps) expect(s).toBeLessThanOrEqual(1500);
  });

  it('property: every jittered wait is an integer in [0, min(maxDelayMs, base*2^attempt)] and Retry-After is a floor', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: 5_000 }), fc.integer({ min: 1, max: 20_000 }), fc.double({ min: 0, max: 0.999999, noNaN: true }), fc.option(fc.integer({ min: 0, max: 20_000 }), { nil: undefined }),
      async (baseDelay, maxDelay, r, retryAfter) => {
        const sleeps: number[] = [];
        const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' ? new RpcHttpError(429, retryAfter) : undefined) });
        const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }, random: () => r, chainRecheckMs: 0, retries: 4, baseDelayMs: baseDelay, maxDelayMs: maxDelay, maxRetryAfterMs: 30_000 });
        await c.blockNumber().catch(() => undefined);
        sleeps.forEach((s, attempt) => {
          const ceiling = Math.min(maxDelay, baseDelay * 2 ** attempt);
          expect(Number.isInteger(s)).toBe(true);
          expect(s).toBeGreaterThanOrEqual(retryAfter ?? 0);
          expect(s).toBeLessThanOrEqual(Math.max(ceiling, retryAfter ?? 0));
        });
      },
    ), { numRuns: 100 });
  });

  it('defaults are unchanged: three attempts, the same jitter formula', async () => {
    const sleeps: number[] = [];
    let n = 0;
    const t: RpcTransport = { send: () => { n++; return Promise.reject(new RpcHttpError(500)); } };
    await expect(createClient(SEPOLIA, URL_OK, { transport: t, random: () => 0.5, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); } })).rejects.toThrow(/http status 500/);
    expect(n).toBe(3);
    expect(sleeps).toEqual([100, 200]);
  });
});

describe('a transaction submission is never sent twice by the client', () => {
  const fails: readonly (readonly [string, () => unknown])[] = [
    ['transport timeout', () => new ChainAdapterError('RPC_FAILURE', 'transport error or timeout', { failure: { kind: 'timeout', attempts: 1, outcomeUnknown: false } })],
    ['network error', () => new TypeError('Failed to fetch')],
    ['HTTP 502', () => new RpcHttpError(502)],
    ['HTTP 503 with Retry-After', () => new RpcHttpError(503, 1000)],
    ['HTTP 429', () => new RpcHttpError(429, 1000)],
    ['unknown thrown value', () => 'weird'],
  ];

  it.each(fails)('after a %s the raw transaction was handed over exactly once and the outcome is unknown', async (_name, make) => {
    const node = scripted({ fail: (_n, m) => (m === 'eth_sendRawTransaction' ? make() : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, retries: 5 });
    const err = await c.request('eth_sendRawTransaction', ['0xdeadbeef']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChainAdapterError);
    expect((err as ChainAdapterError).failure?.outcomeUnknown).toBe(true);
    expect(node.sends().filter((m) => m === 'eth_sendRawTransaction')).toHaveLength(1);
  });

  it('a JSON-RPC rate-limit error object is not retried for a submission either, and is not "unknown"', async () => {
    const t = fakeTransport((m) => { if (m === 'eth_chainId') return '0xaa36a7'; throw new FakeRpcError(-32005); });
    let sends = 0;
    const counting: RpcTransport = { send: (u, b, i) => { sends++; return t.send(u, b, i); } };
    const c = await createClient(SEPOLIA, URL_OK, { transport: counting, ...base, retries: 5 });
    sends = 0;
    const err = await c.request('eth_sendRawTransaction', ['0x01']).catch((e: unknown) => e);
    expect(sends).toBe(1);
    expect((err as ChainAdapterError).failure).toMatchObject({ kind: 'rate-limited', outcomeUnknown: false });
  });

  it('a submission whose signal was already aborted is never sent and is not reported as "unknown"', async () => {
    const node = scripted({});
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, retries: 5 });
    const sendsBefore = node.sends().filter((m) => m === 'eth_sendRawTransaction').length;
    const ctl = new AbortController();
    ctl.abort();
    const err = await c.request('eth_sendRawTransaction', ['0xdeadbeef'], { signal: ctl.signal }).catch((e: unknown) => e);
    expect(isRpcCancelled(err)).toBe(true);
    // Nothing left this page, so there is no outcome to doubt (contrast with a cancel in flight, which is "unknown").
    expect((err as ChainAdapterError).failure).toMatchObject({ kind: 'cancelled', attempts: 0, outcomeUnknown: false });
    expect(node.sends().filter((m) => m === 'eth_sendRawTransaction').length).toBe(sendsBefore);
  });

  it('other eth_send* methods are covered; reads are not', () => {
    for (const m of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sendUserOperation', 'eth_sendRawTransactionConditional', 'personal_sendTransaction']) expect(isSubmissionMethod(m), m).toBe(true);
    for (const m of ['eth_getTransactionReceipt', 'eth_call', 'eth_chainId', 'eth_estimateGas', 'eth_getLogs', 'eth_sign']) expect(isSubmissionMethod(m), m).toBe(false);
  });

  it('reads keep their bounded retries', async () => {
    let n = 0;
    const node = scripted({ fail: (_n, m) => (m === 'eth_getTransactionReceipt' && ++n <= 2 ? new RpcHttpError(503) : undefined), answer: (m) => (m === 'eth_getTransactionReceipt' ? null : '0x10') });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, retries: 2 });
    expect(await c.request('eth_getTransactionReceipt', ['0x' + '11'.repeat(32)])).toBeNull();
    expect(node.sends().filter((m) => m === 'eth_getTransactionReceipt')).toHaveLength(3);
  });

  it('property: whatever the failure pattern, a submission produces one send and the next read re-verifies the chain', async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 0, max: 5 }), fc.constantFrom(...fails.map((f) => f[0])),
      async (retries, name) => {
        const make = fails.find((f) => f[0] === name)?.[1] ?? (() => new Error('x'));
        const node = scripted({ fail: (_n, m) => (m === 'eth_sendRawTransaction' ? make() : undefined) });
        const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, retries });
        await c.request('eth_sendRawTransaction', ['0x02']).catch(() => undefined);
        expect(node.sends().filter((m) => m === 'eth_sendRawTransaction')).toHaveLength(1);
        const before = node.sends().length;
        await c.blockNumber();
        expect(node.sends().slice(before)).toEqual(['eth_chainId', 'eth_blockNumber']); // the reconnect check from S3-14 stays
      },
    ), { numRuns: 60 });
  });

  it('the reconciled client sends a submission to the primary only, once', async () => {
    const a = scripted({ fail: (_n, m) => (m === 'eth_sendRawTransaction' ? new RpcHttpError(503) : undefined) });
    const b = scripted({});
    const ca = await createClient(SEPOLIA, URL_OK, { transport: a.transport, ...base });
    const cb = await createClient(SEPOLIA, URL_OK, { transport: b.transport, ...base });
    const both = createReconciledClient(ca, cb, { sleep: noSleep });
    await both.request('eth_sendRawTransaction', ['0x03']).catch(() => undefined);
    expect(a.sends().filter((m) => m === 'eth_sendRawTransaction')).toHaveLength(1);
    expect(b.sends().filter((m) => m === 'eth_sendRawTransaction')).toHaveLength(0);
  });

  it('the reconciled client forwards the signal and the timeout', async () => {
    const seen: { method: string; signal: AbortSignal | undefined; timeoutMs: number }[] = [];
    const a = scripted({ seen });
    const b = scripted({});
    const both = createReconciledClient(await createClient(SEPOLIA, URL_OK, { transport: a.transport, ...base }), await createClient(SEPOLIA, URL_OK, { transport: b.transport, ...base }));
    const ctl = new AbortController();
    await both.request('eth_blockNumber', [], { signal: ctl.signal, timeoutMs: 33_000 });
    const last = seen.at(-1);
    expect(last?.signal).toBe(ctl.signal);
    expect(last?.timeoutMs).toBe(33_000);
  });
});

describe('failure information on thrown errors', () => {
  it('describes a timeout that survived its retries', async () => {
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' ? new ChainAdapterError('RPC_FAILURE', 'transport error or timeout', { failure: { kind: 'timeout', attempts: 1, outcomeUnknown: false } }) : undefined) });
    const c = await createClient(SEPOLIA, URL_OK, { transport: node.transport, ...base, retries: 1 });
    const err = await c.blockNumber().catch((e: unknown) => e);
    expect((err as ChainAdapterError).message).toBe('RPC_FAILURE: transport error or timeout');
    expect((err as ChainAdapterError).failure).toMatchObject({ kind: 'timeout', attempts: 2, outcomeUnknown: false });
  });
  it('keeps messages and revert flags exactly as before for JSON-RPC errors', async () => {
    const t = fakeTransport((m) => { if (m === 'eth_chainId') return '0xaa36a7'; throw new FakeRpcError(3); });
    const c = await createClient(SEPOLIA, URL_OK, { transport: t, ...base });
    const err = await c.request('eth_call', []).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'RPC_FAILURE', message: 'RPC_FAILURE: json-rpc error 3', reverted: true });
    expect((err as ChainAdapterError).failure).toMatchObject({ kind: 'rpc-error', outcomeUnknown: false });
  });
  it('errors never carry the URL, the body or node text', async () => {
    const node = scripted({ fail: (_n, m) => (m === 'eth_blockNumber' ? new Error('ECONNRESET https://user:pw@secret.example/KEY') : undefined) });
    const c = await createClient(SEPOLIA, 'https://rpc.example.test/v1/PROJECTKEY', { transport: node.transport, ...base, retries: 0 });
    const err = await c.blockNumber().catch((e: unknown) => e);
    expect(JSON.stringify({ m: (err as Error).message, f: (err as ChainAdapterError).failure })).not.toMatch(/PROJECTKEY|secret|user|pw/);
  });
});
