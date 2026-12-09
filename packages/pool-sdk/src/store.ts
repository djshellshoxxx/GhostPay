import { hkdf } from '@noble/hashes/hkdf.js';
import { scrypt } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { SecretBox, type RandomSource } from '@ghostpay/secret-box';
import { getAddress, type Address } from 'viem';
import { assertPoolChain } from './chain.js';
import { fail } from './errors.js';
import { MAX_TREE_DEPTH, MAX_VALUE, SNARK_SCALAR_FIELD } from './field.js';
import { deriveNoteSecrets, type Note, type WithSeed } from './notes.js';

/** Persistable note metadata. Contains NO secrets: nullifier and secret are re-derived from the seed. */
export interface NoteRecord {
  readonly chainId: number;
  readonly pool: Address;
  readonly index: number;
  readonly value: string;
  readonly label: string;
  readonly leafIndex?: number;
  readonly spent: boolean;
}

/** Strips secrets from a note. */
export function toRecord(n: Note): NoteRecord {
  return { chainId: n.chainId, pool: n.pool, index: n.index, value: n.value.toString(), label: n.label.toString(), ...(n.leafIndex === undefined ? {} : { leafIndex: n.leafIndex }), spent: n.spent === true };
}

/** Re-derives secrets for stored records (SP-SDK-1). */
export function restoreNotes(withSeed: WithSeed, records: readonly NoteRecord[]): Note[] {
  // FSS-2: records may come from app storage rather than openNotes; apply the same v1 schema and fail closed, typed.
  if (!Array.isArray(records)) fail('INVALID_INPUT', 'invalid note records');
  let valid: NoteRecord[];
  try {
    valid = Array.from(records as readonly unknown[], validateRecord);
  } catch {
    return fail('INVALID_INPUT', 'invalid note record');
  }
  return valid.map((r) => {
    const s = deriveNoteSecrets(withSeed, r.chainId, r.pool, r.index);
    return { chainId: r.chainId, pool: r.pool, index: r.index, value: BigInt(r.value), label: BigInt(r.label), nullifier: s.nullifier, secret: s.secret, ...(r.leafIndex === undefined ? {} : { leafIndex: r.leafIndex }), spent: r.spent };
  });
}

const STORE_SALT = new TextEncoder().encode('ghostpay/shielded-pool/store/v1');
const AAD = new TextEncoder().encode('ghostpay/pool-notes/v1');

/**
 * Export-only resource bounds. Earlier v1 exports had no record-count, size or seed-length limit, so
 * import must not apply these: every v1 export ever written stays openable (no stranded sole copy).
 * Import checks only what every v1 export satisfied: a 12-byte IV, a 16-byte salt and logN 10..20.
 */
export const MAX_NOTE_RECORDS = 65_536;
/** Characters of a sealed note store; ~260 characters per maximal record, base64-expanded. */
export const MAX_NOTE_STORE_CHARS = 32 * 1024 * 1024;
export const MAX_SEED_BYTES = 1024;
const IV_BYTES = 12;
const SALT_BYTES = 16;

// Standard padded base64, identical to v1 exports, without a Node-only Buffer global.
// Use a loop rather than a spread so larger note stores do not exceed argument limits.
const b64 = (u: Uint8Array): string => {
  let binary = '';
  for (const byte of u) binary += String.fromCharCode(byte);
  return btoa(binary);
};
const unb64 = (s: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(s);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};

async function storeKey(withSeed: WithSeed, usage: KeyUsage[]): Promise<CryptoKey> {
  const raw = withSeed((seed) => hkdf(sha256, seed, STORE_SALT, new Uint8Array(0), 32));
  try {
    return await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, usage);
  } finally {
    raw.fill(0);
  }
}

/**
 * Encrypts note records (AES-256-GCM, key = HKDF of the seed) for storage (SP-SDK-2).
 *
 * @param withSeed Scoped seed accessor, e.g. `(f) => box.use(f)`.
 * @param rng Test-only RNG override for the nonce.
 * @returns A JSON string safe to put in IndexedDB or a file.
 * @security Confidentiality of note metadata (values, labels) at rest; secrets are never stored.
 */
