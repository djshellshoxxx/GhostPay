import {
  armSessionVault,
  captureActiveSessionVersionGuard,
  captureSessionBackupGuard,
  captureSessionGuard,
  captureSessionVersionGuard,
  exportKeystore,
  forgetSessionVaultCopy,
  getSessionBackup,
  getSessionPublic,
  importKeystore,
  sessionHasExternalCopy,
  sessionHasStoredVault,
  sessionVaultRecord,
  verifyVaultForCurrentSession,
  verifyCredentialForCurrentSession,
  type SessionPublic,
} from './session';
import { decryptKeystore, validateKeystoreEnvelope, type KeystoreOptions } from './keystore';
import { UserFacingError } from './errors';
import { isClosedConnection, isQuotaError } from './reconciliationVault';
import { invalidatePrivateScanHistory } from './privateScanLifecycle';

/** Store interface kept deliberately small so the browser adapter can be replaced in tests. */
export interface KeyVaultStore {
  get(): Promise<string | undefined>;
  /**
   * Atomically adds the ciphertext only if no vault exists. `stillCurrent` throws once the initiating key session is
   * gone; adapters call it after any asynchronous wait and before the write can commit, and must not commit after it throws.
   */
  putIfEmpty(ciphertext: string, stillCurrent: () => void): Promise<void>;
  /** Atomically deletes only the confirmed ciphertext and only while its confirming session remains current. */
  delete(expected: string, stillCurrent: () => void): Promise<void>;
}

/** The stored vault is no longer the record the user confirmed deleting; nothing was deleted. */
export class VaultChangedError extends UserFacingError {
  public constructor() {
    super({ key: 'error.keyVault.theSavedEncryptedVaultChangedSinceYouAskedToDelete' });
    this.name = 'VaultChangedError';
  }
}

const DB_NAME = 'ghostpay-encrypted-seller-vault';
const DB_VERSION = 1;
const STORE_NAME = 'vault';
const RECORD_KEY = 'current';

/** IndexedDB record values are the encrypted keystore text only; the stable key is stored out-of-line. */
const OPEN_TIMEOUT_MS = 10_000;

function readwriteTx(db: IDBDatabase): IDBTransaction {
  try {
    return db.transaction(STORE_NAME, 'readwrite', { durability: 'strict' });
  } catch (error) {
    if (error instanceof TypeError) return db.transaction(STORE_NAME, 'readwrite');
    throw error;
  }
}

export class IndexedDbKeyVaultStore implements KeyVaultStore {
  private dbPromise: Promise<IDBDatabase> | undefined;

