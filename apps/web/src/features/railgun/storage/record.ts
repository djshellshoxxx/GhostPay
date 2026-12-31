import type { SealContext } from '@ghostpay/settlement-railgun';
import { vaultFail } from './errors';

type Bytes = Uint8Array<ArrayBuffer>;

/** Every stored record except the vault header. */
export interface SealedRecord {
  readonly f: 1;
  /** 12 random bytes. */
  readonly iv: Bytes;
  readonly ct: Bytes;
}

/** Object stores of the app database that hold records. */
export type RecordStore = 'journal' | 'sessions' | 'docs';

export const IV_BYTES = 12;
const TAG_BYTES = 16;

export const utf8 = (text: string): Bytes => new Uint8Array(new TextEncoder().encode(text));
export const toHex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
export const randomBytes = (n: number): Bytes => crypto.getRandomValues(new Uint8Array(n));
export const isBytes = (v: unknown, length?: number): v is Bytes => v instanceof Uint8Array && (length === undefined || v.length === length);

const aad = (...fields: readonly (string | number)[]): Bytes => utf8(JSON.stringify(fields));
export const headerAad = (iter: number, saltHex: string, vaultIdHex: string): Bytes => aad('ghostpay.railgun.vault', 1, 'PBKDF2-SHA256', iter, saltHex, vaultIdHex);
export const recordAad = (db: string, store: string, idHex: string, vaultIdHex: string): Bytes => aad('ghostpay.railgun.record', 1, db, store, idHex, vaultIdHex);
export const manifestAad = (db: string, vaultIdHex: string): Bytes => aad('ghostpay.railgun.manifest', 1, db, vaultIdHex);
export const backupAad = (iter: number, saltText: string): Bytes => aad('ghostpay.railgun.backup', 1, iter, saltText);
export const payloadAad = (c: SealContext): Bytes => aad('ghostpay.railgun.payload', 1, c.intentDigest, c.version, c.state);

/** AES-256-GCM with a fresh random iv. */
export async function encrypt(key: CryptoKey, plain: Uint8Array, additionalData: Bytes): Promise<{ readonly iv: Bytes; readonly ct: Bytes }> {
  const iv = randomBytes(IV_BYTES);
  return { iv, ct: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, new Uint8Array(plain))) };
}

/**
 * The plaintext, or null when key, iv, associated data or ciphertext do not belong together.
 * @throws RailgunVaultError `unavailable` when the browser did not do the decryption, which says nothing about the data.
 */
export async function decrypt(key: CryptoKey, iv: Bytes, ct: Bytes, additionalData: Bytes): Promise<Bytes | null> {
  if (ct.length < TAG_BYTES) return null;
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, ct).then((b) => new Uint8Array(b), (e: unknown) => {
    // `OperationError` is the only answer about the data. Firefox has other names for a decryption that it did not finish. Chromium and
    // WebKit may use this name for that as well, so there the two cannot be told apart (SWP-2).
    const { name } = Object(e) as { readonly name?: unknown };
    return name === 'OperationError' ? null : vaultFail('unavailable');
  });
}

export async function sealRecord(key: CryptoKey, plain: Uint8Array, additionalData: Bytes): Promise<SealedRecord> {
  return { f: 1, ...(await encrypt(key, plain, additionalData)) };
}

/** An own-key object with exactly `keys`, or null. */
export function shape<K extends string>(v: unknown, keys: readonly K[], optional: readonly string[] = []): Readonly<Record<K, unknown>> & Readonly<Record<string, unknown>> | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const own = Object.keys(v);
  return keys.every((k) => own.includes(k)) && own.every((k) => (keys as readonly string[]).includes(k) || optional.includes(k)) ? v as Record<K, unknown> & Record<string, unknown> : null;
}

/** Whether `v` names a format after 1: such data is refused and kept. */
export const isNewer = (v: unknown): boolean => {
  const f = (v as { readonly f?: unknown } | null | undefined)?.f;
  return typeof f === 'number' && f > 1;
};

/** The iv of a stored record, or null when it is not a format 1 record. */
export function recordIv(v: unknown): Bytes | null {
  const r = shape(v, ['f', 'iv', 'ct']);
  return r !== null && r.f === 1 && isBytes(r.iv, IV_BYTES) && isBytes(r.ct) ? r.iv : null;
}

/** @throws RailgunVaultError `newer-version`, `unavailable` (see {@link decrypt}), or `corrupt` for anything that does not open. */
export async function openRecord(key: CryptoKey, v: unknown, additionalData: Bytes): Promise<Bytes> {
  if (isNewer(v)) vaultFail('newer-version');
  const iv = recordIv(v);
  const plain = iv === null ? null : await decrypt(key, iv, (v as SealedRecord).ct, additionalData);
  return plain ?? vaultFail('corrupt');
}

/** JSON of opened bytes. The error does not quote them. @throws RailgunVaultError `corrupt`. */
export function parseJson(plain: Bytes): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)) as unknown; } catch { return vaultFail('corrupt'); }
}

/** Database key of a record. It says nothing about the plain key to a reader without the vault. */
export async function recordId(idKey: CryptoKey, store: RecordStore, plainKey: string): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', idKey, aad(store, plainKey)));
}
