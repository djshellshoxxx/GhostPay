import { afterEach, describe, expect, it } from 'vitest';
import { armSessionVault, sessionHasStoredVault, sessionVaultRecord, subscribeSessionBackup, clearSession, exportKeystore, generateSession, getSessionBackup, getSessionPublic, importKeystore, importSession, markKeystoreDownloaded, captureSessionGuard, verifyDownloadedBackup, withSessionSecrets } from './session';
import {
  authorizeEncryptedVault,
  authorizeKeyExport,
  deleteEncryptedVault,
  loadedKeysRecoverable,
  MemoryKeyVaultStore,
  IndexedDbKeyVaultStore,
  type KeyVaultStore,
  readEncryptedVault,
  saveEncryptedVault,
  unlockEncryptedVault,
  vaultMetaAddress,
} from './keyVault';

const PASS = 'violet comet maple lantern';
const SPEND = '11'.repeat(32);
const VIEW = '22'.repeat(32);
const SIGN = '33'.repeat(32);

afterEach(() => { clearSession(); });

describe('encrypted seller vault', () => {
  it('stores only encrypted keystore text, never key bytes or the passphrase', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const value = await readEncryptedVault(store);
    expect(value).toBeDefined();
    expect(value).not.toContain(PASS);
    expect(value).not.toContain(SPEND);
    expect(value).not.toContain(VIEW);
    expect(value).not.toContain(SIGN);
    expect(JSON.parse(value as string)).toHaveProperty('ciphertext');
  });

  it('unlocks the same public identity after a simulated reload and rejects a wrong passphrase', async () => {
    const store = new MemoryKeyVaultStore();
    const original = importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    clearSession();
    await expect(unlockEncryptedVault('wrong password entirely', store)).rejects.toThrow(/Wrong passphrase/);
    expect(getSessionPublic()).toBeUndefined();
    await unlockEncryptedVault(PASS, store);
    expect(getSessionPublic()).toEqual(original);
  });

  it('requires step-up against the same loaded keys and invalidates the guard when keys change', async () => {
    const store = new MemoryKeyVaultStore();
    const original = importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const guard = await authorizeEncryptedVault(PASS, store);
    expect(guard).toBeTypeOf('function');
    guard?.();
    const decryptedBytes: Uint8Array[] = [];
    withSessionSecrets((s) => { decryptedBytes.push(s.keys.spendingSecret); });
    expect(decryptedBytes[0]?.every((b) => b === 0)).toBe(true);
    importSession({ spendingKeyHex: '44'.repeat(32), viewingKeyHex: '55'.repeat(32), signingKeyHex: '66'.repeat(32) });
    expect(() => guard?.()).toThrow(/changed during this action/);
    await expect(authorizeEncryptedVault(PASS, store)).rejects.toThrow(/does not match/);
    expect(getSessionPublic()).not.toEqual(original);
  });

  it('rejects a key change that happens while storage is being read', async () => {
    const saved = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, saved);
    const ciphertext = await saved.get();
    let release: ((value: string | undefined) => void) | undefined;
    const delayedStore = {
      get: () => new Promise<string | undefined>((resolve) => { release = resolve; }),
      putIfEmpty: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const checking = authorizeEncryptedVault(PASS, delayedStore);
    importSession({ spendingKeyHex: '44'.repeat(32), viewingKeyHex: '55'.repeat(32), signingKeyHex: '66'.repeat(32) });
    release?.(ciphertext);
    await expect(checking).rejects.toThrow(/changed during this action/);
  });

  it('does not unlock stale ciphertext if the session changes while storage is being read', async () => {
    const saved = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, saved);
    const ciphertext = await saved.get();
    clearSession();
    let release: ((value: string | undefined) => void) | undefined;
    const delayedStore = {
      get: () => new Promise<string | undefined>((resolve) => { release = resolve; }),
      putIfEmpty: () => Promise.resolve(),
      delete: () => Promise.resolve(),
    };
    const unlocking = unlockEncryptedVault(PASS, delayedStore);
    const replacement = generateSession();
    release?.(ciphertext);
    await expect(unlocking).rejects.toThrow(/changed during this action/);
    expect(getSessionPublic()).toBe(replacement);
  });

  it('deletes the only stored ciphertext on explicit request', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    await deleteEncryptedVault((await readEncryptedVault(store))!, store, PASS);
    expect(await readEncryptedVault(store)).toBeUndefined();
  });

  it('deletes only the exact ciphertext that was confirmed and preserves a replacement', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const a = (await readEncryptedVault(store))!;
    await store.delete(a);
    await expect(deleteEncryptedVault(a, store, PASS)).rejects.toThrow(/changed since you asked to delete it/);
    importSession({ spendingKeyHex: '44'.repeat(32), viewingKeyHex: '55'.repeat(32), signingKeyHex: '66'.repeat(32) });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const b = (await readEncryptedVault(store))!;
    await expect(deleteEncryptedVault(a, store)).rejects.toThrow(/changed since you asked to delete it/);
    expect(await readEncryptedVault(store)).toBe(b);
  });

  it('fails closed when IndexedDB is unavailable and handles an empty saved vault', async () => {
    const store = new IndexedDbKeyVaultStore();
    await expect(store.get()).rejects.toThrow(/storage is unavailable/);
    await expect(store.putIfEmpty('ciphertext', () => undefined)).rejects.toThrow(/storage is unavailable/);
    await expect(store.delete('ciphertext', () => undefined)).rejects.toThrow(/storage is unavailable/);
    const empty = new MemoryKeyVaultStore();
    expect(await authorizeEncryptedVault(PASS, empty)).toBeUndefined();
    await expect(unlockEncryptedVault(PASS, empty)).rejects.toThrow(/No encrypted seller vault/);
  });

  it('never overwrites an existing ciphertext and rejects competing saves atomically', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const existing = await readEncryptedVault(store);
    await expect(saveEncryptedVault(`${PASS} other`, { N: 1 << 14 }, store)).rejects.toThrow(/already exists/);
    expect(await readEncryptedVault(store)).toBe(existing);

    // These keys are tied to the first vault now, so a second record needs that vault's passphrase (L1-02).
    const competing = new MemoryKeyVaultStore();
    const outcomes = await Promise.allSettled([
      saveEncryptedVault(PASS, { N: 1 << 14 }, competing, PASS),
      saveEncryptedVault(PASS, { N: 1 << 14 }, competing, PASS),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    expect(await readEncryptedVault(competing)).toBeDefined();
  });

  it('refuses to persist ciphertext if the session changes while storage is being read', async () => {
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    let reachedRead!: () => void;
    let releaseRead!: (value: string | undefined) => void;
    let written: string | undefined;
    const readStarted = new Promise<void>((resolve) => { reachedRead = resolve; });
    const pendingRead = new Promise<string | undefined>((resolve) => { releaseRead = resolve; });
    const delayedStore = {
      get: () => { reachedRead(); return pendingRead; },
      putIfEmpty: (value: string) => { written = value; return Promise.resolve(); },
      delete: () => Promise.resolve(),
    };
    const saving = saveEncryptedVault(PASS, { N: 1 << 14 }, delayedStore);
    await readStarted;
    importSession({ spendingKeyHex: '44'.repeat(32), viewingKeyHex: '55'.repeat(32), signingKeyHex: '66'.repeat(32) });
    releaseRead(undefined);
    await expect(saving).rejects.toThrow(/changed during this action/);
    expect(written).toBeUndefined();
  });

  for (const revoke of ['clear', 'replace'] as const) {
    it(`does not commit ciphertext if the session is ${revoke === 'clear' ? 'cleared' : 'replaced'} while the PUT is pending`, async () => {
      importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
      const durable = new MemoryKeyVaultStore();
      let reachedPut!: () => void;
      let releasePut!: () => void;
      const putStarted = new Promise<void>((resolve) => { reachedPut = resolve; });
      const putGate = new Promise<void>((resolve) => { releasePut = resolve; });
      // Models the IndexedDB adapter: the write is queued behind an async DB open, then runs the real add-if-empty.
      const deferredPutStore: KeyVaultStore = {
        get: () => durable.get(),
        putIfEmpty: async (...args: Parameters<KeyVaultStore['putIfEmpty']>) => { reachedPut(); await putGate; return durable.putIfEmpty(...args); },
        delete: (...args: Parameters<KeyVaultStore['delete']>) => durable.delete(...args),
      };
      const saving = saveEncryptedVault(PASS, { N: 1 << 14 }, deferredPutStore);
      await putStarted;
      if (revoke === 'clear') clearSession();
      const replacement = revoke === 'replace' ? generateSession() : undefined;
      releasePut();
      await expect(saving).rejects.toThrow(/changed during this action/);
      expect(await durable.get()).toBeUndefined();
      expect(getSessionPublic()).toBe(replacement);
    });
  }
});

