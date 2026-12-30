import { afterEach, describe, expect, it, vi } from 'vitest';
import { hkdfSync, pbkdf2Sync, createDecipheriv } from 'node:crypto';
import { RailgunVaultError } from './errors';
import { type VaultHeader, createHeader, unlockHeader } from './keys';

const PASS = 'correct horse battery';
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) { if (e instanceof RailgunVaultError) return e.code; throw e; }
  return 'NO_ERROR';
};
const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

afterEach(() => { vi.restoreAllMocks(); });

describe('vault keys', () => {
  it('RT-S03: the header is PBKDF2-SHA256 with 600000 iterations around a random root key, checked against node:crypto', async () => {
    const { header, keys } = await createHeader(PASS);
    expect(header).toMatchObject({ f: 1, kdf: 'PBKDF2-SHA256', iter: 600_000 });
    expect([header.salt.length, header.vaultId.length, header.iv.length, header.wrapped.length]).toEqual([16, 16, 12, 48]);
    const kek = pbkdf2Sync(PASS, header.salt, 600_000, 32, 'sha256');
    const d = createDecipheriv('aes-256-gcm', kek, header.iv);
    d.setAAD(Buffer.from(JSON.stringify(['ghostpay.railgun.vault', 1, 'PBKDF2-SHA256', 600_000, hex(header.salt), hex(header.vaultId)])));
    d.setAuthTag(Buffer.from(header.wrapped.slice(32)));
    const root = Buffer.concat([d.update(header.wrapped.slice(0, 32)), d.final()]);
    for (const purpose of ['engine-store', 'content-key'] as const) {
      const want = hkdfSync('sha256', root, header.vaultId, `ghostpay.railgun/v1/${purpose}`, 32);
      expect(hex(await keys.secret(purpose))).toBe(hex(new Uint8Array(want)));
    }
    expect(keys.vaultIdHex).toBe(hex(header.vaultId));
    for (const k of [keys.enc, keys.id, keys.seal]) expect(k.extractable).toBe(false);
    // Each call gives its own copy, so a transferred or wiped one does not affect the next.
    const first = await keys.secret('engine-store');
    first.fill(0);
    expect(await keys.secret('engine-store')).not.toEqual(first);
  });

  it('RT-S03: the same passphrase opens the header in any Unicode form; a wrong one is refused', async () => {
    const { header, keys } = await createHeader('Geheime Straße Ångström');
    const same = await unlockHeader(header, 'Geheime Straße Ångström'.normalize('NFD'));
    expect(await same.secret('content-key')).toEqual(await keys.secret('content-key'));
    for (const p of ['Geheime Strasse Ångström', '', 'short', 'x'.repeat(5000), 7 as never]) expect(await code(() => unlockHeader(header, p))).toBe('wrong-passphrase');
  });

  it('WP3-V10: only the normalized form counts for unlocking: another spelling with the same form opens the vault', async () => {
    for (const [made, typed] of [['abcdefg...', 'abcdefg\u2026'], ['\uac01'.repeat(1024), '\uac01'.repeat(1024).normalize('NFD')]] as const) {
      const { header, keys } = await createHeader(made);
      expect(await (await unlockHeader(header, typed)).secret('content-key')).toEqual(await keys.secret('content-key'));
    }
    expect(await code(() => createHeader('abcdefg\u2026'))).toBe('weak-passphrase'); // a new one needs 10 typed characters
  });

  it('RT-S03: a passphrase needs 10 to 1024 code points, before and after normalization', async () => {
    const derive = vi.spyOn(crypto.subtle, 'deriveKey');
    // 9 emoji are 18 UTF-16 units; five ligatures expand to 10+ letters; the last one collapses under NFKC.
    for (const p of ['', 'ninechars', '\u{1f600}'.repeat(9), '\ufb03'.repeat(5), 'e\u0301'.repeat(9), 'x'.repeat(1025), '\ufdfa'.repeat(100), 3 as never]) {
      expect(await code(() => createHeader(p)), String(p).slice(0, 12)).toBe('weak-passphrase');
    }
    expect(derive).not.toHaveBeenCalled();
  });

  it('RT-S03: iterations below or above the bounds are refused before any key is derived', async () => {
    const { header } = await createHeader(PASS);
    const derive = vi.spyOn(crypto.subtle, 'deriveKey');
    for (const iter of [599_999, 1, 0, -1, 2_000_001, 600_000.5, Number.NaN, '600000', undefined]) {
      expect(await code(() => unlockHeader({ ...header, iter }, PASS)), String(iter)).toBe('corrupt');
    }
    expect(derive).not.toHaveBeenCalled();
    // Inside the bounds but not what the vault was made with: the associated data does not match.
    expect(await code(() => unlockHeader({ ...header, iter: 600_001 }, PASS))).toBe('wrong-passphrase');
  });

  it('RT-S12: a malformed header is corrupt, a higher format is a newer version', async () => {
    const { header } = await createHeader(PASS);
    const bad = (o: Partial<Record<keyof VaultHeader | 'extra', unknown>>): unknown => ({ ...header, ...o });
    for (const h of [
      null, undefined, 'x', [], {}, bad({ f: 0 }), bad({ f: '2' }), bad({ kdf: 'PBKDF2-SHA1' }), bad({ salt: header.salt.slice(1) }), bad({ vaultId: 'x' }),
      bad({ iv: new Uint8Array(16) }), bad({ wrapped: new Uint8Array(47) }), bad({ extra: 1 }),
    ]) expect(await code(() => unlockHeader(h, PASS))).toBe('corrupt');
    expect(await code(() => unlockHeader(bad({ f: 2 }), PASS))).toBe('newer-version');
    expect(await code(() => unlockHeader({ f: 3, other: true }, PASS))).toBe('newer-version');
  });

  it('the raw root key and passphrase bytes are overwritten after import', async () => {
    const seen: Uint8Array[] = [];
    const real = crypto.subtle.importKey.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, 'importKey').mockImplementation(((format: 'raw', data: Uint8Array<ArrayBuffer>, ...rest: [AlgorithmIdentifier, boolean, KeyUsage[]]) => {
      seen.push(data);
      return real(format, data, ...rest);
    }) as never);
    const { header } = await createHeader(PASS);
    await unlockHeader(header, PASS);
    expect(seen).toHaveLength(4);
    for (const b of seen) expect(b.every((x) => x === 0)).toBe(true);
  });

  it('errors carry a code and a fixed text, nothing from the input', async () => {
    const { header } = await createHeader(PASS);
    const e = await unlockHeader(header, 'a wrong passphrase').catch((x: unknown) => x as RailgunVaultError);
    expect(e).toBeInstanceOf(RailgunVaultError);
    expect((e as RailgunVaultError).cause).toBeUndefined();
    expect(JSON.stringify([(e as Error).message, (e as Error).name, Object.entries(e as object)])).not.toMatch(/a wrong passphrase|[0-9a-f]{16}/);
  });
});
