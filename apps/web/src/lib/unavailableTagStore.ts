import { UserFacingError } from './errors';
import type { TagStore } from './tags';

const refuse = <T>(): Promise<T> => Promise.reject(new UserFacingError({ key: 'torCompat.storage.tagsUnavailable' }));

/**
 * Tag store for a browser that exposes no IndexedDB. Every operation fails with a clear message. The previous fallback kept
 * tags in memory only, so they vanished without warning on reload; failing closed lets the person see that nothing was saved.
 */
export function unavailableTagStore(): TagStore {
  return {
    getSnapshot: refuse,
    getMeta: refuse,
    setMeta: refuse,
    put: refuse,
    getByLookup: refuse,
    getAll: refuse,
    delete: refuse,
    clear: refuse,
    applyBatch: refuse,
  };
}

// i18n-use: torCompat.storage.tagsUnavailable
