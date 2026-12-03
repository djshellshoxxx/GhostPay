import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScanSourceError } from '@ghostpay/scan-source';
import { SilentPaymentError } from '@ghostpay/btc-silent-payments';
import { EsploraClient } from '../features/btc/esplora';
import { UserFacingError } from './errors';
import { fetchHttpTransport } from './scanPrivacy';
import { RelayerRefusedError, requestQuote, submitSweep, type FetchFn, type SweepSubmission } from './relayerClient';

/**
 * Cancellation and deadline guarantees of the three app-owned HTTP dispatchers (indexer transport, relayer client,
 * Esplora client), ported from the #251 lineage (089a0081 `transportCancellation.test.ts`) and deferred from #838.
 * Cases that depend on features main does not have (caller `signal`/`timeoutMs` options on the relayer client, the
 * relayer padding compatibility retry, relayer base-URL validation) are not ported; see
 * docs/handoffs/EGRESS_AUDIT_20261203.md.
 */
const never = <T>(): Promise<T> => new Promise(() => undefined);
const Q = { chainId: 84532, token: '0x1111111111111111111111111111111111111111', owner: '0x2222222222222222222222222222222222222222', destination: '0x3333333333333333333333333333333333333333', amount: 1000n } as const;
const quote = { fee: '1', feeTo: '0x4444444444444444444444444444444444444444', expiresAt: 1_900_000_000, quoteToken: 'fixture' };
const json = (v: unknown, status = 200): Response => new Response(JSON.stringify(v), { status });
const request = { url: 'https://indexer.test/v1/logs', method: 'GET', maxBytes: 32, timeoutMs: 20 } as const;
const submission: SweepSubmission = { chainId: 84532, sweep: { ...Q, feeTo: Q.owner, fee: 1n, deadline: 1_900_000_000n, nonce: 1n }, sweepSig: '0xaa', quoteToken: 'fixture' };
/** The relayer client's fixed deadline (relayerClient.ts TIMEOUT_MS) plus a margin. */
const RELAYER_DEADLINE_MS = 15_000 + 50;

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function outcome(p: Promise<unknown>, advance = 30): Promise<unknown> {
  let result: unknown = 'pending';
  void p.then(() => { result = 'success'; }, (e: unknown) => { result = e; });
  await vi.advanceTimersByTimeAsync(advance);
  return result;
}

/** A 200 response whose body reader never yields and whose cancel never settles. */
function stalled(): Response {
  return { ok: true, status: 200, headers: new Headers(), body: { getReader: () => ({
    read: () => never<ReadableStreamReadResult<Uint8Array>>(), cancel: () => never<void>(), releaseLock: () => undefined,
  }) } } as unknown as Response;
}

