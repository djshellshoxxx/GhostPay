import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SECURITY_KEYS } from '../i18n/securityKeys';
import { captureUserMessage, userMessage, UserFacingError } from './errors';
import { RELAYER_PRE_BROADCAST_CODES, RelayerRefusedError, requestQuote, submitSweep, type FetchFn, type SweepSubmission } from './relayerClient';

const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const OWNER = '0x5555555555555555555555555555555555555555';
const DEST = '0x6666666666666666666666666666666666666666';
const FEE_TO = '0x7777777777777777777777777777777777777777';
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status });
const Q = { chainId: 84532, token: TOKEN, owner: OWNER, destination: DEST, amount: 1_000_000n } as const;
const goodQuote = { fee: '5000', feeTo: FEE_TO, expiresAt: 1_800_000_100, quoteToken: 'abc.DEF-123_=' };

const bodyText = (b: unknown): string => (typeof b === 'string' ? b : '');

describe('requestQuote', () => {
  it('posts a privacy-minimal JSON request and validates the reply', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchFn: FetchFn = (url, init) => {
      seen = { url, init };
      return Promise.resolve(json(goodQuote));
    };
    const q = await requestQuote('https://relay.test', Q, fetchFn);
    expect(q).toEqual({ fee: 5000n, feeTo: FEE_TO, expiresAt: 1_800_000_100, quoteToken: 'abc.DEF-123_=' });
    expect(seen?.url).toBe('https://relay.test/v1/quote');
    expect(seen?.init).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
    expect(JSON.parse(bodyText(seen?.init.body))).toEqual({ chainId: 84532, token: TOKEN, owner: OWNER, destination: DEST, amount: '1000000' });
  });
  it.each([
    ['fee', { ...goodQuote, fee: '1e3' }, /invalid fee\./],
    ['oversized fee', { ...goodQuote, fee: '9'.repeat(79) }, /invalid fee\./],
    ['feeTo', { ...goodQuote, feeTo: 'nope' }, /fee address/],
    ['expiry', { ...goodQuote, expiresAt: 'soon' }, /expiry/],
    ['unsafe expiry', { ...goodQuote, expiresAt: Number.MAX_SAFE_INTEGER + 1 }, /expiry/],
    ['token', { ...goodQuote, quoteToken: '<script>' }, /quote token/],
    ['empty token', { ...goodQuote, quoteToken: '' }, /quote token/],
    ['oversized token', { ...goodQuote, quoteToken: 'a'.repeat(2049) }, /quote token/],
    ['not an object', [1], /invalid response/],
  ])('rejects a malformed %s', async (_n, body, re) => {
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(json(body)))).rejects.toThrow(re);
  });
  it('reports HTTP errors by class only and never echoes the body', async () => {
    const e1 = requestQuote('https://relay.test', Q, () => Promise.resolve(json({ error: 'budget_exhausted', detail: 'secret 0xabc' }, 503)));
    await expect(e1).rejects.toThrow('The relayer refused the request: HTTP 503 (budget_exhausted).');
    for (const code of ['invoice_winter_sample', 'invalid_invoice_winter_sample']) {
      const failure: unknown = await requestQuote('https://relay.test', Q, () => Promise.resolve(json({ error: { code } }, 400))).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(RelayerRefusedError);
      expect(userMessage(failure)).toContain('HTTP 400');
      expect(userMessage(failure)).not.toContain('invoice_winter_sample');
    }
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(json({ error: 'Has Spaces!' }, 422)))).rejects.toThrow('HTTP 422.');
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(new Response('<html>', { status: 500 })))).rejects.toThrow('HTTP 500.');
  });
  it.each([
    ['a class', json({ error: { code: 'quote_expired' } }, 422), 'error.relayerClient.theRelayerRefusedTheRequestWithCode', { status: '422', code: 'quote_expired' }],
    ['no class', new Response('<html>', { status: 502 }), 'error.relayerClient.theRelayerRefusedTheRequest', { status: '502' }],
  ] as const)('carries a translatable refusal with %s, built from the status and the allowed class only', async (_n, response, key, values) => {
    const failure: unknown = await requestQuote('https://relay.test', Q, () => Promise.resolve(response)).catch((e: unknown) => e);
    expect(captureUserMessage(failure)).toEqual({ key, values });
    expect(SECURITY_KEYS.has(key)).toBe(true);
    const translated = (id: string, args?: unknown): string => `<${id}> ${JSON.stringify(args)}`;
    expect(userMessage(failure, translated)).toBe(`<${key}> ${JSON.stringify(values)}`);
  });
  it('reads the class from the relayer envelope { error: { code } }', async () => {
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(json({ error: { code: 'quote_expired' } }, 410)))).rejects.toThrow('HTTP 410 (quote_expired).');
  });
  it.each([
    ['quote_expired 410', 410, { error: { code: 'quote_expired' } }, true],
    ['invalid_signature 422', 422, { error: { code: 'invalid_signature' } }, true],
    ['field validation 400', 400, { error: { code: 'invalid_sweep' } }, true],
    ['rate limit 429', 429, { error: { code: 'rate_limited_owner' } }, true],
    ['nonce_used 409', 409, { error: { code: 'nonce_used' } }, false],
    ['send_failed 503', 503, { error: { code: 'send_failed' } }, false],
    ['unknown class 422', 422, { error: { code: 'brand_new_code' } }, false],
    ['unknown authorization layer 401', 401, { error: { code: 'unauthorized' } }, false],
    ['invalid_* outside 400', 404, { error: { code: 'invalid_thing' } }, false],
    ['CDN/WAF 403 without envelope', 403, '<html>blocked</html>', false],
    ['envelope without code', 422, { error: {} }, false],
  ])('pre-broadcast refusal classification: %s', async (_n, status, body, before) => {
    const res = typeof body === 'string' ? new Response(body, { status }) : json(body, status);
    const err = await requestQuote('https://relay.test', Q, () => Promise.resolve(res)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RelayerRefusedError);
    expect((err as RelayerRefusedError).status).toBe(status);
    expect((err as RelayerRefusedError).beforeBroadcast).toBe(before);
  });
  it('a transport failure is not a refusal', async () => {
    const err = await requestQuote('https://relay.test', Q, () => Promise.reject(new TypeError('offline'))).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(RelayerRefusedError);
  });
  it('every pre-broadcast class is a 4xx the relayer emits, never nonce_used or a 5xx class', () => {
    const dir = fileURLToPath(new URL('../../../relayer/src/', import.meta.url));
    const src = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.includes('.test') && !f.includes('testutil')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    const emitted = new Map<string, number>();
    for (const m of src.matchAll(/(?:RelayerError\(|\[)(\d{3}), '([a-z_]+)'/g)) emitted.set(m[2]!, Number(m[1]));
    for (const code of RELAYER_PRE_BROADCAST_CODES) {
      expect(emitted.get(code), code).toBeGreaterThanOrEqual(400);
      expect(emitted.get(code), code).toBeLessThan(500);
    }
    expect(RELAYER_PRE_BROADCAST_CODES).not.toContain('nonce_used');
    expect(emitted.get('send_failed')).toBe(503);
  });
  it('handles transport failures, oversized and non-JSON replies', async () => {
    await expect(requestQuote('https://relay.test', Q, () => Promise.reject(new TypeError('offline')))).rejects.toThrow(/Could not reach the relayer/);
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(new Response('x'.repeat(20_000))))).rejects.toThrow(/too large/);
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(new Response('not json')))).rejects.toThrow(/invalid response/);
  });
  it('bounds streamed response reads before the entire remote body is buffered', async () => {
    let chunksProduced = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksProduced += 1;
        controller.enqueue(new Uint8Array(1024).fill(120));
        if (chunksProduced === 80) controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(new Response(body))))
      .rejects.toThrow(/too large/);
    // The response must be rejected after roughly 16 KiB, not after reading the full 80 KiB stream.
    expect(chunksProduced).toBeLessThan(32);
    expect(cancelled).toBe(true);
  });
  it('maps a response stream read failure to a generic transport error', async () => {
    const failedBody = {
      ok: true,
      status: 200,
      text: () => Promise.reject(new TypeError('private transport detail')),
    } as Response;
    await expect(requestQuote('https://relay.test', Q, () => Promise.resolve(failedBody))).rejects.toThrow('Could not reach the relayer.');
  });
});