describe('L1-02: the vault step-up belongs to the session', () => {
  const OTHER = { spendingKeyHex: '44'.repeat(32), viewingKeyHex: '55'.repeat(32), signingKeyHex: '66'.repeat(32) };

  it('keeps the sweep step-up armed after the vault is deleted, with or without this tab', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    await expect(authorizeEncryptedVault('', store)).rejects.toThrow(/Wrong passphrase/);
    await deleteEncryptedVault((await store.get())!, store, PASS);
    expect(await store.get()).toBeUndefined();
    await expect(authorizeEncryptedVault('', store)).rejects.toThrow(/Wrong passphrase/);
    expect(await authorizeEncryptedVault(PASS, store)).toBeTypeOf('function');
    // Keys unlocked from a vault stay guarded even if another tab or "clear site data" removes the record.
    clearSession();
    const saved = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, saved);
    const record = (await saved.get())!;
    clearSession();
    await unlockEncryptedVault(PASS, saved);
    await saved.delete(record);
    await expect(authorizeEncryptedVault('', saved)).rejects.toThrow(/Wrong passphrase/);
    expect(getSessionBackup()?.vaultStepUp).toBe(true);
  });

  it('deletes a vault holding the loaded keys only with its passphrase; another identity\'s vault shows its meta-address and needs none', async () => {
    const store = new MemoryKeyVaultStore();
    const loaded = importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const record = (await store.get())!;
    expect(vaultMetaAddress(record)).toBe(loaded.metaAddress);
    expect(vaultMetaAddress('{"not":"a keystore"}')).toBeUndefined();
    await expect(deleteEncryptedVault(record, store)).rejects.toThrow(/Enter its passphrase/);
    await expect(deleteEncryptedVault(record, store, 'wrong vault passphrase')).rejects.toThrow(/Wrong passphrase/);
    expect(await store.get()).toBe(record);
    importSession(OTHER);
    await deleteEncryptedVault(record, store);
    expect(await store.get()).toBeUndefined();
  });

  it('preserves a vault when the loaded seller has the same payment keys but a different invoice signer', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const record = (await store.get())!;
    const otherSigner = importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW });
    await expect(deleteEncryptedVault(record, store, PASS)).rejects.toThrow(/does not match/);
    expect(await store.get()).toBe(record);
    expect(getSessionPublic()).toEqual(otherSigner);
  });

  it('requires the vault passphrase to export keys tied to a vault, including a saved vault for the same meta-address', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    expect(await authorizeKeyExport('', store)).toBeTypeOf('function');
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    await expect(authorizeKeyExport('attacker chosen phrase 42!', store)).rejects.toThrow(/Wrong passphrase/);
    expect(await authorizeKeyExport(PASS, store)).toBeTypeOf('function');
    // The same keys loaded from a keystore file (not armed yet) still meet the saved vault for their meta-address.
    const file = await exportKeystore('cedar orbit velvet lantern meadow', { N: 1 << 14 });
    clearSession();
    await importKeystore(file, 'cedar orbit velvet lantern meadow');
    await expect(authorizeKeyExport('', store)).rejects.toThrow(/tied to an encrypted vault/);
    const guard = await authorizeKeyExport(PASS, store);
    importSession(OTHER);
    expect(() => guard?.()).toThrow(/changed during this action/);
    expect(await authorizeKeyExport('', store)).toBeTypeOf('function');
  });

  it('arms the step-up when a saved vault for exactly the loaded keys is read', async () => {
    const store = new MemoryKeyVaultStore();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const record = (await store.get())!;
    clearSession();
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    expect(getSessionBackup()?.vaultStepUp).toBe(false);
    await readEncryptedVault(store);
    expect(getSessionBackup()?.vaultStepUp).toBe(true);
    await store.delete(record);
    await expect(authorizeEncryptedVault('', store)).rejects.toThrow(/Wrong passphrase/);
  });
});

