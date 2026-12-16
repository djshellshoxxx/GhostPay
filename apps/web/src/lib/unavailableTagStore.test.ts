import { describe, expect, it } from 'vitest';
import { SOURCE_CATALOG } from '../i18n/catalog';
import { captureUserMessage, userMessage, UserFacingError } from './errors';
import { TagVault } from './tags';
import { unavailableTagStore } from './unavailableTagStore';

const MESSAGE = (SOURCE_CATALOG.messages as Record<string, string>)['torCompat.storage.tagsUnavailable'];

async function refusal(run: () => Promise<unknown>): Promise<unknown> {
  try { await run(); } catch (error) { return error; }
  return undefined;
}

describe('unavailableTagStore: no silent in-memory fallback when IndexedDB is missing', () => {
  const store = unavailableTagStore();
  const calls: readonly (readonly [string, () => Promise<unknown>])[] = [
    ['getSnapshot', () => store.getSnapshot()],
    ['getMeta', () => store.getMeta()],
    ['setMeta', () => store.setMeta({} as never)],
    ['put', () => store.put({} as never)],
    ['getByLookup', () => store.getByLookup(1, 'k')],
    ['getAll', () => store.getAll()],
    ['delete', () => store.delete('id')],
    ['clear', () => store.clear()],
    ['applyBatch', () => store.applyBatch({ puts: [], deleteIds: [] })],
  ];

  it.each(calls)('%s rejects with the localized storage-unavailable message and stores nothing', async (_name, call) => {
    const error = await refusal(call);
    expect(error).toBeInstanceOf(UserFacingError);
    expect(captureUserMessage(error)).toEqual({ key: 'torCompat.storage.tagsUnavailable' });
    expect(userMessage(error)).toBe(MESSAGE);
  });

  it('is rejected, not thrown synchronously, so callers that chain promises see a normal failure', async () => {
    const pending = store.getSnapshot();
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).rejects.toBeInstanceOf(UserFacingError);
  });

  it('makes a tag vault unusable instead of letting it save tags that would vanish on reload', async () => {
    const vault = new TagVault(unavailableTagStore());
    const error = await refusal(() => vault.unlock(new Uint8Array(32).fill(7)));
    expect(captureUserMessage(error)).toEqual({ key: 'torCompat.storage.tagsUnavailable' });
    expect(vault.unlocked).toBe(false);
  });

  it('names IndexedDB and does not promise that anything is saved', () => {
    expect(MESSAGE).toMatch(/IndexedDB/);
    expect(MESSAGE).toMatch(/cannot be saved or read/);
    expect(MESSAGE).not.toMatch(/\b(?:safe|secure|saved for later|backed up)\b/i);
  });
});
