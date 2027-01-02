// @vitest-environment jsdom
import { MemoryVaultStorage, Vault, type VaultStorage } from '@ghostpay/external-pools';
import { PrivacyPoolsSession } from '@ghostpay/external-pools-privacypools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeDb, installOpenFactory } from '../../test/fakeIndexedDb';
import { installTestLocks, removeTestLocks } from '../../test/locks';
import { VaultNotEmptyError, asideStorage, createPoolVault, poolVaultExists, poolVaultHasRecords, poolVaultStorage, replaceFromBackup } from './vaultStorage';

const KDF = { N: 1 << 14, r: 8, p: 1 };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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

  it('retries after a synchronous open throw or request error instead of caching rejection', async () => {
    const { requests, open } = installOpenFactory();
    open.mockImplementationOnce(() => { throw new Error('open denied'); });
    const storage = poolVaultStorage(globalThis.indexedDB, 'retry-open');
    const syncFirst = storage.keys();
    const syncSecond = storage.keys();
    await expect(syncFirst).rejects.toThrow('open denied');
    expect(open).toHaveBeenCalledTimes(2);
    requests[0]!.onerror?.();
    await expect(syncSecond).rejects.toThrow(/IndexedDB open failed/i);

    const third = storage.keys();
    expect(open).toHaveBeenCalledTimes(3);
    requests[1]!.result = fakeDb({ keys: ['hdr'] });
    requests[1]!.onsuccess?.();
    await expect(third).resolves.toEqual(['hdr']);
  });

  it('rejects a blocked open, retries, and closes the stale connection if it succeeds late', async () => {
    const { requests, open } = installOpenFactory();
    const storage = poolVaultStorage(globalThis.indexedDB, 'blocked-open');
    const first = storage.keys();
    requests[0]!.onblocked?.();
    await expect(first).rejects.toThrow(/blocked by another tab/i);

    const second = storage.keys();
    expect(open).toHaveBeenCalledTimes(2);
    requests[1]!.result = fakeDb({ keys: ['a'] });
    requests[1]!.onsuccess?.();
    await expect(second).resolves.toEqual(['a']);

    const stale = fakeDb();
    requests[0]!.result = stale;
    requests[0]!.onsuccess?.();
    expect(stale.close).toHaveBeenCalledOnce();
    await expect(storage.keys()).resolves.toEqual(['a']);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('times out a hung open, retries, and closes a late success handle', async () => {
    vi.useFakeTimers();
    try {
      const { requests, open } = installOpenFactory();
      const storage = poolVaultStorage(globalThis.indexedDB, 'timeout-open');
      const first = storage.keys();
      const expectation = expect(first).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(10_005);
      await expectation;

      const late = fakeDb();
      requests[0]!.result = late;
      requests[0]!.onsuccess?.();
      expect(late.close).toHaveBeenCalledOnce();

      const retry = storage.keys();
      expect(open).toHaveBeenCalledTimes(2);
      requests[1]!.result = fakeDb({ keys: [] });
      requests[1]!.onsuccess?.();
      await expect(retry).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reopens after onversionchange, onclose, and guards createObjectStore during upgrade', async () => {
    const { requests, open } = installOpenFactory();
    const storage = poolVaultStorage(globalThis.indexedDB, 'reopen-events');
    const createObjectStore = vi.fn();
    const db1 = fakeDb({ keys: ['k1'] });
    const first = storage.keys();
    requests[0]!.result = {
      close: db1.close,
      transaction: db1.transaction,
      onversionchange: null,
      onclose: null,
      objectStoreNames: { contains: () => false },
      createObjectStore,
    } as unknown as IDBDatabase;
    requests[0]!.onupgradeneeded?.();
    expect(createObjectStore).toHaveBeenCalledWith('kv');
    requests[0]!.onsuccess?.();
    await expect(first).resolves.toEqual(['k1']);

    const conn1 = requests[0]!.result as unknown as { onversionchange: () => void; close: ReturnType<typeof vi.fn> };
    conn1.onversionchange();
    expect(conn1.close).toHaveBeenCalledOnce();

    const second = storage.keys();
    expect(open).toHaveBeenCalledTimes(2);
    const db2 = fakeDb({ keys: ['k2'] });
    requests[1]!.result = db2;
    requests[1]!.onsuccess?.();
    await expect(second).resolves.toEqual(['k2']);

    (db2 as unknown as { onclose: () => void }).onclose();
    const third = storage.keys();
    expect(open).toHaveBeenCalledTimes(3);
    requests[2]!.result = fakeDb({ keys: ['k3'] });
    requests[2]!.onsuccess?.();
    await expect(third).resolves.toEqual(['k3']);
  });

  it('retries once on InvalidStateError and does not retry on other transaction errors', async () => {
    const { requests, open } = installOpenFactory();
    const storage = poolVaultStorage(globalThis.indexedDB, 'closed-retry');
    const first = storage.keys();
    const dead = fakeDb({ throwOnTransaction: 'InvalidStateError' });
    requests[0]!.result = dead;
    requests[0]!.onsuccess?.();
    await vi.waitFor(() => { expect(open).toHaveBeenCalledTimes(2); });
    expect(dead.close).toHaveBeenCalledOnce();
    requests[1]!.result = fakeDb({ keys: ['recovered'] });
    requests[1]!.onsuccess?.();
    await expect(first).resolves.toEqual(['recovered']);

    const bad = poolVaultStorage(globalThis.indexedDB, 'non-retry');
    const fail = bad.set('k', 'v');
    requests[2]!.result = fakeDb({ throwOnTransaction: 'NotFoundError' });
    requests[2]!.onsuccess?.();
    await expect(fail).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(3);
  });

  it('uses strict durability on readwrite with TypeError fallback and reads request.error when tx.error is null', async () => {
    const { requests } = installOpenFactory();
    const calls: unknown[][] = [];
    let firstWrite = true;
    const makeTx = (txErr: Error | null, reqErr: Error | null) => {
      const tx = {
        error: txErr,
        oncomplete: undefined as (() => void) | undefined,
        onabort: undefined as (() => void) | undefined,
        onerror: undefined as (() => void) | undefined,
        objectStore: () => ({
          get: () => {
            const req = { result: undefined as unknown, error: reqErr };
            queueMicrotask(() => {
              if (txErr !== null || reqErr !== null) tx.onabort?.();
              else tx.oncomplete?.();
            });
            return req;
          },
          put: () => {
            const req = { result: undefined as unknown, error: null as Error | null };
            queueMicrotask(() => { tx.oncomplete?.(); });
            return req;
          },
        }),
      };
      return tx;
    };
    const db = {
      close: vi.fn(),
      onversionchange: null,
      onclose: null,
      objectStoreNames: { contains: () => true },
      transaction: (...args: unknown[]) => {
        calls.push(args);
        if (firstWrite && args[1] === 'readwrite' && args.length === 3) {
          firstWrite = false;
          throw new TypeError('unknown option');
        }
        return makeTx(null, null);
      },
    } as unknown as IDBDatabase;
    const storage = poolVaultStorage(globalThis.indexedDB, 'durability-test');
    const write = storage.set('k', 'v');
    requests[0]!.result = db;
    requests[0]!.onsuccess?.();
    await write;
    expect(calls[0]).toEqual(['kv', 'readwrite', { durability: 'strict' }]);
    expect(calls[1]).toEqual(['kv', 'readwrite']);
    await storage.get('k');
    expect(calls[2]).toEqual(['kv', 'readonly']);

    const reqErrStore = poolVaultStorage(globalThis.indexedDB, 'req-error');
    const reqRead = reqErrStore.get('k');
    requests[1]!.result = {
      close: vi.fn(),
      onversionchange: null,
      onclose: null,
      objectStoreNames: { contains: () => true },
      transaction: () => makeTx(null, new Error('req boom')),
    } as unknown as IDBDatabase;
    requests[1]!.onsuccess?.();
    await expect(reqRead).rejects.toThrow('req boom');

    const txErrStore = poolVaultStorage(globalThis.indexedDB, 'tx-error');
    const txRead = txErrStore.get('k');
    requests[2]!.result = {
      close: vi.fn(),
      onversionchange: null,
      onclose: null,
      objectStoreNames: { contains: () => true },
      transaction: () => makeTx(new Error('tx boom'), new Error('req boom')),
    } as unknown as IDBDatabase;
    requests[2]!.onsuccess?.();
    await expect(txRead).rejects.toThrow('tx boom');
  });

  it('uses random non-timestamp names for asideStorage and fails closed when crypto randomness is unavailable', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const { requests, open } = installOpenFactory();
    const p1 = asideStorage().keys();
    requests[0]!.result = fakeDb({ keys: [] });
    requests[0]!.onsuccess?.();
    await p1;

    vi.spyOn(globalThis.crypto, 'randomUUID').mockImplementation(() => { throw new Error('denied'); });
    const p2 = asideStorage().keys();
    requests[1]!.result = fakeDb({ keys: [] });
    requests[1]!.onsuccess?.();
    await p2;

    const first = (open.mock.calls[0]?.[0] as string | undefined) ?? '';
    const second = (open.mock.calls[1]?.[0] as string | undefined) ?? '';
    expect(first).not.toBe(second);
    expect(first).not.toContain('1700000000000');
    expect(second).toMatch(/^ghostpay-privacy-pools-v1-aside-[0-9a-f]{32}$/);

    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => { throw new Error('denied'); });
    expect(() => asideStorage()).toThrow('cryptographic randomness unavailable');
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

  it('preserves concurrent keys and modifications on rollback and continues past per-key rollback failures', async () => {
    const { storage, backup, before } = await twoVaults();
    const aside = new MemoryVaultStorage();
    const origSet = storage.set.bind(storage);
    let injected = false;
    storage.set = async (key, value) => {
      if (!injected) {
        injected = true;
        await origSet('concurrent', 'keep-me');
      }
      return origSet(key, value);
    };
    await expect(replaceFromBackup(storage, aside, backup, PASSWORD)).rejects.toThrow(/not empty/i);
    expect(await storage.get('concurrent')).toBe('keep-me');
    for (const [k, v] of Object.entries(before)) expect(await storage.get(k)).toBe(v);
    expect(await dump(aside)).toEqual(before);

    // Concurrent overwrite of a snapshotted key + failing rollback write must not overwrite writer or mask original error.
    const second = await twoVaults();
    const reopenedSecond = await Vault.open(second.storage, 'the old password');
    await reopenedSecond.putCache('extra', new Uint8Array([8]));
    reopenedSecond.lock();
    const secondBefore = await dump(second.storage);
    const aside2 = new MemoryVaultStorage();
    const set2 = second.storage.set.bind(second.storage);
    let writeCount = 0;
    second.storage.set = async (key, value) => {
      writeCount += 1;
      if (writeCount === 1) {
        await set2('hdr', 'other-writer');
        throw new Error('quota');
      }
      if (writeCount === 2) throw new Error('rollback write failed');
      return set2(key, value);
    };
    await expect(replaceFromBackup(second.storage, aside2, second.backup, PASSWORD)).rejects.toThrow('quota');
    expect(await second.storage.get('hdr')).toBe('other-writer');
    expect(await dump(aside2)).toEqual(secondBefore);
    const otherKeys = Object.keys(secondBefore).filter((k) => k !== 'hdr');
    expect(otherKeys.length).toBeGreaterThanOrEqual(2);
    const restoredCount = (await Promise.all(otherKeys.map(async (k) => (await second.storage.get(k)) === secondBefore[k]))).filter(Boolean).length;
    expect(restoredCount).toBe(otherKeys.length - 1);

    // Header-last invariant: if a non-header key fails to restore, hdr stays absent so Vault.open cannot see a partial vault.
    const third = await twoVaults();
    const aside3 = new MemoryVaultStorage();
    const set3 = third.storage.set.bind(third.storage);
    const thirdOtherKey = Object.keys(third.before).find((k) => k !== 'hdr')!;
    let failedWrite3 = false;
    third.storage.set = (key, value) => {
      if (!failedWrite3) {
        failedWrite3 = true;
        return Promise.reject(new Error('first write quota'));
      }
      if (key === thirdOtherKey) return Promise.reject(new Error('non-header rollback failed'));
      return set3(key, value);
    };
    await expect(replaceFromBackup(third.storage, aside3, third.backup, PASSWORD)).rejects.toThrow('first write quota');
    expect(await third.storage.get('hdr')).toBeUndefined();
    expect(await dump(aside3)).toEqual(third.before);
  }, 120_000);

  it('rejects vanished, pre-delete mutated, mid-delete mutated, and post-delete inserted keys safely', async () => {
    // Vanished key during copy() fails without writing undefined.
    const v1 = await twoVaults();
    const aside1 = new MemoryVaultStorage();
    const origKeys1 = v1.storage.keys.bind(v1.storage);
    let calls1 = 0;
    v1.storage.keys = async () => {
      calls1 += 1;
      const list = await origKeys1();
      return calls1 === 2 ? [...list, 'vanished'] : list;
    };
    await expect(replaceFromBackup(v1.storage, aside1, v1.backup, PASSWORD)).rejects.toThrow('target storage changed during restore');
    expect(await aside1.get('vanished')).toBeUndefined();

    // Key inserted right after copy() aborts before any delete runs.
    const v2 = await twoVaults();
    const aside2 = new MemoryVaultStorage();
    const origAsideSet = aside2.set.bind(aside2);
    const delSpy = vi.spyOn(v2.storage, 'delete');
    aside2.set = async (k, v) => {
      await origAsideSet(k, v);
      if (k === 'hdr') await v2.storage.set('late', 'keep-me');
    };
    await expect(replaceFromBackup(v2.storage, aside2, v2.backup, PASSWORD)).rejects.toThrow('target storage changed during restore');
    expect(delSpy).not.toHaveBeenCalled();

    // Value mutated (same key set) right after copy() aborts before any delete runs.
    const v2b = await twoVaults();
    const aside2b = new MemoryVaultStorage();
    const origAsideSet2b = aside2b.set.bind(aside2b);
    const delSpy2b = vi.spyOn(v2b.storage, 'delete');
    aside2b.set = async (k, v) => {
      await origAsideSet2b(k, v);
      if (k === 'hdr') await v2b.storage.set('hdr', 'mutated');
    };
    await expect(replaceFromBackup(v2b.storage, aside2b, v2b.backup, PASSWORD)).rejects.toThrow('target storage changed during restore');
    expect(delSpy2b).not.toHaveBeenCalled();

    // Key mutated mid-delete (after hdr removed) preserves writer value and withholds old hdr so Vault.open cannot mix ciphertexts.
    const v3 = await twoVaults();
    const aside3 = new MemoryVaultStorage();
    const otherKey = Object.keys(v3.before).find((k) => k !== 'hdr')!;
    const origDel3 = v3.storage.delete.bind(v3.storage);
    v3.storage.delete = async (k) => {
      await origDel3(k);
      if (k === 'hdr') await v3.storage.set(otherKey, 'v2');
    };
    await expect(replaceFromBackup(v3.storage, aside3, v3.backup, PASSWORD)).rejects.toThrow('target storage changed during restore');
    expect(await v3.storage.get('hdr')).toBeUndefined();
    expect(await v3.storage.get(otherKey)).toBe('v2');
    expect(await dump(aside3)).toEqual(v3.before);

    // Failed backup write + failed cleanup leaving replacement ciphertext at an old non-header slot must withhold old hdr.
    const v3c = await twoVaults();
    const aside3c = new MemoryVaultStorage();
    const otherKey3c = Object.keys(v3c.before).find((k) => k !== 'hdr')!;
    const origSet3c = v3c.storage.set.bind(v3c.storage);
    let injected3c = false;
    v3c.storage.set = async (k, v) => {
      if (!injected3c) {
        injected3c = true;
        await origSet3c(otherKey3c, 'replacement-ciphertext');
        throw new Error('quota');
      }
      return origSet3c(k, v);
    };
    await expect(replaceFromBackup(v3c.storage, aside3c, v3c.backup, PASSWORD)).rejects.toThrow('quota');
    expect(await v3c.storage.get(otherKey3c)).toBe('replacement-ciphertext');
    expect(await v3c.storage.get('hdr')).toBeUndefined();
    expect(await dump(aside3c)).toEqual(v3c.before);

    // Concurrently deleted non-header key (after hdr removed) is not resurrected, and hdr stays absent.
    const v3b = await twoVaults();
    const aside3b = new MemoryVaultStorage();
    const otherKey3b = Object.keys(v3b.before).find((k) => k !== 'hdr')!;
    const origDel3b = v3b.storage.delete.bind(v3b.storage);
    v3b.storage.delete = async (k) => {
      await origDel3b(k);
      if (k === 'hdr') await origDel3b(otherKey3b);
    };
    await expect(replaceFromBackup(v3b.storage, aside3b, v3b.backup, PASSWORD)).rejects.toThrow('target storage changed during restore');
    expect(await v3b.storage.get(otherKey3b)).toBeUndefined();
    expect(await v3b.storage.get('hdr')).toBeUndefined();
    expect(await dump(aside3b)).toEqual(v3b.before);

    // Key inserted after final delete aborts before restoreBackup re-runs Vault.importBundle.
    const v4 = await twoVaults();
    const aside4 = new MemoryVaultStorage();
    const origDel4 = v4.storage.delete.bind(v4.storage);
    let deletedCount = 0;
    const targetCount = Object.keys(v4.before).length;
    const importSpy = vi.spyOn(Vault, 'importBundle');
    v4.storage.delete = async (k) => {
      await origDel4(k);
      deletedCount += 1;
      if (deletedCount === targetCount) await v4.storage.set('after-delete', 'keep-me');
    };
    try {
      await expect(replaceFromBackup(v4.storage, aside4, v4.backup, PASSWORD)).rejects.toThrow('target storage changed during restore');
      expect(importSpy).toHaveBeenCalledTimes(3);
      expect(await v4.storage.get('after-delete')).toBe('keep-me');
      for (const [k, v] of Object.entries(v4.before)) expect(await v4.storage.get(k)).toBe(v);
    } finally {
      importSpy.mockRestore();
    }
  }, 120_000);

  it('serializes replaceFromBackup on a distinct Web Lock and falls back when navigator.locks is absent or throws', async () => {
    const locks = installTestLocks();
    try {
      let active = 0;
      let maxActive = 0;
      const makeSlowEmpty = () => {
        const s = new MemoryVaultStorage();
        s.keys = async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => { setTimeout(resolve, 10); });
          active -= 1;
          return [];
        };
        return s;
      };
      // Hold useTabLock's lock name to confirm replaceFromBackup uses a distinct lock and does not deadlock.
      await locks.request('ghostpay-privacy-pools-v1', { mode: 'exclusive' }, async () => {
        const results = await Promise.allSettled([
          replaceFromBackup(makeSlowEmpty(), new MemoryVaultStorage(), '{}', PASSWORD),
          replaceFromBackup(makeSlowEmpty(), new MemoryVaultStorage(), '{}', PASSWORD),
        ]);
        expect(results.every((r) => r.status === 'rejected')).toBe(true);
      });
      expect(maxActive).toBe(1);
      expect(locks.granted('ghostpay-privacy-pools-v1:replace')).toBe(2);

      const { backup } = await twoVaults();

      removeTestLocks();
      const targetNoLocks = new MemoryVaultStorage();
      const restoredNoLocks = await replaceFromBackup(targetNoLocks, new MemoryVaultStorage(), backup, PASSWORD);
      expect([...(await restoredNoLocks.getCache('theirs'))!]).toEqual([9]);
      restoredNoLocks.lock();
      expect(await targetNoLocks.get('hdr')).toBeDefined();

      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        get: () => { throw new Error('locks getter denied'); },
      });
      const targetGetterThrow = new MemoryVaultStorage();
      const restoredGetterThrow = await replaceFromBackup(targetGetterThrow, new MemoryVaultStorage(), backup, PASSWORD);
      expect([...(await restoredGetterThrow.getCache('theirs'))!]).toEqual([9]);
      restoredGetterThrow.lock();
      expect(await targetGetterThrow.get('hdr')).toBeDefined();

      const spyKeys = vi.fn<() => Promise<string[]>>(() => Promise.resolve([]));
      const guarded = new MemoryVaultStorage();
      guarded.keys = spyKeys;
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: { request: () => Promise.reject(new Error('lock denied')) },
      });
      await expect(replaceFromBackup(guarded, new MemoryVaultStorage(), '{}', PASSWORD)).rejects.toThrow('lock denied');
      expect(spyKeys).not.toHaveBeenCalled();
    } finally {
      installTestLocks();
    }
  }, 120_000);

  it('blocks createPoolVault and requireEmpty restore when storage has headerless or late-created records', async () => {
    const headerless = new MemoryVaultStorage();
    await headerless.set('note:orphan', 'ciphertext');
    expect(await poolVaultExists(headerless)).toBe(false);
    expect(await poolVaultHasRecords(headerless)).toBe(true);

    await expect(createPoolVault(headerless, PASSWORD, KDF)).rejects.toBeInstanceOf(VaultNotEmptyError);
    expect(await headerless.get('hdr')).toBeUndefined();
    expect(await headerless.get('note:orphan')).toBe('ciphertext');

    const aside = new MemoryVaultStorage();
    const asideSet = vi.spyOn(aside, 'set');
    const importSpy = vi.spyOn(Vault, 'importBundle');
    try {
      await expect(replaceFromBackup(headerless, aside, '{}', PASSWORD, { requireEmpty: true })).rejects.toBeInstanceOf(VaultNotEmptyError);
      expect(asideSet).not.toHaveBeenCalled();
      expect(importSpy).not.toHaveBeenCalled();
      expect(await headerless.get('note:orphan')).toBe('ciphertext');
    } finally {
      importSpy.mockRestore();
      asideSet.mockRestore();
    }

    const empty = new MemoryVaultStorage();
    expect(await poolVaultHasRecords(empty)).toBe(false);
    const created = await createPoolVault(empty, PASSWORD, KDF);
    created.lock();
    expect(await poolVaultHasRecords(empty)).toBe(true);
    expect(await poolVaultExists(empty)).toBe(true);
  }, 120_000);
});