  private db(): Promise<IDBDatabase> {
    if (typeof indexedDB === 'undefined') return Promise.reject(new UserFacingError({ key: 'error.keyVault.encryptedBrowserStorageIsUnavailable' }));
    if (this.dbPromise !== undefined) return this.dbPromise;
    let settled = false;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const fail = (key: 'error.keyVault.couldNotOpenEncryptedBrowserStorage' | 'error.keyVault.encryptedBrowserStorageIsBlockedByAnotherTab'): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new UserFacingError({ key }));
      };
      // An open that never settles must not wedge all future vault reads, saves, or deletes (same class as QA-6).
      const timer = setTimeout(() => { fail('error.keyVault.couldNotOpenEncryptedBrowserStorage'); }, OPEN_TIMEOUT_MS);
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch {
        fail('error.keyVault.couldNotOpenEncryptedBrowserStorage');
        return;
      }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
      };
      request.onsuccess = () => {
        const db = request.result;
        // A blocked open can still succeed later, after it was reported and a newer open took over: that one wins.
        if (settled) { db.close(); return; }
        settled = true;
        clearTimeout(timer);
        // Another tab upgraded the database, or the browser closed the connection: the next call opens again.
        db.onversionchange = () => { db.close(); if (this.dbPromise === pending) this.dbPromise = undefined; };
        db.onclose = () => { if (this.dbPromise === pending) this.dbPromise = undefined; };
        resolve(db);
      };
      request.onerror = () => { fail('error.keyVault.couldNotOpenEncryptedBrowserStorage'); };
      request.onblocked = () => { fail('error.keyVault.encryptedBrowserStorageIsBlockedByAnotherTab'); };
    });
    this.dbPromise = pending;
    // A failed or blocked open is retried by the next call; it must never replace a newer attempt.
    void pending.catch(() => { if (this.dbPromise === pending) this.dbPromise = undefined; });
    return pending;
  }

  /** Runs `operate` on the cached connection; one the browser already closed is dropped and the operation runs once more on a fresh open. */
  private async withDb<T>(operate: (db: IDBDatabase) => Promise<T>): Promise<T> {
    const pending = this.db();
    const db = await pending;
    try {
      return await operate(db);
    } catch (error) {
      if (!isClosedConnection(error)) throw error;
      if (this.dbPromise === pending) this.dbPromise = undefined;
      try { db.close(); } catch { /* already closed */ }
      return operate(await this.db());
    }
  }

  get(): Promise<string | undefined> {
    return this.withDb((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).get(RECORD_KEY);
      let result: string | undefined;
      let invalid = false;
      request.onsuccess = () => {
        if (request.result === undefined) result = undefined;
        else if (typeof request.result === 'string') result = request.result;
        else invalid = true;
      };
      request.onerror = () => { reject(new UserFacingError({ key: 'error.keyVault.couldNotReadEncryptedBrowserStorage' })); };
      tx.oncomplete = () => {
        if (invalid) reject(new UserFacingError({ key: 'error.keyVault.theSavedEncryptedVaultRecordIsInvalid' }));
        else resolve(result);
      };
      tx.onerror = () => { reject(new UserFacingError({ key: 'error.keyVault.couldNotReadEncryptedBrowserStorage' })); };
      tx.onabort = () => { reject(new UserFacingError({ key: 'error.keyVault.couldNotReadEncryptedBrowserStorage' })); };
    }));
  }

  async putIfEmpty(ciphertext: string, stillCurrent: () => void): Promise<void> {
    await this.withDb((db) => new Promise<void>((resolve, reject) => {
      stillCurrent();
      const tx = readwriteTx(db);
      let exists = false;
      let full = false;
      let stale: Error | undefined;
      const request = tx.objectStore(STORE_NAME).add(ciphertext, RECORD_KEY);
      // Last point before the transaction can commit: abort it if the initiating session has been revoked meanwhile.
      request.onsuccess = () => {
        try { stillCurrent(); } catch (error) {
          stale = error instanceof Error ? error : new UserFacingError({ key: 'error.keyVault.sellerKeysChangedDuringThisActionTryAgain' });
          tx.abort();
        }
      };
      request.onerror = () => {
        if (request.error?.name === 'ConstraintError') exists = true;
        else if (isQuotaError(request.error)) full = true;
      };
      const failed = (): void => {
        if (!full && isQuotaError(tx.error)) full = true;
        reject(stale ?? new UserFacingError({ key: exists ? 'error.keyVault.aSavedEncryptedVaultAlreadyExistsDeleteItBeforeSaving' : full ? 'error.keyVault.encryptedBrowserStorageIsFull' : 'error.keyVault.saveFailed' }));
      };
      tx.oncomplete = () => { resolve(); };
      tx.onerror = failed;
      tx.onabort = failed;
    }));
  }

  async delete(expected: string, stillCurrent: () => void): Promise<void> {
    await this.withDb((db) => new Promise<void>((resolve, reject) => {
      stillCurrent();
      // Compare and delete inside one readwrite transaction so another tab cannot replace the record in between.
      const tx = readwriteTx(db);
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(RECORD_KEY);
      let changed = false;
      let stale: Error | undefined;
      const authorized = (): boolean => {
        try { stillCurrent(); return true; } catch (error) {
          stale = error instanceof Error ? error : new UserFacingError({ key: 'error.keyVault.sellerKeysChangedDuringThisActionTryAgain' });
          tx.abort();
          return false;
        }
      };
      request.onsuccess = () => {
        if (request.result !== expected) { changed = true; return; }
        if (!authorized()) return;
        // Revocation before commit (e.g. a memory wipe) must leave the encrypted copy intact.
        store.delete(RECORD_KEY).onsuccess = () => { authorized(); };
      };
      tx.oncomplete = () => { if (changed) reject(new VaultChangedError()); else resolve(); };
      const failed = (): void => { reject(stale ?? new UserFacingError({ key: 'error.keyVault.couldNotDeleteEncryptedBrowserStorage' })); };
      tx.onerror = failed;
      tx.onabort = failed;
    }));
  }
}

