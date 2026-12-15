import { describe, expect, it, vi } from 'vitest';
import { UserFacingError } from './errors';
import { encodeArchive, exportArchive, previewArchiveImport } from './tagArchive';
import { MemoryTagStore, TagVault } from './tags';

const PASS = 'violet comet maple lantern harbor';

describe('C04 hardening regressions: web tagArchive wrapper', () => {
  it('rejects invalid vault/viewingKey, wipes keys on bad passphrase/verify false, and handles non-sliceable SecretScalar copies', async () => {
    await expect(
      exportArchive(null as unknown as TagVault, new Uint8Array(32).fill(7), PASS, { N: 1 << 14 }),
    ).rejects.toMatchObject({ name: 'UserFacingError', translation: { key: 'error.tagArchive.tagsAreLockedUnlockThemFirst' } });

    const vault = new TagVault(new MemoryTagStore());
    await vault.unlock(new Uint8Array(32).fill(7));

    await expect(
      exportArchive(vault, 'not-bytes' as unknown as Uint8Array, PASS, { N: 1 << 14 }),
    ).rejects.toMatchObject({ name: 'UserFacingError', translation: { key: 'error.tagArchive.reAuthenticationFailedThatIsNotTheViewingKeyOf' } });

    const shortKey = new Uint8Array(16).fill(9);
    await expect(exportArchive(vault, shortKey, PASS, { N: 1 << 14 })).rejects.toBeInstanceOf(UserFacingError);
    expect(shortKey.every((b) => b === 0)).toBe(true);

    const badPassKey = new Uint8Array(32).fill(8);
    await expect(exportArchive(vault, badPassKey, 'short', { N: 1 << 14 })).rejects.toMatchObject({
      translation: { key: 'error.keystore.passphraseShort' },
    });
    expect(badPassKey.every((b) => b === 0)).toBe(true);

    const falseVault = {
      unlocked: true,
      verifyKey: vi.fn((k: Uint8Array) => {
        expect(k.every((b) => b === 6)).toBe(true);
        return Promise.resolve(false);
      }),
    } as unknown as TagVault;
    const wrongRoleKey = new Uint8Array(32).fill(6);
    await expect(exportArchive(falseVault, wrongRoleKey, PASS, { N: 1 << 14 })).rejects.toMatchObject({
      translation: { key: 'error.tagArchive.reAuthenticationFailedThatIsNotTheViewingKeyOf' },
    });
    expect(wrongRoleKey.every((b) => b === 0)).toBe(true);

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

    // Simulates SecretScalar/SecretBytes Uint8Array subclass that throws if .slice() is called
    class RedactedSliceBytes extends Uint8Array {
      public override slice(): Uint8Array<ArrayBuffer> {
        throw new TypeError('slice redacted');
      }
    }
    const secretLike = new RedactedSliceBytes(32);
    secretLike.fill(7);
    const exported = await exportArchive(vault, secretLike, PASS, { N: 1 << 14 });
    expect(exported.filename).toBe('ghostpay-tags.gpa');
    expect(secretLike.every((b) => b === 0)).toBe(true);
  });

  it('rejects null vault, invalid import modes, and pre-aborted AbortSignal on valid archive before scrypt work', async () => {
    await expect(
      previewArchiveImport(null as unknown as TagVault, new Uint8Array(64), PASS, 'merge'),
    ).rejects.toMatchObject({ name: 'UserFacingError', translation: { key: 'error.tagArchive.tagsAreLockedUnlockThemFirst' } });

    const vault = new TagVault(new MemoryTagStore());
    await vault.unlock(new Uint8Array(32).fill(7));

    await expect(
      previewArchiveImport(vault, new Uint8Array(64), PASS, 'overwrite' as never),
    ).rejects.toMatchObject({ name: 'UserFacingError', translation: { key: 'error.tagArchive.invalidFile' } });

    const validBytes = await encodeArchive({ createdAt: 1, keyVersion: 1, records: [], history: {} }, PASS, { N: 1 << 14 });
    const ac = new AbortController();
    ac.abort();
    await expect(
      previewArchiveImport(vault, validBytes, PASS, 'merge', ac.signal),
    ).rejects.toMatchObject({ name: 'UserFacingError', translation: { key: 'error.tagArchive.importCancelled' } });
  });
});
