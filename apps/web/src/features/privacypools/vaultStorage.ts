/** The pool vault's own IndexedDB database. It only ever receives ciphertext (the Vault encrypts before storing). */
import type { VaultStorage } from '@ghostpay/external-pools';

const DB_NAME = 'ghostpay-privacy-pools-v1';
const STORE = 'kv';

export function poolVaultStorage(factory: IDBFactory | null = globalThis.indexedDB): VaultStorage {
  let db: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> => {
    db ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (factory === null || factory === undefined) { reject(new Error('IndexedDB unavailable')); return; }
      const request = factory.open(DB_NAME, 1);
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

export const poolVaultExists = async (storage: VaultStorage): Promise<boolean> => (await storage.get('hdr')) !== undefined;
