/**
 * Salvaged from PR #251 (089a0081, newest revision on #278..#613): every unowned browser exchange settles at its
 * deadline even when the injected transport ignores abort, refuses already-cancelled work before dispatch, and never
 * surfaces remote error text. These cases hang or dispatch on main before boundedRequest adoption.
 */
import { ScanSourceError } from '@ghostpay/scan-source';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestQuote, submitSweep, type FetchFn } from './relayerClient';
import { fetchHttpTransport } from './scanPrivacy';

const never = <T>(): Promise<T> => new Promise(() => undefined);
const ADDR = '0x5555555555555555555555555555555555555555' as const;
const QUOTE = { chainId: 84532, token: ADDR, owner: ADDR, destination: ADDR, amount: 1n } as const;

async function settle(p: Promise<unknown>, advanceMs: number): Promise<string> {
  let state = 'pending';
  void p.then(() => { state = 'resolved'; }, (e: unknown) => { state = e instanceof Error ? `${e.name}:${e.message}` : 'other'; });
  await vi.advanceTimersByTimeAsync(advanceMs);
  return state;
}

afterEach(() => { vi.useRealTimers(); });

describe('relayer exchange deadline', () => {
  it('settles a quote whose fetch ignores the abort signal', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<FetchFn>(() => never<Response>());
    const state = await settle(requestQuote('https://relay.test', QUOTE, fetchFn), 15_100);
    expect(state).not.toBe('pending');
    expect(state).not.toContain('relay.test');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('settles a sweep submission whose body stream never yields and ignores cancel', async () => {
    vi.useFakeTimers();
    const reader = { read: () => never<ReadableStreamReadResult<Uint8Array>>(), cancel: () => never<void>(), releaseLock: () => undefined };
    const response = { ok: true, status: 200, headers: new Headers(), body: { getReader: () => reader } } as unknown as Response;
    const body = { chainId: 84532, sweep: {}, permit: {} } as unknown as Parameters<typeof submitSweep>[1];
    expect(await settle(submitSweep('https://relay.test', body, () => Promise.resolve(response)), 15_100)).not.toBe('pending');
  });

  it('refuses a transport that followed a redirect despite redirect: error', async () => {
    // An otherwise valid quote, so only the redirect guard can refuse it.
    const valid = JSON.stringify({ fee: '5000', feeTo: '0x7777777777777777777777777777777777777777', expiresAt: 1_800_000_100, quoteToken: 'abc.DEF-123_=' });
    await expect(requestQuote('https://relay.test', QUOTE, () => Promise.resolve(new Response(valid)))).resolves.toMatchObject({ fee: 5000n });
    const redirected = new Response(valid, { status: 200 });
    Object.defineProperty(redirected, 'redirected', { value: true });
    await expect(requestQuote('https://relay.test', QUOTE, () => Promise.resolve(redirected)))
      .rejects.toMatchObject({ translation: { key: 'error.relayerClient.couldNotReachTheRelayer' } });
  });

  it('never forwards credentials, referrer or cache use to the relayer', async () => {
    const fetchFn = vi.fn<FetchFn>(() => Promise.resolve(new Response('not json')));
    await requestQuote('https://relay.test', QUOTE, fetchFn).catch(() => undefined);
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' });
  });
});

describe('indexer transport cancellation', () => {
  it('does not dispatch an indexer request whose scan was already stopped', async () => {
    const fetchFn = vi.fn(() => Promise.resolve(new Response('[]')));
    const t = fetchHttpTransport(fetchFn);
    await expect(t.request({ url: 'https://indexer.test/logs', method: 'GET', timeoutMs: 1000, maxBytes: 64, signal: AbortSignal.abort('private') }))
      .rejects.toBeInstanceOf(ScanSourceError);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('settles an indexer fetch that ignores both deadline and stop', async () => {
    vi.useFakeTimers();
    const t = fetchHttpTransport(() => never<Response>());
    const state = await settle(t.request({ url: 'https://indexer.test/logs', method: 'GET', timeoutMs: 50, maxBytes: 64 }), 60);
    expect(state).toBe('ScanSourceError:request failed or cancelled');
  });

  it('settles a stalled indexer body even if read and cancel ignore abort', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => never<void>());
    const reader = { read: () => never<ReadableStreamReadResult<Uint8Array>>(), cancel, releaseLock: () => undefined };
    const response = { ok: true, status: 200, headers: new Headers(), body: { getReader: () => reader } } as unknown as Response;
    const t = fetchHttpTransport(() => Promise.resolve(response));
    expect(await settle(t.request({ url: 'https://indexer.test/logs', method: 'GET', timeoutMs: 50, maxBytes: 64 }), 60)).toBe('ScanSourceError:request failed or cancelled');
    expect(cancel).toHaveBeenCalled();
  });
});

describe('review fixes: no reclassification or lost replies', () => {
  it('returns an Esplora HTTP error by status without reading a stalled error body', async () => {
    vi.useFakeTimers();
    const { EsploraClient, EsploraHttpError } = await import('../features/btc/esplora');
    const cancel = vi.fn(() => never<void>());
    const reader = { read: () => never<ReadableStreamReadResult<Uint8Array>>(), cancel, releaseLock: () => undefined };
    const response = { ok: false, status: 502, headers: new Headers(), body: { getReader: () => reader, cancel } } as unknown as Response;
    const c = new EsploraClient({ baseUrl: 'https://esplora.test/api', fetchFn: () => Promise.resolve(response), timeoutMs: 50 });
    let caught: unknown;
    void c.tipHeight().catch((e: unknown) => { caught = e; });
    await vi.advanceTimersByTimeAsync(1);
    expect(caught).toBeInstanceOf(EsploraHttpError);
    expect(cancel).toHaveBeenCalled();
  });
});
