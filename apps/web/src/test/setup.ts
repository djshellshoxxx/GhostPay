import { beforeAll, beforeEach, vi } from 'vitest';
import { memoryIndexedDb } from './memoryIndexedDb';
import { installTestLocks } from './locks';

// jsdom has no Web Locks API. Browser-environment tests get an in-process exclusive lock (src/test/locks.ts) so the
// durable wallet attempt journal can run; tests of the missing-locks path remove it explicitly. Never in production.
if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && (navigator as { locks?: unknown }).locks === undefined) installTestLocks();

// jsdom does not ship IndexedDB. Give each browser test an isolated adapter.
if (typeof window !== 'undefined') beforeEach(() => { vi.stubGlobal('indexedDB', memoryIndexedDb()); });

// The shell loads its core views with dynamic import() after first paint (src/shellViews.tsx). Tests that render the
// shell start once those imports have finished, so they see the views as a returning user does. This waits only for
// view groups the test file already created, and fails loudly, with the import error, if one could not load.
// viewLoader.test.tsx covers the loading and failure states. The dynamic import shares this file's module instance.
if (typeof window !== 'undefined') {
  beforeAll(async () => {
    const { readyAllViewGroups } = await import('../viewLoader');
    const failures = await readyAllViewGroups();
    if (failures.length > 0) {
      throw new AggregateError(failures, 'a lazily loaded view failed to import in the test environment', { cause: failures[0] });
    }
  });
}
