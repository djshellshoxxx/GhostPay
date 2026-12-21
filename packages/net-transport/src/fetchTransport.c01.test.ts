import { describe, expect, it, vi } from 'vitest';
import { ChainAdapterError } from '@ghostpay/chain-adapters';
import { createFetchTransport, type FetchLike } from './fetchTransport.js';

const ENDPOINT = 'https://chosen-rpc.test/rpc';
const BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}';
const LIMITS = { timeoutMs: 60_000, maxBytes: 1024 };

const stream = (s: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(s));
      c.close();
    },
  });

function spied(ac: AbortController): { added: number; removed: number } {
  const counts = { added: 0, removed: 0 };
  const add = ac.signal.addEventListener.bind(ac.signal);
  const rem = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: AddEventListenerOptions | boolean) => {
    if (t === 'abort') counts.added++;
    add(t, l, o);
  }) as typeof ac.signal.addEventListener;
  ac.signal.removeEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: EventListenerOptions | boolean) => {
    if (t === 'abort') counts.removed++;
    rem(t, l, o);
  }) as typeof ac.signal.removeEventListener;
  return counts;
}

describe('createFetchTransport AbortSignal support (C01)', () => {
  it('rejects promptly with an AbortError and sends nothing when already aborted, without leaking reason', async () => {
    const f = vi.fn<FetchLike>();
    const ac = new AbortController();
    ac.abort(new Error('https://secret.rpc/key?token=SECRET'));
    const err = await createFetchTransport({ fetchImpl: f })
      .send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject({ name: 'AbortError', message: 'request aborted' });
    expect((err as Error).message).not.toContain('SECRET');
    expect(f).not.toHaveBeenCalled();
  });

  it('aborts an in-flight noncompliant fetch promptly with AbortError and aborts the fetch signal', async () => {
    let fetchSignal: AbortSignal | undefined;
    const f = vi.fn<FetchLike>((_url, init) => {
      fetchSignal = init.signal;
      return new Promise(() => undefined);
    });
    const ac = new AbortController();
    const pending = createFetchTransport({ fetchImpl: f }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal });
    setTimeout(() => {
      ac.abort(new Error('private-reason'));
    }, 5);
    const started = Date.now();
    const err = await pending.catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(err).toMatchObject({ name: 'AbortError', message: 'request aborted' });
    expect(fetchSignal?.aborted).toBe(true);
  });

  it('aborts mid-stream body read with AbortError and cancels the reader', async () => {
    const ac = new AbortController();
    const cancel = vi.fn(() => Promise.resolve());
    let pullCount = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount++;
        if (pullCount === 1) {
          controller.enqueue(new TextEncoder().encode('{"jsonrpc":'));
          return;
        }
        ac.abort();
        return new Promise(() => undefined);
      },
      cancel,
    });
    const f = vi.fn<FetchLike>(() => Promise.resolve({ ok: true, status: 200, body }));
    const err = await createFetchTransport({ fetchImpl: f })
      .send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'AbortError', message: 'request aborted' });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('discards a fetch response arriving in the same turn as caller abort', async () => {
    const ac = new AbortController();
    const cancel = vi.fn(() => Promise.resolve());
    const body = new ReadableStream<Uint8Array>({ cancel });
    const f = vi.fn<FetchLike>(() => {
      ac.abort();
      return Promise.resolve({ ok: true, status: 200, body });
    });
    await expect(createFetchTransport({ fetchImpl: f }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
      message: 'request aborted',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('leaves no abort listener behind after completed and aborted calls (add === remove)', async () => {
    const ac = new AbortController();
    const counts = spied(ac);
    const ok = vi.fn<FetchLike>(() => Promise.resolve({ ok: true, status: 200, body: stream('{"ok":1}') }));
    await expect(createFetchTransport({ fetchImpl: ok }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal })).resolves.toBe('{"ok":1}');
    expect(counts).toEqual({ added: 1, removed: 1 });

    const hang = vi.fn<FetchLike>(() => new Promise(() => undefined));
    const p = createFetchTransport({ fetchImpl: hang }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal });
    setTimeout(() => {
      ac.abort();
    }, 5);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(counts).toEqual({ added: 2, removed: 2 });
  });

  it('still fails with RPC_FAILURE on timeout when external signal does not abort', async () => {
    const ac = new AbortController();
    const hang = vi.fn<FetchLike>((_u, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => { rej(new Error('timed out')); }, { once: true });
    }));
    await expect(
      createFetchTransport({ fetchImpl: hang }).send(ENDPOINT, BODY, { timeoutMs: 10, maxBytes: 1024, signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'ChainAdapterError', code: 'RPC_FAILURE' });
    expect(ChainAdapterError).toBeDefined();
  });
});