describe('C-R2: a vault copy removed outside this tab is noticed when storage is read', () => {
  async function unlockedFromVault(store: MemoryKeyVaultStore): Promise<string> {
    generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const record = (await store.get())!;
    clearSession();
    await unlockEncryptedVault(PASS, store);
    expect(sessionHasStoredVault()).toBe(true);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, vaultStepUp: true });
    return record;
  }

  it('readEncryptedVault counts the keys as unsaved once their record is gone; the sweep step-up stays armed', async () => {
    const store = new MemoryKeyVaultStore();
    const record = await unlockedFromVault(store);
    await store.delete(record);                         // another tab, or cleared site data
    expect(await readEncryptedVault(store)).toBeUndefined();
    expect(sessionHasStoredVault()).toBe(false);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, vaultStepUp: true });
    await expect(authorizeEncryptedVault('', store)).rejects.toThrow(/Wrong passphrase/);
  });

  it('authorizeKeyExport does the same, but an unreadable store is not taken for a deletion', async () => {
    const store = new MemoryKeyVaultStore();
    const record = await unlockedFromVault(store);
    const unreadable: KeyVaultStore = { get: () => Promise.reject(new Error('blocked')), putIfEmpty: () => Promise.resolve(), delete: () => Promise.resolve() };
    expect(await authorizeKeyExport(PASS, unreadable)).toBeTypeOf('function');
    expect(sessionHasStoredVault()).toBe(true);
    await store.delete(record);
    expect(await authorizeKeyExport(PASS, store)).toBeTypeOf('function');
    expect(sessionHasStoredVault()).toBe(false);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, vaultStepUp: true });
  });

  it('a read that began for other keys never forgets the vault the keys loaded now were saved to', async () => {
    const store = new MemoryKeyVaultStore();
    const record = await unlockedFromVault(store);
    let release!: (value: string | undefined) => void;
    const pending: KeyVaultStore = { get: () => new Promise((resolve) => { release = resolve; }), putIfEmpty: () => Promise.resolve(), delete: () => Promise.resolve() };
    const reading = readEncryptedVault(pending);
    await store.delete(record);
    generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    release(undefined);                                 // what the read saw between the delete and the new save
    await reading;
    expect(sessionHasStoredVault()).toBe(true);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, vaultStepUp: true });
  });
});

