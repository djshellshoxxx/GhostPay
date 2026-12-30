import { ChainAdapterError, RpcHttpError, type RpcTransport } from '@ghostpay/chain-adapters';
import { describe, expect, it, vi } from 'vitest';
import { transportToFetch } from './fetchAdapter.js';
import { createFetchTransport, type FetchLike } from './fetchTransport.js';

/**
 * The caller's AbortSignal reaches `RpcTransport.send` (`init.signal`), so cancelling a fetch stops the in-flight
 * transport request instead of leaving it to run until its own timeout. Without a signal nothing changes.
 */
const URL_ = 'https://selected.test/rpc';
const BODY = '{"method":"eth_getBalance","params":["synthetic-address"]}';
const stream = (s: string): ReadableStream<Uint8Array> => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(s)); c.close(); } });

type Init = Parameters<RpcTransport['send']>[2];
const okSend = (): { send: RpcTransport['send']; inits: Init[] } => {
  const inits: Init[] = [];
  return { inits, send: (_u, _b, init) => { inits.push(init); return Promise.resolve('{}'); } };
};

describe('transportToFetch forwards the caller signal to the transport', () => {
  it('passes init.signal to send, as the very same signal', async () => {
    const ctl = new AbortController();
    const t = okSend();
    await transportToFetch(t)(URL_, { body: BODY, signal: ctl.signal });
    expect(t.inits).toHaveLength(1);
    expect(t.inits[0]?.signal).toBe(ctl.signal);
  });

  it('passes a Request input signal when init carries none', async () => {
    const ctl = new AbortController();
    const request = new Request(URL_, { method: 'POST', signal: ctl.signal });
    const t = okSend();
    await transportToFetch(t)(request, { body: BODY });
    // A Request follows the signal it was built with through a signal of its own; that one is what the transport gets.
    expect(t.inits[0]?.signal).toBe(request.signal);
  });

  it('prefers the explicit init.signal over the Request signal', async () => {
    const fromRequest = new AbortController();
    const explicit = new AbortController();
    const t = okSend();
    await transportToFetch(t)(new Request(URL_, { method: 'POST', signal: fromRequest.signal }), { body: BODY, signal: explicit.signal });
    expect(t.inits[0]?.signal).toBe(explicit.signal);
  });

  it('a Request signal that fires during send reaches the transport', async () => {
    const ctl = new AbortController();
    let seenAbort = false;
    const send: RpcTransport['send'] = (_u, _b, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        seenAbort = true;
        reject(new ChainAdapterError('ABORTED', 'request aborted'));
      }, { once: true });
    });
    const outcome = transportToFetch({ send })(new Request(URL_, { method: 'POST', signal: ctl.signal }), { body: BODY }).then(() => undefined, (e: unknown) => e);
    ctl.abort();
    expect(await outcome).toMatchObject({ name: 'AbortError', message: 'request aborted' });
    expect(seenAbort).toBe(true);
  });

  it('forwards nothing for an explicit null signal, which detaches the Request signal as fetch does', async () => {
    const fromRequest = new AbortController();
    fromRequest.abort();
    const t = okSend();
    const res = await transportToFetch(t)(new Request(URL_, { method: 'POST', signal: fromRequest.signal }), { body: BODY, signal: null });
    expect(res.status).toBe(200);
    expect(t.inits).toHaveLength(1);
    expect('signal' in (t.inits[0] as object)).toBe(false);
  });

  it('without any signal the transport sees exactly the limits, as before', async () => {
    const t = okSend();
    await transportToFetch(t, { timeoutMs: 5, maxBytes: 9 })(URL_, { body: BODY });
    expect(t.inits[0]).toEqual({ timeoutMs: 5, maxBytes: 9 });
    expect('signal' in (t.inits[0] as object)).toBe(false);
    // A Request-like without a signal (plain object) behaves the same.
    const u = okSend();
    await transportToFetch(u)({ url: URL_ } as Request, { body: BODY });
    expect('signal' in (u.inits[0] as object)).toBe(false);
  });
});

