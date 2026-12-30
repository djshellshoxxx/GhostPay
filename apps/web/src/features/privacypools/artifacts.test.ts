import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { artifactProvider } from './artifacts';

const bytes = new Uint8Array([1, 2, 3]);
const pins = { 'withdraw.wasm': bytesToHex(sha256(bytes)) };
const ok = () => Promise.resolve(new Response(bytes));

describe('circuit artifacts', () => {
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
