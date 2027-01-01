/** The pool vault's own IndexedDB database. It only ever receives ciphertext (the Vault encrypts before storing). */
import { MemoryVaultStorage, Vault, type VaultKdf, type VaultStorage } from '@ghostpay/external-pools';
import { restoreBackup } from '@ghostpay/external-pools-privacypools';

const DB_NAME = 'ghostpay-privacy-pools-v1';
/** Distinct from useTabLock's DB_NAME lock so replaceFromBackup never deadlocks inside PrivacyPoolsView. */
const REPLACE_LOCK = `${DB_NAME}:replace`;
const STORE = 'kv';
/** The record a vault is recognised by. */
const HEADER = 'hdr';
const OPEN_TIMEOUT_MS = 10_000;

function isClosedConnection(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'InvalidStateError';
}

function openTx(conn: IDBDatabase, mode: IDBTransactionMode): IDBTransaction {
  if (mode === 'readonly') return conn.transaction(STORE, 'readonly');
  try {
    return conn.transaction(STORE, 'readwrite', { durability: 'strict' });
  } catch (error) {
    if (error instanceof TypeError) return conn.transaction(STORE, 'readwrite');
    throw error;
  }
}

export function poolVaultStorage(factory: IDBFactory | null = globalThis.indexedDB, name: string = DB_NAME): VaultStorage {
  let db: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    if (factory === null || factory === undefined) return Promise.reject(new Error('IndexedDB unavailable'));
    if (db !== undefined) return db;
    let syncFailed = false;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => { fail(new Error('IndexedDB open timed out')); }, OPEN_TIMEOUT_MS);
      let request: IDBOpenDBRequest;
      try {
        request = factory.open(name, 1);
      } catch (error) {
        syncFailed = true;
        fail(error instanceof Error ? error : new Error('IndexedDB open failed'));
        return;
      }
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
      };
      request.onsuccess = () => {
        const conn = request.result;
        if (settled) {
          try { conn.close(); } catch { /* Already closed. */ }
          return;
        }
        settled = true;
        clearTimeout(timer);
        conn.onversionchange = () => {
          try { conn.close(); } catch { /* Already closed. */ }
          if (db === pending) db = undefined;
        };
        conn.onclose = () => {
          if (db === pending) db = undefined;
        };
        resolve(conn);
      };
      request.onerror = () => { fail(request.error ?? new Error('IndexedDB open failed')); };
      request.onblocked = () => { fail(new Error('IndexedDB open blocked by another tab')); };
    });
    if (!syncFailed) {
      db = pending;
      void pending.catch(() => { if (db === pending) db = undefined; });
    }
    return pending;
  };
  /** One request in its own transaction; resolves once it commits. */
  const runOnce = <T>(conn: IDBDatabase, mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const tx = openTx(conn, mode);
    return new Promise<T>((resolve, reject) => {
      const request = op(tx.objectStore(STORE));
      const onError = (): void => { reject(tx.error ?? request.error ?? new Error('IndexedDB request failed')); };
      tx.oncomplete = () => { resolve(request.result); };
      tx.onerror = onError;
      tx.onabort = onError;
    });
  };
  const run = async <T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const opening = open();
    const conn = await opening;
    try {
      return await runOnce(conn, mode, op);
    } catch (error) {
      if (!isClosedConnection(error)) throw error;
      if (db === opening) db = undefined;
      try { conn.close(); } catch { /* Already closed. */ }
      return runOnce(await open(), mode, op);
    }
  };
  return {
    get: async (key) => {
      const value: unknown = await run('readonly', (s) => s.get(key));
      return typeof value === 'string' ? value : undefined;
    },
    set: async (key, value) => { await run('readwrite', (s) => s.put(value, key)); },
    delete: async (key) => { await run('readwrite', (s) => s.delete(key)); },
    keys: async () => (await run('readonly', (s) => s.getAllKeys())).map(String),
  };
}

export const poolVaultExists = async (storage: VaultStorage): Promise<boolean> => (await storage.get(HEADER)) !== undefined;

/** True when storage holds any record, including orphaned ciphertext left without a header. */
export const poolVaultHasRecords = async (storage: VaultStorage): Promise<boolean> => (await storage.keys()).length > 0;

/** Thrown when create or unconfirmed restore encounters non-empty pool vault storage. */
export class VaultNotEmptyError extends Error {
  public constructor() {
    super('target storage is not empty');
    this.name = 'VaultNotEmptyError';
  }
}

function randomAsideId(): string {
  let cryptoApi: Crypto | undefined;
  try { cryptoApi = globalThis.crypto; } catch { cryptoApi = undefined; }
  try {
    if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID().replaceAll('-', '');
  } catch { /* randomUUID requires a secure context; fall back to getRandomValues. */ }
  try {
    if (typeof cryptoApi?.getRandomValues === 'function') {
      const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
      return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* Fall through to fail closed. */ }
  throw new Error('cryptographic randomness unavailable');
}

/** A database of its own for a vault that is being replaced, named without timestamps to avoid collisions and metadata leakage. */
export const asideStorage = (): VaultStorage => poolVaultStorage(globalThis.indexedDB, `${DB_NAME}-aside-${randomAsideId()}`);

function webLocks(): LockManager | undefined {
  let found: unknown;
  try { found = typeof navigator === 'undefined' ? undefined : navigator.locks; } catch { found = undefined; }
  const locks = found as LockManager | null | undefined;
  if (locks === undefined || locks === null || typeof locks.request !== 'function') return undefined;
  return locks;
}

async function withReplaceLock<T>(action: () => Promise<T>): Promise<T> {
  const locks = webLocks();
  if (locks === undefined) return action();
  return await locks.request(REPLACE_LOCK, { mode: 'exclusive' }, action);
}

/** Copies every record, the header last, reads each one back, and returns the exact snapshot that was copied. */
async function copy(from: VaultStorage, to: VaultStorage, keys: readonly string[]): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  for (const key of [...keys].sort((a, b) => Number(a === HEADER) - Number(b === HEADER))) {
    const value = await from.get(key);
    if (value === undefined) throw new Error('target storage changed during restore');
    await to.set(key, value);
    if ((await to.get(key)) !== value) throw new Error('the copy does not match');
    snapshot.set(key, value);
  }
  return snapshot;
}

