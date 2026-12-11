/**
 * IndexedDB `CiphertextCasBackend` (DESIGN.md section 7, "Encrypted vault record store (pre-mount)"). Library code
 * only: nothing in the package mounts it. Holds opaque `sdr1.` storage keys and ciphertext blobs; it never sees a
 * logical key, a value, or a CryptoKey.
 *
 * `compareAndSwap` is ONE `readwrite` transaction with strict durability: read the stored bytes, compare them exactly,
 * then put or delete, all inside request callbacks (no awaits, so the transaction cannot auto-commit early). It resolves
 * `true` only on `oncomplete`, i.e. after the commit; a mismatch resolves `false` after the (empty) transaction
 * completes; an abort or error rejects, and the outcome is then unknown to the caller (the consumers fail closed).
 * Connection handling follows `apps/web/src/lib/idbStore.ts`: a blocked or failed open rejects and is retried by the
 * next call; `versionchange` and unexpected `close` drop only the connection they belong to.
 */
import { VAULT_MAX_BLOB_BYTES, VAULT_STORAGE_KEY_PREFIX, type CiphertextCasBackend } from './vaultRecordStore.js';

export interface IndexedDbCasBackendOptions {
  /** Database name; same name = same records. */
  readonly dbName?: string;
  /** Defaults to `globalThis.indexedDB`. */
  readonly idbFactory?: IDBFactory;
}

const STORE = 'records';
const DB_VERSION = 1;
const MAX_STORAGE_KEY_LENGTH = 64;

function checkStorageKey(k: unknown): string {
  if (typeof k !== 'string' || !k.startsWith(VAULT_STORAGE_KEY_PREFIX) || k.length > MAX_STORAGE_KEY_LENGTH) {
    throw new Error('IndexedDB record store: bad storage key');
  }
  return k;
}

function checkBytes(v: unknown, nullable: boolean): Uint8Array | null {
  if (v === null && nullable) return null;
  if (!(v instanceof Uint8Array) || v.length > VAULT_MAX_BLOB_BYTES) throw new Error('IndexedDB record store: bad bytes');
  return v;
}

/** A stored value as bytes (fresh copy). Anything but a bounded ArrayBuffer or Uint8Array is refused. */
function readStored(v: unknown): Uint8Array | null {
  if (v === undefined) return null;
  if (v instanceof ArrayBuffer) {
    if (v.byteLength > VAULT_MAX_BLOB_BYTES) throw new Error('IndexedDB record store: oversize record');
    return new Uint8Array(v.slice(0));
  }
  if (v instanceof Uint8Array) {
    if (v.length > VAULT_MAX_BLOB_BYTES) throw new Error('IndexedDB record store: oversize record');
    return v.slice();
  }
  throw new Error('IndexedDB record store: foreign record type');
}

const toError = (e: unknown, fallback: string): Error => (e instanceof Error ? e : new Error(fallback));

const sameBytes = (a: Uint8Array | null, b: Uint8Array | null): boolean => {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d |= a[i]! ^ b[i]!;
  return d === 0;
};

export class IndexedDbCasBackend implements CiphertextCasBackend {
  private dbPromise: Promise<IDBDatabase> | undefined;
  private readonly dbName: string;
  private readonly factory: IDBFactory | undefined;

  public constructor(opts: IndexedDbCasBackendOptions = {}) {
    this.dbName = opts.dbName ?? 'ghostpay-sd-records-v1';
    this.factory = opts.idbFactory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  }

  private db(): Promise<IDBDatabase> {
    if (this.dbPromise !== undefined) return this.dbPromise;
    const factory = this.factory;
    if (factory === undefined) return Promise.reject(new Error('IndexedDB unavailable'));
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const open = factory.open(this.dbName, DB_VERSION);
      let blocked = false;
      open.onupgradeneeded = (): void => {
        if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
      };
      open.onblocked = (): void => {
        blocked = true;
        reject(new Error('IndexedDB blocked by another tab'));
      };
      open.onsuccess = (): void => {
        if (blocked) {
          open.result.close(); // late success of a request already reported as failed
          return;
        }
        open.result.onversionchange = (): void => {
          open.result.close();
          if (this.dbPromise === pending) this.dbPromise = undefined;
        };
        open.result.onclose = (): void => {
          if (this.dbPromise === pending) this.dbPromise = undefined;
        };
        resolve(open.result);
      };
      open.onerror = (): void => {
        // Diagnostics only: a newer schema (another tab or build upgraded the database) is still refused, never
        // reopened or downgraded; the distinct message just tells the user to reload instead of "unavailable".
        reject(
          new Error(
            open.error?.name === 'VersionError'
              ? 'IndexedDB record store: upgraded by a newer version; reload'
              : 'IndexedDB unavailable',
          ),
        );
      };
    });
    this.dbPromise = pending;
    // Failed opens are retryable; invalidate only this request, never a newer connection.
    void pending.catch(() => {
      if (this.dbPromise === pending) this.dbPromise = undefined;
    });
    return pending;
  }

  public async get(storageKey: string): Promise<Uint8Array | null> {
    const key = checkStorageKey(storageKey);
    const db = await this.db();
    return new Promise<Uint8Array | null>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      let value: Uint8Array | null = null;
      req.onsuccess = (): void => {
        try {
          value = readStored(req.result);
        } catch (e) {
          reject(toError(e, 'IndexedDB read refused'));
          tx.abort();
        }
      };
      tx.oncomplete = (): void => resolve(value);
      tx.onabort = (): void => reject(new Error('IndexedDB read aborted'));
      tx.onerror = (): void => reject(new Error('IndexedDB read failed'));
    });
  }

  public async compareAndSwap(storageKey: string, expected: Uint8Array | null, next: Uint8Array | null): Promise<boolean> {
    const key = checkStorageKey(storageKey);
    const exp = checkBytes(expected, true);
    const nxt = checkBytes(next, true);
    // Own exact-size copy: never alias the caller's memory. new Uint8Array(view) copies only the viewed bytes (a Node
    // Buffer's slice() is a view of its shared pool, so slice().buffer would be the whole pool).
    const nextBuffer = nxt === null ? null : new Uint8Array(nxt).buffer;
    const db = await this.db();
    return new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
      const objects = tx.objectStore(STORE);
      let won: boolean | undefined;
      let failure: unknown;
      const req = objects.get(key);
      req.onsuccess = (): void => {
        try {
          won = sameBytes(readStored(req.result), exp);
          if (won) {
            if (nextBuffer === null) objects.delete(key);
            else objects.put(nextBuffer, key);
          }
        } catch (e) {
          failure = e;
          tx.abort();
        }
      };
      tx.oncomplete = (): void => resolve(won === true);
      tx.onabort = (): void => reject(toError(failure, 'IndexedDB compare-and-swap aborted'));
      tx.onerror = (): void => reject(toError(failure, 'IndexedDB compare-and-swap failed'));
    });
  }

  public async keys(limit: number): Promise<string[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('IndexedDB record store: bad limit');
    const db = await this.db();
    return new Promise<string[]>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAllKeys(undefined, limit + 1);
      let result: string[] = [];
      req.onsuccess = (): void => {
        const found = req.result;
        if (found.length > limit || !found.every((k): k is string => typeof k === 'string')) {
          reject(new Error('IndexedDB record store: too many or foreign keys'));
          tx.abort();
          return;
        }
        result = found;
      };
      tx.oncomplete = (): void => resolve(result);
      tx.onabort = (): void => reject(new Error('IndexedDB keys aborted'));
      tx.onerror = (): void => reject(new Error('IndexedDB keys failed'));
    });
  }
}
