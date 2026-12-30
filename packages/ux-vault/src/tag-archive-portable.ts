import { parseStrictJson } from '@ghostpay/invoice-schema';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { PortableVaultError, type PortableErrorConstructor, type PortableMessageDescriptor as MessageDescriptor } from './portable-errors.js';
import { createKeystoreApi } from './keystore-portable.js';


/**
 * Feature 4: encrypted local client tags.
 *
 * - Keys: HKDF-SHA-256 over the viewing key with a random per-profile salt and distinct `info` strings produce a
 *   non-extractable AES-256-GCM key and a separate non-extractable HMAC-SHA-256 key. The viewing key is never used as a
 *   key directly.
 * - Records: AES-GCM with a fresh 96-bit IV per write; the AAD binds the schema version, chain id, record id AND lookup
 *   token, so ciphertext cannot be spliced from one record into another (S3-16), and `find` also checks that the decrypted
 *   address is the one asked for. METADATA IS IN THE CLEAR: record count, chain id, record id, lookup token, IV and the
 *   created/updated times are readable by anything that can read this origin's IndexedDB; only the payload is encrypted. The lookup token is
 *   HMAC(chainId || stealth address), so no raw address or unkeyed hash is stored.
 * - The unlocked CryptoKeys live in this object only; `lock()` drops them. Nothing is sent over the network.
 * - Unlocked keys belong to the seller keys that were loaded when `unlock` started (L1-04): once those are wiped or
 *   replaced the vault reads as locked, drops its keys on the next use, and refuses to commit a pending write.
 */
export interface TagPayload {
  readonly stealthAddress: string;
  /** `blockHash:logIndex` of the announcement (the scanner does not retain transaction hashes). */
  readonly announcementId: string;
  readonly logIndex: number;
  readonly clientLabel: string;
  readonly invoiceLabel?: string;
  readonly notes?: string;
}


/** A decrypted tag with the (non-secret) timestamps needed for backup and merge. */
export interface TagSnapshotEntry {
  readonly chainId: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly payload: TagPayload;
}


export interface ArchiveContents {
  readonly createdAt: number;
  readonly keyVersion: number;
  readonly records: readonly TagSnapshotEntry[];
  /** chain id -> encrypted reconciliation vault text (opaque here). */
  readonly history: Readonly<Record<string, string>>;
}


export interface ArchiveOptions {
  /** scrypt cost; production uses 2^17 (the default). Only tests lower it. */
  readonly N?: number;
}

/**
 * Feature 4: encrypted tag archive (`.gpa`).
 *
 *   "GPA1" | u8 kdf (1 = scrypt) | u8 log2(N) | u8 r | u8 p | salt(16) | iv(12) | AES-256-GCM ciphertext || tag(16)
 *   AAD = everything before the iv (magic, kdf id, kdf parameters, salt).
 *
 * The key is derived from a passphrase with the same scrypt profile as the seller keystore (N=2^17, r=8, p=1), a fresh
 * random salt and IV per archive, so each archive has its own key and IV. The archive holds decrypted tag payloads
 * (re-encrypted under the archive key); it never holds the viewing key, and lookup tokens are regenerated on import.
 * An optional `history` map carries the already-encrypted reconciliation (scan history) vault texts, one per chain id.
 * No compression is used, so there is no decompression amplification; file size and record count are capped.
 */
const ARCHIVE_MAGIC = 'GPA1';

const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;

const MAX_ARCHIVE_RECORDS = 100_000;

const KDF_SCRYPT = 1;

const HEADER = 4 + 1 + 3 + 16;

const IV_LEN = 12;

const MIN_N = 1 << 14;

const MAX_N = 1 << 18;

const MAX_R = 8;

const MAX_P = 2;

const BAD: MessageDescriptor = { key: 'error.tagArchive.invalidFile' };

const NEWER: MessageDescriptor = { key: 'error.tagArchive.thisArchiveWasMadeByANewerGhostPayAndCannot' };

/** A later archive version is written under a later magic. `GPA0` and any other magic are not a version of this format. */
const NEWER_MAGIC = /^GPA[2-9]$/;

/**
 * Public GPA1 preflight. Bound the length and parameters without copying ciphertext or deriving a key. A later magic
 * (GPA2 to GPA9) is reported as a newer version before anything else is read: a later layout may change every other byte.
 */
