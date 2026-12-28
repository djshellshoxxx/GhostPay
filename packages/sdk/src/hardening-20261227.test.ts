import { describe, expect, it } from 'vitest';
import { createClient } from './client.js';
import { TypedEmitter, type SdkEvent } from './events.js';
import { createMerchantApi, type FetchLike } from './merchant.js';

describe('sdk hardening regressions (2026-12-27)', () => {
  it('createClient reads options.now and options.onEvent once', () => {
    let nowReads = 0;
    let onEventReads = 0;
    const client = createClient({
      get now() {
        nowReads++;
        return () => (nowReads === 1 ? 1000 : 'bad' as unknown as number);
      },
      get onEvent() {
        onEventReads++;
        return onEventReads === 1 ? () => undefined : ('bad' as unknown as (e: SdkEvent) => void);
      },
    });
    expect(nowReads).toBe(1);
    expect(onEventReads).toBe(1);
    expect(client.listenerErrors()).toBe(0);
  });

  it('sanitizes throwing reply accessors and discards the captured body', async () => {
    let cancelled = false;
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      apiKey: undefined,
      fetch: () => Promise.resolve({
        body: new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }),
        get status(): number { throw new Error('private'); },
        ok: true,
        text: () => Promise.resolve(''),
      }),
      nowMs: () => 1000,
      emitter: new TypedEmitter(),
    });
    await expect(api.health()).rejects.toMatchObject({ code: 'RESPONSE', message: 'unexpected merchant API response' });
    expect(cancelled).toBe(true);
  });

  it('merchant API snapshots FetchReply fields once', async () => {
    const events: SdkEvent[] = [];
    const emitter = new TypedEmitter();
    emitter.on((e) => void events.push(e));
    let statusReads = 0;
    let boundThisMatched = false;
    const reply: Awaited<ReturnType<FetchLike>> = {
      get status(): number {
        statusReads++;
        return statusReads === 1 ? 200 : 500;
      },
      ok: true,
      text() {
        boundThisMatched = Object.is(this, reply);
        return Promise.resolve(JSON.stringify({ status: 'ok', version: '1.0.0' }));
      },
    };
    const api = createMerchantApi({
      baseUrl: 'https://m.example.test',
      fetch: () => Promise.resolve(reply),
      apiKey: undefined,
      nowMs: () => 1000,
      emitter,
    });
    const out = await api.health();
    expect(out).toMatchObject({ status: 'ok' });
    expect(statusReads).toBe(1);
    expect(boundThisMatched).toBe(true);
  });
});
