import { type VaultError, RailgunVaultError, vaultFail } from './errors';
import { type RecordStore, recordIv } from './record';

/** App database of the RAILGUN view. */
export const APP_DB = 'ghostpay-railgun';
/** Database of the isolated runtime worker. The app only ever deletes it. */
export const ENGINE_DB = 'ghostpay-railgun-engine';
const DB_VERSION = 1;
export const STORES = ['vault', 'journal', 'sessions', 'docs', 'meta'] as const;
/** An open or a delete waits this long for other pages and the worker: until they close, a delete blocks every later open. */
const WAIT_MS = 5_000;

type Store = (typeof STORES)[number];
type RowKey = string | Uint8Array<ArrayBuffer>;
export interface StoredRow { readonly store: Store; readonly key: unknown; readonly value: unknown }
export interface RowWrite {
  readonly store: RecordStore | 'vault' | 'meta';
  readonly key: RowKey;
  /** iv of the record the caller last saw there, or null for "nothing is there". */
  readonly iv: Uint8Array | null;
  readonly value: unknown;
}

function factory(): IDBFactory {
  let found: unknown;
  try { found = globalThis.indexedDB; } catch { found = undefined; }
  return typeof found === 'object' && found !== null ? found as IDBFactory : vaultFail('unavailable');
}

const errorName = (e: unknown): string => (typeof e === 'object' && e !== null && typeof (e as { name?: unknown }).name === 'string' ? (e as { name: string }).name : '');
const failure = (e: unknown): RailgunVaultError => new RailgunVaultError(errorName(e) === 'QuotaExceededError' ? 'quota' : 'write-failed');

/**
 * Opens the app database, version 1. Without `create` a missing database stays missing and gives null. An open that is not
 * answered in time is refused; when it succeeds later it is closed again and leaves no new database.
 * @param onLost Called once when the browser or another page takes the connection away (a delete in any tab does).
 * @throws RailgunVaultError `newer-version` (higher database version; nothing is changed), `corrupt`, `unavailable`.
 */
export function openAppDb(create: boolean, onLost: () => void): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const refuse = (code: VaultError): void => { settled = true; clearTimeout(timer); reject(new RailgunVaultError(code)); };
    const timer = setTimeout(() => { refuse('unavailable'); }, WAIT_MS);
    let req: IDBOpenDBRequest;
    try { req = factory().open(APP_DB, DB_VERSION); } catch { refuse('unavailable'); return; }
    let absent = false;
    req.onupgradeneeded = () => {
      if (create && !settled) for (const s of STORES) req.result.createObjectStore(s);
      else { absent = true; req.transaction?.abort(); }
    };
    req.onblocked = () => { refuse('unavailable'); };
    req.onerror = () => {
      if (absent) { clearTimeout(timer); resolve(null); }
      else refuse(errorName(req.error) === 'VersionError' ? 'newer-version' : 'unavailable');
    };
    req.onsuccess = () => {
      const db = req.result;
      if (settled) { db.close(); return; }
      if (!STORES.every((s) => db.objectStoreNames.contains(s))) { db.close(); refuse('corrupt'); return; }
      db.onversionchange = () => { db.close(); onLost(); };
      db.onclose = () => { onLost(); };
      clearTimeout(timer);
      resolve(db);
    };
  });
}

/** Every row of every store, from one transaction. @throws RailgunVaultError `unavailable`. */
export function readRows(db: IDBDatabase): Promise<readonly StoredRow[]> {
  return new Promise((resolve, reject) => {
    const refuse = (): void => { reject(new RailgunVaultError('unavailable')); };
    try {
      const tx = db.transaction([...STORES], 'readonly');
      const reads = STORES.map((store) => ({ store, keys: tx.objectStore(store).getAllKeys(), values: tx.objectStore(store).getAll() as IDBRequest<unknown[]> }));
      tx.oncomplete = () => {
        resolve(reads.flatMap(({ store, keys, values }) => keys.result.map((k, i): StoredRow => ({ store, key: k instanceof ArrayBuffer ? new Uint8Array(k) : k, value: values.result[i] }))));
      };
      tx.onabort = refuse;
    } catch { refuse(); }
  });
}

const sameIv = (stored: unknown, iv: Uint8Array | null): boolean => {
  if (iv === null) return stored === undefined;
  const now = recordIv(stored);
  return now !== null && now.every((b, i) => b === iv[i]);
};

/**
 * Writes all rows or none, in one `readwrite` transaction with `durability: 'strict'`. Each row is read again first: when
 * one is not what the caller last saw, nothing is written.
 * @throws RailgunVaultError `conflict`, `quota` or `write-failed`.
 */
export function commitRows(db: IDBDatabase, rows: readonly RowWrite[]): Promise<void> {
  return new Promise((resolve, reject) => {
    let conflict = false;
    try {
      const tx = db.transaction([...new Set(rows.map((r) => r.store))], 'readwrite', { durability: 'strict' });
      tx.oncomplete = () => { resolve(); };
      tx.onabort = () => { reject(conflict ? new RailgunVaultError('conflict') : failure(tx.error)); };
      let unread = rows.length;
      for (const r of rows) {
        const seen = tx.objectStore(r.store).get(r.key) as IDBRequest<unknown>;
        seen.onsuccess = () => {
          if (conflict) return;
          if (!sameIv(seen.result, r.iv)) { conflict = true; tx.abort(); return; }
          if (--unread === 0) for (const w of rows) tx.objectStore(w.store).put(w.value, w.key);
        };
      }
    } catch (e) { reject(failure(e)); }
  });
}

/**
 * Deletes a database of this feature. A missing one is fine.
 * @throws RailgunVaultError `unavailable` when it is not confirmed in time. The browser then still deletes it once the
 *   last connection closes.
 */
export function deleteDb(name: typeof APP_DB | typeof ENGINE_DB): Promise<void> {
  return new Promise((resolve, reject) => {
    const refuse = (): void => { reject(new RailgunVaultError('unavailable')); };
    let req: IDBOpenDBRequest;
    try { req = factory().deleteDatabase(name); } catch { refuse(); return; }
    const timer = setTimeout(refuse, WAIT_MS);
    req.onsuccess = () => { clearTimeout(timer); resolve(); };
    req.onerror = () => { clearTimeout(timer); refuse(); };
  });
}
