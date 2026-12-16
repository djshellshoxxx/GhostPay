import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureUserMessage } from './errors';
import { createDefaultServices } from './defaultServices';

afterEach(() => { vi.unstubAllGlobals(); });

describe('default services when the browser has no IndexedDB (Tor-like restriction, simulated)', () => {
  it('refuses tag storage with a clear message instead of keeping tags in memory only', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const { vault } = createDefaultServices();
    const failure: unknown = await vault.unlock(new Uint8Array(32).fill(3)).then(() => undefined, (error: unknown) => error);
    expect(captureUserMessage(failure)).toEqual({ key: 'torCompat.storage.tagsUnavailable' });
    expect(vault.unlocked).toBe(false);
  });

  it('still uses IndexedDB when it exists', async () => {
    const open = vi.fn(() => ({}));
    vi.stubGlobal('indexedDB', { open });
    const { vault } = createDefaultServices();
    void vault.unlock(new Uint8Array(32).fill(3)).catch(() => undefined);
    await vi.waitFor(() => { expect(open).toHaveBeenCalledWith('ghostpay-tags', 2); });
  });
});
