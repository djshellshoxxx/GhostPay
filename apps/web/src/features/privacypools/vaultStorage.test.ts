// @vitest-environment jsdom
import { MemoryVaultStorage, Vault, type VaultStorage } from '@ghostpay/external-pools';
import { PrivacyPoolsSession } from '@ghostpay/external-pools-privacypools';
import { describe, expect, it, vi } from 'vitest';
import { poolVaultExists, poolVaultStorage, replaceFromBackup } from './vaultStorage';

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

const PASSWORD = 'correct horse battery';
const dump = async (s: VaultStorage) => Object.fromEntries(await Promise.all((await s.keys()).sort().map(async (k) => [k, await s.get(k)] as const)));

/** A vault already in place, and the backup of another one. */
async function twoVaults() {
  const storage = new MemoryVaultStorage();
  const old = await Vault.create(storage, 'the old password', KDF);
  await old.putCache('mine', new Uint8Array([7]));
  old.lock();
  const other = await Vault.create(new MemoryVaultStorage(), PASSWORD, KDF);
  await other.putCache('theirs', new Uint8Array([9]));
  // Exporting needs nothing but the vault.
  const backup = await new PrivacyPoolsSession({ vault: other } as never).exportBackup(PASSWORD);
  return { storage, backup, before: await dump(storage) };
}

describe('restoring a backup where a vault already is', () => {
  it('moves the old vault to the other database, never deleting it', async () => {
    const { storage, backup, before } = await twoVaults();
    const aside = new MemoryVaultStorage();
    const vault = await replaceFromBackup(storage, aside, backup, PASSWORD);
    expect([...(await vault.getCache('theirs'))!]).toEqual([9]);
    expect(await vault.getCache('mine')).toBeUndefined();
    expect(await dump(aside)).toEqual(before);
    const kept = await Vault.open(aside, 'the old password');
    expect([...(await kept.getCache('mine'))!]).toEqual([7]);
  });

  it('touches nothing when the password or file is wrong', async () => {
    const { storage, backup, before } = await twoVaults();
    const aside = new MemoryVaultStorage();
    await expect(replaceFromBackup(storage, aside, backup, 'not the password')).rejects.toThrow();
    await expect(replaceFromBackup(storage, aside, '{}', PASSWORD)).rejects.toThrow();
    expect(await dump(storage)).toEqual(before);
    expect(await aside.keys()).toEqual([]);
  });

  it('keeps the old vault in place when the copy cannot be written', async () => {
    const { storage, backup, before } = await twoVaults();
    const full = new MemoryVaultStorage();
    full.set = () => Promise.reject(new Error('quota'));
    await expect(replaceFromBackup(storage, full, backup, PASSWORD)).rejects.toThrow('quota');
    const lossy = new MemoryVaultStorage();
    lossy.set = () => Promise.resolve();
    await expect(replaceFromBackup(storage, lossy, backup, PASSWORD)).rejects.toThrow();
    expect(await dump(storage)).toEqual(before);
  });

  it('puts the old vault back when the backup cannot be written in its place', async () => {
    const { storage, backup, before } = await twoVaults();
    const set = storage.set.bind(storage);
    let fail = true;
    storage.set = (key, value) => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('quota'));
      }
      return set(key, value);
    };
    await expect(replaceFromBackup(storage, new MemoryVaultStorage(), backup, PASSWORD)).rejects.toThrow();
    expect(await dump(storage)).toEqual(before);
  });

  it('keeps the two databases apart in the browser', async () => {
    await poolVaultStorage(globalThis.indexedDB, 'first').set('hdr', 'x');
    expect(await poolVaultStorage(globalThis.indexedDB, 'second').get('hdr')).toBeUndefined();
  });

  it('derives the vault key once per required pass (3, not 6) when restoring into an empty vault', async () => {
    const { backup } = await twoVaults();
    const storage = new MemoryVaultStorage();
    const aside = new MemoryVaultStorage();
    const spy = vi.spyOn(Vault, 'importBundle');
    try {
      await expect(replaceFromBackup(storage, aside, backup, 'not the password')).rejects.toThrow();
      expect(await storage.keys()).toEqual([]);
      expect(await aside.keys()).toEqual([]);

      spy.mockClear();
      const restored = await replaceFromBackup(storage, aside, backup, PASSWORD);
      expect(spy).toHaveBeenCalledTimes(3);
      expect([...(await restored.getCache('theirs'))!]).toEqual([9]);
      expect(await aside.keys()).toEqual([]);
      restored.lock();
    } finally {
      spy.mockRestore();
    }
  });

  it('fails closed before deriving keys when storage.keys() throws and leaves empty storage clean on corrupt backup', async () => {
    const { backup } = await twoVaults();
    const broken = new MemoryVaultStorage();
    vi.spyOn(broken, 'keys').mockRejectedValueOnce(new Error('idb unavailable'));
    const aside = new MemoryVaultStorage();
    const spy = vi.spyOn(Vault, 'importBundle');
    try {
      await expect(replaceFromBackup(broken, aside, backup, PASSWORD)).rejects.toThrow('idb unavailable');
      expect(spy).not.toHaveBeenCalled();
      expect(await aside.keys()).toEqual([]);

      const empty = new MemoryVaultStorage();
      await expect(replaceFromBackup(empty, aside, '{}', PASSWORD)).rejects.toThrow();
      expect(await empty.keys()).toEqual([]);
      expect(await aside.keys()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('re-reads storage keys after scratch restore so a key added during derivation is backed up to aside', async () => {
    const { storage, backup } = await twoVaults();
    const aside = new MemoryVaultStorage();
    let injected = false;
    const orig = Vault.importBundle.bind(Vault);
    const spy = vi.spyOn(Vault, 'importBundle').mockImplementation(async (s, bundle, pass) => {
      if (!injected) {
        injected = true;
        await storage.set('concurrent', 'keep-me');
      }
      return orig(s, bundle, pass);
    });
    try {
      const restored = await replaceFromBackup(storage, aside, backup, PASSWORD);
      expect(await aside.get('concurrent')).toBe('keep-me');
      restored.lock();
    } finally {
      spy.mockRestore();
    }
  }, 120_000);
});
