import { scryptAsync } from '@noble/hashes/scrypt.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTagArchiveApi } from './tag-archive-portable.js';

vi.mock('@noble/hashes/scrypt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/hashes/scrypt.js')>();
  return { ...actual, scryptAsync: vi.fn(actual.scryptAsync) };
});

const api = createTagArchiveApi();
const kdf = vi.mocked(scryptAsync);
const passphrase = 'violet comet maple lantern';
const contents = { createdAt: 1, keyVersion: 1, records: [], history: {} };
const fast = { N: 1 << 14 };

function passBytes(): Uint8Array {
  const input = kdf.mock.calls[0]?.[0];
  expect(input).toBeInstanceOf(Uint8Array);
  return input as Uint8Array;
}
const wiped = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);

afterEach(() => { vi.restoreAllMocks(); kdf.mockClear(); });

describe('tag archive temporary passphrase bytes', () => {
  it('wipes the input, inspects without derivation and derives once on decode with the GPA1 header costs', async () => {
    const archive = await api.encodeArchive(contents, passphrase, fast);
    expect(wiped(passBytes())).toBe(true);
    kdf.mockClear();
    const { N, r, p } = api.inspectArchive(archive);
    expect({ N, r, p }).toEqual({ N: fast.N, r: 8, p: 1 });
    expect(kdf.mock.calls.length).toBe(0);
    await expect(api.decodeArchive(archive, passphrase)).resolves.toMatchObject({ createdAt: 1, keyVersion: 1 });
    expect(kdf.mock.calls.length).toBe(1);
    expect(kdf.mock.calls[0]?.[2]).toMatchObject({ N, r, p, dkLen: 32 });
    expect(wiped(passBytes())).toBe(true);
    expect(new TextDecoder().decode(archive.subarray(0, 4))).toBe(api.ARCHIVE_MAGIC);
  });

  it.each([
    ['GPA1', 'error.tagArchive.invalidFile'],
    ['GPA2', 'error.tagArchive.thisArchiveWasMadeByANewerGhostPayAndCannot'],
  ])('refuses a four-byte %s file before deriving a key, including during restore', async (magic, code) => {
    const bytes = new TextEncoder().encode(magic);
    const error = { code };
    expect(() => api.inspectArchive(bytes)).toThrow(expect.objectContaining(error));
    await expect(api.decodeArchive(bytes, passphrase)).rejects.toMatchObject(error);
    await expect(api.decodeArchiveForRecovery(bytes, passphrase)).rejects.toMatchObject(error);
    expect(kdf.mock.calls.length).toBe(0);
  });

  it('wipes the KDF input when derivation rejects', async () => {
    kdf.mockRejectedValueOnce(new Error('synthetic KDF rejection'));
    await expect(api.encodeArchive(contents, passphrase, fast)).rejects.toThrow('synthetic KDF rejection');
    expect(wiped(passBytes())).toBe(true);
  });

  it('keeps the normalized bytes until asynchronous derivation finishes, then wipes them and the derived bytes', async () => {
    let finish: (bytes: Uint8Array<ArrayBuffer>) => void = () => { throw new Error('KDF not started'); };
    kdf.mockImplementationOnce(() => new Promise<Uint8Array<ArrayBuffer>>((resolve) => { finish = resolve; }));
    const pending = api.encodeArchive(contents, passphrase, fast);
    await vi.waitFor(() => { expect(kdf).toHaveBeenCalled(); });
    expect(new TextDecoder().decode(passBytes())).toBe(passphrase.normalize('NFKC'));
    const raw = new Uint8Array(32).fill(7);
    finish(raw);
    await pending;
    expect(wiped(passBytes())).toBe(true);
    expect(wiped(raw)).toBe(true);
  });
});