/**
 * Best-effort rollback restoring only absent keys (header last) that this call attempted to delete, so concurrent
 * writers' updates or deletions are not clobbered. If any non-header record fails to restore, was concurrently
 * removed, or holds a value other than `expected`, `HEADER` is left absent so `Vault.open` cannot succeed on a partial
 * or mixed vault (`aside` retains the full copy).
 */
async function restoreSnapshot(storage: VaultStorage, deleted: ReadonlyMap<string, string>, allKeys: ReadonlyMap<string, string>): Promise<void> {
  const entries = [...allKeys.entries()].sort(([a], [b]) => Number(a === HEADER) - Number(b === HEADER));
  let incomplete = false;
  for (const [key, expected] of entries) {
    if (key === HEADER && incomplete) continue;
    if (!deleted.has(key)) {
      if (key !== HEADER) {
        try {
          if ((await storage.get(key)) !== expected) incomplete = true;
        } catch {
          incomplete = true;
        }
      }
      continue;
    }
    try {
      const current = await storage.get(key);
      if (current !== undefined) {
        if (key !== HEADER && current !== expected) incomplete = true;
        continue;
      }
      await storage.set(key, expected);
    } catch {
      if (key !== HEADER) incomplete = true;
      /* Best-effort rollback: keep trying remaining non-header keys without masking the original error. */
    }
  }
}

/**
 * Restores a backup where a vault, or what is left of one, already is. The file and password are proven first, then the
 * old records are copied to `aside`, verified unchanged, and only then removed here (header first). On failure,
 * `restoreBackup` cleans only keys still holding values it wrote, and `restoreSnapshot` restores only missing keys that
 * this call deleted (header last, and only when every non-header slot matches `expected`) without deleting foreign
 * keys or resurrecting concurrent deletions. `aside` is never cleared, so the old vault is retained in any outcome.
 *
 * Non-atomic limits: {@link VaultStorage} has no multi-key transaction or compare-and-swap, so separate `get` ->
 * `delete`/`set` checks narrow rather than eliminate races when `navigator.locks` is unavailable (e.g., Tor Browser)
 * or against callers that do not go through `replaceFromBackup` (such as `Vault.create`/`Vault.open`). If a concurrent
 * writer replaces a snapshotted key or `restoreBackup` cannot delete a key it wrote, `restoreSnapshot` leaves that
 * non-empty slot untouched and `aside` retains the full original vault.
 */
/** Creates a new pool vault only when storage holds no records (under the replace Web Lock). */
export async function createPoolVault(storage: VaultStorage, passphrase: string, kdf?: VaultKdf | undefined): Promise<Vault> {
  return await withReplaceLock(async () => {
    if ((await storage.keys()).length > 0) throw new VaultNotEmptyError();
    return await Vault.create(storage, passphrase, kdf);
  });
}

export async function replaceFromBackup(
  storage: VaultStorage,
  aside: VaultStorage,
  text: string,
  passphrase: string,
  options?: { readonly requireEmpty?: boolean } | undefined,
): Promise<Vault> {
  return await withReplaceLock(async () => {
    if ((await storage.keys()).length === 0) return restoreBackup(storage, text, passphrase);
    if (options?.requireEmpty === true) throw new VaultNotEmptyError();
    (await restoreBackup(new MemoryVaultStorage(), text, passphrase)).lock();
    const keys = await storage.keys();
    if (keys.length === 0) return restoreBackup(storage, text, passphrase);
    if (options?.requireEmpty === true) throw new VaultNotEmptyError();
    const snapshot = await copy(storage, aside, keys);
    const currentKeys = await storage.keys();
    if (currentKeys.length !== snapshot.size || currentKeys.some((k) => !snapshot.has(k))) {
      throw new Error('target storage changed during restore');
    }
    for (const [key, expected] of snapshot) {
      if ((await storage.get(key)) !== expected) throw new Error('target storage changed during restore');
    }
    const deleted = new Map<string, string>();
    try {
      // The header goes first: an interrupted removal then reads as no vault, and restoring again moves the rest.
      for (const [key, expected] of [...snapshot.entries()].sort(([a], [b]) => Number(b === HEADER) - Number(a === HEADER))) {
        if ((await storage.get(key)) !== expected) throw new Error('target storage changed during restore');
        // Record before deleting so a backend that deletes then rejects still rolls back.
        deleted.set(key, expected);
        await storage.delete(key);
      }
      if ((await storage.keys()).length !== 0) throw new Error('target storage changed during restore');
      return await restoreBackup(storage, text, passphrase);
    } catch (e) {
      await restoreSnapshot(storage, deleted, snapshot);
      throw e;
    }
  });
}
