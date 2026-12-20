import { describe, expect, it } from 'vitest';
import { backupFromText, backupToText, createBackup } from './backup.js';
import {
  type CryptoDeps,
  type KdfPolicy,
  type KeyContext,
  MAX_BLOB_BYTES,
  MAX_ITERATIONS,
  MAX_PASSWORD_LENGTH,
  MIN_BLOB_BYTES,
  checkPolicy,
  defaultCryptoDeps,
  deriveKey,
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

  it('bounds new passwords while preserving access to NFKC-expanded legacy passwords', () => {
    // U+FDFA expands to 18 characters under NFKC, so 100 code units normalize beyond 1024 chars.
    const expanded = '\uFDFA'.repeat(100);
    expect(expanded.length).toBeLessThanOrEqual(MAX_PASSWORD_LENGTH);
    expect(expanded.normalize('NFKC').length).toBeGreaterThan(MAX_PASSWORD_LENGTH);

    expect(normalizePasswordForUnlock(expanded)).toBe(expanded.normalize('NFKC'));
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

  it('open, newKeyContext, deriveKey, seal, and checkPolicy enforce caller guards and NFKC password normalization', async () => {
    const d = deps();
    const compatPass = 'ｐａｓｓｗｏｒｄ１２３';
    const ctxCompat = await newKeyContext(d, compatPass, ID, 'profile');
    const blob = await seal(d, ctxCompat, new Uint8Array([42]));

    // Direct open() must NFKC-normalize and reject bad password shapes with INVALID_INPUT without running PBKDF2.
    const opened = await open(d, blob, compatPass, 'profile');
    expect([...opened.plaintext]).toEqual([42]);
    expect(await asyncVaultCode(() => open(d, blob, '', 'profile'))).toBe('INVALID_INPUT');
    expect(await asyncVaultCode(() => open(d, blob, 123 as unknown as string, 'profile'))).toBe('INVALID_INPUT');
    const oldPassword = '\uFDFA'.repeat(100);
    const legacy = await newKeyContext(d, oldPassword, ID, 'profile');
    const legacyBlob = await seal(d, legacy, new Uint8Array([7]));
    expect([...(await open(d, legacyBlob, oldPassword, 'profile')).plaintext]).toEqual([7]);

    // newKeyContext and deriveKey enforce password bounds too.
    expect(await asyncVaultCode(() => newKeyContext(d, '', ID, 'profile'))).toBe('INVALID_INPUT');
    expect(await asyncVaultCode(() => deriveKey(d, 123 as unknown as string, new Uint8Array(16), 1000))).toBe('INVALID_INPUT');

    // seal rejects ctx whose iterations violate deps.kdf policy, and null inputs yield INVALID_INPUT instead of TypeError.
    const lowCtx = await newKeyContext({ ...d, kdf: { iterations: 100, minIterations: 100 } }, PASS, ID, 'profile');
    expect(await asyncVaultCode(() => seal(d, lowCtx, new Uint8Array([1])))).toBe('INVALID_INPUT');
    expect(await asyncVaultCode(() => seal(null as unknown as CryptoDeps, lowCtx, new Uint8Array([1])))).toBe('INVALID_INPUT');
    expect(await asyncVaultCode(() => seal(d, null as unknown as KeyContext, new Uint8Array([1])))).toBe('INVALID_INPUT');
    expect(syncVaultCode(() => checkPolicy(null as unknown as KdfPolicy))).toBe('INVALID_INPUT');
  });
});
