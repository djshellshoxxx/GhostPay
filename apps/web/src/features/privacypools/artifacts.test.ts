import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it, vi } from 'vitest';
import type { FetchFn } from '../../lib/relayerClient';
import { artifactProvider } from './artifacts';

const PAGE = 'https://app.test/index.html';

function streamed(chunks: readonly Uint8Array[], headers?: Record<string, string>) {
  let cancelled = false;
  let reads = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (reads >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[reads]!);
      reads += 1;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, { status: 200, headers }),
    wasCancelled: () => cancelled,
    readCount: () => reads,
  };
}

describe('artifactProvider bounded reads', () => {
  it('returns streamed bytes that match the pinned SHA-256 and stay within maxBytes', async () => {
    const partA = new Uint8Array([1, 2, 3]);
    const partB = new Uint8Array([4, 5]);
    const full = new Uint8Array([1, 2, 3, 4, 5]);
    const pin = bytesToHex(sha256(full));
    const s = streamed([partA, partB]);
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(s.response));

    const load = artifactProvider(fetchFn, PAGE, { 'withdraw.wasm': pin }, 1000, 5);
    await expect(load('withdraw', 'wasm')).resolves.toEqual(full);
    expect(s.wasCancelled()).toBe(false);
  });

  it('cancels the stream and rejects before buffering beyond maxBytes', async () => {
    const s = streamed([new Uint8Array(4), new Uint8Array(4), new Uint8Array(4)]);
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(s.response));

    const load = artifactProvider(fetchFn, PAGE, { 'withdraw.zkey': '00'.repeat(32) }, 1000, 6);
    await expect(load('withdraw', 'zkey')).rejects.toMatchObject({ translation: { key: 'privacyPools.error.artifacts' } });
    expect(s.wasCancelled()).toBe(true);
    expect(s.readCount()).toBeLessThanOrEqual(2);
  });

  it('cancels immediately when Content-Length exceeds maxBytes', async () => {
    const s = streamed([new Uint8Array(4)], { 'content-length': '100' });
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(s.response));

    const load = artifactProvider(fetchFn, PAGE, { 'withdraw.zkey': '00'.repeat(32) }, 1000, 10);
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

    const load = artifactProvider(fetchFn, PAGE, { 'withdraw.vkey': '00'.repeat(32) }, 1000, 8);
    await expect(load('withdraw', 'vkey')).rejects.toMatchObject({ translation: { key: 'privacyPools.error.artifacts' } });
  });

  it('rejects when bytes stay within maxBytes but SHA-256 differs from the pin', async () => {
    const s = streamed([new Uint8Array([9, 9, 9])]);
    const fetchFn: FetchFn = vi.fn(() => Promise.resolve(s.response));

    const load = artifactProvider(fetchFn, PAGE, { 'withdraw.vkey': 'ff'.repeat(32) }, 1000, 10);
    await expect(load('withdraw', 'vkey')).rejects.toMatchObject({ translation: { key: 'privacyPools.error.artifactHash' } });
  });
});
