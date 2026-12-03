import { describe, expect, it, vi } from 'vitest';
import { ChainAdapterError } from '@ghostpay/chain-adapters';
import { createFetchTransport, type FetchLike } from './fetchTransport.js';

const ENDPOINT = 'https://chosen-rpc.test/rpc';
const BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}';
const LIMITS = { timeoutMs: 60_000, maxBytes: 1024 };
const stream = (s: string): ReadableStream<Uint8Array> => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(s)); c.close(); } });

/** Counts add/removeEventListener('abort') on a signal. */
function spied(ac: AbortController): { added: number; removed: number } {
  const counts = { added: 0, removed: 0 };
  const add = ac.signal.addEventListener.bind(ac.signal);
  const rem = ac.signal.removeEventListener.bind(ac.signal);
  ac.signal.addEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: AddEventListenerOptions | boolean) => { if (t === 'abort') counts.added++; add(t, l, o); }) as typeof ac.signal.addEventListener;
  ac.signal.removeEventListener = ((t: string, l: EventListenerOrEventListenerObject, o?: EventListenerOptions | boolean) => { if (t === 'abort') counts.removed++; rem(t, l, o); }) as typeof ac.signal.removeEventListener;
  return counts;
}

describe('createFetchTransport: the caller signal (Cancel) ends the request now', () => {
  it('rejects promptly with the fixed failure and aborts the fetch when the signal fires mid-request', async () => {
    let fetchSignal: AbortSignal | undefined;
    // A noncompliant fetch that ignores its own AbortSignal: only the transport's own race can settle this.
    const f = vi.fn<FetchLike>((_url, init) => { fetchSignal = init.signal; return new Promise(() => undefined); });
    const ac = new AbortController();
    const p = createFetchTransport({ fetchImpl: f }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal });
    setTimeout(() => { ac.abort(); }, 5);
    const started = Date.now();
    await expect(p).rejects.toBeInstanceOf(ChainAdapterError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(fetchSignal?.aborted).toBe(true);
  });

  it('sends nothing when the signal has already fired', async () => {
    const f = vi.fn<FetchLike>();
    const ac = new AbortController();
    ac.abort();
    await expect(createFetchTransport({ fetchImpl: f }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal })).rejects.toBeInstanceOf(ChainAdapterError);
    expect(f).not.toHaveBeenCalled();
  });

  it('leaves no abort listener behind after a completed or an aborted call (add == remove)', async () => {
    const ac = new AbortController();
    const counts = spied(ac);
    const ok = vi.fn<FetchLike>(() => Promise.resolve({ ok: true, status: 200, body: stream('{"ok":1}') }));
    await createFetchTransport({ fetchImpl: ok }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal });
    expect(counts.added).toBe(1);
    expect(counts.removed).toBe(1);
    const hang = vi.fn<FetchLike>(() => new Promise(() => undefined));
    const p = createFetchTransport({ fetchImpl: hang }).send(ENDPOINT, BODY, { ...LIMITS, signal: ac.signal });
    setTimeout(() => { ac.abort(); }, 5);
    await expect(p).rejects.toBeInstanceOf(ChainAdapterError);
    expect(counts.added).toBe(2);
    expect(counts.removed).toBe(2);
  });

  it('without a signal behaves as before (no listener, normal result)', async () => {
    const ok = vi.fn<FetchLike>(() => Promise.resolve({ ok: true, status: 200, body: stream('{"a":1}') }));
    await expect(createFetchTransport({ fetchImpl: ok }).send(ENDPOINT, BODY, LIMITS)).resolves.toBe('{"a":1}');
  });
});