export async function sealNotes(withSeed: WithSeed, records: readonly NoteRecord[], rng: RandomSource = globalThis.crypto): Promise<string> {
  // Refuse before key derivation or randomness: never seal a store that openNotes would reject,
  // and keep new stores within the export-only bounds.
  if (!Array.isArray(records) || records.length > MAX_NOTE_RECORDS) fail('INVALID_INPUT', 'too many note records');
  let valid: NoteRecord[];
  try {
    valid = Array.from(records, validateRecord);
  } catch {
    return fail('INVALID_INPUT', 'invalid note record');
  }
  const key = await storeKey(withSeed, ['encrypt']);
  const iv = new Uint8Array(IV_BYTES);
  rng.getRandomValues(iv);
  const pt = new TextEncoder().encode(JSON.stringify({ v: 1, records: valid }));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, pt));
  const out = JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) });
  // Export-only size guard: unreachable while MAX_NOTE_RECORDS maximal records fit within it.
  /* c8 ignore next */
  if (out.length > MAX_NOTE_STORE_CHARS) fail('INVALID_INPUT', 'note store too large');
  return out;
}

/**
 * Decrypts and validates a blob from {@link sealNotes}.
 *
 * @throws PoolSdkError `STORE_CORRUPT` on a wrong seed, tampering or malformed content.
 */
export async function openNotes(withSeed: WithSeed, blob: string): Promise<NoteRecord[]> {
  try {
    // No size or count ceiling: earlier v1 exports had none. Work is linear in the caller-held input.
    if (typeof blob !== 'string') throw new Error('type');
    const o = JSON.parse(blob) as { v?: unknown; iv?: unknown; ct?: unknown };
    if (typeof o !== 'object' || o === null || o.v !== 1 || typeof o.iv !== 'string' || typeof o.ct !== 'string') throw new Error('shape');
    const iv = unb64(o.iv);
    if (iv.length !== IV_BYTES) throw new Error('iv');
    const key = await storeKey(withSeed, ['decrypt']);
    const pt = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, unb64(o.ct));
    const inner = JSON.parse(new TextDecoder().decode(pt)) as { v?: unknown; records?: unknown };
    if (typeof inner !== 'object' || inner === null || inner.v !== 1 || !Array.isArray(inner.records)) throw new Error('shape');
    return (inner.records as unknown[]).map(validateRecord);
  } catch {
    return fail('STORE_CORRUPT', 'note store could not be opened');
  }
}

// v1 records are emitted by bigint.toString(); bound length before parsing.
function isCanonicalBoundedDecimal(value: string, max: bigint): boolean {
  return value.length > 0 && value.length <= max.toString().length && !/[^0-9]/.test(value) && (value.length === 1 || value[0] !== '0') && BigInt(value) <= max;
}

function validateRecord(r: unknown): NoteRecord {
  if (typeof r !== 'object' || r === null) throw new Error('record');
  const o = r as Record<string, unknown>;
  const { chainId, pool, index, value, label, leafIndex, spent } = o;
  if (typeof chainId !== 'number' || typeof pool !== 'string' || typeof index !== 'number' || typeof value !== 'string' || typeof label !== 'string' || typeof spent !== 'boolean') throw new Error('record');
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) throw new Error('record');
  if (leafIndex !== undefined && (typeof leafIndex !== 'number' || !Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= 2 ** MAX_TREE_DEPTH)) throw new Error('record');
  assertPoolChain(chainId);
  if (!isCanonicalBoundedDecimal(value, MAX_VALUE) || !isCanonicalBoundedDecimal(label, SNARK_SCALAR_FIELD - 1n)) throw new Error('record');
  return { chainId, pool: getAddress(pool), index, value, label, ...(leafIndex === undefined ? {} : { leafIndex }), spent };
}

/** Fresh random 32-byte pool seed for an SP-PAY payer without GhostPay keys. Caller disposes the box. */
export function createPoolSeed(rng?: RandomSource): SecretBox {
  return SecretBox.random(32, { label: 'pool-seed', ...(rng === undefined ? {} : { rng }) });
}

// Both sides of the v1 backup format must agree on the supported KDF cost.
function isSeedBackupLogN(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 10 && n <= 20;
}

/** scrypt cost for seed export; tests may lower it. */
export interface SeedExportOptions {
  readonly logN?: number;
  readonly rng?: RandomSource;
}

