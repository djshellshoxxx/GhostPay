import { expect, it } from 'vitest';
import { createDefaultServices } from './defaultServices';

it('starts under IndexedDB denial without treating an inaccessible tag vault as empty', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  try {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      get() { throw new DOMException('Storage denied', 'SecurityError'); },
    });
    const { vault } = createDefaultServices();
    const key = new Uint8Array(32).fill(7);
    await expect(vault.unlock(key)).rejects.toMatchObject({ name: 'SecurityError' });
    expect(vault.unlocked).toBe(false);
    expect(key).toEqual(new Uint8Array(32));
  } finally {
    if (original) Object.defineProperty(globalThis, 'indexedDB', original);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  }
});
