import { beforeAll, describe, expect, it } from 'vitest';
import { APP_DB, ENGINE_DB } from './idb';
import { RailgunVaultError } from './errors';
import { type SealedRecord, headerAad, manifestAad, openRecord, parseJson, payloadAad, recordAad, recordId, sealRecord } from './record';

const VAULT = 'ab'.repeat(16);
const ID = 'cd'.repeat(32);
const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) { if (e instanceof RailgunVaultError) return e.code; throw e; }
  return 'NO_ERROR';
};

describe('record sealing', () => {
  let key: CryptoKey;
  let rec: SealedRecord;
  const plain = new TextEncoder().encode('{"k":"profile","v":"AA=="}');
  beforeAll(async () => {
    key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    rec = await sealRecord(key, plain, recordAad(APP_DB, 'journal', ID, VAULT));
  });

  it('associated data is the UTF-8 JSON array of the format', () => {
    expect(text(headerAad(600_000, 'aa', 'bb'))).toBe('["ghostpay.railgun.vault",1,"PBKDF2-SHA256",600000,"aa","bb"]');
    expect(text(recordAad(APP_DB, 'docs', ID, VAULT))).toBe(`["ghostpay.railgun.record",1,"ghostpay-railgun","docs","${ID}","${VAULT}"]`);
    expect(text(manifestAad(APP_DB, VAULT))).toBe(`["ghostpay.railgun.manifest",1,"ghostpay-railgun","${VAULT}"]`);
    expect(text(payloadAad({ intentDigest: 'sha256:00', version: 3, state: 'submitted' }))).toBe('["ghostpay.railgun.payload",1,"sha256:00",3,"submitted"]');
  });

  it('a record opens where it was sealed; the iv is 12 random bytes', async () => {
    expect(await openRecord(key, rec, recordAad(APP_DB, 'journal', ID, VAULT))).toEqual(plain);
    const again = await sealRecord(key, plain, recordAad(APP_DB, 'journal', ID, VAULT));
    expect(rec.f).toBe(1);
    expect(rec.iv).toHaveLength(12);
    expect(again.iv).not.toEqual(rec.iv);
    expect(again.ct).not.toEqual(rec.ct);
  });

  it('RT-S02: a record moved to another id, store, database or vault does not open', async () => {
    for (const aad of [
      recordAad(APP_DB, 'journal', 'ce'.repeat(32), VAULT), recordAad(APP_DB, 'sessions', ID, VAULT),
      recordAad(ENGINE_DB, 'journal', ID, VAULT), recordAad(APP_DB, 'journal', ID, 'ac'.repeat(16)), manifestAad(APP_DB, VAULT),
    ]) expect(await code(() => openRecord(key, rec, aad))).toBe('corrupt');
  });

  it('a changed or malformed record is corrupt; a higher format number is a newer version', async () => {
    const aad = recordAad(APP_DB, 'journal', ID, VAULT);
    const flipped = new Uint8Array(rec.ct);
    flipped[0]! ^= 1;
    for (const bad of [
      { ...rec, ct: flipped }, { ...rec, iv: rec.iv.slice(1) }, { ...rec, ct: new Uint8Array(8) }, { ...rec, f: 0 }, { ...rec, f: '1' }, { ...rec, extra: 1 },
      { f: 1, iv: rec.iv }, null, 'x', undefined, [],
    ]) expect(await code(() => openRecord(key, bad, aad))).toBe('corrupt');
    expect(await code(() => openRecord(key, { ...rec, f: 2 }, aad))).toBe('newer-version');
  });

  it('opened bytes that are not JSON are corrupt, and the error does not quote them', () => {
    expect(parseJson(plain)).toEqual({ k: 'profile', v: 'AA==' });
    for (const bad of [new TextEncoder().encode('{"k":"plain-secret'), new Uint8Array([0xff, 0xfe])]) {
      let e: unknown;
      try { parseJson(new Uint8Array(bad)); } catch (x) { e = x; }
      expect(e).toBeInstanceOf(RailgunVaultError);
      expect(`${String(e)} ${String((e as Error).cause)}`).not.toContain('plain-secret');
    }
  });

  it('record ids are 32-byte HMACs over the store and the plain key', async () => {
    const mac = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const id = await recordId(mac, 'docs', 'profile');
    expect(id).toEqual(new Uint8Array(await crypto.subtle.sign('HMAC', mac, new TextEncoder().encode('["docs","profile"]'))));
    expect(await recordId(mac, 'journal', 'profile')).not.toEqual(id);
  });
});
