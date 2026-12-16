import { beforeAll, beforeEach, vi } from 'vitest';
import { memoryIndexedDb } from './memoryIndexedDb';
import { installTestLocks } from './locks';

// jsdom has no Web Locks API. Browser-environment tests get an in-process exclusive lock (src/test/locks.ts) so the
// durable wallet attempt journal can run; tests of the missing-locks path remove it explicitly. Never in production.
if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && (navigator as { locks?: unknown }).locks === undefined) installTestLocks();

// jsdom does not ship IndexedDB. Give each browser test an isolated adapter.
if (typeof window !== 'undefined') beforeEach(() => { vi.stubGlobal('indexedDB', memoryIndexedDb()); });

// The shell loads its core views with dynamic import() after first paint (src/shellViews.tsx). Tests that render the
// shell start once those imports have finished, so they see the views as a returning user does; this only waits for
// view groups a test file already created, and fails loudly if one could not load. viewLoader.test.tsx covers the
// loading and failure states. The dynamic import shares this test file's module instance.
if (typeof window !== 'undefined') {
  beforeAll(async () => {
    const { readyAllViewGroups } = await import('../viewLoader');
    if (!(await readyAllViewGroups())) throw new Error('a lazily loaded view failed to import in the test environment');
  });
}
