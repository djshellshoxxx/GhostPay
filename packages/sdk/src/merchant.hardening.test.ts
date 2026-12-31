import { afterEach, describe, expect, it, vi } from 'vitest';
import { SdkAbortedError, SdkInputError, SdkNetworkError, SdkResponseError } from './errors.js';
import { TypedEmitter, type SdkEvent } from './events.js';
import { MAX_RESPONSE_CHARS, createMerchantApi, type FetchLike } from './merchant.js';

const NONCE = 'cd'.repeat(16);

afterEach(() => {
  vi.useRealTimers();
});

function setup(handler: FetchLike) {
  const events: SdkEvent[] = [];
  const emitter = new TypedEmitter();
  emitter.on((e) => void events.push(e));
  const seen: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  const api = createMerchantApi({
    baseUrl: 'https://m.example.test/api',
    apiKey: 'sk_test_only',
    nowMs: () => 1000,
    emitter,
    fetch: (url, init) => {
      seen.push({ url, init });
      return handler(url, init);
    },
  });
  return { api, events, seen };
}

describe('createMerchantApi HTTP hardening', () => {
  it('passes redirect:error, credentials:omit, referrerPolicy:no-referrer, cache:no-store and an AbortSignal', async () => {
    const { api, seen } = setup(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        text: () => Promise.resolve(JSON.stringify({ status: 'ok', version: '1.0.0' })),
      }),
    );
    await expect(api.health()).resolves.toEqual({ status: 'ok', version: '1.0.0' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.init).toMatchObject({
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
    expect(seen[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses redirected responses and cancels their bodies without stalling', async () => {
    let cancelled = false;
    const { api } = setup(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        redirected: true,
        body: new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
            return new Promise<void>(() => undefined);
          },
        }),
        text: () => Promise.resolve('{}'),
      }),
    );
    await expect(api.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(cancelled).toBe(true);
  });

  it('times out a non-cooperative fetch ignoring AbortSignal with SdkNetworkError', async () => {
    vi.useFakeTimers();
    let lateCancelled = false;
    let resolveLate: ((r: Awaited<ReturnType<FetchLike>>) => void) | undefined;
    const { api } = setup(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    const pending = api.health();
    const check = expect(pending).rejects.toBeInstanceOf(SdkNetworkError);
    await vi.advanceTimersByTimeAsync(30_000);
    await check;

    resolveLate?.({
      status: 200,
      ok: true,
      body: new ReadableStream<Uint8Array>({
        cancel() {
          lateCancelled = true;
        },
      }),
      text: () => Promise.resolve('{}'),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(lateCancelled).toBe(true);
  });

  it('aborts promptly when reader.read() ignores cancel()', async () => {
    const ac = new AbortController();
    let cancelled = false;
    const { api } = setup(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        body: new ReadableStream<Uint8Array>({
          pull() {
            return new Promise<void>(() => undefined);
          },
          cancel() {
            cancelled = true;
            return new Promise<void>(() => undefined);
          },
        }),
        text: () => Promise.resolve('{}'),
      }),
    );
    const pending = api.health({ signal: ac.signal });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    ac.abort();
    await expect(pending).rejects.toBeInstanceOf(SdkAbortedError);
    expect(cancelled).toBe(true);
  });

  it('fails closed on oversize Content-Length and streamed cap even when cancel() hangs', async () => {
    let clCancelled = false;
    const cl = setup(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        headers: new Headers({ 'content-length': String(MAX_RESPONSE_CHARS + 1) }),
        body: new ReadableStream<Uint8Array>({
          cancel() {
            clCancelled = true;
            return new Promise<void>(() => undefined);
          },
        }),
        text: () => Promise.resolve('{}'),
      }),
    );
    await expect(cl.api.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(clCancelled).toBe(true);

    let streamCancelled = false;
    const streamed = setup(() =>
      Promise.resolve({
        status: 200,
        ok: true,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(MAX_RESPONSE_CHARS + 1));
          },
          cancel() {
            streamCancelled = true;
            return new Promise<void>(() => undefined);
          },
        }),
        text: () => Promise.resolve('{}'),
      }),
    );
    await expect(streamed.api.health()).rejects.toBeInstanceOf(SdkResponseError);
    expect(streamCancelled).toBe(true);
  });

  it('rejects registerInvoice expiresAt past MAX_INVOICE_TIME (9999-12-31T23:59:59Z)', async () => {
    const { api, seen } = setup(() => Promise.reject(new Error('must not be called')));
    await expect(
      api.registerInvoice({
        nonce: NONCE,
        chainId: 84532,
        currency: 'USD',
        minorUnits: '100',
        expiresAt: 253_402_300_800,
      }),
    ).rejects.toBeInstanceOf(SdkInputError);
    expect(seen).toHaveLength(0);
  });
});
