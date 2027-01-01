import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchFn } from '../../lib/relayerClient';
import { artifactProvider } from './artifacts';

const bytes = new Uint8Array([1, 2, 3]);
const pins = { 'withdraw.wasm': bytesToHex(sha256(bytes)) };
const ok = () => Promise.resolve(new Response(bytes));

/** As fetch behaves: an abort rejects a request without headers, and errors a body that is still arriving. */
function stalled(at: 'headers' | 'body', signal: AbortSignal): Promise<Response> {
  if (at === 'headers') {
    return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { reject(new DOMException('aborted', 'AbortError')); }); });
  }
  return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes.slice(0, 1));
      signal.addEventListener('abort', () => { c.error(new DOMException('aborted', 'AbortError')); });
    },
  })));
}

function streamed(chunks: readonly Uint8Array[], headers: HeadersInit = {}) {
  let cancelled = false;
  let reads = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[reads];
      if (chunk === undefined) {
        controller.close();
        return;
      }
      controller.enqueue(chunk);
      reads += 1;
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });
  return {
    response: new Response(body, { status: 200, headers }),
    wasCancelled: () => cancelled,
    readCount: () => reads,
  };
}

describe('circuit artifacts', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each(['headers', 'body'] as const)('gives up after ten minutes on a download stalled at the %s', async (at) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const load = artifactProvider((_url, init) => { signal = init.signal!; return stalled(at, signal); }, 'https://app.test/', pins);
    const failed = expect(load('withdraw', 'wasm')).rejects.toMatchObject({ translation: { key: 'privacyPools.error.artifactTimeout' } });
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(signal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await failed;
    expect(signal!.aborted).toBe(true);
  });

  it('leaves no timer behind and passes other network failures on unchanged', async () => {
    vi.useFakeTimers();
    await artifactProvider(ok, 'https://app.test/', pins)('withdraw', 'wasm');
    const offline = new TypeError('offline');
    await expect(artifactProvider(() => Promise.reject(offline), 'https://app.test/', pins)('withdraw', 'wasm')).rejects.toBe(offline);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('loads from pp-artifacts/ next to the page and checks the pinned SHA-256', async () => {
    const urls: string[] = [];
    const load = artifactProvider((url) => { urls.push(url); return ok(); }, 'https://app.test/sub/', pins);
    await expect(load('withdraw', 'wasm')).resolves.toEqual(bytes);
    expect(urls).toEqual(['https://app.test/sub/pp-artifacts/withdraw.wasm']);
  });

  it('refuses a wrong digest, an unpinned file and a failed download', async () => {
    const wrong = artifactProvider(ok, 'https://app.test/', { 'withdraw.wasm': '00'.repeat(32) });
    await expect(wrong('withdraw', 'wasm')).rejects.toThrow(/hash/i);
    await expect(artifactProvider(ok, 'https://app.test/', pins)('withdraw', 'zkey')).rejects.toThrow();
    await expect(artifactProvider(() => Promise.resolve(new Response('no', { status: 404 })), 'https://app.test/', pins)('withdraw', 'wasm'))
      .rejects.toThrow();
  });
});

describe('artifactProvider bounded reads', () => {
  it('returns streamed bytes that match the pinned SHA-256 and stay within maxBytes', async () => {
    const partA = new Uint8Array([1, 2, 3]);
    const partB = new Uint8Array([4, 5]);
    const full = new Uint8Array([1, 2, 3, 4, 5]);
    const pin = bytesToHex(sha256(full));
    const s = streamed([partA, partB]);
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(s.response));

    const load = artifactProvider(fetchFn, 'https://app.test/index.html', { 'withdraw.wasm': pin }, 1000, 5);
    await expect(load('withdraw', 'wasm')).resolves.toEqual(full);
    expect(s.wasCancelled()).toBe(false);
  });

  it('cancels the stream and rejects before buffering beyond maxBytes', async () => {
    const s = streamed([new Uint8Array(4), new Uint8Array(4), new Uint8Array(4)]);
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(s.response));

    const load = artifactProvider(fetchFn, 'https://app.test/index.html', { 'withdraw.zkey': '00'.repeat(32) }, 1000, 6);
    await expect(load('withdraw', 'zkey')).rejects.toMatchObject({ translation: { key: 'privacyPools.error.artifacts' } });
    expect(s.wasCancelled()).toBe(true);
    expect(s.readCount()).toBeLessThanOrEqual(2);
  });

  it('cancels immediately when Content-Length exceeds maxBytes', async () => {
    const s = streamed([new Uint8Array(4)], { 'content-length': '100' });
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(s.response));

    const load = artifactProvider(fetchFn, 'https://app.test/index.html', { 'withdraw.zkey': '00'.repeat(32) }, 1000, 10);
    await expect(load('withdraw', 'zkey')).rejects.toMatchObject({ translation: { key: 'privacyPools.error.artifacts' } });
    expect(s.wasCancelled()).toBe(true);
    expect(s.readCount()).toBe(0);
  });

  it('rejects an oversized non-stream response body', async () => {
    const fake = {
      ok: true,
      headers: new Headers(),
      body: null,
      arrayBuffer: () => Promise.resolve(new Uint8Array(12).buffer),
    } as unknown as Response;
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(fake));

    const load = artifactProvider(fetchFn, 'https://app.test/index.html', { 'withdraw.vkey': '00'.repeat(32) }, 1000, 8);
    await expect(load('withdraw', 'vkey')).rejects.toMatchObject({ translation: { key: 'privacyPools.error.artifacts' } });
  });
});