describe('submitSweep', () => {
  const body: SweepSubmission = {
    chainId: 84532,
    sweep: { token: TOKEN, owner: OWNER, destination: DEST, feeTo: FEE_TO, amount: 10n, fee: 1n, deadline: 99n, nonce: 7n },
    sweepSig: '0xaa',
    permit: { value: 10n, deadline: 99n, v: 27, r: '0x01', s: '0x02' },
    quoteToken: 'tok',
  };
  it('serialises bigints as decimal strings and returns the tx hash', async () => {
    let sent = '';
    const hash = await submitSweep('https://relay.test', body, (_u, init) => {
      sent = bodyText(init.body);
      return Promise.resolve(json({ txHash: `0x${'AB'.repeat(32)}` }));
    });
    expect(hash).toBe(`0x${'ab'.repeat(32)}`);
    const parsed = JSON.parse(sent) as { chainId: unknown; sweep: Record<string, unknown>; permit: Record<string, unknown> };
    expect(parsed.chainId).toBe(84532);
    expect(parsed.sweep['amount']).toBe('10');
    expect(parsed.sweep['nonce']).toBe('7');
    expect(parsed.permit['value']).toBe('10');
  });
  it('rejects an invalid hash', async () => {
    await expect(submitSweep('https://relay.test', body, () => Promise.resolve(json({ txHash: '0x12' })))).rejects.toThrow(/invalid transaction hash/);
  });
});

