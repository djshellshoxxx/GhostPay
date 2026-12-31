import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