describe('transportToFetch cancellation reaches the in-flight transport request', () => {
  it('an already-aborted signal rejects with AbortError and never reaches the transport', async () => {
    const ctl = new AbortController();
    ctl.abort(new Error(`private request ${BODY}`));
    const send = vi.fn<RpcTransport['send']>(() => Promise.resolve('{}'));
    const outcome: unknown = await transportToFetch({ send })(URL_, { body: BODY, signal: ctl.signal }).then(() => undefined, (e: unknown) => e);
    expect(outcome).toMatchObject({ name: 'AbortError', message: 'request aborted' });
    expect(send).not.toHaveBeenCalled();
  });

  it('aborting during send fires the signal the transport holds, and the caller gets a plain AbortError', async () => {
    const ctl = new AbortController();
    let seenAbort = false;
    const send: RpcTransport['send'] = (_u, _b, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        seenAbort = true;
        reject(new ChainAdapterError('ABORTED', 'request aborted'));
      }, { once: true });
    });
    const pending = transportToFetch({ send })(URL_, { body: BODY, signal: ctl.signal });
    const outcome = pending.then(() => undefined, (e: unknown) => e);
    ctl.abort(new Error(`private request ${BODY}`));
    const e = await outcome;
    expect(seenAbort).toBe(true);
    // The transport's own ABORTED error does not leak through: the caller sees what fetch would throw.
    expect(e).toBeInstanceOf(DOMException);
    expect(e).toMatchObject({ name: 'AbortError', message: 'request aborted' });
  });

  it('a transport that ignores the signal still cannot keep the caller waiting', async () => {
    const ctl = new AbortController();
    const send: RpcTransport['send'] = () => new Promise(() => undefined);
    const outcome = transportToFetch({ send })(URL_, { body: BODY, signal: ctl.signal }).then(() => undefined, (e: unknown) => e);
    ctl.abort();
    expect(await outcome).toMatchObject({ name: 'AbortError' });
  });

  it('aborting after the answer arrived changes nothing', async () => {
    const ctl = new AbortController();
    const t = okSend();
    const res = await transportToFetch(t)(URL_, { body: BODY, signal: ctl.signal });
    ctl.abort();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{}');
  });

  it('an HTTP failure still maps to its status while the signal stays quiet', async () => {
    const ctl = new AbortController();
    const send: RpcTransport['send'] = () => Promise.reject(new RpcHttpError(503));
    const res = await transportToFetch({ send })(URL_, { body: BODY, signal: ctl.signal });
    expect(res.status).toBe(503);
  });

  it('end to end over the fetch transport: cancelling aborts the underlying fetch and frees both listeners', async () => {
    const ctl = new AbortController();
    let fetchSignal: AbortSignal | undefined;
    const fetchImpl = vi.fn<FetchLike>((_url, init) => { fetchSignal = init.signal; return new Promise(() => undefined); });
    const counts = { added: 0, removed: 0 };
    const add = ctl.signal.addEventListener.bind(ctl.signal);
    const rem = ctl.signal.removeEventListener.bind(ctl.signal);
    ctl.signal.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: AddEventListenerOptions | boolean) => { if (t === 'abort') counts.added++; add(t, l, o); }) as typeof ctl.signal.addEventListener;
    ctl.signal.removeEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: EventListenerOptions | boolean) => { if (t === 'abort') counts.removed++; rem(t, l, o); }) as typeof ctl.signal.removeEventListener;

    const f = transportToFetch(createFetchTransport({ fetchImpl }), { timeoutMs: 60_000 });
    const outcome = f(URL_, { body: BODY, signal: ctl.signal }).then(() => undefined, (e: unknown) => e);
    await vi.waitFor(() => { expect(fetchImpl).toHaveBeenCalledTimes(1); });
    expect(fetchSignal?.aborted).toBe(false);
    ctl.abort();
    expect(await outcome).toMatchObject({ name: 'AbortError', message: 'request aborted' });
    expect(fetchSignal?.aborted).toBe(true);
    expect(counts.added).toBe(2); // the adapter's and the transport's
    expect(counts.removed).toBe(counts.added);
  });

  it('end to end over the fetch transport: a completed call leaves no abort listener behind', async () => {
    const ctl = new AbortController();
    const counts = { added: 0, removed: 0 };
    const add = ctl.signal.addEventListener.bind(ctl.signal);
    const rem = ctl.signal.removeEventListener.bind(ctl.signal);
    ctl.signal.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: AddEventListenerOptions | boolean) => { if (t === 'abort') counts.added++; add(t, l, o); }) as typeof ctl.signal.addEventListener;
    ctl.signal.removeEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: EventListenerOptions | boolean) => { if (t === 'abort') counts.removed++; rem(t, l, o); }) as typeof ctl.signal.removeEventListener;
    const fetchImpl = vi.fn<FetchLike>(() => Promise.resolve({ ok: true, status: 200, body: stream('{"a":1}') }));
    const res = await transportToFetch(createFetchTransport({ fetchImpl }))(URL_, { body: BODY, signal: ctl.signal });
    expect(await res.json()).toEqual({ a: 1 });
    expect(counts.added).toBeGreaterThanOrEqual(1);
    expect(counts.removed).toBe(counts.added);
  });
});