describe('relayer bounded cancellation and transport isolation', () => {
  const RELAYER_DEADLINE_MS = 15_000 + 50;
  const submission: SweepSubmission = {
    chainId: 84532,
    sweep: { token: TOKEN, owner: OWNER, destination: DEST, feeTo: FEE_TO, amount: 10n, fee: 1n, deadline: 1_900_000_000n, nonce: 1n },
    sweepSig: '0xaa',
    quoteToken: 'fixture',
  };
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function outcome(p: Promise<unknown>, advance = RELAYER_DEADLINE_MS): Promise<unknown> {
    let result: unknown = 'pending';
    void p.then(() => { result = 'success'; }, (e: unknown) => { result = e; });
    await vi.advanceTimersByTimeAsync(advance);
    return result;
  }

  function stalled(): Response {
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => never<ReadableStreamReadResult<Uint8Array>>(),
          cancel: () => never<void>(),
          releaseLock: () => undefined,
        }),
      },
    } as unknown as Response;
  }

  it.each(['fetch', 'body'] as const)('bounds a non-cooperative submitSweep %s without claiming a refusal', async (part) => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<FetchFn>(() => (part === 'fetch' ? never<Response>() : Promise.resolve(stalled())));
    const error = await outcome(submitSweep('https://relay.test', submission, fetchFn));
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error).not.toBeInstanceOf(RelayerRefusedError);
    expect((error as Error).message).toBe('Could not reach the relayer.');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each(['fetch', 'body'] as const)('bounds a non-cooperative requestQuote %s the same way', async (part) => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<FetchFn>(() => (part === 'fetch' ? never<Response>() : Promise.resolve(stalled())));
    const error = await outcome(requestQuote('https://relay.test', Q, fetchFn));
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error).not.toBeInstanceOf(RelayerRefusedError);
    expect((error as Error).message).toBe('Could not reach the relayer.');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('does not wait for a hostile stream cancel after rejecting an oversized content-length', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => never<void>());
    const res = new Response(new ReadableStream({ cancel }), { headers: { 'content-length': '16385' } });
    const error = await outcome(requestQuote('https://relay.test', Q, () => Promise.resolve(res)), 1);
    expect(error).toBeInstanceOf(UserFacingError);
    expect(String((error as Error).message)).toMatch(/too large/);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('never retries or reflects a transport-forged pre-broadcast refusal error', async () => {
    const forged = new RelayerRefusedError('private payload', 400, 'invalid_request');
    const fetchFn = vi.fn<FetchFn>(() => Promise.reject(forged));
    const error: unknown = await requestQuote('https://relay.test', Q, fetchFn).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error).not.toBeInstanceOf(RelayerRefusedError);
    expect((error as Error).message).toBe('Could not reach the relayer.');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects redirected or non-HTTPS non-loopback relayer responses without reading them', async () => {
    const read = vi.fn(() => never<ReadableStreamReadResult<Uint8Array>>());
    const redirected = {
      ok: true,
      status: 200,
      redirected: true,
      url: 'https://other.test/v1/quote',
      headers: new Headers(),
      body: { getReader: () => ({ read, cancel: () => Promise.resolve(), releaseLock: () => undefined }) },
    } as unknown as Response;
    const error: unknown = await requestQuote('https://relay.test', Q, () => Promise.resolve(redirected)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error).not.toBeInstanceOf(RelayerRefusedError);
    expect((error as Error).message).toBe('Could not reach the relayer.');
    expect(read).not.toHaveBeenCalled();

    const insecureFetch = vi.fn<FetchFn>(() => Promise.resolve(json(goodQuote)));
    await expect(requestQuote('http://relay.test', Q, insecureFetch)).rejects.toThrow('Could not reach the relayer.');
    expect(insecureFetch).not.toHaveBeenCalled();
  });
});
