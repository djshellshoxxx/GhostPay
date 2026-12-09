import { describe, expect, it } from 'vitest';
import { backupFromText, backupToText, createBackup } from './backup.js';
import {
  type CryptoDeps,
  MAX_BLOB_BYTES,
  MAX_ITERATIONS,
  MAX_PASSWORD_LENGTH,
  MIN_BLOB_BYTES,
  defaultCryptoDeps,
  newKeyContext,
  normalizeNewPassword,
  normalizePasswordForUnlock,
  open,
  parseHeader,
  seal,
} from './envelope.js';
import { VaultError } from './errors.js';
import { TEST_KDF, seededRng } from './memory.testutil.js';

const ID = '00112233445566778899aabbccddeeff';
const PASS = 'correct horse battery';
const deps = (seed = 3): CryptoDeps => ({ ...defaultCryptoDeps(TEST_KDF), rng: seededRng(seed) });

function syncVaultCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    return error instanceof VaultError ? error.code : `other:${error instanceof Error ? error.name : String(error)}`;
  }
}

async function asyncVaultCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return error instanceof VaultError ? error.code : `other:${error instanceof Error ? error.name : String(error)}`;
  }
}

describe('C03 envelope and backup hardening', () => {
  it('newKeyContext rejects wrong-length or non-string profileId and unknown purpose', async () => {
    const d = deps();
    for (const badId of ['', 'aa', '00'.repeat(15), '00'.repeat(17), 123 as unknown as string]) {
      expect(await asyncVaultCode(() => newKeyContext(d, PASS, badId, 'profile'))).toBe('INVALID_INPUT');
    }
    for (const badPurpose of ['other', '__proto__', 'constructor', '' as unknown as 'profile']) {
      expect(await asyncVaultCode(() => newKeyContext(d, PASS, ID, badPurpose as 'profile'))).toBe('INVALID_INPUT');
    }
  });

  it('parseHeader and open validate KDF policy and expected purpose', async () => {
    const d = deps();
    const ctx = await newKeyContext(d, PASS, ID, 'profile');
    const blob = await seal(d, ctx, new Uint8Array([1, 2, 3]));

    expect(syncVaultCode(() => parseHeader(d, blob, 'other' as unknown as 'profile'))).toBe('INVALID_INPUT');
    expect(await asyncVaultCode(() => open(d, blob, PASS, 'other' as unknown as 'profile'))).toBe('INVALID_INPUT');
    expect(
      syncVaultCode(() =>
        parseHeader({ ...d, kdf: { iterations: 0, minIterations: 0 } }, blob, 'profile'),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      syncVaultCode(() =>
        parseHeader({ ...d, kdf: { iterations: 100, minIterations: 200 } }, blob, 'profile'),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      syncVaultCode(() =>
        parseHeader({ ...d, kdf: { iterations: MAX_ITERATIONS + 1, minIterations: 1 } }, blob, 'profile'),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('seal rejects invalid context fields, non-Uint8Array plaintext, and oversized plaintext', async () => {
    const d = deps();
    const ctx = await newKeyContext(d, PASS, ID, 'profile');

    expect(await asyncVaultCode(() => seal(d, ctx, 'plain' as unknown as Uint8Array))).toBe('INVALID_INPUT');
    expect(
      await asyncVaultCode(() => seal(d, { ...ctx, profileId: 'aa' }, new Uint8Array([1]))),
    ).toBe('INVALID_INPUT');
    expect(
      await asyncVaultCode(() =>
        seal(d, { ...ctx, salt: new Uint8Array(15) }, new Uint8Array([1])),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      await asyncVaultCode(() =>
        seal(d, { ...ctx, iterations: 0 }, new Uint8Array([1])),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      await asyncVaultCode(() =>
        seal(d, { ...ctx, purpose: 'toString' as unknown as 'profile' }, new Uint8Array([1])),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      await asyncVaultCode(() => seal(d, ctx, new Uint8Array(MAX_BLOB_BYTES - MIN_BLOB_BYTES + 1))),
    ).toBe('LIMIT');
  });

  it('normalizePasswordForUnlock and normalizeNewPassword enforce MAX_PASSWORD_LENGTH after NFKC expansion', () => {
    // U+FDFA expands to 18 characters under NFKC, so 100 code units normalize beyond 1024 chars.
    const expanded = '\uFDFA'.repeat(100);
    expect(expanded.length).toBeLessThanOrEqual(MAX_PASSWORD_LENGTH);
    expect(expanded.normalize('NFKC').length).toBeGreaterThan(MAX_PASSWORD_LENGTH);

    expect(syncVaultCode(() => normalizePasswordForUnlock(expanded))).toBe('INVALID_INPUT');
    expect(syncVaultCode(() => normalizeNewPassword(expanded))).toBe('INVALID_INPUT');
    expect(normalizeNewPassword('ｐａｓｓｗｏｒｄ１２３')).toBe('password123');
  });

  it('backupFromText and createBackup validate types, size bounds, and exportedAt', async () => {
    const d = deps();
    const emptyBook = { contacts: [] };

    for (const badExportedAt of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, '100' as unknown as number]) {
      expect(
        await asyncVaultCode(() => createBackup(d, emptyBook, ID, PASS, badExportedAt)),
      ).toBe('INVALID_INPUT');
    }

    expect(syncVaultCode(() => backupFromText(null as unknown as string))).toBe('CORRUPT');
    expect(syncVaultCode(() => backupFromText(123 as unknown as string))).toBe('CORRUPT');

    const maxBodyChars = Math.ceil((MAX_BLOB_BYTES * 4) / 3);
    expect(syncVaultCode(() => backupFromText(`GPVB1.${'A'.repeat(maxBodyChars + 2)}`))).toBe('LIMIT');
    expect(syncVaultCode(() => backupFromText(`${' '.repeat(2000)}GPVB1.${'A'.repeat(maxBodyChars)}`))).toBe('LIMIT');
    expect(syncVaultCode(() => backupFromText(`  GPVB1.${'A'.repeat(maxBodyChars + 2)}  `))).toBe('LIMIT');

    const blob = await createBackup(d, emptyBook, ID, PASS, 1_700_000_000_000);
    const text = backupToText(blob);
    expect(backupFromText(`  ${text}  `)).toEqual(blob);
  });
});
