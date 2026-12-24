import { describe, expect, it } from 'vitest';
import { addContact, MAX_CONTACTS, type AddressBook } from './contacts.js';
import { utf8Decode } from './bytes.js';
import { VaultError } from './errors.js';
import { MemoryStorage, TEST_KDF, seededRng } from './memory.testutil.js';
import { createVault, INDEX_KEY, profileKey, type ProfileSession } from './vault.js';

const PW = 'profile-password-1';
const PW2 = 'replacement-password-2';
const BK = 'backup-password-xyz';
const ADDR_A = '0x1111111111111111111111111111111111111111';
const ADDR_B = '0x2222222222222222222222222222222222222222';
const ADDR_C = '0x3333333333333333333333333333333333333333';

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * Wraps WebCrypto SubtleCrypto with optional interception hooks for KDF (`deriveKey`), `encrypt`, and `decrypt`.
 * Also captures decrypted plaintext ArrayBuffers so tests can verify zeroization.
 */
function instrumentSubtle() {
  const base = globalThis.crypto.subtle;
  const decryptedBuffers: ArrayBuffer[] = [];
  let onDeriveKey: (() => Promise<void> | void) | undefined;
  let onEncrypt: (() => Promise<void> | void) | undefined;
  let onDecrypt: ((plain: ArrayBuffer) => Promise<void> | void) | undefined;

  const subtle: SubtleCrypto = {
    importKey: base.importKey.bind(base),
    deriveBits: base.deriveBits.bind(base),
    exportKey: base.exportKey.bind(base),
    generateKey: base.generateKey.bind(base),
    sign: base.sign.bind(base),
    verify: base.verify.bind(base),
    digest: base.digest.bind(base),
    wrapKey: base.wrapKey.bind(base),
    unwrapKey: base.unwrapKey.bind(base),
    deriveKey: async (...args: Parameters<SubtleCrypto['deriveKey']>) => {
      if (onDeriveKey) await onDeriveKey();
      return base.deriveKey(...args);
    },
    encrypt: async (...args: Parameters<SubtleCrypto['encrypt']>) => {
      if (onEncrypt) await onEncrypt();
      return base.encrypt(...args);
    },
    decrypt: async (...args: Parameters<SubtleCrypto['decrypt']>) => {
      const out = await base.decrypt(...args);
      decryptedBuffers.push(out);
      if (onDecrypt) await onDecrypt(out);
      return out;
    },
  };

  return {
    subtle,
    decryptedBuffers,
    setOnDeriveKey(fn: (() => Promise<void> | void) | undefined) {
      onDeriveKey = fn;
    },
    setOnEncrypt(fn: (() => Promise<void> | void) | undefined) {
      onEncrypt = fn;
    },
    setOnDecrypt(fn: ((plain: ArrayBuffer) => Promise<void> | void) | undefined) {
      onDecrypt = fn;
    },
  };
}

function setup(seed = 41) {
  const storage = new MemoryStorage();
  const cryptoHooks = instrumentSubtle();
  let t = 1_700_000_000_000;
  const vault = createVault({
    storage,
    now: () => t++,
    rng: seededRng(seed),
    kdf: TEST_KDF,
    subtle: cryptoHooks.subtle,
  });
  return { storage, vault, cryptoHooks };
}

const add = (s: ProfileSession, label: string, address: string) =>
  s.mutate((book, env) => {
    const r = addContact(book, { label, address, network: 'eth' }, env);
    return { book: r.book, result: r.contact };
  });