/** In-memory substitute used by tests; its value is always the encrypted keystore text. */
export class MemoryKeyVaultStore implements KeyVaultStore {
  private ciphertext: string | undefined;
  get(): Promise<string | undefined> { return Promise.resolve(this.ciphertext); }
  /** The guard is optional only so tests can seed a record directly; saveEncryptedVault always passes one. */
  putIfEmpty(ciphertext: string, stillCurrent?: () => void): Promise<void> {
    stillCurrent?.();
    if (this.ciphertext !== undefined) throw new UserFacingError({ key: 'error.keyVault.aSavedEncryptedVaultAlreadyExistsDeleteItBeforeSaving' });
    this.ciphertext = ciphertext;
    return Promise.resolve();
  }
  delete(expected: string, stillCurrent?: () => void): Promise<void> {
    stillCurrent?.();
    if (this.ciphertext !== expected) return Promise.reject(new VaultChangedError());
    this.ciphertext = undefined;
    return Promise.resolve();
  }
}

const browserStore = new IndexedDbKeyVaultStore();
let testStore: KeyVaultStore | undefined;

/** Replaces the browser adapter for isolated UI tests. Production code does not call this. */
export function setKeyVaultStoreForTests(store: KeyVaultStore | undefined): void {
  testStore = store;
}

function activeStore(): KeyVaultStore {
  return testStore ?? browserStore;
}

/** The ciphertext was durably saved, but the loaded seller keys changed after the commit. */
export class VaultSavedForPreviousKeysError extends UserFacingError {
  public constructor() {
    super({ key: 'error.keyVault.theEncryptedVaultWasSavedForTheSellerKeysThat' });
    this.name = 'VaultSavedForPreviousKeysError';
  }
}

/** The public meta-address a vault record names, shown before it is deleted; undefined for a record that is not a keystore. */
export function vaultMetaAddress(record: string): string | undefined {
  try {
    return validateKeystoreEnvelope(record).meta.metaAddress;
  } catch {
    return undefined;
  }
}

function isUnsupportedVaultVersion(record: string): boolean {
  try {
    validateKeystoreEnvelope(record);
    return false;
  } catch (error) {
    return error instanceof UserFacingError && error.translation?.key === 'error.keystore.unsupportedVersion';
  }
}

/** True when `record` names exactly the loaded key set (meta-address and invoice signer). */
function holdsLoadedKeySet(record: string): boolean {
  const loaded = getSessionPublic();
  if (loaded === undefined) return false;
  try {
    const { meta } = validateKeystoreEnvelope(record);
    return meta.metaAddress === loaded.metaAddress && meta.signer === loaded.signerPublicKey;
  } catch {
    return false;
  }
}

/** Proves the user knows `record`'s passphrase without loading its keys; the decrypted bytes are wiped at once. */
async function provePassphrase(record: string, passphrase: string): Promise<void> {
  const secrets = await decryptKeystore(record, passphrase);
  secrets.spendingKey.fill(0);
  secrets.viewingKey.fill(0);
  secrets.signingKey.fill(0);
}

/**
 * Reads the saved vault. A vault for the loaded keys arms their step-up for this session, so deleting it later changes
 * nothing (L1-02). When the record the keys are tied to is no longer the one saved here (deleted in another tab, site
 * data cleared), they count as unsaved again (L1-01); their step-up stays armed.
 */
export async function readEncryptedVault(store: KeyVaultStore = activeStore()): Promise<string | undefined> {
  const tied = sessionVaultRecord();
  const record = await store.get();
  // Compared with the keys loaded when the read completes, so a key change during the read cannot arm the wrong keys.
  if (record !== undefined && holdsLoadedKeySet(record)) armSessionVault(record, () => undefined);
  // Only the record tied before the read: keys loaded or saved meanwhile are tied to another one, which this leaves alone.
  if (tied !== undefined && record !== tied) forgetSessionVaultCopy(tied);
  return record;
}

/** A newly armed or replaced vault can require a different passphrase even if the loaded keys did not change. */
function guardVaultRecord(guard: () => void, expected: string | undefined): () => void {
  const check = (): void => {
    guard();
    if (sessionVaultRecord() !== expected) throw new UserFacingError({ key: 'error.keyVault.sellerKeysChangedDuringThisActionTryAgain' });
  };
  check();
  return check;
}