export function inspectTagArchiveHeader(bytes: Uint8Array, UserFacingError: PortableErrorConstructor = PortableVaultError) {
  if (!(bytes instanceof Uint8Array)) throw new UserFacingError(BAD);
  if (bytes.byteLength >= 4 && NEWER_MAGIC.test(new TextDecoder().decode(bytes.subarray(0, 4)))) throw new UserFacingError(NEWER);
  if (bytes.byteLength > MAX_ARCHIVE_BYTES || bytes.byteLength < HEADER + IV_LEN + 16) throw new UserFacingError(BAD);
  if (new TextDecoder().decode(bytes.subarray(0, 4)) !== ARCHIVE_MAGIC || bytes[4] !== KDF_SCRYPT) throw new UserFacingError(BAD);
  const log2N = bytes[5] as number; const r = bytes[6] as number; const p = bytes[7] as number;
  if (log2N < Math.log2(MIN_N) || log2N > Math.log2(MAX_N) || r < 1 || r > MAX_R || p < 1 || p > MAX_P) throw new UserFacingError(BAD);
  return { version: 1, bytes: bytes.byteLength, kdf: 'scrypt', N: 2 ** log2N, r, p, cipher: 'AES-256-GCM' };
}

/** Local labels use the same payload checks in lean builds without pulling in the archive codec. */
export function createTagPayloadValidator(UserFacingError: PortableErrorConstructor = PortableVaultError) {
  const MAX_LABEL = 200;

  const MAX_NOTES = 2000;

  /** An optional text field: absent, or a string that is trimmed and bounded like the client label (I-3); blank means absent. */
  function optionalText(value: unknown, max: number): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') throw new UserFacingError({ key: 'error.tags.invoiceLabelAndNotesMustBeText' });
    const clean = value.trim();
    if (clean.length > max) throw new UserFacingError({ key: 'error.tags.labelOrNotesTooLong' });
    return clean === '' ? undefined : clean;
  }

  /** Validates a payload from the UI, storage or an archive; every field is checked by type, since archives are untrusted JSON. */
  function validatePayload(p: TagPayload): TagPayload {
    const label = typeof p.clientLabel === 'string' ? p.clientLabel.trim() : '';
    if (label === '' || label.length > MAX_LABEL) throw new UserFacingError({ key: 'error.tags.labelLength', values: { maximum: String(MAX_LABEL) } });
    if (typeof p.stealthAddress !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(p.stealthAddress)) throw new UserFacingError({ key: 'error.tags.invalidStealthAddress' });
    if (typeof p.announcementId !== 'string' || !/^0x[0-9a-fA-F]{64}:\d{1,9}$/.test(p.announcementId)) throw new UserFacingError({ key: 'error.tags.invalidAnnouncementId' });
    if (!Number.isSafeInteger(p.logIndex) || p.logIndex < 0) throw new UserFacingError({ key: 'error.tags.invalidLogIndex' });
    const invoiceLabel = optionalText(p.invoiceLabel, MAX_LABEL);
    const notes = optionalText(p.notes, MAX_NOTES);
    return {
      stealthAddress: p.stealthAddress.toLowerCase(),
      announcementId: p.announcementId.toLowerCase(),
      logIndex: p.logIndex,
      clientLabel: label,
      ...(invoiceLabel === undefined ? {} : { invoiceLabel }),
      ...(notes === undefined ? {} : { notes }),
    };
  }
  return validatePayload;
}