describe('vault C01 async lock races, buffer zeroization, mutation validation, and session generations', () => {
  it('fails closed when locked during exportBackup (mid-KDF and mid-encrypt)', async () => {
    const { vault, cryptoHooks } = setup();
    const s = await vault.createProfile({ password: PW });
    await add(s, 'Alice', ADDR_A);

    // Pause during KDF inside createBackup, then lock.
    const enteredKdf = deferred();
    const releaseKdf = deferred();
    cryptoHooks.setOnDeriveKey(async () => {
      enteredKdf.resolve();
      await releaseKdf.promise;
    });
    const exportMidKdf = s.exportBackup(BK);
    await enteredKdf.promise;
    s.lock();
    releaseKdf.resolve();
    await expect(exportMidKdf).rejects.toMatchObject({ code: 'LOCKED' });

    // Re-unlock and pause during AES-GCM encryption inside createBackup, then lock.
    cryptoHooks.setOnDeriveKey(undefined);
    const s2 = await vault.unlock(s.profileId, PW);
    const enteredEncrypt = deferred();
    const releaseEncrypt = deferred();
    cryptoHooks.setOnEncrypt(async () => {
      enteredEncrypt.resolve();
      await releaseEncrypt.promise;
    });
    const exportMidEncrypt = s2.exportBackup(BK);
    await enteredEncrypt.promise;
    s2.lock();
    releaseEncrypt.resolve();
    await expect(exportMidEncrypt).rejects.toMatchObject({ code: 'LOCKED' });
  });

  it('fails closed without touching storage when locked during changePassword KDF (verify or new-key)', async () => {
    const { storage, vault, cryptoHooks } = setup();
    const s = await vault.createProfile({ password: PW });
    await add(s, 'Alice', ADDR_A);
    const blobBefore = new Uint8Array(storage.data.get(profileKey(s.profileId))!);

    let putCalls = 0;
    const origPut = storage.put.bind(storage);
    storage.put = async (k, v) => {
      putCalls++;
      await origPut(k, v);
    };

    // Case 0: Lock while storage.get() is pending inside changePassword.
    const origGet = storage.get.bind(storage);
    const enteredGet = deferred();
    const releaseGet = deferred();
    storage.get = async (k) => {
      enteredGet.resolve();
      await releaseGet.promise;
      return origGet(k);
    };
    const p0 = s.changePassword(PW, PW2);
    await enteredGet.promise;
    s.lock();
    releaseGet.resolve();
    await expect(p0).rejects.toMatchObject({ code: 'LOCKED' });
    storage.get = origGet;
    expect(putCalls).toBe(0);

    // Case 1: Lock while current-password KDF inside open() is awaiting.
    const s1 = await vault.unlock(s.profileId, PW);
    const enteredVerifyKdf = deferred();
    const releaseVerifyKdf = deferred();
    cryptoHooks.setOnDeriveKey(async () => {
      enteredVerifyKdf.resolve();
      await releaseVerifyKdf.promise;
    });
    const p1 = s1.changePassword(PW, PW2);
    await enteredVerifyKdf.promise;
    s1.lock();
    releaseVerifyKdf.resolve();
    await expect(p1).rejects.toMatchObject({ code: 'LOCKED' });
    expect(putCalls).toBe(0);
    expect(storage.data.get(profileKey(s.profileId))).toEqual(blobBefore);

    // Case 2: Lock during second KDF (newKeyContext for new password) after open() succeeded.
    cryptoHooks.setOnDeriveKey(undefined);
    const s2 = await vault.unlock(s.profileId, PW);
    let deriveCount = 0;
    const enteredNewKdf = deferred();
    const releaseNewKdf = deferred();
    cryptoHooks.setOnDeriveKey(async () => {
      deriveCount++;
      if (deriveCount === 2) {
        enteredNewKdf.resolve();
        await releaseNewKdf.promise;
      }
    });
    const p2 = s2.changePassword(PW, PW2);
    await enteredNewKdf.promise;
    s2.lock();
    releaseNewKdf.resolve();
    await expect(p2).rejects.toMatchObject({ code: 'LOCKED' });
    expect(putCalls).toBe(0);
    expect(storage.data.get(profileKey(s.profileId))).toEqual(blobBefore);

    // Old password still unlocks; new password does not.
    cryptoHooks.setOnDeriveKey(undefined);
    await expect(vault.unlock(s.profileId, PW2)).rejects.toMatchObject({ code: 'UNLOCK_FAILED' });
    const verified = await vault.unlock(s.profileId, PW);
    expect(verified.getBook().contacts.map((c) => c.label)).toEqual(['Alice']);
  });

  it.each(['edit', 'change password', 'restore'])('refuses %s if locked during profile encryption before storage starts', async (operation) => {
    const { storage, vault, cryptoHooks } = setup();
    const session = await vault.createProfile({ password: PW });
    const backup = await session.exportBackup(BK);
    await add(session, 'Existing', ADDR_A);
    const before = storage.data.get(profileKey(session.profileId))!.slice();

    cryptoHooks.setOnEncrypt(() => { session.lock(); });
    const pending = operation === 'edit' ? add(session, 'New', ADDR_B)
      : operation === 'change password' ? session.changePassword(PW, PW2)
      : session.importBackup(backup, BK, { mode: 'replace' });
    await expect(pending).rejects.toMatchObject({ code: 'LOCKED' });
    expect(storage.data.get(profileKey(session.profileId))).toEqual(before);
    const reopened = await vault.unlock(session.profileId, PW);
    expect(reopened.getBook().contacts.map((contact) => contact.label)).toEqual(['Existing']);
  });

  it('fails closed without touching storage when locked during importBackup KDF/decrypt', async () => {
    const { storage, vault, cryptoHooks } = setup();
    const src = await vault.createProfile({ password: PW });
    await add(src, 'FromBackup', ADDR_B);
    const blob = await src.exportBackup(BK);

    const dst = await vault.createProfile({ password: PW2 });
    await add(dst, 'Original', ADDR_A);
    const dstBefore = new Uint8Array(storage.data.get(profileKey(dst.profileId))!);

    let putCalls = 0;
    const origPut = storage.put.bind(storage);
    storage.put = async (k, v) => {
      putCalls++;
      await origPut(k, v);
    };

    const enteredKdf = deferred();
    const releaseKdf = deferred();
    cryptoHooks.setOnDeriveKey(async () => {
      enteredKdf.resolve();
      await releaseKdf.promise;
    });

    const importing = dst.importBackup(blob, BK, { mode: 'replace' });
    await enteredKdf.promise;
    dst.lock();
    releaseKdf.resolve();
    await expect(importing).rejects.toMatchObject({ code: 'LOCKED' });
    expect(putCalls).toBe(0);
    expect(storage.data.get(profileKey(dst.profileId))).toEqual(dstBefore);

    cryptoHooks.setOnDeriveKey(undefined);
    const reopened = await vault.unlock(dst.profileId, PW2);
    expect(reopened.getBook().contacts.map((c) => c.label)).toEqual(['Original']);

    // If locked while persist() storage.put is in flight during mutate/importBackup, session stays locked.
    const enteredPut = deferred();
    const releasePut = deferred();
    storage.put = async (k, v) => {
      enteredPut.resolve();
      await releasePut.promise;
      await origPut(k, v);
    };
    const mutating = add(reopened, 'InFlight', ADDR_C);
    await enteredPut.promise;
    reopened.lock();
    releasePut.resolve();
    await mutating;
    expect(reopened.isLocked).toBe(true);
    expect(() => reopened.getBook()).toThrowError(expect.objectContaining({ code: 'LOCKED' }));
    storage.put = origPut;
  });

  it('zeroizes opened.plaintext in changePassword on both success and failure/lock', async () => {
    const { storage, vault, cryptoHooks } = setup();
    const s = await vault.createProfile({ password: PW });
    await add(s, 'SensitiveZeroizeCheck', ADDR_A);

    cryptoHooks.decryptedBuffers.length = 0;
    let sawNonZeroPlaintextDuringDecrypt = false;
    cryptoHooks.setOnDecrypt((buf) => {
      const text = utf8Decode(new Uint8Array(buf));
      if (text.includes('SensitiveZeroizeCheck')) sawNonZeroPlaintextDuringDecrypt = true;
    });

    await s.changePassword(PW, PW2);
    expect(sawNonZeroPlaintextDuringDecrypt).toBe(true);
    expect(cryptoHooks.decryptedBuffers.length).toBeGreaterThanOrEqual(1);
    for (const buf of cryptoHooks.decryptedBuffers) {
      expect(new Uint8Array(buf).every((b) => b === 0)).toBe(true);
    }

    // Also zeroizes if locked right after open() decrypts.
    cryptoHooks.decryptedBuffers.length = 0;
    cryptoHooks.setOnDecrypt(undefined);
    let deriveCalls = 0;
    cryptoHooks.setOnDeriveKey(() => {
      deriveCalls++;
      if (deriveCalls === 2) s.lock();
    });
    await expect(s.changePassword(PW2, PW)).rejects.toMatchObject({ code: 'LOCKED' });
    expect(cryptoHooks.decryptedBuffers).toHaveLength(1);
    expect(new Uint8Array(cryptoHooks.decryptedBuffers[0]!).every((b) => b === 0)).toBe(true);

    // Also zeroizes if storage slot held another profile's blob (profileId mismatch).
    cryptoHooks.setOnDeriveKey(undefined);
    const s2 = await vault.unlock(s.profileId, PW2);
    const other = await vault.createProfile({ password: PW });
    await add(other, 'OtherProfileSecret', ADDR_B);
    storage.data.set(profileKey(s2.profileId), new Uint8Array(storage.data.get(profileKey(other.profileId))!));
    cryptoHooks.decryptedBuffers.length = 0;
    await expect(s2.changePassword(PW, PW2)).rejects.toMatchObject({ code: 'DECRYPT_FAILED' });
    expect(cryptoHooks.decryptedBuffers).toHaveLength(1);
    expect(new Uint8Array(cryptoHooks.decryptedBuffers[0]!).every((b) => b === 0)).toBe(true);
  });

  it('refuses invalid mutate outputs via validateBook before persisting', async () => {
    const { storage, vault } = setup();
    const s = await vault.createProfile({ password: PW });
    const valid = await add(s, 'ValidKeep', ADDR_A);
    const blobBefore = new Uint8Array(storage.data.get(profileKey(s.profileId))!);

    let putCalls = 0;
    const origPut = storage.put.bind(storage);
    storage.put = async (k, v) => {
      putCalls++;
      await origPut(k, v);
    };

    const badMutations: Array<{ fn: (b: AddressBook) => { book: AddressBook; result: unknown }; code: string }> = [
      {
        fn: () => ({ book: { contacts: [{ ...valid, id: 'not-valid-hex' }] }, result: 1 }),
        code: 'CORRUPT',
      },
      {
        fn: (b) => ({ book: { contacts: [...b.contacts, valid] }, result: 1 }),
        code: 'CORRUPT',
      },
      {
        fn: () => ({ book: { contacts: [{ ...valid, updatedAt: valid.createdAt - 1 }] }, result: 1 }),
        code: 'CORRUPT',
      },
      {
        fn: () => ({ book: { contacts: [{ ...valid, address: 'bad space' }] }, result: 1 }),
        code: 'CORRUPT',
      },
      {
        fn: () => ({ book: null as unknown as AddressBook, result: 1 }),
        code: 'CORRUPT',
      },
      {
        fn: () => undefined as unknown as { book: AddressBook; result: unknown },
        code: 'CORRUPT',
      },
      {
        fn: () => ({
          book: {
            contacts: Array.from({ length: MAX_CONTACTS + 1 }, (_, i) => ({
              ...valid,
              id: i.toString(16).padStart(32, '0'),
              address: `0x${(i + 1).toString(16).padStart(40, '0')}`,
            })),
          },
          result: 1,
        }),
        code: 'LIMIT',
      },
    ];

    for (const { fn, code } of badMutations) {
      await expect(s.mutate(fn)).rejects.toMatchObject({ code });
    }
    expect(putCalls).toBe(0);
    expect(storage.data.get(profileKey(s.profileId))).toEqual(blobBefore);
    expect(s.getBook().contacts).toEqual([valid]);

    // Locking inside mutate callback also refuses before persist.
    await expect(
      s.mutate((b) => {
        s.lock();
        return { book: b, result: 'x' };
      }),
    ).rejects.toMatchObject({ code: 'LOCKED' });
    expect(putCalls).toBe(0);

    // Storage remains cleanly unlockable.
    const reopened = await vault.unlock(s.profileId, PW);
    expect(reopened.getBook().contacts).toEqual([valid]);
  });

  it('prevents sibling sessions from undoing an edit or restored backup with a stale write', async () => {
    const { vault } = setup();
    const writer = await vault.createProfile({ password: PW });
    const stale = await vault.unlock(writer.profileId, PW);
    await add(writer, 'Alice', ADDR_A);
    await expect(add(stale, 'Bob', ADDR_B)).rejects.toMatchObject({ code: 'LOCKED' });
    const backup = await writer.exportBackup(BK);
    await add(writer, 'Bob', ADDR_B);
    const beforeRestore = await vault.unlock(writer.profileId, PW);
    await writer.importBackup(backup, BK, { mode: 'replace' });
    await expect(beforeRestore.changePassword(PW, PW2)).rejects.toMatchObject({ code: 'LOCKED' });
    const reopened = await vault.unlock(writer.profileId, PW);
    expect(reopened.getBook().contacts.map((c) => c.label)).toEqual(['Alice']);
  });

  it('invalidates stale concurrent unlock sessions on changePassword so they cannot overwrite newer password or book', async () => {
    const { vault } = setup();
    const created = await vault.createProfile({ password: PW });
    const id = created.profileId;
    await add(created, 'Initial', ADDR_A);
    created.lock();

    const [s1, s2] = await Promise.all([vault.unlock(id, PW), vault.unlock(id, PW)]);
    const backupBlob = await s2.exportBackup(BK);

    await s1.changePassword(PW, PW2);
    await add(s1, 'NewUnderPW2', ADDR_B);

    // Stale s2 is locked/invalidated and cannot read or overwrite storage.
    expect(s2.isLocked).toBe(true);
    expect(() => s2.getBook()).toThrowError(expect.objectContaining({ code: 'LOCKED' }));
    await expect(add(s2, 'StaleOverwrite', ADDR_C)).rejects.toMatchObject({ code: 'LOCKED' });
    await expect(s2.importBackup(backupBlob, BK, { mode: 'replace' })).rejects.toMatchObject({ code: 'LOCKED' });
    await expect(s2.changePassword(PW, 'third-password-3')).rejects.toMatchObject({ code: 'LOCKED' });
    await expect(s2.exportBackup(BK)).rejects.toMatchObject({ code: 'LOCKED' });

    // Newer password and book remain intact.
    await expect(vault.unlock(id, PW)).rejects.toMatchObject({ code: 'UNLOCK_FAILED' });
    const reopened = await vault.unlock(id, PW2);
    expect(reopened.getBook().contacts.map((c) => c.label)).toEqual(['Initial', 'NewUnderPW2']);
  });

  it('prevents concurrent queued stale mutate from overwriting a concurrent changePassword', async () => {
    const { vault } = setup();
    const s = await vault.createProfile({ password: PW });
    const id = s.profileId;
    const stale = await vault.unlock(id, PW);

    const [rekeyRes, mutateRes] = await Promise.allSettled([
      s.changePassword(PW, PW2),
      add(stale, 'StaleConcurrentWrite', ADDR_C),
    ]);
    expect(rekeyRes.status).toBe('fulfilled');
    expect(mutateRes.status).toBe('rejected');
    if (mutateRes.status === 'rejected') {
      expect(mutateRes.reason).toBeInstanceOf(VaultError);
      expect((mutateRes.reason as VaultError).code).toBe('LOCKED');
    }

    await expect(vault.unlock(id, PW)).rejects.toMatchObject({ code: 'UNLOCK_FAILED' });
    const fresh = await vault.unlock(id, PW2);
    expect(fresh.getBook().contacts).toEqual([]);
  });

  it('invalidates all open/queued sessions on deleteProfile so a deleted profile cannot be resurrected', async () => {
    const { storage, vault } = setup();
    const s1 = await vault.createProfile({ password: PW });
    const id = s1.profileId;
    await add(s1, 'BeforeDelete', ADDR_A);
    const s2 = await vault.unlock(id, PW);
    const backupBlob = await s1.exportBackup(BK);

    // Concurrent unlock queued right before deleteProfile also becomes stale once deleteProfile commits.
    const unlockP = vault.unlock(id, PW);
    const deleteP = vault.deleteProfile(id);
    const s3 = await unlockP;
    await deleteP;

    for (const session of [s1, s2, s3]) {
      expect(session.isLocked).toBe(true);
      expect(() => session.getBook()).toThrowError(expect.objectContaining({ code: 'LOCKED' }));
      await expect(add(session, 'Resurrect', ADDR_B)).rejects.toMatchObject({ code: 'LOCKED' });
      await expect(session.importBackup(backupBlob, BK, { mode: 'replace' })).rejects.toMatchObject({
        code: 'LOCKED',
      });
      await expect(session.changePassword(PW, PW2)).rejects.toMatchObject({ code: 'LOCKED' });
      await expect(session.exportBackup(BK)).rejects.toMatchObject({ code: 'LOCKED' });
    }

    expect(await vault.listProfiles()).toEqual([]);
    expect(storage.data.get(INDEX_KEY)).toBeDefined();
    expect(storage.data.get(profileKey(id))?.length).toBe(0);
    await expect(vault.unlock(id, PW)).rejects.toMatchObject({ code: 'UNLOCK_FAILED' });
  });
});