/**
 * Step-up before the loaded keys leave this tab under a new passphrase (keystore download, a new vault record): when they
 * are tied to a vault (unlocked from, saved to, found in or verified against it in this session, or a saved vault names
 * the same meta-address) its passphrase is required (L1-02). The returned guard also checks for a newly armed vault.
 * A read error blocks re-export of imported keys. Fresh keys and a new signer may have no other
 * copy, so they keep their encrypted backup path even without storage. A bound vault always requires its passphrase.
 */
export async function authorizeKeyExport(vaultPassphrase: string, store: KeyVaultStore = activeStore()): Promise<() => void> {
  const unchanged = captureSessionBackupGuard();
  const loaded = getSessionPublic();
  let record = sessionVaultRecord();
  if (record === undefined) {
    let stored: string | undefined;
    try {
      stored = await store.get();
    } catch (error) {
      if (sessionHasExternalCopy()) throw error;
    }
    unchanged();
    record = sessionVaultRecord();
    if (record === undefined && stored !== undefined) {
      if (isUnsupportedVaultVersion(stored)) throw new UserFacingError({ key: 'error.keystore.unsupportedVersion' });
      if (vaultMetaAddress(stored) === loaded?.metaAddress) record = stored;
    }
  }
  if (record === undefined) return guardVaultRecord(unchanged, undefined);
  if (vaultPassphrase === '') throw new UserFacingError({ key: 'error.keyVault.theseSellerKeysAreTiedToAnEncryptedVaultIn' });
  await provePassphrase(record, vaultPassphrase);
  unchanged();
  if (holdsLoadedKeySet(record)) {
    // undefined when storage cannot be read, which is not evidence that the record was deleted.
    const saved = await store.get().then((value) => ({ value }), () => undefined);
    armSessionVault(record, unchanged, { stored: saved?.value === record });
    // Deleted in another tab or with the site data: the keys count as unsaved again (L1-01); the step-up stays armed.
    if (saved !== undefined && saved.value !== record) forgetSessionVaultCopy(record);
    return guardVaultRecord(unchanged, record);
  }
  // A saved record for the same payment keys under a different invoice signer cannot arm these keys.
  return guardVaultRecord(unchanged, undefined);
}

/** A credential for the loaded keys: the passphrase of their encrypted vault, or a keystore backup file of them with its passphrase. */
export type SecretExportCredential =
  | { readonly kind: 'vault'; readonly passphrase: string }
  | { readonly kind: 'keystore'; readonly text: string; readonly passphrase: string };

/**
 * Re-authentication for spec 18 secret exports (formats section 7): proves that the user holds a credential for exactly
 * the loaded keys and resolves to a guard for them; it never resolves without one. `vault`: the record the keys are tied
 * to (also after it was deleted from storage, L1-02), or else the saved vault naming their meta-address, must accept the
 * passphrase and hold the keys. Without such a vault, or when storage cannot be read, the export is refused: having no
 * vault is never success. `keystore`: the backup file must decrypt and hold the keys. Records nothing (no custody,
 * backup or vault state changes). Rejects when `signal` aborts or the keys change meanwhile.
 */
export async function requireSecretExportAuthorization(credential: SecretExportCredential, signal?: AbortSignal, store: KeyVaultStore = activeStore()): Promise<() => void> {
  const assertOpen = (): void => { if (signal?.aborted === true) throw new UserFacingError({ key: 'error.session.theSecretExportWasCancelled' }); };
  assertOpen();
  const unchanged = captureSessionGuard();
  if (credential.passphrase === '') throw new UserFacingError({ key: credential.kind === 'vault' ? 'error.keyVault.secretExportNeedsVaultPassphrase' : 'error.keyVault.secretExportNeedsKeystorePassphrase' });
  const armed = sessionVaultRecord();
  let record: string | undefined;
  if (credential.kind === 'keystore') {
    record = credential.text;
  } else {
    record = armed;
    if (record === undefined) {
      const loaded = getSessionPublic();
      const stored = await store.get().catch(() => undefined);
      assertOpen();
      unchanged();
      if (stored !== undefined) {
        if (isUnsupportedVaultVersion(stored)) throw new UserFacingError({ key: 'error.keystore.unsupportedVersion' });
        if (vaultMetaAddress(stored) === loaded?.metaAddress) record = stored;
      }
    }
    if (record === undefined) throw new UserFacingError({ key: 'error.keyVault.secretExportNeedsAVaultOrKeystore' });
  }
  const guard = await verifyCredentialForCurrentSession(record, credential.passphrase, credential.kind, signal);
  unchanged();
  return credential.kind === 'vault' ? guardVaultRecord(guard, armed) : guard;
}