/** Existing GPA1 codec; the same validation and authentication path is used in the browser and CLI. */
export function createTagArchiveApi(UserFacingError: PortableErrorConstructor = PortableVaultError) {
const {DEFAULT_SCRYPT,passphraseProblemMessage}=createKeystoreApi(UserFacingError);

const validatePayload = createTagPayloadValidator(UserFacingError);

const AUTH: MessageDescriptor = { key: 'error.tagArchive.authentication' };


function subtle(): SubtleCrypto {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (s === undefined) throw new UserFacingError({ key: 'error.tagArchive.thisBrowserHasNoWebCryptoSupport' });
  return s;
}


async function derive(pass: string, salt: Uint8Array, N: number, r: number, p: number): Promise<CryptoKey> {
  const passBytes = utf8ToBytes(pass.normalize('NFKC'));
  let raw: Uint8Array | undefined;
  try {
    raw = await scryptAsync(passBytes, salt, { N, r, p, dkLen: 32, maxmem: 2 ** 29 });
    return await subtle().importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  } finally {
    // Only these owned byte buffers can be overwritten; the caller's immutable passphrase string cannot be erased.
    passBytes.fill(0);
    raw?.fill(0);
  }
}


function header(N: number, r: number, p: number, salt: Uint8Array): Uint8Array<ArrayBuffer> {
  const h = new Uint8Array(HEADER);
  h.set(utf8ToBytes(ARCHIVE_MAGIC), 0);
  h[4] = KDF_SCRYPT; h[5] = Math.log2(N); h[6] = r; h[7] = p;
  h.set(salt, 8);
  return h;
}


const ALLOWED_PAYLOAD_KEYS = new Set(['stealthAddress', 'announcementId', 'logIndex', 'clientLabel', 'invoiceLabel', 'notes']);

function validateHistory(hist: unknown): Record<string, string> {
  if (typeof hist !== 'object' || hist === null || Array.isArray(hist)) throw new UserFacingError(BAD);
  const history: Record<string, string> = {};
  for (const [k, v] of Object.entries(hist)) {
    if (!/^[1-9]\d{0,9}$/.test(k) || typeof v !== 'string') throw new UserFacingError(BAD);
    history[k] = v;
  }
  return history;
}

/** Encrypts archive contents under a passphrase. Throws on a weak passphrase or out-of-cap contents. */
async function encodeArchive(contents: ArchiveContents, passphrase: string, options: ArchiveOptions = {}): Promise<Uint8Array<ArrayBuffer>> {
  const rawContents: unknown = contents;
  if (
    typeof rawContents !== 'object'
    || rawContents === null
    || Array.isArray(rawContents)
    || !Array.isArray((rawContents as { readonly records?: unknown }).records)
  ) {
    throw new UserFacingError(BAD);
  }
  const problem = passphraseProblemMessage(passphrase);
  if (problem !== undefined) throw new UserFacingError(problem);
  const rawOptions: unknown = options;
  if (typeof rawOptions !== 'object' || rawOptions === null || Array.isArray(rawOptions)) {
    throw new UserFacingError({ key: 'error.tagArchive.invalidScryptCost' });
  }
  const N = options.N ?? DEFAULT_SCRYPT.N;
  if (!Number.isInteger(N) || N < MIN_N || N > MAX_N || (N & (N - 1)) !== 0) throw new UserFacingError({ key: 'error.tagArchive.invalidScryptCost' });
  const rawRecords = contents.records;
  const recordCount = rawRecords.length;
  if (recordCount > MAX_ARCHIVE_RECORDS) throw new UserFacingError({ key: 'error.tagArchive.capacity', values: { maximum: String(MAX_ARCHIVE_RECORDS) } });
  const normalizedRecords: { chainId: number; createdAt: number; updatedAt: number; payload: TagPayload }[] = [];
  for (let i = 0; i < recordCount; i++) {
    if (!Object.hasOwn(rawRecords, i)) throw new UserFacingError(BAD);
    const e: unknown = rawRecords[i];
    if (typeof e !== 'object' || e === null || Array.isArray(e)) throw new UserFacingError(BAD);
    const entry = e as { readonly chainId?: unknown; readonly createdAt?: unknown; readonly updatedAt?: unknown; readonly payload?: unknown };
    const chainId = time(entry.chainId);
    if (chainId < 1) throw new UserFacingError(BAD);
    // Older local records can predate a clock rollback. Validate both values before taking the later one.
    const createdAt = time(entry.createdAt);
    const updatedAt = Math.max(createdAt, time(entry.updatedAt));
    const pay = entry.payload;
    if (typeof pay !== 'object' || pay === null || Array.isArray(pay)) throw new UserFacingError(BAD);
    if (Object.keys(pay).some((k) => !ALLOWED_PAYLOAD_KEYS.has(k))) throw new UserFacingError(BAD);
    let payload: TagPayload;
    try { payload = validatePayload(pay as TagPayload); } catch { throw new UserFacingError(BAD); }
    normalizedRecords.push({ chainId, createdAt, updatedAt, payload });
  }
  const history = validateHistory(contents.history);
  const body = utf8ToBytes(JSON.stringify({
    version: 1,
    createdAt: time(contents.createdAt),
    keyVersion: time(contents.keyVersion),
    records: normalizedRecords,
    history,
  })) as Uint8Array<ArrayBuffer>;
  try {
    if (body.byteLength + HEADER + IV_LEN + 16 > MAX_ARCHIVE_BYTES) throw new UserFacingError({ key: 'error.tagArchive.thisArchiveWouldExceedThe20MBLimit' });
    const webCrypto = subtle();
    const rng = (globalThis as { crypto?: Partial<Crypto> }).crypto;
    if (typeof rng?.getRandomValues !== 'function') throw new UserFacingError({ key: 'error.tagArchive.thisBrowserHasNoWebCryptoSupport' });
    const salt = new Uint8Array(16); rng.getRandomValues(salt);
    const iv = new Uint8Array(IV_LEN); rng.getRandomValues(iv);
    const h = header(N, DEFAULT_SCRYPT.r, DEFAULT_SCRYPT.p, salt);
    const key = await derive(passphrase, salt, N, DEFAULT_SCRYPT.r, DEFAULT_SCRYPT.p);
    const ct = new Uint8Array(await webCrypto.encrypt({ name: 'AES-GCM', iv, additionalData: h, tagLength: 128 }, key, body));
    const out = new Uint8Array(HEADER + IV_LEN + ct.byteLength);
    out.set(h, 0); out.set(iv, HEADER); out.set(ct, HEADER + IV_LEN);
    return out;
  } finally {
    body.fill(0);
  }
}


function rec(v: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new UserFacingError(BAD);
  const actual = Object.keys(v).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) throw new UserFacingError(BAD);
  return v as Record<string, unknown>;
}

