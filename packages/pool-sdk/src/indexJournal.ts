import { fail } from './errors.js';

const DATABASE = 'ghostpay-pool-index-v1';
const STORE = 'reservations';
const TIMEOUT_MS = 10_000;
export const unavailable = (): never => fail('STORE_CORRUPT', 'pool index journal is unavailable or invalid');

/** Cross-tab lock plus authoritative IndexedDB commit, following the wallet attempt journal. */
export async function withIndexJournal<T>(
  slot: string,
  signal: AbortSignal,
  use: (db: IDBDatabase) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== 'function' || !globalThis.indexedDB) return unavailable();
  const wait = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  return locks.request(slot, { mode: 'exclusive', signal: wait }, async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      signal.throwIfAborted();
      const request = indexedDB.open(DATABASE, 1);
      let failed = false;
      const refuse = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', refuse);
        failed = true;
        reject(new Error('pool index database unavailable'));
      };
      const timer = setTimeout(refuse, TIMEOUT_MS);
      signal.addEventListener('abort', refuse, { once: true });
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE);
      };
      request.onblocked = refuse;
      request.onerror = refuse;
      request.onsuccess = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', refuse);
        if (failed) request.result.close();
        else resolve(request.result);
      };
    });
    try {
      signal.throwIfAborted();
      return await use(db);
    } finally {
      db.close();
    }
  });
}

/** Compare the original ciphertext again inside the strict write transaction. WebCrypto runs outside IDB transactions. */
export function indexSnapshot(
  db: IDBDatabase,
  key: string,
  signal: AbortSignal,
  update?: { before: string | undefined; after: string },
): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const tx = update
      ? db.transaction(STORE, 'readwrite', { durability: 'strict' })
      : db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const request = store.get(key);
    let snapshot: string | undefined;
    const cancel = (): void => {
      try {
        tx.abort();
      } catch {
        /* The native commit may have completed before its event. */
      }
      cleanup();
      reject(new Error('pool index snapshot could not be committed'));
    };
    const timer = setTimeout(cancel, TIMEOUT_MS);
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
    };
    signal.addEventListener('abort', cancel, { once: true });
    tx.onabort = () => {
      cleanup();
      reject(new Error('pool index snapshot could not be committed'));
    };
    tx.oncomplete = () => {
      cleanup();
      resolve(snapshot);
    };
    request.onsuccess = () => {
      const value: unknown = request.result;
      if (
        (value !== undefined && (typeof value !== 'string' || value.length === 0 || value.length > 4096)) ||
        (update && (tx.durability !== 'strict' || value !== update.before))
      ) {
        tx.abort();
        return;
      }
      snapshot = value;
      if (update) store.put(update.after, key);
    };
  });
}