describe('indexer bounded cancellation', () => {
  it('refuses a pre-cancelled request without contacting the source', async () => {
    const fetchFn = vi.fn<FetchFn>(() => Promise.resolve(new Response('{}')));
    await expect(fetchHttpTransport(fetchFn).request({ ...request, signal: AbortSignal.abort() })).rejects.toBeInstanceOf(ScanSourceError);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it.each(['fetch', 'body'])('bounds a non-cooperative %s', async (part) => {
    vi.useFakeTimers();
    const error = await outcome(fetchHttpTransport(() => part === 'fetch' ? never<Response>() : Promise.resolve(stalled())).request(request));
    expect(error).toBeInstanceOf(ScanSourceError);
    expect((error as ScanSourceError).code).toBe('TRANSPORT');
  });
  it('settles on caller cancellation even when the transport ignores abort', async () => {
    vi.useFakeTimers();
    const ctl = new AbortController();
    const work = fetchHttpTransport(() => never<Response>()).request({ ...request, timeoutMs: 60_000, signal: ctl.signal });
    ctl.abort('private reason');
    const error = await outcome(work, 1);
    expect(error).toMatchObject({ code: 'TRANSPORT', message: 'request failed or cancelled' });
    expect(String((error as Error).message)).not.toContain('private');
  });
  it('does not wait for hostile cancel after declaring an oversized body', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => never<void>());
    const res = new Response(new ReadableStream({ cancel }), { headers: { 'content-length': '33' } });
    expect(await outcome(fetchHttpTransport(() => Promise.resolve(res)).request(request), 1)).toMatchObject({ code: 'TRANSPORT', message: 'response too large' });
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  it('sanitizes foreign error objects and keeps no retry or fallback', async () => {
    const hostile = new ScanSourceError('TRANSPORT', 'private endpoint');
    const fetchFn = vi.fn<FetchFn>(() => Promise.reject(hostile));
    const error: unknown = await fetchHttpTransport(fetchFn).request(request).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TRANSPORT', message: 'request failed or cancelled' });
    expect(error).not.toBe(hostile);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('relayer bounded cancellation', () => {
  it.each(['fetch', 'body'])('bounds a non-cooperative %s without claiming a submission was refused', async (part) => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<FetchFn>(() => part === 'fetch' ? never<Response>() : Promise.resolve(stalled()));
    const error = await outcome(submitSweep('https://relay.test', submission, fetchFn), RELAYER_DEADLINE_MS);
    expect(error).toBeInstanceOf(UserFacingError);
    expect(error).not.toBeInstanceOf(RelayerRefusedError);
    expect((error as Error).message).toBe('Could not reach the relayer.');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it('bounds a non-cooperative quote the same way', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<FetchFn>(() => never<Response>());
    const error = await outcome(requestQuote('https://relay.test', Q, fetchFn), RELAYER_DEADLINE_MS);
    expect((error as Error).message).toBe('Could not reach the relayer.');
  });
  it('never retries or reflects a transport-forged pre-broadcast refusal object', async () => {
    const forged = new RelayerRefusedError('private payload', 400, 'invalid_request');
    const fetchFn = vi.fn<FetchFn>(() => Promise.reject(forged));
    const error: unknown = await requestQuote('https://relay.test', Q, fetchFn).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(RelayerRefusedError);
    expect((error as Error).message).toBe('Could not reach the relayer.');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it('discards an unrecognized response code instead of reflecting provider-controlled text', async () => {
    const fetchFn = vi.fn<FetchFn>(() => Promise.resolve(json({ error: { code: 'private_endpoint_marker' } }, 400)));
    const error: unknown = await requestQuote('https://relay.test', Q, fetchFn).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RelayerRefusedError);
    expect((error as Error).message).toBe('The relayer refused the request: HTTP 400.');
    expect((error as RelayerRefusedError).code).toBeUndefined();
    expect((error as RelayerRefusedError).beforeBroadcast).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it('a recognised quote still succeeds through the bounded path', async () => {
    const fetchFn = vi.fn<FetchFn>(() => Promise.resolve(json(quote)));
    await expect(requestQuote('https://relay.test', Q, fetchFn)).resolves.toMatchObject({ quoteToken: 'fixture' });
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store' });
  });
});

describe('Esplora fixed failures and late responses', () => {
  it.each([0, -1, 0.5, NaN, Infinity, 2_147_483_648])('rejects invalid timeout %s', (timeoutMs) => {
    expect(() => new EsploraClient({ baseUrl: 'https://btc.test', fetchFn: () => never<Response>(), timeoutMs })).toThrow(SilentPaymentError);
  });
  it('does not retain a foreign typed error or its private cause', async () => {
    const hostile = new SilentPaymentError('INVALID_RESPONSE');
    hostile.message = 'private detail';
    hostile.cause = new Error('private key');
    const c = new EsploraClient({ baseUrl: 'https://btc.test', fetchFn: () => Promise.reject(hostile) });
    const error: unknown = await c.tipHeight().catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'TRANSPORT_FAILURE' });
    expect(error).not.toBe(hostile);
    expect((error as Error).message).not.toContain('private');
    expect((error as Error).cause).toBeUndefined();
  });
  it.each(['fetch', 'body'])('bounds a non-cooperative %s and reports cancellation as ABORTED', async (part) => {
    vi.useFakeTimers();
    const c = new EsploraClient({ baseUrl: 'https://btc.test', fetchFn: () => part === 'fetch' ? never<Response>() : Promise.resolve(stalled()), timeoutMs: 20 });
    expect(await outcome(c.tipHeight())).toMatchObject({ code: 'TRANSPORT_FAILURE' });
    const ctl = new AbortController();
    const work = c.tipHeight(ctl.signal);
    ctl.abort();
    expect(await outcome(work, 1)).toMatchObject({ code: 'ABORTED' });
  });
});
