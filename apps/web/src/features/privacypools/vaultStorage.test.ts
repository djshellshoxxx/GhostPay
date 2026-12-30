// @vitest-environment jsdom
import { Vault } from '@ghostpay/external-pools';
import { describe, expect, it } from 'vitest';
import { poolVaultExists, poolVaultStorage } from './vaultStorage';

const KDF = { N: 1 << 14, r: 8, p: 1 };

describe('encrypted pool vault storage in IndexedDB', () => {
  it('keeps the vault across connections and deletes a slot', async () => {
    expect(await poolVaultExists(poolVaultStorage())).toBe(false);
    const vault = await Vault.create(poolVaultStorage(), 'correct horse battery', KDF);
    await vault.putCache('x', new Uint8Array([1, 2]));
    vault.lock();
    expect(await poolVaultExists(poolVaultStorage())).toBe(true);
    const reopened = await Vault.open(poolVaultStorage(), 'correct horse battery');
    expect([...(await reopened.getCache('x'))!]).toEqual([1, 2]);
    const storage = poolVaultStorage();
    const before = (await storage.keys()).length;
    await storage.delete((await storage.keys()).find((k) => k.startsWith('cache:'))!);
    expect((await storage.keys()).length).toBe(before - 1);
  });

  it('refuses when the browser has no IndexedDB', async () => {
    await expect(poolVaultStorage(null).keys()).rejects.toThrow();
  });
});