describe('L1-01: only keys with a copy elsewhere may be wiped', () => {
  it('knows which loaded keys can be recovered after a wipe', async () => {
    const store = new MemoryKeyVaultStore();
    expect(await loadedKeysRecoverable(store)).toBe(false);
    generateSession();
    expect(await loadedKeysRecoverable(store)).toBe(false);
    // GP-PAGES-02: a download is not proof that the file reached the disk; only the verified file makes the keys recoverable.
    const downloaded = await exportKeystore(PASS, { N: 1 << 14 });
    markKeystoreDownloaded(captureSessionGuard());
    expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: false });
    expect(await loadedKeysRecoverable(store)).toBe(false);
    await verifyDownloadedBackup(downloaded, PASS);
    expect(await loadedKeysRecoverable(store)).toBe(true);
    generateSession();
    // A saved vault that names the loaded keys but whose passphrase was never proved here is not a recoverable copy either.
    await store.putIfEmpty(await exportKeystore(PASS, { N: 1 << 14 }));
    await readEncryptedVault(store);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, vaultStepUp: true });
    expect(await loadedKeysRecoverable(store)).toBe(false);
    await store.delete((await store.get())!);
    generateSession();                                  // the step-up armed by that read belongs to the previous keys (L1-02)
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    expect(sessionHasStoredVault()).toBe(true);
    expect(await loadedKeysRecoverable(store)).toBe(true);
    const record = (await store.get())!;
    await store.delete(record);                         // removed by another tab: the only copy is gone
    expect(await loadedKeysRecoverable(store)).toBe(false);
    await store.putIfEmpty(record);
    await deleteEncryptedVault(record, store, PASS);    // removed here: the keys count as unsaved again
    expect(getSessionBackup()?.backedUp).toBe(false);
    expect(await loadedKeysRecoverable(store)).toBe(false);
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    expect(await loadedKeysRecoverable(store)).toBe(true);
    // C-R6: without its signing key the import generates one that exists only in this tab, until a vault save.
    importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW });
    expect(await loadedKeysRecoverable(store)).toBe(false);
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    expect(await loadedKeysRecoverable(store)).toBe(true);
  });

  it('refuses to unlock a saved vault over keys that have no backup unless the user confirmed', async () => {
    const store = new MemoryKeyVaultStore();
    const saved = importSession({ spendingKeyHex: SPEND, viewingKeyHex: VIEW, signingKeyHex: SIGN });
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const unsaved = generateSession();
    await expect(unlockEncryptedVault(PASS, store)).rejects.toThrow(/no backup/);
    expect(getSessionPublic()).toBe(unsaved);
    await unlockEncryptedVault(PASS, store, undefined, { replaceUnsavedKeys: true });
    expect(getSessionPublic()?.metaAddress).toBe(saved.metaAddress);
    expect(sessionHasStoredVault()).toBe(true);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, vaultStepUp: true });
  });

  it('does not treat an unverified keystore download as permission to replace loaded keys', async () => {
    const store = new MemoryKeyVaultStore();
    const saved = generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    const loaded = generateSession();
    const downloaded = await exportKeystore(PASS, { N: 1 << 14 });
    markKeystoreDownloaded(captureSessionGuard());
    expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: false });

    await expect(unlockEncryptedVault(PASS, store)).rejects.toThrow(/no backup/);
    expect(getSessionPublic()).toBe(loaded);
    await verifyDownloadedBackup(downloaded, PASS);
    await unlockEncryptedVault(PASS, store);
    expect(getSessionPublic()?.metaAddress).toBe(saved.metaAddress);
  });

  it('rechecks an unverified keystore download after another tab replaces the only saved vault', async () => {
    const replacement = generateSession();
    const replacementCiphertext = await exportKeystore(PASS, { N: 1 << 14 });
    const store = new MemoryKeyVaultStore();
    const loaded = generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 }, store);
    markKeystoreDownloaded(captureSessionGuard());
    // The UI sees a recoverable vault. Another tab replaces it before unlock performs its own storage read.
    expect(await loadedKeysRecoverable(store)).toBe(true);
    await store.delete((await store.get())!);
    await store.putIfEmpty(replacementCiphertext);

    await expect(unlockEncryptedVault(PASS, store)).rejects.toThrow(/no backup/);
    expect(getSessionPublic()).toBe(loaded);
    expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: false, vaultStepUp: true });
    // Explicitly confirmed destructive replacement remains available.
    await unlockEncryptedVault(PASS, store, undefined, { replaceUnsavedKeys: true });
    expect(getSessionPublic()?.metaAddress).toBe(replacement.metaAddress);
  });
});

