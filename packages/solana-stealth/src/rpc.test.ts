import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SolanaStealthError } from './errors.js';
import {
  createHttpRpc,
  isServerBehind,
  getBlocks,
  getBlockSignatures,
  getFirstAvailableBlock,
  getLatestBlockhash,
  getMinimumBalanceForRentExemption,
  getSignaturesForAddress,
  getSlot,
  getTransaction,
  parseJsonLossless,
  toU64,
} from './rpc.js';
import { MockRpc } from './rpc.mock.testutil.js';

const code = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
  } catch (e) {
    return (e as SolanaStealthError).code;
  }
  return 'NO_THROW';
};

function fakeFetch(
  respond: (body: { id: number; method: string }) => { status?: number; text: string } | Error,
): typeof fetch {
  return (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as { id: number; method: string };
    const r = respond(body);
    if (r instanceof Error) return Promise.reject(r);
    return Promise.resolve(new Response(r.text, { status: r.status ?? 200 }));
  };
}

const MiB = 1024 * 1024;

/**
 * A 64 MiB body served in 64 KiB chunks; `seen` records how many chunks were pulled and whether it was cancelled
 * (`failCancel`: the cancellation itself fails).
 */
function bigBody(seen: { pulled: number; cancelled: boolean; failCancel?: boolean }): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(64 * 1024).fill(0x20);
  return new ReadableStream({
    pull(c) {
      seen.pulled++;
      if (seen.pulled > 1024) c.close();
      else c.enqueue(chunk);
    },
    cancel() {
      seen.cancelled = true;
      if (seen.failCancel === true) throw new Error('cancel failed');
    },
  });
}

describe('createHttpRpc', () => {
  it('caps the response size while the body streams', async () => {
    // A valid answer padded past the 8 MiB cap is refused, not buffered and parsed.
    const padded = createHttpRpc({
      url: 'https://rpc.invalid',
      fetch: fakeFetch((b) => ({ text: `{"jsonrpc":"2.0","id":${b.id},"result":1}${' '.repeat(9 * MiB)}` })),
    });
    expect(await code(() => padded.request('getSlot', []))).toBe('INVALID_RESPONSE');
    // The download is cancelled just past the cap instead of being read to the end.
    const streamed = { pulled: 0, cancelled: false };
    const endless = createHttpRpc({ url: 'https://rpc.invalid', fetch: () => Promise.resolve(new Response(bigBody(streamed))) });
    expect(await code(() => endless.request('getSlot', []))).toBe('INVALID_RESPONSE');
    expect(streamed.cancelled).toBe(true);
    expect(streamed.pulled).toBeLessThan(8 * 16 + 8);
    // A declared Content-Length above the cap is refused before the body is read.
    const declared = { pulled: 0, cancelled: false };
    const big = createHttpRpc({
      url: 'https://rpc.invalid',
      fetch: () => Promise.resolve(new Response(bigBody(declared), { headers: { 'content-length': String(64 * MiB) } })),
    });
    expect(await code(() => big.request('getSlot', []))).toBe('INVALID_RESPONSE');
    expect(declared.cancelled).toBe(true);
    expect(declared.pulled).toBeLessThanOrEqual(1);
    // A cancellation that fails does not hide the refusal.
    for (const headers of [{}, { 'content-length': String(64 * MiB) }]) {
      const failing = { pulled: 0, cancelled: false, failCancel: true };
      const rpc = createHttpRpc({ url: 'https://rpc.invalid', fetch: () => Promise.resolve(new Response(bigBody(failing), { headers })) });
      expect(await code(() => rpc.request('getSlot', []))).toBe('INVALID_RESPONSE');
      expect(failing.cancelled).toBe(true);
    }
    // A body that fails while streaming is a transport failure.
    const broken = createHttpRpc({
      url: 'https://rpc.invalid',
      fetch: () => Promise.resolve(new Response(new ReadableStream({ pull: (c) => { c.error(new Error('reset')); } }))),
    });
    expect(await code(() => broken.request('getSlot', []))).toBe('TRANSPORT_FAILURE');
    const empty = createHttpRpc({ url: 'https://rpc.invalid', fetch: () => Promise.resolve(new Response(null)) });
    expect(await code(() => empty.request('getSlot', []))).toBe('INVALID_RESPONSE');
  });
  it('validates the URL', async () => {
    expect(await code(() => createHttpRpc({ url: 'not a url' }))).toBe('INVALID_INPUT');
    expect(await code(() => createHttpRpc({ url: 'http://example.com' }))).toBe('INVALID_INPUT');
    expect(await code(() => createHttpRpc({ url: 'https://u:p@example.com' }))).toBe('INVALID_INPUT');
    expect(createHttpRpc({ url: 'http://127.0.0.1:8899' })).toBeDefined();
    expect(createHttpRpc({ url: 'http://localhost:8899' })).toBeDefined();
  });
  it('round-trips a result and keeps u64 precision', async () => {
    const rpc = createHttpRpc({
      url: 'https://rpc.invalid',
      fetch: fakeFetch((b) => ({ text: `{"jsonrpc":"2.0","id":${b.id},"result":18446744073709551615}` })),
    });
    expect(await rpc.request('getSlot', [])).toBe(18446744073709551615n);
  });
  it.each([
    ['http error', () => ({ status: 500, text: '' }), 'TRANSPORT_FAILURE'],
    ['network error', () => new Error('boom'), 'TRANSPORT_FAILURE'],
    ['bad json', () => ({ text: '{' }), 'INVALID_RESPONSE'],
    ['non-object', () => ({ text: '1' }), 'INVALID_RESPONSE'],
    ['id mismatch', () => ({ text: '{"id":999,"result":1}' }), 'INVALID_RESPONSE'],
    ['rpc error', (b: { id: number }) => ({ text: `{"id":${b.id},"error":{"code":-1}}` }), 'RPC_ERROR'],
    ['missing result', (b: { id: number }) => ({ text: `{"id":${b.id}}` }), 'INVALID_RESPONSE'],
  ] as const)('%s', async (_n, respond, expected) => {
    const rpc = createHttpRpc({ url: 'https://rpc.invalid', fetch: fakeFetch(respond) });
    expect(await code(() => rpc.request('getSlot', []))).toBe(expected);
  });
  it('honours abort', async () => {
    const ac = new AbortController();
    ac.abort();
    const rpc = createHttpRpc({ url: 'https://rpc.invalid', fetch: fakeFetch(() => new Error('x')) });
    expect(await code(() => rpc.request('getSlot', [], ac.signal))).toBe('ABORTED');
    const ac2 = new AbortController();
    const rpc2 = createHttpRpc({
      url: 'https://rpc.invalid',
      fetch: fakeFetch(() => {
        ac2.abort();
        return new Error('aborted');
      }),
    });
    expect(await code(() => rpc2.request('getSlot', [], ac2.signal))).toBe('ABORTED');
  });
});