function time(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new UserFacingError(BAD);
  return v;
}


function parseHeader(bytes: Uint8Array): { N: number; r: number; p: number; salt: Uint8Array; iv: Uint8Array; ct: Uint8Array; aad: Uint8Array<ArrayBuffer> } {
  const { N, r, p } = inspectTagArchiveHeader(bytes, UserFacingError);
  return { N, r, p, salt: bytes.slice(8, HEADER), iv: bytes.slice(HEADER, HEADER + IV_LEN), ct: bytes.slice(HEADER + IV_LEN), aad: bytes.slice(0, HEADER) };
}


/** Strict validation, including timestamp order, for ordinary reads and verification of new output. */
function decodeArchive(bytes: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<ArchiveContents> {
  return readArchive(bytes, passphrase, 'strict', signal);
}

/** For restore only. Historical GPA1 writers could save an edit before creation when the system clock moved back. */
function decodeArchiveForRecovery(bytes: Uint8Array, passphrase: string, signal?: AbortSignal): Promise<ArchiveContents> {
  return readArchive(bytes, passphrase, 'recover-clock-rollback', signal);
}

async function readArchive(bytes: Uint8Array, passphrase: string, dates: 'strict' | 'recover-clock-rollback', signal?: AbortSignal): Promise<ArchiveContents> {
  const isAborted = (): boolean => signal?.aborted === true;
  if (isAborted()) throw new UserFacingError({ key: 'error.tagArchive.importCancelled' });
  const h = parseHeader(bytes);
  if (typeof passphrase !== 'string') throw new UserFacingError(AUTH);
  const key = await derive(passphrase, h.salt, h.N, h.r, h.p);
  if (isAborted()) throw new UserFacingError({ key: 'error.tagArchive.importCancelled' });
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: h.iv as Uint8Array<ArrayBuffer>, additionalData: h.aad, tagLength: 128 }, key, h.ct as Uint8Array<ArrayBuffer>));
  } catch {
    throw new UserFacingError(AUTH);
  }
  try {
    const parsed = parseStrictJson(new TextDecoder('utf-8', { fatal: true }).decode(plain));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new UserFacingError(BAD);
    // The authenticated version comes first: a later version may change the field set, which is not a damaged file.
    const version = (parsed as Record<string, unknown>)['version'];
    if (typeof version !== 'number' || !Number.isSafeInteger(version)) throw new UserFacingError(BAD);
    if (version > 1) throw new UserFacingError(NEWER);
    if (version !== 1) throw new UserFacingError(BAD);
    const doc = rec(parsed, ['version', 'createdAt', 'keyVersion', 'records', 'history']);
    const list = doc['records'];
    if (!Array.isArray(list) || list.length > MAX_ARCHIVE_RECORDS) throw new UserFacingError(BAD);
    const records: TagSnapshotEntry[] = list.map((raw: unknown) => {
      const e = rec(raw, ['chainId', 'createdAt', 'updatedAt', 'payload']);
      const chainId = time(e['chainId']);
      if (chainId < 1) throw new UserFacingError(BAD);
      const createdAt = time(e['createdAt']);
      let updatedAt = time(e['updatedAt']);
      if (updatedAt < createdAt) {
        if (dates !== 'recover-clock-rollback') throw new UserFacingError(BAD);
        updatedAt = createdAt;
      }
      const pay = e['payload'];
      if (typeof pay !== 'object' || pay === null || Array.isArray(pay)) throw new UserFacingError(BAD);
      if (Object.keys(pay).some((k) => !ALLOWED_PAYLOAD_KEYS.has(k))) throw new UserFacingError(BAD);
      let payload: TagPayload;
      try { payload = validatePayload(pay as TagPayload); } catch { throw new UserFacingError(BAD); }
      return { chainId, createdAt, updatedAt, payload };
    });
    const history = validateHistory(doc['history']);
    return { createdAt: time(doc['createdAt']), keyVersion: time(doc['keyVersion']), records, history };
  } catch (e) {
    if (e instanceof UserFacingError) throw e;
    throw new UserFacingError(BAD);
  } finally {
    plain.fill(0);
  }
}
  function inspectArchive(bytes: Uint8Array) { return inspectTagArchiveHeader(bytes, UserFacingError); }
  return { ARCHIVE_MAGIC, MAX_ARCHIVE_BYTES, MAX_ARCHIVE_RECORDS, validatePayload, encodeArchive, decodeArchive, decodeArchiveForRecovery, inspectArchive };
}