/**
 * Passphrase-encrypts a seed for backup (scrypt + AES-256-GCM).
 *
 * @security Strength is bounded by the passphrase. The output is a bearer secret for all notes.
 */
export async function exportSeedEncrypted(withSeed: WithSeed, passphrase: string, o: SeedExportOptions = {}): Promise<string> {
  // GPZK-06: NFKC like every other passphrase KDF here, so the backup opens whatever form the passphrase is typed in.
  const pass = typeof passphrase === 'string' ? passphrase.normalize('NFKC') : '';
  if (pass.length < 8) fail('INVALID_INPUT', 'passphrase too short');
  const rng = o.rng ?? globalThis.crypto;
  const logN = o.logN ?? 15;
  if (!isSeedBackupLogN(logN)) fail('INVALID_INPUT', 'unsupported seed backup scrypt cost');
  // Match the minimum accepted by deriveNoteSecrets; do not export unusable recovery material.
  const copy = withSeed((seed) => {
    if (seed.length < 16) fail('INVALID_INPUT', 'seed too short');
    // Export-only bound for new backups; import still accepts longer legacy seeds.
    if (seed.length > MAX_SEED_BYTES) fail('INVALID_INPUT', 'seed too long');
    return Uint8Array.from(seed);
  });
  try {
    const salt = new Uint8Array(SALT_BYTES);
    const iv = new Uint8Array(IV_BYTES);
    rng.getRandomValues(salt);
    rng.getRandomValues(iv);
    const raw = scrypt(new TextEncoder().encode(pass), salt, { N: 2 ** logN, r: 8, p: 1, dkLen: 32 });
    let key: CryptoKey;
    try {
      key = await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    } finally {
      raw.fill(0);
    }
    const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, copy);
    return JSON.stringify({ v: 1, logN, salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) });
  } finally {
    copy.fill(0);
  }
}

/** Restores a seed from {@link exportSeedEncrypted}. @throws PoolSdkError `STORE_CORRUPT` on a wrong passphrase or tampering. */
export async function importSeedEncrypted(blob: string, passphrase: string): Promise<SecretBox> {
  try {
    // No size ceiling: earlier v1 exports had no seed-length limit. scrypt cost is bounded by logN and
    // runs only after the fixed salt/IV lengths are confirmed, so input size adds only linear work.
    if (typeof blob !== 'string') throw new Error('type');
    const o = JSON.parse(blob) as { v?: unknown; logN?: unknown; salt?: unknown; iv?: unknown; ct?: unknown };
    if (typeof o !== 'object' || o === null || o.v !== 1 || !isSeedBackupLogN(o.logN) || typeof o.salt !== 'string' || typeof o.iv !== 'string' || typeof o.ct !== 'string') throw new Error('shape');
    // Check fixed v1 lengths before spending scrypt memory/time on the input.
    const salt = unb64(o.salt);
    const iv = unb64(o.iv);
    if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES) throw new Error('shape');
    // GPZK-06: new backups use the NFKC form; backups made before that used the raw string, so try it second.
    const nfkc = passphrase.normalize('NFKC');
    const ct = unb64(o.ct);
    let pt: Uint8Array | undefined;
    for (const form of nfkc === passphrase ? [nfkc] : [nfkc, passphrase]) {
      const raw = scrypt(new TextEncoder().encode(form), salt, { N: 2 ** o.logN, r: 8, p: 1, dkLen: 32 });
      let key: CryptoKey;
      try {
        key = await globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
      } finally {
        raw.fill(0);
      }
      try {
        pt = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, ct));
        break;
      } catch {
        // Authentication failed for this form; the next form (if any) is tried, then STORE_CORRUPT.
      }
    }
    if (pt === undefined) throw new Error('auth');
    try {
      // Seeds under 16 bytes never derived note secrets (deriveNoteSecrets refuses them), so nothing recoverable is lost.
      if (pt.length < 16) throw new Error('seed length');
      return SecretBox.copyOf(pt, { label: 'pool-seed', wipeSource: false });
    } finally {
      pt.fill(0);
    }
  } catch {
    return fail('STORE_CORRUPT', 'seed backup could not be opened');
  }
}