describe('rate limits (HTTP 429)', () => {
  afterEach(() => { vi.useRealTimers(); });
  /** Answers 429 `refusals` times, then 200; records the methods and the times of the requests. */
  function limited(refusals: number, headers: Record<string, string> = {}) {
    const seen: { method: string; at: number; id: number }[] = [];
    const doFetch: typeof fetch = (_url, init) => {
      const body = JSON.parse(init?.body as string) as { id: number; method: string };
      seen.push({ method: body.method, at: Date.now(), id: body.id });
      return Promise.resolve(
        seen.length <= refusals
          ? new Response('slow down', { status: 429, headers })
          : new Response(`{"id":${body.id},"result":7}`),
      );
    };
    return { seen, doFetch };
  }
  const gaps = (seen: { at: number }[]): number[] => seen.slice(1).map((s, i) => s.at - (seen[i]?.at ?? 0));

  it('waits 10 s when the server names no time, then sends the read again', async () => {
    vi.useFakeTimers();
    const { seen, doFetch } = limited(2);
    const rpc = createHttpRpc({ url: 'https://rpc.invalid', fetch: doFetch, rateLimitRetries: 4 });
    const result = rpc.request('getSlot', []);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBe(7);
    expect(gaps(seen)).toEqual([10_500, 10_500]);
  });
  it.each([
    ['3', 3_500],
    ['0', 1_500],
    ['600', 30_500],
    ['Wed, 21 Oct 2026 07:28:00 GMT', 10_500],
  ])('reads Retry-After %s within bounds', async (value, wait) => {
    vi.useFakeTimers();
    const { seen, doFetch } = limited(1, { 'retry-after': value });
    const result = createHttpRpc({ url: 'https://rpc.invalid', fetch: doFetch, rateLimitRetries: 1 }).request('getSlot', []);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBe(7);
    expect(gaps(seen)).toEqual([wait]);
  });
  it('gives up after the allowed retries, never repeats a send and does not retry by default', async () => {
    vi.useFakeTimers();
    const many = limited(99);
    const failed = code(() => createHttpRpc({ url: 'https://rpc.invalid', fetch: many.doFetch, rateLimitRetries: 2 }).request('getSlot', []));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await failed).toBe('TRANSPORT_FAILURE');
    expect(many.seen).toHaveLength(3);
    const send = limited(1);
    const rpc = createHttpRpc({ url: 'https://rpc.invalid', fetch: send.doFetch, rateLimitRetries: 4 });
    expect(await code(() => rpc.request('sendTransaction', ['x']))).toBe('TRANSPORT_FAILURE');
    expect(send.seen).toHaveLength(1);
    const plain = limited(1);
    expect(await code(() => createHttpRpc({ url: 'https://rpc.invalid', fetch: plain.doFetch }).request('getSlot', []))).toBe('TRANSPORT_FAILURE');
    expect(plain.seen).toHaveLength(1);
  });
  it('stops waiting at once when the caller aborts', async () => {
    vi.useFakeTimers();
    const { seen, doFetch } = limited(99);
    const ac = new AbortController();
    const result = code(() => createHttpRpc({ url: 'https://rpc.invalid', fetch: doFetch, rateLimitRetries: 4 }).request('getSlot', [], ac.signal));
    await vi.advanceTimersByTimeAsync(2_000);
    ac.abort();
    expect(await result).toBe('ABORTED');
    expect(seen).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('refuses a bad retry count', async () => {
    for (const rateLimitRetries of [-1, 1.5, 11, Number.NaN])
      expect(await code(() => createHttpRpc({ url: 'https://rpc.invalid', rateLimitRetries }))).toBe('INVALID_INPUT');
  });
});

describe('json + typed helpers', () => {
  it('keeps the numbers of a refusal, but not its text', async () => {
    const failure = async (res: (id: number) => Response): Promise<SolanaStealthError> => {
      const doFetch: typeof fetch = (_url, init) => Promise.resolve(res((JSON.parse(init?.body as string) as { id: number }).id));
      return createHttpRpc({ url: 'https://rpc.invalid', fetch: doFetch }).request('getSlot', []).then(() => { throw new Error('no refusal'); }, (e: unknown) => e as SolanaStealthError);
    };
    const refused = await failure(() => new Response('secret text', { status: 403 }));
    expect(refused).toMatchObject({ code: 'TRANSPORT_FAILURE', httpStatus: 403, rpcCode: undefined });
    const answered = await failure((id) => new Response(JSON.stringify({ id, error: { code: -32016, message: 'secret text', data: 'secret text' } })));
    expect(answered).toMatchObject({ code: 'RPC_ERROR', httpStatus: undefined, rpcCode: -32016 });
    expect(isServerBehind(answered)).toBe(true);
    const odd = await failure((id) => new Response(JSON.stringify({ id, error: { code: 'secret text' } })));
    expect(odd).toMatchObject({ code: 'RPC_ERROR', rpcCode: undefined });
    for (const e of [refused, answered, odd]) expect(JSON.stringify({ ...e, m: e.message })).not.toContain('secret text');
    expect(isServerBehind(odd) || isServerBehind(refused) || isServerBehind(new Error('x'))).toBe(false);
  });

  it('parseJsonLossless', () => {
    expect(parseJsonLossless('{"a":9007199254740993}')).toEqual({ a: 9007199254740993n });
    expect(parseJsonLossless('[1,2.5]')).toEqual([1, 2.5]);
    expect(() => parseJsonLossless('1e300')).toThrow();
  });
  it('toU64', async () => {
    expect(toU64(3)).toBe(3n);
    expect(toU64(3n)).toBe(3n);
    for (const bad of [-1, 1.5, '3', -1n, null])
      expect(await code(() => toU64(bad))).toBe('INVALID_RESPONSE');
  });
  it('typed wrappers parse responses', async () => {
    const rpc = new MockRpc({
      getLatestBlockhash: () => ({ context: {}, value: { blockhash: 'abc', lastValidBlockHeight: 7 } }),
      getMinimumBalanceForRentExemption: () => 890880,
      getSlot: () => 42,
      getSignaturesForAddress: () => [
        { signature: 's', slot: 1, err: null },
        { signature: 't', slot: 2, err: { x: 1 }, memo: null },
        { signature: 'u', slot: 3, err: null, memo: '[2] hi' },
        { signature: 'v', slot: 4, err: null, memo: 5 },
      ],
    });
    expect(await getLatestBlockhash(rpc)).toEqual({ blockhash: 'abc', lastValidBlockHeight: 7n });
    expect(await getMinimumBalanceForRentExemption(rpc, 0)).toBe(890880n);
    expect(await code(() => getMinimumBalanceForRentExemption(rpc, -1))).toBe('INVALID_INPUT');
    expect(await getSlot(rpc)).toBe(42n);
    expect(await getSignaturesForAddress(rpc, 'a', { limit: 2, before: 'z' })).toEqual([
      { signature: 's', slot: 1n, failed: false, memo: undefined },
      { signature: 't', slot: 2n, failed: true, memo: null },
      { signature: 'u', slot: 3n, failed: false, memo: '[2] hi' },
      { signature: 'v', slot: 4n, failed: false, memo: undefined },
    ]);
    expect(rpc.calls.at(-1)?.params).toEqual(['a', { limit: 2, commitment: 'finalized', before: 'z' }]);
  });
  it('block lookups', async () => {
    const rpc = new MockRpc({
      getBlocks: () => [5, 6],
      getBlock: ([slot]) => (slot === 5 ? { signatures: ['a', 'b'] } : null),
      getFirstAvailableBlock: () => 3,
    });
    expect(await getBlocks(rpc, 5n, 9n)).toEqual([5n, 6n]);
    expect(await getBlockSignatures(rpc, 5n)).toEqual(['a', 'b']);
    expect(await getBlockSignatures(rpc, 6n)).toEqual([]);
    expect(await getFirstAvailableBlock(rpc)).toBe(3n);
    expect(rpc.calls[0]?.params).toEqual([5, 9, { commitment: 'finalized' }]);
    for (const slot of [-1n, 2n ** 60n]) expect(await code(() => getBlockSignatures(rpc, slot))).toBe('INVALID_INPUT');
    const bad = new MockRpc({ getBlocks: () => ({}), getBlock: () => ({ signatures: [1] }) });
    expect(await code(() => getBlocks(bad, 1n, 2n))).toBe('INVALID_RESPONSE');
    expect(await code(() => getBlockSignatures(bad, 1n))).toBe('INVALID_RESPONSE');
  });
  it('accepts version 1 transactions, which public devnet lists', async () => {
    const rpc = new MockRpc({ getTransaction: () => null });
    expect(await getTransaction(rpc, 's')).toBeNull();
    expect(rpc.calls[0]?.params).toEqual(['s', { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 1 }]);
  });
  it('rejects malformed shapes', async () => {
    const bad = new MockRpc({
      getSignaturesForAddress: () => ({}),
      getLatestBlockhash: () => ({ value: { blockhash: 1, lastValidBlockHeight: 1 } }),
      getTransaction: () => [],
    });
    expect(await code(() => getSignaturesForAddress(bad, 'a', { limit: 1 }))).toBe('INVALID_RESPONSE');
    expect(await code(() => getLatestBlockhash(bad))).toBe('INVALID_RESPONSE');
    expect(await code(() => getTransaction(bad, 's'))).toBe('INVALID_RESPONSE');
  });
});

describe('getTransaction', () => {
  const good = {
    slot: 10,
    transaction: {
      signatures: ['sig'],
      message: { accountKeys: ['A', 'B'], instructions: [{ programIdIndex: 1, accounts: [0], data: '2' }] },
    },
    meta: {
      err: null,
      preBalances: [5, 0],
      postBalances: [1, 4],
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: 'M', owner: 'O', uiTokenAmount: { amount: '12' } }],
      loadedAddresses: { writable: ['C'], readonly: ['D'] },
    },
  };
  it('parses and appends loaded addresses', async () => {
    const tx = await getTransaction(new MockRpc({ getTransaction: () => good }), 'sig');
    expect(tx?.accountKeys).toEqual(['A', 'B', 'C', 'D']);
    expect(tx?.postTokenBalances[0]?.amount).toBe(12n);
    expect(tx?.failed).toBe(false);
    expect(await getTransaction(new MockRpc({ getTransaction: () => null }), 'sig')).toBeNull();
  });
  const mutate = (f: (g: typeof good) => void): unknown => {
    const g = structuredClone(good);
    f(g);
    return g;
  };
  it.each([
    ['sig mismatch', mutate((g) => (g.transaction.signatures = ['other']))],
    ['bad ix list', mutate((g) => ((g.transaction.message as Record<string, unknown>)['instructions'] = 1))],
    [
      'bad accounts',
      mutate((g) => ((g.transaction.message.instructions[0] as Record<string, unknown>)['accounts'] = 1)),
    ],
    ['bad index', mutate((g) => (g.transaction.message.instructions[0]!.programIdIndex = 999))],
    ['bad balances', mutate((g) => ((g.meta as Record<string, unknown>)['preBalances'] = 1))],
    ['bad token amount', mutate((g) => (g.meta.postTokenBalances[0]!.uiTokenAmount.amount = '-1'))],
    ['bad token list', mutate((g) => ((g.meta as Record<string, unknown>)['postTokenBalances'] = 1))],
  ])('%s', async (_n, resp) => {
    expect(await code(() => getTransaction(new MockRpc({ getTransaction: () => resp }), 'sig'))).toBe(
      'INVALID_RESPONSE',
    );
  });
  it('tolerates null token balances and missing owner', async () => {
    const g = mutate((x) => {
      (x.meta as Record<string, unknown>)['preTokenBalances'] = null;
      delete (x.meta.postTokenBalances[0] as Record<string, unknown>)['owner'];
      (x.meta as Record<string, unknown>)['loadedAddresses'] = null;
    });
    const tx = await getTransaction(new MockRpc({ getTransaction: () => g }), 'sig');
    expect(tx?.postTokenBalances[0]?.owner).toBeUndefined();
    expect(tx?.preTokenBalances).toEqual([]);
  });
});
