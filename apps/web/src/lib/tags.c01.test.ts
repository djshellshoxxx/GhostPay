import { describe, expect, it, vi } from 'vitest';
import { MemoryTagStore, TagVault, type TagPayload } from './tags';

const key = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ADDR = '0xAbCdEf0123456789aBcDeF0123456789abcdef01';
const payload = (over: Partial<TagPayload> = {}): TagPayload => ({
  stealthAddress: ADDR,
  announcementId: `0x${'ab'.repeat(32)}:3`,
  logIndex: 3,
  clientLabel: 'Acme Corp',
  invoiceLabel: 'INV-42',
  notes: 'secret tag memo',
  ...over,
});

function captureJsonEncryptPlaintexts(): { buffers: Uint8Array[]; restore: () => void } {
  const buffers: Uint8Array[] = [];
  const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation((algorithm, cryptoKey, data) => {
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    // Record JSON payload buffers (skip the fixed profile check constant).
    if (view[0] === 0x7b /* '{' */) buffers.push(view);
    return origEncrypt(algorithm, cryptoKey, data);
  });
  return { buffers, restore: () => spy.mockRestore() };
}

describe('tags C01 plaintext zeroization', () => {
  it('zeroizes ephemeral plaintext buffers in save, previewImport, and rotateKeys', async () => {
    const store = new MemoryTagStore();
    const vault = new TagVault(store, () => 1_700_000_000_000);
    await vault.unlock(key(7));

    const cap = captureJsonEncryptPlaintexts();
    try {
      await vault.save(84532, payload());
      expect(cap.buffers).toHaveLength(1);
      expect(Array.from(cap.buffers[0]!).every((b) => b === 0)).toBe(true);

      const entries = await vault.snapshot();
      const preview = await vault.previewImport(entries, 'replace');
      expect(preview.total).toBe(1);
      expect(cap.buffers).toHaveLength(2);
      expect(Array.from(cap.buffers[1]!).every((b) => b === 0)).toBe(true);

      await vault.rotateKeys(key(7));
      expect(cap.buffers).toHaveLength(3);
      expect(Array.from(cap.buffers[2]!).every((b) => b === 0)).toBe(true);
    } finally {
      cap.restore();
    }
  });

  it('zeroizes ephemeral plaintext buffer even when subtle.encrypt rejects during save', async () => {
    const store = new MemoryTagStore();
    const vault = new TagVault(store, () => 1_700_000_000_000);
    await vault.unlock(key(7));

    const captured: Uint8Array[] = [];
    const spy = vi.spyOn(crypto.subtle, 'encrypt').mockImplementation((_alg, _key, data) => {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      captured.push(view);
      return Promise.reject(new Error('encrypt failed'));
    });

    try {
      await expect(vault.save(84532, payload())).rejects.toThrow('encrypt failed');
      expect(captured).toHaveLength(1);
      expect(Array.from(captured[0]!).every((b) => b === 0)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
