/** The pool vault's own IndexedDB database. It only ever receives ciphertext (the Vault encrypts before storing). */
import { MemoryVaultStorage, type Vault, type VaultStorage } from '@ghostpay/external-pools';
import { restoreBackup } from '@ghostpay/external-pools-privacypools';

const DB_NAME = 'ghostpay-privacy-pools-v1';
const STORE = 'kv';
/** The record a vault is recognised by. */
const HEADER = 'hdr';

export function poolVaultStorage(factory: IDBFactory | null = globalThis.indexedDB, name: string = DB_NAME): VaultStorage {
  let db: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (factory === null || factory === undefined) { reject(new Error('IndexedDB unavailable')); return; }
      const request = factory.open(name, 1);
      request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
      request.onsuccess = () => { resolve(request.result); };
      request.onerror = () => { reject(request.error ?? new Error('IndexedDB open failed')); };
    });
    return db;
  };
  /** One request in its own transaction; resolves once it commits. */
  const run = async <T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const tx = (await open()).transaction(STORE, mode);
    return new Promise<T>((resolve, reject) => {
      const request = op(tx.objectStore(STORE));
      tx.oncomplete = () => { resolve(request.result); };
      tx.onerror = () => { reject(tx.error ?? new Error('IndexedDB request failed')); };
      tx.onabort = tx.onerror;
    });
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

/** A database of its own for a vault that is being replaced. */
export const asideStorage = (): VaultStorage => poolVaultStorage(globalThis.indexedDB, `${DB_NAME}-aside-${String(Date.now())}`);

/** Copies every record, the header last, and reads each one back. */
async function copy(from: VaultStorage, to: VaultStorage, keys: readonly string[]): Promise<void> {
  for (const key of [...keys].sort((a, b) => Number(a === HEADER) - Number(b === HEADER))) {
    const value = (await from.get(key))!;
    await to.set(key, value);
    if (await to.get(key) !== value) throw new Error('the copy does not match');
  }
}

/**
 * Restores a backup where a vault, or what is left of one, already is. The file and password are proven first, then the
 * old records are copied to `aside` and only then removed here. If the restore fails they are copied back. `aside` is
 * never cleared, so the old vault is not lost in any outcome.
 */
export async function replaceFromBackup(storage: VaultStorage, aside: VaultStorage, text: string, passphrase: string): Promise<Vault> {
  if ((await storage.keys()).length === 0) return restoreBackup(storage, text, passphrase);
  (await restoreBackup(new MemoryVaultStorage(), text, passphrase)).lock();
  const keys = await storage.keys();
  if (keys.length === 0) return restoreBackup(storage, text, passphrase);
  await copy(storage, aside, keys);
  // The header goes first: an interrupted removal then reads as no vault, and restoring again moves the rest.
  for (const key of [...keys].sort((a, b) => Number(b === HEADER) - Number(a === HEADER))) await storage.delete(key);
  try {
    return await restoreBackup(storage, text, passphrase);
  } catch (e) {
    for (const key of await storage.keys()) await storage.delete(key);
    await copy(aside, storage, keys);
    throw e;
  }
}
