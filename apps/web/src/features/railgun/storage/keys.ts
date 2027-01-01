import { vaultFail } from './errors';
import { IV_BYTES, decrypt, encrypt, headerAad, isBytes, isNewer, randomBytes, shape, toHex, utf8 } from './record';

type Bytes = Uint8Array<ArrayBuffer>;

/** `vault` store, key `header`. The only record that is readable without the passphrase: it holds no address and no count. */
export interface VaultHeader {
  readonly f: 1;
  readonly kdf: 'PBKDF2-SHA256';
  readonly iter: number;
  readonly salt: Bytes;
  readonly vaultId: Bytes;
  readonly iv: Bytes;
  readonly wrapped: Bytes;
}

export interface VaultKeys {
  readonly vaultIdHex: string;
  /** App records and the manifest. */
  readonly enc: CryptoKey;
  /** Record ids and the anchor tag. */
  readonly id: CryptoKey;
  /** Provider payloads. */
  readonly seal: CryptoKey;
  /** A fresh copy of a 32-byte secret that leaves the vault: the worker store key, or the provider's content key. */
  secret(purpose: 'engine-store' | 'content-key'): Promise<Bytes>;
}

/** OWASP guidance for PBKDF2-HMAC-SHA256, as in packages/ux-vault. Also the lower bound: a changed header cannot make guessing cheaper. */
export const KDF_ITERATIONS = 600_000;
/** Upper bound, so a changed header cannot make unlocking hang. */
const MAX_ITERATIONS = 2_000_000;
export const SALT_BYTES = 16;
const VAULT_ID_BYTES = 16;
const ROOT_BYTES = 32;
export const TAG_KEY_BYTES = 32;
const MIN_PASSPHRASE = 10;
const MAX_PASSPHRASE = 1024;
/** Typed UTF-16 units that are normalized at all. A long passphrase in decomposed form is several times longer. */
const MAX_TYPED = 8 * MAX_PASSPHRASE;

export const iterationsAllowed = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= KDF_ITERATIONS && v <= MAX_ITERATIONS;

const sizeAllowed = (text: string): boolean => { const n = [...text].length; return n >= MIN_PASSPHRASE && n <= MAX_PASSPHRASE; };

/**
 * NFKC form with 10 to 1024 code points, or null. For opening: any spelling with the same form gives the same key, so the
 * typed length does not matter (a phone may turn three dots into one character).
 */
export function passphraseForUnlock(raw: unknown): string | null {
  const text = typeof raw === 'string' && raw.length <= MAX_TYPED ? raw.normalize('NFKC') : '';
  return sizeAllowed(text) ? text : null;
}

/** The same for a new passphrase, which also needs 10 to 1024 code points as typed. */
export function normalizePassphrase(raw: unknown): string | null {
  const text = passphraseForUnlock(raw);
  return text !== null && sizeAllowed(raw as string) ? text : null;
}

/** PBKDF2-HMAC-SHA-256 to a non-extractable AES-256-GCM key. The passphrase bytes are overwritten after the import. */
export async function passphraseKey(normalized: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
  const raw = utf8(normalized);
  try {
    const base = await crypto.subtle.importKey('raw', raw, 'PBKDF2', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    raw.fill(0);
  }
}

/** Keys below the root key. Overwrites `root`. */
async function deriveKeys(root: Bytes, vaultId: Bytes): Promise<VaultKeys> {
  try {
    const base = await crypto.subtle.importKey('raw', root, 'HKDF', false, ['deriveBits', 'deriveKey']);
    const hkdf = (purpose: string): HkdfParams => ({ name: 'HKDF', hash: 'SHA-256', salt: vaultId, info: utf8(`ghostpay.railgun/v1/${purpose}`) });
    const aes = (purpose: string): Promise<CryptoKey> => crypto.subtle.deriveKey(hkdf(purpose), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const [enc, seal, id] = await Promise.all([
      aes('app-enc'), aes('journal-seal'),
      crypto.subtle.deriveKey(hkdf('app-id'), base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']),
    ]);
    return { vaultIdHex: toHex(vaultId), enc, id, seal, secret: async (purpose) => new Uint8Array(await crypto.subtle.deriveBits(hkdf(purpose), base, 256)) };
  } finally {
    root.fill(0);
  }
}

/** A new root key wrapped with `passphrase`. @throws RailgunVaultError `weak-passphrase`. */
export async function createHeader(passphrase: string): Promise<{ readonly header: VaultHeader; readonly keys: VaultKeys }> {
  const text = normalizePassphrase(passphrase) ?? vaultFail('weak-passphrase');
  const [salt, vaultId, root] = [randomBytes(SALT_BYTES), randomBytes(VAULT_ID_BYTES), randomBytes(ROOT_BYTES)];
  const kek = await passphraseKey(text, salt, KDF_ITERATIONS);
  const { iv, ct } = await encrypt(kek, root, headerAad(KDF_ITERATIONS, toHex(salt), toHex(vaultId)));
  return { header: { f: 1, kdf: 'PBKDF2-SHA256', iter: KDF_ITERATIONS, salt, vaultId, iv, wrapped: ct }, keys: await deriveKeys(root, vaultId) };
}

function parseHeader(v: unknown): VaultHeader {
  if (isNewer(v)) vaultFail('newer-version');
  const h = shape(v, ['f', 'kdf', 'iter', 'salt', 'vaultId', 'iv', 'wrapped']);
  if (h === null || h.f !== 1 || h.kdf !== 'PBKDF2-SHA256' || !iterationsAllowed(h.iter) || !isBytes(h.salt, SALT_BYTES) || !isBytes(h.vaultId, VAULT_ID_BYTES) ||
    !isBytes(h.iv, IV_BYTES) || !isBytes(h.wrapped, ROOT_BYTES + 16)) return vaultFail('corrupt');
  return h as unknown as VaultHeader;
}

/**
 * Opens a stored header. The bounds are checked before any key is derived.
 * @throws RailgunVaultError `corrupt`, `newer-version`, `unavailable` or `wrong-passphrase` (which a changed header also gives).
 */
export async function unlockHeader(stored: unknown, passphrase: string): Promise<VaultKeys> {
  const h = parseHeader(stored);
  const text = passphraseForUnlock(passphrase) ?? vaultFail('wrong-passphrase');
  const kek = await passphraseKey(text, h.salt, h.iter);
  const root = await decrypt(kek, h.iv, h.wrapped, headerAad(h.iter, toHex(h.salt), toHex(h.vaultId)));
  return deriveKeys(root ?? vaultFail('wrong-passphrase'), h.vaultId);
}
