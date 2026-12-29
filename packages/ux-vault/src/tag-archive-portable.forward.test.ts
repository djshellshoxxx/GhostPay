import { createCipheriv, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptTagArchive } from '../../../tools/offline-recovery/crypto-core.js';
import { PortableVaultError } from './portable-errors.js';
import { createTagArchiveApi, inspectTagArchiveHeader } from './tag-archive-portable.js';

/**
 * Forward compatibility of the tag archive. A later GhostPay may change the archive's field set, so the authenticated
 * version is read before the field set, and a later magic (GPA2 to GPA9) is reported as a newer version, not as damage.
 * Archives are built with node:crypto only (scrypt and AES-256-GCM) from the documented layout, never with the codec:
 *   magic(4) | u8 kdf=1 | u8 log2(N) | u8 r | u8 p | salt(16) | iv(12) | ciphertext || tag(16); AAD = bytes before the iv.
 */
const api = createTagArchiveApi();
const PASS = 'violet comet maple lantern 71';
const KEYS = {
  newer: 'error.tagArchive.thisArchiveWasMadeByANewerGhostPayAndCannot',
  invalid: 'error.tagArchive.invalidFile',
  auth: 'error.tagArchive.authentication',
} as const;

function build(body: string, options: { readonly magic?: string; readonly pass?: string } = {}): Uint8Array {
  const salt = Buffer.alloc(16, 5);
  const iv = Buffer.alloc(12, 6);
  const head = Buffer.concat([Buffer.from(options.magic ?? 'GPA1'), Buffer.from([1, 14, 8, 1]), salt]);
  const key = scryptSync((options.pass ?? PASS).normalize('NFKC'), salt, 32, { N: 2 ** 14, r: 8, p: 1, maxmem: 2 ** 29 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(head);
  const sealed = Buffer.concat([cipher.update(body, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return new Uint8Array(Buffer.concat([head, iv, sealed]));
}

const record = {
  chainId: 84532, createdAt: 1, updatedAt: 2,
  payload: { stealthAddress: `0x${'1'.repeat(40)}`, announcementId: `0x${'ab'.repeat(32)}:0`, logIndex: 0, clientLabel: 'Client' },
};
const document = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ version: 1, createdAt: 1, keyVersion: 1, records: [record], history: {}, ...overrides });
const sealed = (body: unknown, options?: { readonly magic?: string; readonly pass?: string }): Uint8Array =>
  build(JSON.stringify(body), options);

async function refusal(bytes: Uint8Array, pass = PASS): Promise<string | undefined> {
  try {
    await api.decodeArchive(bytes, pass);
  } catch (error) {
    return error instanceof PortableVaultError ? error.translation.key : `unexpected: ${String(error)}`;
  }
  return undefined;
}

describe('GPA1 archive timestamps', () => {
  it('only recovers reversed dates through the explicit authenticated GPA1 reader', async () => {
    const rollback = { ...record, createdAt: Number.MAX_SAFE_INTEGER, updatedAt: 0 };
    const history = { '84532': 'opaque-encrypted-history' };
    const bytes = sealed(document({ records: [rollback, record], history }));
    expect(await refusal(bytes)).toBe(KEYS.invalid);
    await expect(api.decodeArchiveForRecovery(bytes, PASS)).resolves.toEqual({
      createdAt: 1, keyVersion: 1, records: [{ ...rollback, updatedAt: rollback.createdAt }, record], history,
    });
    expect(await refusal(bytes)).toBe(KEYS.invalid);
  });

  it('keeps version, authentication, cancellation and schema checks during rollback recovery', async () => {
    const rollback = { ...record, createdAt: 20, updatedAt: 10 };
    const doc = document({ records: [rollback] });
    const bytes = sealed(doc);
    await expect(api.decodeArchiveForRecovery(bytes, PASS, AbortSignal.abort())).rejects.toMatchObject({ code: 'error.tagArchive.importCancelled' });
    await expect(api.decodeArchiveForRecovery(bytes, PASS + '!')).rejects.toMatchObject({ code: KEYS.auth });
    const tampered = bytes.slice();
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 1;
    await expect(api.decodeArchiveForRecovery(tampered, PASS)).rejects.toMatchObject({ code: KEYS.auth });
    for (const newer of [sealed(doc, { magic: 'GPA2' }), sealed({ ...doc, version: 2 })]) {
      await expect(api.decodeArchiveForRecovery(newer, PASS)).rejects.toMatchObject({ code: KEYS.newer });
    }
    for (const invalid of [
      sealed({ ...doc, version: 0 }),
      sealed({ ...doc, history: { '01': 'opaque' } }),
      sealed({ ...doc, records: [{ ...rollback, chainId: 0 }] }),
      sealed({ ...doc, records: [{ ...rollback, payload: { ...record.payload, extra: true } }] }),
      build(JSON.stringify(doc).replace('"updatedAt":10', '"updatedAt":10,"updatedAt":11')),
    ]) {
      await expect(api.decodeArchiveForRecovery(invalid, PASS)).rejects.toMatchObject({ code: KEYS.invalid });
    }
  });

  it('re-exports authenticated legacy clock rollback records with readable dates, duplicates and history intact', async () => {
    const reversed = { ...record, createdAt: 20, updatedAt: 10 };
    const history = { '84532': 'opaque-encrypted-history' };
    const original = sealed(document({ createdAt: 10, records: [reversed, record], history }));
    const legacy = await decryptTagArchive(original, PASS);
    expect(legacy.records).toEqual([reversed, record]);
    const next = await api.encodeArchive(legacy, PASS, { N: 1 << 14 });
    const expected = { createdAt: 10, keyVersion: 1, records: [{ ...reversed, updatedAt: 20 }, record], history };
    expect(await decryptTagArchive(next, PASS)).toMatchObject(expected);
    expect(await api.decodeArchive(next, PASS)).toEqual(expected);
    expect(legacy.records).toEqual([reversed, record]);
  });

  it('refuses invalid dates before normalizing or sealing and on authenticated read', async () => {
    const good = { createdAt: 1, keyVersion: 1, records: [record], history: {} };
    for (const invalid of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '0', null]) {
      for (const bad of [
        { ...good, createdAt: invalid },
        { ...good, records: [{ ...record, createdAt: invalid }] },
        { ...good, records: [{ ...record, updatedAt: invalid }] },
      ]) {
        await expect(api.encodeArchive(bad as typeof good, PASS, { N: 1 << 14 })).rejects.toMatchObject({ code: KEYS.invalid });
        const bytes = sealed({ version: 1, ...bad });
        expect(await refusal(bytes)).toBe(KEYS.invalid);
        await expect(api.decodeArchiveForRecovery(bytes, PASS)).rejects.toMatchObject({ code: KEYS.invalid });
      }
    }
  });
});

describe('an authenticated archive is judged by its version before its field set', () => {
  it('opens a version 1 archive with exactly the five fields', async () => {
    await expect(api.decodeArchive(sealed(document()), PASS)).resolves.toMatchObject({ createdAt: 1, keyVersion: 1 });
  });

  it.each([2, 3, 99, Number.MAX_SAFE_INTEGER])('names version %i as newer even when its field set is the current one', async (version) => {
    expect(await refusal(sealed(document({ version })))).toBe(KEYS.newer);
  });

  it('names a newer version even when later fields were added, removed or renamed', async () => {
    const { history: _history, ...withoutHistory } = document({ version: 2 });
    void _history;
    for (const body of [
      document({ version: 2, extra: true }),
      withoutHistory,
      { version: 2 },
      { version: 2, createdAt: 1, keyVersion: 1, entries: [], history: {} },
      { version: 2, records: 'a different layout' },
    ]) expect(await refusal(sealed(body)), JSON.stringify(Object.keys(body))).toBe(KEYS.newer);
  });

  it('keeps the exact five-field check for version 1', async () => {
    const { history: _history, ...withoutHistory } = document();
    void _history;
    for (const body of [document({ extra: 1 }), withoutHistory, { version: 1 }]) {
      expect(await refusal(sealed(body)), JSON.stringify(Object.keys(body))).toBe(KEYS.invalid);
    }
  });

  it('reports a missing, non-integer or non-newer version as an invalid file', async () => {
    const { version: _version, ...withoutVersion } = document();
    void _version;
    for (const body of [
      withoutVersion, document({ version: 0 }), document({ version: -1 }), document({ version: 1.5 }), document({ version: '2' }),
      document({ version: null }), document({ version: true }), document({ version: [2] }), document({ version: { n: 2 } }),
      [], 'text', 7, null,
    ]) expect(await refusal(sealed(body)), JSON.stringify(body)).toBe(KEYS.invalid);
  });

  it('never reads a version out of an archive that does not authenticate', async () => {
    const future = sealed(document({ version: 2 }));
    expect(await refusal(future, 'a different passphrase 41')).toBe(KEYS.auth);
    const damaged = Uint8Array.from(future);
    damaged[damaged.length - 1] = (damaged[damaged.length - 1] as number) ^ 1;
    expect(await refusal(damaged)).toBe(KEYS.auth);
  });
});

describe('a later magic is a newer version, not a damaged file', () => {
  const header = (magic: string, size = 80): Uint8Array => {
    const bytes = new Uint8Array(size);
    bytes.set(Buffer.from(magic));
    bytes.set([1, 14, 8, 1], 4);
    return bytes;
  };
  const inspect = (bytes: Uint8Array): string | undefined => {
    try {
      inspectTagArchiveHeader(bytes);
    } catch (error) {
      return error instanceof PortableVaultError ? error.translation.key : `unexpected: ${String(error)}`;
    }
    return undefined;
  };

  it.each(['GPA2', 'GPA3', 'GPA5', 'GPA9'])('reports %s as newer through the preflight, the API and a full decode', async (magic) => {
    expect(inspect(header(magic))).toBe(KEYS.newer);
    expect(() => api.inspectArchive(header(magic))).toThrow(expect.objectContaining({ translation: { key: KEYS.newer } }) as Error);
    expect(await refusal(sealed(document(), { magic }))).toBe(KEYS.newer);
  });

  it('does not require the rest of a later header to look like GPA1', () => {
    // A later layout may change the key derivation bytes and the length, so only the magic is read.
    const odd = header('GPA2', 12);
    odd.set([9, 99, 99, 99], 4);
    expect(inspect(odd)).toBe(KEYS.newer);
    expect(inspect(new Uint8Array(Buffer.from('GPA2')))).toBe(KEYS.newer);
  });

  it.each(['GPA0', 'GPAA', 'GPA:', 'XPA1', 'gpa2', 'GPB2', 'GP\u00002', 'GPA ', 'APG2'])('keeps %j an invalid file', (magic) => {
    expect(inspect(header(magic))).toBe(KEYS.invalid);
  });

  it('keeps the length, key derivation and cost checks for GPA1', () => {
    expect(inspect(header('GPA1'))).toBeUndefined();
    expect(inspect(header('GPA1', 51))).toBe(KEYS.invalid);
    expect(inspect(new Uint8Array(Buffer.from('GPA1')))).toBe(KEYS.invalid);
    const kdf = header('GPA1'); kdf[4] = 2;
    const low = header('GPA1'); low[5] = 13;
    const high = header('GPA1'); high[5] = 19;
    const r = header('GPA1'); r[6] = 9;
    const p = header('GPA1'); p[7] = 3;
    for (const bytes of [kdf, low, high, r, p]) expect(inspect(bytes)).toBe(KEYS.invalid);
  });

  it('refuses anything that is not bytes', () => {
    for (const value of ['GPA2', null, undefined, ['G', 'P', 'A', '2'], {}]) {
      expect(inspect(value as Uint8Array)).toBe(KEYS.invalid);
    }
  });
});
