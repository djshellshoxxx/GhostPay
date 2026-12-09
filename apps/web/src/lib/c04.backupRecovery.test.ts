import { describe, expect, it, vi } from 'vitest';
import { exportArchive, previewArchiveImport } from './tagArchive';
import { MemoryTagStore, TagVault } from './tags';

const PASS = 'violet comet maple lantern harbor';

describe('C04 hardening regressions: web tagArchive wrapper', () => {
  it('rejects invalid viewingKey without masking errors and wipes slice even if verifyKey throws', async () => {
    const vault = new TagVault(new MemoryTagStore());
    await vault.unlock(new Uint8Array(32).fill(7));

    await expect(
      exportArchive(vault, 'not-bytes' as unknown as Uint8Array, PASS, { N: 1 << 14 }),
    ).rejects.toThrow();

    const shortKey = new Uint8Array(16).fill(9);
    await expect(exportArchive(vault, shortKey, PASS, { N: 1 << 14 })).rejects.toThrow();
    expect(shortKey.every((b) => b === 0)).toBe(true);

    let capturedVerifyKey: Uint8Array | undefined;
    const throwingVault = {
      unlocked: true,
      verifyKey: vi.fn((k: Uint8Array) => {
        capturedVerifyKey = k;
        return Promise.reject(new Error('worker verify failed'));
      }),
    } as unknown as TagVault;
    const callerKey = new Uint8Array(32).fill(5);
    await expect(
      exportArchive(throwingVault, callerKey, PASS, { N: 1 << 14 }),
    ).rejects.toThrow('worker verify failed');
    expect(callerKey.every((b) => b === 0)).toBe(true);
    expect(capturedVerifyKey).toBeDefined();
    expect(capturedVerifyKey!.every((b) => b === 0)).toBe(true);
  });

  it('rejects invalid import modes and pre-aborted AbortSignal before scrypt KDF work', async () => {
    const vault = new TagVault(new MemoryTagStore());
    await vault.unlock(new Uint8Array(32).fill(7));

    await expect(
      previewArchiveImport(vault, new Uint8Array(64), PASS, 'overwrite' as never),
    ).rejects.toThrow(/not a valid/i);

    const ac = new AbortController();
    ac.abort();
    await expect(
      previewArchiveImport(vault, new Uint8Array(64), PASS, 'merge', ac.signal),
    ).rejects.toThrow(/cancel/i);
  });
});
