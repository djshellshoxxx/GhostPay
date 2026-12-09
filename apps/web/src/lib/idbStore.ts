import { UserFacingError } from './errors';
import { tagSnapshotsEqual } from './tags';
import type { EncryptedTagRecord, ProfileMeta, TagBatch, TagStore, TagStoreSnapshot } from './tags';

const DB_NAME = 'ghostpay-tags';
const RECORDS = 'records';
const META = 'meta';
const MAX_RECORDS = 100_000;

function parseRevision(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= Number.MAX_SAFE_INTEGER) {
    throw new Error('Corrupt IndexedDB revision');
  }
  return value;
}

/** Native IndexedDB adapter. Every writer advances a persistent revision in the profile+records transaction. */
export class IdbTagStore implements TagStore {
  private dbPromise: Promise<IDBDatabase> | undefined;

  private db(): Promise<IDBDatabase> {
    if (this.dbPromise !== undefined) return this.dbPromise;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === 'undefined' || typeof indexedDB.open !== 'function') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      // Upgrade in place, retaining all ciphertext. A v1 writer must close before v2 can open,
      // and cannot reopen afterwards, so stale pre-CAS code cannot revive wiped records.
      const open = indexedDB.open(DB_NAME, 2);
      let settled = false;
      open.onupgradeneeded = (): void => {
        const db = open.result;
        if (!db.objectStoreNames.contains(RECORDS)) {
          const store = db.createObjectStore(RECORDS, { keyPath: 'recordId' });
          store.createIndex('lookup', ['chainId', 'lookupKey'], { unique: false });
        }
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
      };
      open.onblocked = (): void => {
        settled = true;
        reject(new UserFacingError({ key: 'error.idbStore.closeOlderGhostPayTabsBeforeOpeningTheTagVaultExisting' }));
      };
      open.onsuccess = (): void => {
        if (settled) { open.result.close(); return; }
        settled = true;
        open.result.onversionchange = (): void => {
          open.result.close();
          if (this.dbPromise === pending) this.dbPromise = undefined;
        };
        // An unexpected browser-side close invalidates the resolved handle, so the next tag
        // operation reopens storage. A stale connection must not invalidate a newer open.
        open.result.onclose = (): void => {
          if (this.dbPromise === pending) this.dbPromise = undefined;
        };
        resolve(open.result);
      };
      open.onerror = (): void => {
        settled = true;
        reject(new Error('IndexedDB unavailable'));
      };
    });
    this.dbPromise = pending;
    // Failed opens are retryable. Only invalidate this request: a late callback from an older
    // blocked/open-failed attempt must not discard a newer connection or another in-flight retry.
    void pending.catch(() => { if (this.dbPromise === pending) this.dbPromise = undefined; });
    return pending;
  }

  public async getSnapshot(): Promise<TagStoreSnapshot> {
    const db = await this.db();
    return new Promise<TagStoreSnapshot>((resolve, reject) => {
      const tx = db.transaction([RECORDS, META], 'readonly');
      const meta = tx.objectStore(META).get('profile');
      const revision = tx.objectStore(META).get('revision');
      const records = tx.objectStore(RECORDS).getAll(undefined, MAX_RECORDS + 1);
      tx.oncomplete = (): void => {
        try {
          if (!Array.isArray(records.result)) { reject(new Error('Corrupt IndexedDB records')); return; }
          const rev = parseRevision(revision.result);
          const profile = meta.result as ProfileMeta | undefined;
          if (records.result.length > MAX_RECORDS) { reject(new UserFacingError({ key: 'error.idbStore.tooManyStoredTagsToOpenSafelyExistingTagsHave' })); return; }
          resolve({ ...(profile === undefined ? {} : { meta: profile }), records: records.result as EncryptedTagRecord[], revision: rev });
        } catch (error) {
          reject(error instanceof Error ? error : new Error('IndexedDB snapshot failed'));
        }
      };
      tx.onabort = (): void => { reject(new Error('IndexedDB snapshot aborted')); };
      tx.onerror = (): void => { reject(new Error('IndexedDB snapshot failed')); };
    });
  }

  public async getMeta(): Promise<ProfileMeta | undefined> { return (await this.getSnapshot()).meta; }
  public async getAll(): Promise<readonly EncryptedTagRecord[]> { return (await this.getSnapshot()).records; }
  public async getByLookup(chainId: number, lookupKey: string): Promise<EncryptedTagRecord | undefined> {
    return (await this.getSnapshot()).records.find((r) => r.chainId === chainId && r.lookupKey === lookupKey);
  }
  public async setMeta(meta: ProfileMeta): Promise<void> { await this.applyBatch({ puts: [], deleteIds: [], meta }); }
  public async put(r: EncryptedTagRecord): Promise<void> { await this.applyBatch({ puts: [r], deleteIds: [] }); }
  public async delete(recordId: string): Promise<void> { await this.applyBatch({ puts: [], deleteIds: [recordId] }); }
  public async clear(): Promise<void> { await this.applyBatch({ puts: [], deleteIds: [], clear: true }); }

  /** CAS and lifetime guards run in request callbacks, without crypto awaits keeping a transaction alive. */
  public async applyBatch(b: TagBatch, expected?: TagStoreSnapshot, guard?: () => void): Promise<void> {
    guard?.();
    const db = await this.db();
    guard?.();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([RECORDS, META], 'readwrite');
      let failure: Error | undefined;
      const checked = (action: () => void): void => {
        try { guard?.(); action(); } catch (error) { failure = error instanceof Error ? error : new Error('IndexedDB batch guard failed'); tx.abort(); }
      };
      tx.oncomplete = (): void => { resolve(); };
      tx.onerror = (): void => { reject(failure ?? new Error('IndexedDB batch failed')); };
      tx.onabort = (): void => { reject(failure ?? new Error('IndexedDB batch aborted')); };
      const meta = tx.objectStore(META);
      const request = meta.get('revision');
      const profile = meta.get('profile');
      const currentRecords = tx.objectStore(RECORDS).getAll(undefined, MAX_RECORDS + 1);
      currentRecords.onsuccess = (): void => {
        checked(() => {
          if (!Array.isArray(currentRecords.result)) throw new Error('Corrupt IndexedDB records');
          const revision = parseRevision(request.result);
          if (b.clear !== true && currentRecords.result.length > MAX_RECORDS) throw new UserFacingError({ key: 'error.idbStore.tooManyStoredTagsToModifySafelyExistingTagsHave' });
          const currentMeta = profile.result as ProfileMeta | undefined;
          const current = { ...(currentMeta === undefined ? {} : { meta: currentMeta }), records: currentRecords.result as EncryptedTagRecord[], revision };
          if (expected !== undefined && !tagSnapshotsEqual(expected, current)) throw new UserFacingError({ key: 'error.idbStore.tagsChangedSinceThePreviewOrOperationBeganPreviewThe' });
          const nextIds = new Set(b.clear === true ? [] : current.records.map((r) => r.recordId));
          for (const id of b.deleteIds) nextIds.delete(id);
          for (const r of b.puts) nextIds.add(r.recordId);
          if (nextIds.size > MAX_RECORDS) throw new UserFacingError({ key: 'error.idbStore.tooManyTagsToStoreSafelyExistingTagsHaveBeen' });
          const records = tx.objectStore(RECORDS);
          if (b.clear === true) { records.clear(); meta.delete('profile'); }
          for (const id of b.deleteIds) records.delete(id);
          for (const r of b.puts) records.put(r);
          if (b.meta !== undefined) meta.put(b.meta, 'profile');
          // Wipe retains this tombstone so old snapshots can never match a new empty profile.
          const last = meta.put(revision + 1, 'revision');
          last.onsuccess = (): void => { checked(() => {}); };
        });
      };
    });
  }
}

// i18n-use: error.idbStore.closeOlderGhostPayTabsBeforeOpeningTheTagVaultExisting error.idbStore.tooManyStoredTagsToOpenSafelyExistingTagsHave error.idbStore.tooManyStoredTagsToModifySafelyExistingTagsHave error.idbStore.tagsChangedSinceThePreviewOrOperationBeganPreviewThe error.idbStore.tooManyTagsToStoreSafelyExistingTagsHaveBeen
