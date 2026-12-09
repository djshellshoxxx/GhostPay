/**
 * Multi-tab browser persistence and coordination simulator.
 *
 * Models:
 * - Shared IndexedDB (`memoryIndexedDb`) across tabs of one origin
 * - Shared Web Locks (`createTestLocks`) with AbortSignal & contention control
 * - Per-tab `localStorage` views supporting BOTH synchronous sharing AND
 *   delayed/stale cross-process renderer caching (to reproduce REC-P1-03 and QA-4)
 * - Controlled `StorageEvent` delivery (ordered, delayed, dropped, reordered)
 * - Simulated tab termination (crash) & restart from committed persisted state
 */

import type { AttemptLockManager, AttemptStorage, LegacyAttemptStorage } from '../../../lib/duplicateAttemptJournal';
import { createTestLocks, type TestLockManager } from '../../locks';
import { memoryIndexedDb } from '../../memoryIndexedDb';
import { DeterministicScheduler } from './scheduler';

export interface SimulatedTab {
  readonly id: string;
  readonly alive: () => boolean;
  readonly localStorage: LegacyAttemptStorage;
  readonly sessionStorage: LegacyAttemptStorage;
  readonly lockManager: AttemptLockManager;
  readonly storageListeners: Set<(key: string | null, newValue: string | null, oldValue: string | null) => void>;
  /** Pulls latest canonical shared localStorage into this tab's cache (simulates IPC sync). */
  syncMirrorFromShared(): void;
  /** Disconnects this tab's localStorage cache from immediate shared updates (simulates cross-process cache lag). */
  setMirrorLag(lagging: boolean): void;
  /** Hard termination: drops tab-local sessionStorage, listeners, and in-memory state; shared IDB & canonical localStorage survive. */
  crash(): void;
}

export interface MultiTabOrigin {
  readonly indexedDB: IDBFactory;
  readonly locks: TestLockManager;
  readonly canonicalLocalStorage: Map<string, string>;
  readonly scheduler: DeterministicScheduler;
  openTab(id: string, opts?: { readonly mirrorLag?: boolean }): SimulatedTab;
  restartTab(id: string): SimulatedTab;
  getTab(id: string): SimulatedTab | undefined;
  broadcastStorageEvent(sourceTabId: string, key: string | null, newValue: string | null, oldValue: string | null): void;
  /** Flush all pending cross-tab storage events via the deterministic scheduler. */
  deliverStorageEvents(order?: 'fifo' | 'lifo' | 'seeded', seed?: number): Promise<number>;
}

export function createMultiTabOrigin(): MultiTabOrigin {
  const idb = memoryIndexedDb();
  const locks = createTestLocks();
  const canonical = new Map<string, string>();
  const scheduler = new DeterministicScheduler();
  const tabs = new Map<string, SimulatedTab>();

  const makeTab = (id: string, mirrorLag = false): SimulatedTab => {
    let alive = true;
    let lagging = mirrorLag;
    const localCache = new Map<string, string>(canonical);
    const sessionBacking = new Map<string, string>();
    const storageListeners = new Set<(key: string | null, newValue: string | null, oldValue: string | null) => void>();

    const assertAlive = (): void => {
      if (!alive) throw new Error(`Tab ${id} has crashed`);
    };

    const localStorage: LegacyAttemptStorage = {
      getItem: (key: string): string | null => {
        assertAlive();
        return lagging ? (localCache.get(key) ?? null) : (canonical.get(key) ?? null);
      },
      setItem: (key: string, value: string): void => {
        assertAlive();
        const prev = canonical.get(key) ?? null;
        localCache.set(key, value);
        canonical.set(key, value);
        origin.broadcastStorageEvent(id, key, value, prev);
      },
      removeItem: (key: string): void => {
        assertAlive();
        const prev = canonical.get(key) ?? null;
        localCache.delete(key);
        canonical.delete(key);
        origin.broadcastStorageEvent(id, key, null, prev);
      },
    };

    const sessionStorage: LegacyAttemptStorage = {
      getItem: (key: string): string | null => {
        assertAlive();
        return sessionBacking.get(key) ?? null;
      },
      setItem: (key: string, value: string): void => {
        assertAlive();
        sessionBacking.set(key, value);
      },
      removeItem: (key: string): void => {
        assertAlive();
        sessionBacking.delete(key);
      },
    };

    const lockManager: AttemptLockManager = {
      request: <T>(name: string, callback: () => Promise<T>): Promise<T> => {
        assertAlive();
        return locks.request(name, async () => {
          assertAlive();
          return callback();
        });
      },
    };

    const tab: SimulatedTab = {
      id,
      alive: () => alive,
      localStorage,
      sessionStorage,
      lockManager,
      storageListeners,
      syncMirrorFromShared: () => {
        assertAlive();
        localCache.clear();
        for (const [k, v] of canonical) localCache.set(k, v);
      },
      setMirrorLag: (next: boolean) => {
        lagging = next;
        if (!next) {
          localCache.clear();
          for (const [k, v] of canonical) localCache.set(k, v);
        }
      },
      crash: () => {
        alive = false;
        sessionBacking.clear();
        storageListeners.clear();
      },
    };
    tabs.set(id, tab);
    return tab;
  };

  const origin: MultiTabOrigin = {
    indexedDB: idb,
    locks,
    canonicalLocalStorage: canonical,
    scheduler,
    openTab: (id, opts) => makeTab(id, opts?.mirrorLag ?? false),
    restartTab: (id) => {
      tabs.get(id)?.crash();
      return makeTab(id, false);
    },
    getTab: (id) => tabs.get(id),
    broadcastStorageEvent: (sourceTabId, key, newValue, oldValue) => {
      for (const [tabId, tab] of tabs) {
        if (tabId === sourceTabId || !tab.alive()) continue;
        for (const listener of [...tab.storageListeners]) {
          scheduler.enqueue(`storage:${sourceTabId}->${tabId}:${key ?? '*'}`, () => {
            if (!tab.alive()) return;
            listener(key, newValue, oldValue);
          });
        }
      }
    },
    deliverStorageEvents: (order = 'fifo', seed = 1) => scheduler.drain(order, seed),
  };

  return origin;
}

/** Creates an isolated AttemptStorage snapshot view backed by a tab's localStorage. */
export function tabAttemptStorage(tab: SimulatedTab): AttemptStorage {
  return {
    getItem: (k: string) => tab.localStorage.getItem(k),
    setItem: (k: string, v: string) => {
      tab.localStorage.setItem(k, v);
    },
  };
}
