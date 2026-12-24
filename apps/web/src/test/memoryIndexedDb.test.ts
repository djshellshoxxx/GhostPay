// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { IdbReconciliationVaultStore } from '../lib/reconciliationVault';

const PREFIX = 'test-scan/';

async function seeded(entries: readonly (readonly [string, string])[]): Promise<IdbReconciliationVaultStore> {
  const store = new IdbReconciliationVaultStore();
  for (const [key, value] of entries) {
    await expect(store.compareAndSwap(key, null, value, () => undefined)).resolves.toBe(true);
  }
  return store;
}

describe('test IndexedDB cursor transactions through the real storage adapter', () => {
  it('commits an empty prefix without inventing an invalidation failure', async () => {
    const store = new IdbReconciliationVaultStore();
    const replace = vi.fn(() => 'tombstone');
    await expect(store.replacePrefix(PREFIX, replace)).resolves.toBeUndefined();
    expect(replace).not.toHaveBeenCalled();
  });

  it('updates the bounded prefix in string-key order, including its endpoints, and preserves other records', async () => {
    const entries = [
      [`${PREFIX}b`, 'b'], [PREFIX, 'lower'], [`${PREFIX}\uffff`, 'upper'], [`${PREFIX}a`, 'a'],
      ['test-scan', 'before'], ['test-scan0', 'after'],
    ] as const;
    const store = await seeded(entries);
    let count = 0;
    await store.replacePrefix(PREFIX, () => `tombstone-${String(++count)}`);
    expect(count).toBe(4);
    for (const [key, value] of [[PREFIX, '1'], [`${PREFIX}a`, '2'], [`${PREFIX}b`, '3'], [`${PREFIX}\uffff`, '4']] as const) {
      await expect(store.read(key)).resolves.toBe(`tombstone-${value}`);
    }
    await expect(store.read('test-scan')).resolves.toBe('before');
    await expect(store.read('test-scan0')).resolves.toBe('after');
  });

  it('rejects and rolls back earlier cursor updates when a later replacement aborts', async () => {
    const entries = [[`${PREFIX}a`, 'a'], [`${PREFIX}b`, 'b'], ['unrelated', 'keep']] as const;
    const store = await seeded(entries);
    let count = 0;
    await expect(store.replacePrefix(PREFIX, () => {
      if (++count === 2) throw new Error('synthetic replacement failure');
      return 'tombstone';
    })).rejects.toThrow('did not commit');
    expect(count).toBe(2);
    for (const [key, value] of entries) await expect(store.read(key)).resolves.toBe(value);
  });
});
