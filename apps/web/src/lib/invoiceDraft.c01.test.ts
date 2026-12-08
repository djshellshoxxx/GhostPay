import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWaivedSession } from '../test/keys';
import { blankDraft, draftSlot, openDraft, sealDraft, type InvoiceDraft } from './invoiceDraft';
import { clearSession } from './session';

const draft: InvoiceDraft = {
  ...blankDraft(84532),
  tokenAmount: '12.50',
  memo: 'private invoice draft memo',
  items: [{ description: 'Confidential item', quantity: '1', unitPrice: '12.50' }],
};

beforeEach(() => {
  clearSession();
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSession();
});

describe('invoiceDraft C01 plaintext zeroization', () => {
  it('zeroizes plaintext buffer in sealDraft and decrypted plaintext buffer in openDraft', async () => {
    const session = generateWaivedSession();
    const slot = draftSlot(session);

    const sealedPlain: Uint8Array[] = [];
    const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation((alg, key, data) => {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      sealedPlain.push(view);
      return origEncrypt(alg, key, data);
    });

    const openedPlain: Uint8Array[] = [];
    const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (alg, key, data) => {
      const buf = await origDecrypt(alg, key, data);
      openedPlain.push(new Uint8Array(buf));
      return buf;
    });

    const record = await sealDraft(slot, draft);
    expect(sealedPlain).toHaveLength(1);
    expect(Array.from(sealedPlain[0]!).every((b) => b === 0)).toBe(true);

    expect(await openDraft(slot, record)).toEqual(draft);
    expect(openedPlain).toHaveLength(1);
    expect(Array.from(openedPlain[0]!).every((b) => b === 0)).toBe(true);
  });

  it('zeroizes plaintext buffer even when sealDraft validation or openDraft session guard fails', async () => {
    const session = generateWaivedSession();
    const slot = draftSlot(session);
    const validRecord = await sealDraft(slot, draft);

    // Trigger post-encrypt guard failure in sealDraft.
    const sealedPlain: Uint8Array[] = [];
    const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (alg, key, data) => {
      const view = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
      sealedPlain.push(view);
      const out = await origEncrypt(alg, key, data);
      clearSession();
      return out;
    });
    await expect(sealDraft(slot, draft)).rejects.toThrow();
    expect(sealedPlain).toHaveLength(1);
    expect(Array.from(sealedPlain[0]!).every((b) => b === 0)).toBe(true);

    // Reload and trigger post-decrypt guard failure in openDraft.
    vi.restoreAllMocks();
    const s2 = generateWaivedSession();
    const slot2 = draftSlot(s2);
    const rec2 = await sealDraft(slot2, draft);
    const openedPlain: Uint8Array[] = [];
    const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'decrypt').mockImplementation(async (alg, key, data) => {
      const buf = await origDecrypt(alg, key, data);
      openedPlain.push(new Uint8Array(buf));
      clearSession();
      return buf;
    });
    await expect(openDraft(slot2, rec2)).rejects.toThrow();
    expect(openedPlain).toHaveLength(1);
    expect(Array.from(openedPlain[0]!).every((b) => b === 0)).toBe(true);
    expect(validRecord).toBeTruthy();
  });
});