describe('INV-C07: a vault unlock confirms the record after decrypting it', () => {
  /** A store that answers the unlock's first read with `ciphertext` and every later read with `later()`: the decrypt runs in between. */
  const racingStore = (ciphertext: string, later: () => Promise<string | undefined>): KeyVaultStore => {
    let reads = 0;
    return {
      get: () => { reads += 1; return reads === 1 ? Promise.resolve(ciphertext) : later(); },
      putIfEmpty: () => Promise.reject(new Error('unused')),
      delete: () => Promise.reject(new Error('unused')),
    };
  };
  const savedVault = async (): Promise<{ readonly ciphertext: string; readonly metaAddress: string }> => {
    const saved = new MemoryKeyVaultStore();
    const { metaAddress } = generateSession();
    await saveEncryptedVault(PASS, { N: 1 << 14 }, saved);
    const ciphertext = (await saved.get())!;
    clearSession();
    return { ciphertext, metaAddress };
  };
  /** Every local vault flag a backup subscriber sees while `run` is pending. */
  const observed = async (run: () => Promise<unknown>): Promise<readonly (boolean)[]> => {
    const seen: (boolean)[] = [];
    const stop = subscribeSessionBackup(() => { seen.push(sessionHasStoredVault()); });
    try { await run(); } finally { stop(); }
    return seen;
  };
  const unsaved = { backedUp: false, verified: false, vaultStepUp: true };

  it('retains the sweep step-up without claiming a local copy if the newly verified record disappears', async () => {
    generateSession();
    const record = await exportKeystore(PASS, { N: 1 << 14 });
    const store = racingStore(record, () => Promise.resolve(undefined));
    const guard = await authorizeEncryptedVault(PASS, store);
    expect(sessionVaultRecord()).toBe(record);
    expect(sessionHasStoredVault()).toBe(false);
    expect(guard).not.toThrow();
    armSessionVault('new-record', captureSessionGuard(), { replace: true });
    expect(guard).toThrow(/changed during this action/);
  });

  it('revokes a sweep authorized without a vault when a vault is subsequently armed', async () => {
    generateSession();
    const guard = await authorizeEncryptedVault('', new MemoryKeyVaultStore());
    armSessionVault('new-record', captureSessionGuard());
    expect(guard).toThrow(/changed during this action/);
  });

  it('loads the keys as unsaved, step-up armed, when the record is deleted or replaced while it is decrypted', async () => {
    const { ciphertext, metaAddress } = await savedVault();
    const other = await savedVault();
    for (const after of [undefined, other.ciphertext]) {
      clearSession();
      // The unlock resolves: the keys may now be the only copy, so they are neither refused nor cleared.
      const seen = await observed(async () => {
        await expect(unlockEncryptedVault(PASS, racingStore(ciphertext, () => Promise.resolve(after)))).resolves.toMatchObject({ metaAddress });
      });
      expect(getSessionPublic()?.metaAddress).toBe(metaAddress);
      expect(getSessionBackup()).toMatchObject(unsaved);
      // The step-up stays bound to the record whose passphrase was just proven (L1-02).
      expect(sessionVaultRecord()).toBe(ciphertext);
      // No subscriber ever saw these keys as locally stored.
      expect(seen).not.toContain(true);
    }
  });

  it('loads the keys as unsaved when the record cannot be read again', async () => {
    const { ciphertext, metaAddress } = await savedVault();
    const failing = racingStore(ciphertext, () => Promise.reject(new Error('storage')));
    await expect(unlockEncryptedVault(PASS, failing)).resolves.toMatchObject({ metaAddress });
    expect(getSessionBackup()).toMatchObject(unsaved);
    expect(sessionHasStoredVault()).toBe(false);
    expect(sessionVaultRecord()).toBe(ciphertext);
    expect(await loadedKeysRecoverable(failing)).toBe(false);
  });

  it('counts the keys as saved when the same record is still stored, without a transient unsaved state', async () => {
    const { ciphertext, metaAddress } = await savedVault();
    const seen = await observed(() => unlockEncryptedVault(PASS, racingStore(ciphertext, () => Promise.resolve(ciphertext))));
    expect(getSessionPublic()?.metaAddress).toBe(metaAddress);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, vaultStepUp: true });
    expect(seen).not.toContain(false);
    expect(seen).toContain(true);
  });

  it('installs nothing when the keys are wiped during the confirming read', async () => {
    const { ciphertext } = await savedVault();
    const wiping = racingStore(ciphertext, () => { clearSession(); return Promise.resolve(ciphertext); });
    await expect(unlockEncryptedVault(PASS, wiping)).rejects.toThrow(/changed while the keystore was unlocking/);
    expect(getSessionPublic()).toBeUndefined();
    expect(getSessionBackup()).toBeUndefined();
  });

  it('confirms the record only after the decrypt: a wrong passphrase never reads it again', async () => {
    const { ciphertext } = await savedVault();
    let later = 0;
    const store = racingStore(ciphertext, () => { later += 1; return Promise.resolve(ciphertext); });
    await expect(unlockEncryptedVault('not the passphrase', store)).rejects.toThrow();
    expect(later).toBe(0);
    expect(getSessionPublic()).toBeUndefined();
  });

  it('refuses passphrase-free export authorization and deletion for an unsupported future-version vault', async () => {
    const store = new MemoryKeyVaultStore();
    const future = JSON.stringify({ v: 2, futureField: true });
    await store.putIfEmpty(future, () => undefined);
    generateSession();
    await expect(authorizeKeyExport('', store)).rejects.toMatchObject({
      translation: { key: 'error.keystore.unsupportedVersion' },
    });
    await expect(deleteEncryptedVault(future, store)).rejects.toMatchObject({
      translation: { key: 'error.keystore.unsupportedVersion' },
    });
    expect(await store.get()).toBe(future);
  });
});