/** Saves the loaded keys as the browser vault; keys already tied to a vault need that vault's passphrase first (L1-02). */
export async function saveEncryptedVault(passphrase: string, options: KeystoreOptions = {}, store: KeyVaultStore = activeStore(), vaultPassphrase = ''): Promise<void> {
  const unchanged = captureSessionBackupGuard();
  if (await store.get() !== undefined) throw new UserFacingError({ key: 'error.keyVault.aSavedEncryptedVaultAlreadyExistsDeleteItBeforeSaving' });
  unchanged();
  const authorized = sessionVaultRecord() === undefined
    ? guardVaultRecord(unchanged, undefined)
    : await authorizeKeyExport(vaultPassphrase, store);
  authorized();
  const ciphertext = await exportKeystore(passphrase, options);
  authorized();
  if (await store.get() !== undefined) throw new UserFacingError({ key: 'error.keyVault.aSavedEncryptedVaultAlreadyExistsDeleteItBeforeSaving' });
  authorized();
  const loadedAtStart = getSessionPublic();
  await store.putIfEmpty(ciphertext, authorized);
  // The write is durable now. Never roll it back; if the keys changed after the commit, say exactly what happened.
  // If idle lock suspended these same retained keys after the write, re-arm the vault on them instead of failing.
  let vaultGuard = unchanged;
  try {
    unchanged();
  } catch {
    try {
      vaultGuard = captureSessionBackupGuard();
    } catch {
      throw new VaultSavedForPreviousKeysError();
    }
    if (loadedAtStart === undefined || getSessionPublic() !== loadedAtStart) {
      throw new VaultSavedForPreviousKeysError();
    }
  }
  // These keys now have a copy in this browser, and its passphrase guards them from here on.
  armSessionVault(ciphertext, vaultGuard, { replace: true, stored: true });
}

/**
 * Unlocks the saved vault into memory. Loaded keys without a verified recoverable copy could be lost for good, so they
 * are replaced only when the caller passes `replaceUnsavedKeys` after the user confirmed (L1-01). A download alone is
 * not proof that a usable backup exists (GP-PAGES-02).
 */
export async function unlockEncryptedVault(passphrase: string, store: KeyVaultStore = activeStore(), signal?: AbortSignal, options: { readonly replaceUnsavedKeys?: boolean } = {}): Promise<SessionPublic> {
  if (signal?.aborted === true) throw new UserFacingError({ key: 'error.keyVault.theKeystoreImportWasClosed' });
  if (getSessionBackup()?.verified === false && !sessionHasStoredVault() && options.replaceUnsavedKeys !== true) {
    throw new UserFacingError({ key: 'error.keyVault.theSellerKeysLoadedNowHaveNoBackupAndUnlocking' });
  }
  const unchanged = captureSessionVersionGuard();
  const ciphertext = await store.get();
  unchanged();
  // Another tab may have deleted or replaced the vault the loaded keys were saved to or unlocked from since this tab last
  // read it: then they have no copy left, and replacing them needs the same confirmation as unsaved keys (C-R12).
  const tied = sessionVaultRecord();
  if (tied !== undefined && ciphertext !== tied) forgetSessionVaultCopy(tied);
  if (ciphertext === undefined) throw new UserFacingError({ key: 'error.keyVault.noEncryptedSellerVaultIsSavedInThisBrowser' });
  if (getSessionBackup()?.verified === false && !sessionHasStoredVault() && options.replaceUnsavedKeys !== true) {
    throw new UserFacingError({ key: 'error.keyVault.theSellerKeysLoadedNowHaveNoBackupAndUnlocking' });
  }
  return importKeystore(ciphertext, passphrase, signal, 'vault', async () => (await store.get()) === ciphertext);
}

/**
 * Spending step-up for Sweep. Keys tied to a vault are always checked against that record, also after it was deleted or
 * replaced in storage (L1-02); otherwise any saved vault must hold the loaded keys and accept the passphrase.
 */
