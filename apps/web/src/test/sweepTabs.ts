import { createSweepAttemptStore, type SweepAttemptStore } from '../lib/sweepAttemptStore';
import type { AttemptLockManager } from '../lib/duplicateAttemptJournal';
import type { SweepLock } from '../lib/sweep';
import { createTestLocks, type TestLockManager } from './locks';
import { memoryIndexedDb } from './memoryIndexedDb';

/**
 * Test-only simulation of one browser origin with several tabs (FABLE-P1 / MR-14). The tabs share one Web Lock manager,
 * one IndexedDB and one `localStorage`, but each tab has its own sweep store instance (its own in-memory map, listeners,
 * hydration flag and broken latch) and its own `sessionStorage`. A `lagging` tab models a browser process whose cached
 * `localStorage` view ignores other tabs' writes (it returns its own last write, else its first-read value) and drops
 * their `storage` events: the cross-process lag JRNL-M2 describes. Never imported by application code.
 */

export const SWEEP_TEST_DATABASE = 'ghostpay-sweep-attempt-journal';
const SNAPSHOT_STORE = 'journal';
const SNAPSHOT_KEY = 'snapshot';

interface MemoryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SweepTab {
  readonly store: SweepAttemptStore;
  /** This tab's view of `localStorage` (lagging or not). */
  readonly storage: MemoryStorage;
  readonly legacy: MemoryStorage & { readonly map: Map<string, string> };
  /** Storage-event handlers this tab's store registered (production: `window` `storage` event). */
  readonly storageListeners: ((key: string | null) => void)[];
  /** Delivers one `storage` event to this tab (for a tab that drops them). */
  deliver(key: string | null): void;
}

export interface SweepOrigin {
  readonly locks: TestLockManager;
  readonly indexedDB: IDBFactory;
  /** The origin's real `localStorage` contents. */
  readonly shared: Map<string, string>;
  openTab(opts?: { readonly lagging?: boolean; readonly dropEvents?: boolean; readonly locks?: () => AttemptLockManager }): SweepTab;
  /** Reads the authoritative IndexedDB snapshot text (undefined when none was ever committed). */
  readSnapshot(): Promise<string | undefined>;
  /** Overwrites the IndexedDB snapshot (malformed-snapshot tests). */
  writeSnapshot(text: string): Promise<void>;
}

function memoryStorage(map = new Map<string, string>()): MemoryStorage & { readonly map: Map<string, string> } {
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => { resolve(r.result); };
    r.onerror = () => { reject(new Error('idb request failed')); };
  });
}

async function openSnapshotDb(factory: IDBFactory): Promise<IDBDatabase> {
  const open = factory.open(SWEEP_TEST_DATABASE, 1);
  open.onupgradeneeded = () => { open.result.createObjectStore(SNAPSHOT_STORE); };
  return request(open);
}

export function createSweepOrigin(opts: { readonly fastIndexedDb?: boolean } = {}): SweepOrigin {
  const shared = new Map<string, string>();
  const locks = createTestLocks();
  const idb = memoryIndexedDb(opts.fastIndexedDb === true ? { schedule: (run) => { setImmediate(run); } } : {});
  const tabs: { readonly tab: SweepTab; readonly dropEvents: boolean }[] = [];

  const broadcast = (from: SweepTab, key: string): void => {
    for (const { tab, dropEvents } of tabs) {
      if (tab === from || dropEvents) continue;
      for (const l of tab.storageListeners) l(key);
    }
  };

  return {
    locks,
    indexedDB: idb,
    shared,
    openTab(opts = {}) {
      const lagging = opts.lagging === true;
      const own = new Map<string, string | null>();
      const storageListeners: ((key: string | null) => void)[] = [];
      const legacy = memoryStorage();
      // eslint-disable-next-line prefer-const -- assigned after the storage view that closes over it
      let tab: SweepTab;
      const storage: MemoryStorage = {
        getItem(k) {
          if (!lagging) return shared.get(k) ?? null;
          if (own.has(k)) return own.get(k) ?? null;
          const v = shared.get(k) ?? null;
          own.set(k, v);
          return v;
        },
        setItem(k, v) {
          shared.set(k, v);
          if (lagging) own.set(k, v);
          broadcast(tab, k);
        },
        removeItem(k) {
          shared.delete(k);
          if (lagging) own.set(k, null);
          broadcast(tab, k);
        },
      };
      const store = createSweepAttemptStore({
        storage: () => storage,
        legacy: () => legacy,
        locks: opts.locks ?? (() => locks),
        database: SWEEP_TEST_DATABASE,
        listen: (handler) => { storageListeners.push(handler); },
      });
      tab = { store, storage, legacy, storageListeners, deliver: (key) => { for (const l of storageListeners) l(key); } };
      tabs.push({ tab, dropEvents: opts.dropEvents ?? lagging });
      return tab;
    },
    async readSnapshot() {
      const db = await openSnapshotDb(idb);
      try {
        const tx = db.transaction(SNAPSHOT_STORE, 'readonly');
        const value: unknown = await request(tx.objectStore(SNAPSHOT_STORE).get(SNAPSHOT_KEY));
        return typeof value === 'string' ? value : undefined;
      } finally { db.close(); }
    },
    async writeSnapshot(text) {
      const db = await openSnapshotDb(idb);
      try {
        const tx = db.transaction(SNAPSHOT_STORE, 'readwrite');
        await request(tx.objectStore(SNAPSHOT_STORE).put(text, SNAPSHOT_KEY));
      } finally { db.close(); }
    },
  };
}

/** Parses a journal text into plain records (order nonce stays a decimal string). */
export function journalRecords(text: string | null | undefined): readonly Record<string, unknown>[] {
  if (text === null || text === undefined) return [];
  return JSON.parse(text) as Record<string, unknown>[];
}

/** `chainId:owner` keys of the records in a journal text. */
export function journalKeys(text: string | null | undefined): readonly string[] {
  return journalRecords(text).map((r) => `${String(r['chainId'])}:${String(r['owner']).toLowerCase()}`);
}

/** Runs a store call so that a synchronous throw becomes a rejection (works for the sync seam and the async store). */
export async function settle<T>(f: () => T | Promise<T>): Promise<T> {
  return f();
}

export type { SweepLock };
