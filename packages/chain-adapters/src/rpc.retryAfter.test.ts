import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEPOLIA } from './fixtures.testutil.js';
import { RpcHttpError, createClient, fetchTransport, parseRetryAfter, rpcFailure, withSignal, type ClientOptions } from './rpc.js';
import { FakeRpcError, fakeTransport } from './rpc.testutil.js';

const URL_WITH_KEY = 'https://rpc.example.test/v2/provider-key';
const NOW = Date.parse('Tue, 29 Dec 2026 10:00:00 GMT');
const CHAIN_ID = '0xaa36a7';

/** A clock that only the injected sleep and `spend` move, so every wait and the total are exact. */
function timeline() {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    elapsed: () => now,
    spend: (ms: number) => { now += ms; },
    options: {
      now: () => now,
      random: () => 0.5,
      sleep: (ms: number) => { waits.push(ms); now += ms; return Promise.resolve(); },
    } satisfies ClientOptions,
  };
}

/** Opens a client whose reads meet `errors` in turn and then succeed. Chain checks always succeed. */
async function clientMeeting(errors: Error[], options: ClientOptions, onRead?: () => void) {
  const calls: { method: string; params: unknown[] }[] = [];
  const client = await createClient(SEPOLIA, URL_WITH_KEY, {
    ...options,
    transport: fakeTransport((method) => {
      if (method === 'eth_chainId') return CHAIN_ID;
      onRead?.();
      const error = errors.shift();
      if (error !== undefined) throw error;
      return '0x2a';
    }, calls),
  });
  return { client, sent: (method: string) => calls.filter((call) => call.method === method).length };
}

describe('parseRetryAfter', () => {
  it.each([
    ['0', 0],
    ['2', 2_000],
    [' 30 ', 30_000],
    ['86400', 86_400_000],
    ['Tue, 29 Dec 2026 10:00:07 GMT', 7_000],
  ])('reads %j', (value, ms) => {
    expect(parseRetryAfter(value, NOW)).toBe(ms);
  });

  it.each([
    [null], [''], ['-1'], ['1.5'], ['1e3'], ['0x10'], ['2, 3'], ['soon'], ['2026-12-29T10:00:07Z'],
    ['Tue, 99 Dec 2026 10:00:07 GMT'], ['Tue, 29 Dec 2026 09:59:59 GMT'],
    ['86401'], ['99999999999999999999'], ['Wed, 29 Dec 2027 10:00:00 GMT'],
  ])('ignores %j', (value) => {
    expect(parseRetryAfter(value, NOW)).toBeUndefined();
  });
});

describe('fetchTransport Retry-After', () => {
  beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each([
    [429, '3', 3_000],
    [503, 'Tue, 29 Dec 2026 10:00:04 GMT', 4_000],
    [429, 'soon', undefined],
    [500, '3', undefined],
  ])('keeps the wait asked for by HTTP %i with %j', async (status, header, ms) => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('body', { status, headers: { 'retry-after': header } })));
    const error: unknown = await fetchTransport.send(URL_WITH_KEY, '{}', { timeoutMs: 1_000, maxBytes: 1_024 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcHttpError);
    expect((error as RpcHttpError).status).toBe(status);
    expect((error as RpcHttpError).retryAfterMs).toBe(ms);
  });
});