export async function authorizeEncryptedVault(passphrase: string, store: KeyVaultStore = activeStore()): Promise<(() => void) | undefined> {
  const unchanged = captureActiveSessionVersionGuard();
  const armed = sessionVaultRecord();
  const ciphertext = armed ?? await store.get();
  unchanged();
  if (ciphertext === undefined) {
    return getSessionPublic() === undefined ? undefined : guardVaultRecord(unchanged, undefined);
  }
  const guard = await verifyVaultForCurrentSession(ciphertext, passphrase);
  if (armed === undefined) {
    // A successful challenge proves possession, not that the record survived decryption in this browser.
    let stored = false;
    try { stored = (await store.get()) === ciphertext; } catch { /* Keep the step-up without claiming a copy. */ }
    armSessionVault(ciphertext, guard, { stored });
  }
  return guardVaultRecord(guard, ciphertext);
}

/**
 * Whether the loaded keys survive a wipe (L1-01): the user holds a copy outside this browser, or the vault record they
 * were unlocked from or saved to is still the one saved here. Without keys, or when storage cannot be read, false; also
 * for hex imported without its signing key, whose generated signing key would not survive (C-R10). A vault copy found
 * missing (deleted in another tab, site data cleared) is recorded, so the keys count as unsaved again.
 */
export async function loadedKeysRecoverable(store: KeyVaultStore = activeStore()): Promise<boolean> {
  const backup = getSessionBackup();
  if (backup === undefined) return false;
  if (sessionHasExternalCopy()) return true;
  if (!sessionHasStoredVault()) return false;
  const record = sessionVaultRecord();
  if (record === undefined) return false;
  let stored: string | undefined;
  try {
    stored = await store.get();
  } catch {
    return false;
  }
  if (stored === record) return true;
  forgetSessionVaultCopy(record);
  return false;
}

/**
 * Deletes the saved vault only if it is still exactly the `expected` ciphertext the user confirmed. A vault that names the
 * loaded meta-address is deleted only with its passphrase, so deleting it cannot switch the spending step-up off or wipe
 * the only copy of the loaded keys unnoticed (L1-02); any other record may go once the user saw its meta-address.
 */
export async function deleteEncryptedVault(expected: string, store: KeyVaultStore = activeStore(), passphrase?: string): Promise<void> {
  const unchanged = captureSessionVersionGuard();
  if (isUnsupportedVaultVersion(expected)) throw new UserFacingError({ key: 'error.keystore.unsupportedVersion' });
  const loaded = getSessionPublic();
  if (loaded !== undefined && vaultMetaAddress(expected) === loaded.metaAddress) {
    if (passphrase === undefined || passphrase === '') throw new UserFacingError({ key: 'error.keyVault.thisVaultHoldsTheSellerKeysLoadedNowEnterIts' });
    await verifyVaultForCurrentSession(expected, passphrase);
  }
  unchanged();
  await store.delete(expected, unchanged);
  forgetSessionVaultCopy(expected);
  try { await invalidatePrivateScanHistory(); }
  catch { throw new UserFacingError({ key: 'scan.checkpoint.deleteIncomplete' }); }
}

// i18n-use: scan.checkpoint.deleteIncomplete error.keystore.unsupportedVersion

// i18n-use: error.keyVault.theSavedEncryptedVaultChangedSinceYouAskedToDelete error.keyVault.encryptedBrowserStorageIsUnavailable error.keyVault.couldNotOpenEncryptedBrowserStorage error.keyVault.encryptedBrowserStorageIsBlockedByAnotherTab error.keyVault.couldNotReadEncryptedBrowserStorage error.keyVault.theSavedEncryptedVaultRecordIsInvalid error.keyVault.sellerKeysChangedDuringThisActionTryAgain error.keyVault.couldNotDeleteEncryptedBrowserStorage error.keyVault.aSavedEncryptedVaultAlreadyExistsDeleteItBeforeSaving error.keyVault.theEncryptedVaultWasSavedForTheSellerKeysThat error.keyVault.theseSellerKeysAreTiedToAnEncryptedVaultIn error.keyVault.theKeystoreImportWasClosed error.keyVault.theSellerKeysLoadedNowHaveNoBackupAndUnlocking error.keyVault.noEncryptedSellerVaultIsSavedInThisBrowser error.keyVault.thisVaultHoldsTheSellerKeysLoadedNowEnterIts

// i18n-use: error.keyVault.saveFailed

// i18n-use: error.keyVault.secretExportNeedsVaultPassphrase error.keyVault.secretExportNeedsKeystorePassphrase error.keyVault.secretExportNeedsAVaultOrKeystore
