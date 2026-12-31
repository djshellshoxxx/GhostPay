/** D5: 32 random bytes, only ever stored encrypted in the vault, never replaced. */
import { MemoryVaultStorage, Vault } from '@ghostpay/external-pools';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ROOT_SEED_ID, ensureRootSeed, loadRootSeed } from './seed.js';

const KDF = { N: 1 << 14, r: 8, p: 1 };
const PASS = 'correct horse battery';
const fresh = async (): Promise<{ storage: MemoryVaultStorage; vault: Vault }> => {
  const storage = new MemoryVaultStorage();
  return { storage, vault: await Vault.create(storage, PASS, KDF) };
};
const hexOf = (box: { use<T>(fn: (b: Uint8Array) => T): T }): string => box.use((b) => bytesToHex(b));
const stored = async (storage: MemoryVaultStorage): Promise<string> =>
  (await Promise.all((await storage.keys()).map((k) => storage.get(k)))).join('\n');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('root seed', () => {
  it('is 32 bytes from crypto.getRandomValues', async () => {
    const { vault } = await fresh();
    const real = crypto.getRandomValues.bind(crypto);
    const sizes: number[] = [];
    vi.spyOn(crypto, 'getRandomValues').mockImplementation((a) => {
      sizes.push((a as Uint8Array).byteLength);
      return real(a);
    });
    const seed = await ensureRootSeed(vault);
    expect(seed.length).toBe(32);
    expect(sizes).toContain(32);
    expect(hexOf(seed)).not.toBe('00'.repeat(32));
  });

  it('is absent until created, and reading does not create it', async () => {
    const { vault } = await fresh();
    expect(await loadRootSeed(vault)).toBeUndefined();
    expect(await vault.getCache(ROOT_SEED_ID)).toBeUndefined();
  });

  it('is kept once created: later calls and a reopened vault return the same bytes', async () => {
    const { storage, vault } = await fresh();
    const first = hexOf(await ensureRootSeed(vault));
    expect(hexOf(await ensureRootSeed(vault))).toBe(first);
    expect(hexOf((await loadRootSeed(await Vault.open(storage, PASS)))!)).toBe(first);
  });

  it('two calls at once agree on one seed', async () => {
    const { vault } = await fresh();
    const [a, b] = await Promise.all([ensureRootSeed(vault), ensureRootSeed(vault)]);
    expect(hexOf(a)).toBe(hexOf(b));
    expect(hexOf((await loadRootSeed(vault))!)).toBe(hexOf(a));
  });

  it('is never written in the clear', async () => {
    const { storage, vault } = await fresh();
    const seed = hexOf(await ensureRootSeed(vault));
    expect(await stored(storage)).not.toContain(seed);
  });

  it('refuses a damaged seed instead of replacing it', async () => {
    const { vault } = await fresh();
    await vault.putCache(ROOT_SEED_ID, new Uint8Array(31).fill(1));
    await expect(loadRootSeed(vault)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    await expect(ensureRootSeed(vault)).rejects.toMatchObject({ code: 'VAULT_CORRUPT' });
    expect((await vault.getCache(ROOT_SEED_ID))!.length).toBe(31);
  });

  it('refuses a locked vault', async () => {
    const { vault } = await fresh();
    vault.lock();
    await expect(ensureRootSeed(vault)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
  });
});