describe('Retry-After on reads', () => {
  it('waits as long as the server asked before the next attempt, on top of the normal back-off', async () => {
    const time = timeline();
    const { client, sent } = await clientMeeting([new RpcHttpError(429, 2_000), new RpcHttpError(503, 1_000)], { ...time.options, baseDelayMs: 100 });
    expect(await client.blockNumber()).toBe(42n);
    expect(time.waits).toEqual([2_050, 1_100]);
    expect(sent('eth_blockNumber')).toBe(3);
  });

  it('adds no attempt when the server keeps asking to wait', async () => {
    const time = timeline();
    const errors = Array.from({ length: 6 }, () => new RpcHttpError(429, 1_000));
    const { client, sent } = await clientMeeting(errors, { ...time.options, retries: 2 });
    await expect(client.blockNumber()).rejects.toThrow('RPC_FAILURE: http status 429');
    expect(sent('eth_blockNumber')).toBe(3);
    expect(time.waits).toHaveLength(2);
  });

  it('ignores a wait that does not fit the time the request already had', async () => {
    const time = timeline();
    const { client } = await clientMeeting([new RpcHttpError(429, 10_001)], { ...time.options, timeoutMs: 10_000, baseDelayMs: 100 });
    expect(await client.blockNumber()).toBe(42n);
    expect(time.waits).toEqual([50]);
  });

  it('never makes a request longer than its timeouts and back-offs allow', async () => {
    const time = timeline();
    const timeoutMs = 1_000;
    const retries = 3;
    const baseDelayMs = 100;
    // Every attempt uses 400 ms, and the server always asks for the longest wait that could still fit.
    const errors = Array.from({ length: 4 }, () => new RpcHttpError(503, 600));
    const { client, sent } = await clientMeeting(errors, { ...time.options, random: () => 0.999, timeoutMs, retries, baseDelayMs }, () => { time.spend(400); });
    await expect(client.blockNumber()).rejects.toThrow('RPC_FAILURE: http status 503');
    expect(sent('eth_blockNumber')).toBe(4);
    expect(time.waits.some((ms) => ms >= 600)).toBe(true);
    expect(time.elapsed()).toBeLessThanOrEqual((retries + 1) * timeoutMs + baseDelayMs * (2 ** retries - 1));
  });

  it('counts its own waits when the device clock does not move', async () => {
    const time = timeline();
    const errors = [new RpcHttpError(429, 900), new RpcHttpError(429, 1_200)];
    const { client } = await clientMeeting(errors, { ...time.options, now: () => 0, timeoutMs: 1_000, baseDelayMs: 100 });
    expect(await client.blockNumber()).toBe(42n);
    expect(time.waits).toEqual([950, 100]);
  });

  it('never repeats a transaction submission, whatever the server asks', async () => {
    const time = timeline();
    const { client, sent } = await clientMeeting([new RpcHttpError(429, 1_000)], time.options);
    await expect(client.request('eth_sendRawTransaction', ['0x02'])).rejects.toThrow('RPC_FAILURE: http status 429');
    expect(sent('eth_sendRawTransaction')).toBe(1);
    expect(time.waits).toEqual([]);
  });

  it('ends the wait at once when the caller aborts, and leaves no timer behind', async () => {
    vi.useFakeTimers();
    try {
      const { client, sent } = await clientMeeting([new RpcHttpError(429, 5_000)], {});
      const caller = new AbortController();
      const outcome = withSignal(client, caller.signal).blockNumber().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(vi.getTimerCount()).toBe(1);
      caller.abort();
      await expect(outcome).resolves.toMatchObject({ code: 'ABORTED' });
      expect(vi.getTimerCount()).toBe(0);
      expect(sent('eth_blockNumber')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('rpcFailure', () => {
  const failing = async (options: ClientOptions): Promise<unknown> => createClient(SEPOLIA, URL_WITH_KEY, { retries: 0, ...options }).then(() => undefined, (e: unknown) => e);
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([
    ['a rate limit', () => new Response('provider-body', { status: 429, headers: { 'retry-after': '7' } }), { kind: 'rate-limited', retryAfterMs: 7_000 }],
    ['a rate limit without a wait', () => new Response('provider-body', { status: 429 }), { kind: 'rate-limited' }],
    ['another HTTP error', () => new Response('provider-body', { status: 403 }), { kind: 'http', status: 403 }],
    ['a page that is not JSON-RPC', () => new Response('<html>provider-body</html>'), { kind: 'unusable' }],
    ['an oversized answer', () => new Response('x'.repeat(65)), { kind: 'unusable' }],
  ])('reports %s without the URL, key or body', async (_name, respond, failure) => {
    vi.stubGlobal('fetch', () => Promise.resolve(respond()));
    const error = await failing({ maxResponseBytes: 64 });
    expect(rpcFailure(error)).toEqual(failure);
    expect(`${String(error)} ${JSON.stringify(error)}`).not.toMatch(/provider-key|provider-body|example/);
  });

  it('tells a time-out from a connection failure', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError(`fetch failed for ${URL_WITH_KEY}`)));
    expect(rpcFailure(await failing({}))).toEqual({ kind: 'network' });
    vi.stubGlobal('fetch', (_url: string, init: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { reject(new Error('aborted')); });
    }));
    expect(rpcFailure(await failing({ timeoutMs: 5 }))).toEqual({ kind: 'timeout' });
  });

  it('reports a JSON-RPC rate limit, and nothing for a wrong chain, a cancel or another error', async () => {
    expect(rpcFailure(await failing({ transport: fakeTransport(() => { throw new FakeRpcError(-32005); }) }))).toEqual({ kind: 'rate-limited' });
    expect(rpcFailure(await failing({ transport: fakeTransport(() => '0x1') }))).toBeUndefined();
    const caller = new AbortController();
    caller.abort();
    expect(rpcFailure(await failing({ openSignal: caller.signal }))).toBeUndefined();
    expect(rpcFailure(new TypeError('boom'))).toBeUndefined();
  });
});
