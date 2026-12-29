import { decodeMetaAddress } from '@ghostpay/core-crypto';
import { canonicalize, parseStrictJson } from '@ghostpay/invoice-schema';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { createKeystoreApi } from './keystore-portable.js';
import {
  PortableVaultError,
  type PortableErrorConstructor,
  type PortableMessageDescriptor as MessageDescriptor,
  type PortableMessageKey,
} from './portable-errors.js';

/**
 * Spec 19 (`docs/specs/19-backup-inventory-v1-format.md`) encrypted backup inventory codec and
 * ephemeral-session recovery verifier. Pure browser + Node portable (zero `node:*` imports).
 */
export const BACKUP_INVENTORY_FORMAT = 'ghostpay-backup-inventory-v1';

export const BACKUP_INVENTORY_DOMAIN = 'GhostPay.backup-inventory.v1';

export const BACKUP_INVENTORY_FILENAME = 'ghostpay-backup-inventory.json';

export const BACKUP_INVENTORY_SESSION_PROFILES = Object.freeze(['standard', 'tor-ephemeral'] as const);

export type BackupSessionProfile = (typeof BACKUP_INVENTORY_SESSION_PROFILES)[number];

export const BACKUP_INVENTORY_KINDS = Object.freeze([
  'seller-keystore-v1',
  'stealth-master-v1',
  'stealth-keypair-v1',
  'stealth-public-v1',
  'reconciliation-vault-v1',
  'tag-archive-v1',
  'payment-journal-v1',
  'sweep-journal-v1',
  'settings-exchange-v1',
] as const);

export type BackupArtifactKind = (typeof BACKUP_INVENTORY_KINDS)[number];

export const BACKUP_INVENTORY_LIMITS = Object.freeze({
  maxFileBytes: 262_144,
  minCiphertextBytes: 18,
  maxCiphertextBytes: 130_560,
  maxEntries: 256,
  maxArtifactBytes: 20_971_520,
  maxNotesLength: 280,
  maxVerifyFiles: 1024,
} as const);

export const BACKUP_INVENTORY_SCRYPT = Object.freeze({ N: 1 << 17, r: 8, p: 1 } as const);

export interface BackupInventoryKdfParams {
  readonly name: 'scrypt';
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly dkLen: 32;
  readonly salt: string;
}

export interface BackupInventoryCipherParams {
  readonly name: 'AES-256-GCM';
  readonly iv: string;
  readonly tagLength: 128;
}

/** Public outer envelope header (all fields except ciphertext, authenticated as AES-GCM AAD). */
export interface BackupInventoryHeader {
  readonly format: typeof BACKUP_INVENTORY_FORMAT;
  readonly version: 1;
  readonly sessionProfile: BackupSessionProfile;
  /** RFC 3339 UTC whole seconds. */
  readonly createdAt: string;
  readonly count: number;
  readonly kdf: BackupInventoryKdfParams;
  readonly cipher: BackupInventoryCipherParams;
}

/** Single inventoried backup artifact entry stored inside the encrypted plaintext body. */
export interface BackupInventoryEntry {
  readonly id: string;
  readonly kind: BackupArtifactKind;
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly required: boolean;
  readonly chainId?: number;
  readonly metaAddress?: string;
}

/** Plaintext backup inventory document (pre-seal and post-open representation). */
export interface BackupInventoryDocument {
  readonly format: typeof BACKUP_INVENTORY_FORMAT;
  readonly version: 1;
  readonly sessionProfile: BackupSessionProfile;
  readonly createdAt: string;
  readonly entries: readonly BackupInventoryEntry[];
  readonly notes?: string;
}

export interface BuildInventoryEntryInput {
  readonly id: string;
  readonly kind: BackupArtifactKind;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly required?: boolean | undefined;
  readonly chainId?: number | undefined;
  readonly metaAddress?: string | undefined;
}

export interface CreateBackupInventoryInput {
  readonly sessionProfile: BackupSessionProfile;
  readonly createdAt: Date | string;
  readonly entries: readonly BackupInventoryEntry[];
  readonly notes?: string | undefined;
}

export interface SealBackupInventoryOptions {
  readonly passphrase: string;
  /** scrypt cost; production uses 2^17 (default). Only tests lower it. */
  readonly N?: number | undefined;
}

export interface OpenedBackupInventory {
  readonly header: BackupInventoryHeader;
  readonly document: BackupInventoryDocument;
}

export type BackupInventoryBlocker =
  | 'tampered-artifact'
  | 'meta-address-mismatch'
  | 'chain-mismatch'
  | 'missing-required-artifact'
  | 'missing-key-backup'
  | 'missing-payment-journal'
  | 'missing-sweep-journal';

export type BackupInventoryVerificationStatus = 'complete' | 'incomplete' | 'tampered' | 'mismatched';

export interface BackupInventoryFileInput {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

export interface BackupInventoryMatchedFile {
  readonly entry: BackupInventoryEntry;
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface BackupInventoryTamperedFile {
  readonly entry: BackupInventoryEntry;
  readonly filename: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;
  readonly expectedByteLength: number;
  readonly actualByteLength: number;
}

export interface BackupInventoryFileDigest {
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export type BackupInventoryExtraFile = BackupInventoryFileDigest;

export interface BackupInventoryVerificationOptions {
  readonly expectedMetaAddress?: string | undefined;
  readonly expectedChainIds?: readonly number[] | undefined;
  readonly requireKeyBackup?: boolean | undefined;
  readonly hasUnresolvedPayments?: boolean | undefined;
  readonly hasUnresolvedSweeps?: boolean | undefined;
}

export interface BackupInventoryVerification {
  readonly ok: boolean;
  readonly status: BackupInventoryVerificationStatus;
  readonly matched: readonly BackupInventoryMatchedFile[];
  readonly missing: readonly BackupInventoryEntry[];
  readonly tampered: readonly BackupInventoryTamperedFile[];
  readonly extra: readonly BackupInventoryExtraFile[];
  readonly blockers: readonly BackupInventoryBlocker[];
}

const MIN_N = 1 << 14;
const MAX_N = 1 << 18;
const MAX_R = 8;
const MAX_P = 2;
const TAG_BYTES = 16;

const OUTER_KEYS = ['format', 'version', 'sessionProfile', 'createdAt', 'count', 'kdf', 'cipher', 'ciphertext'] as const;
const DOC_KEYS = ['format', 'version', 'sessionProfile', 'createdAt', 'entries'] as const;
const ENTRY_BASE_KEYS = ['id', 'kind', 'filename', 'sha256', 'byteLength', 'required'] as const;

const ASCII_JSON = /^[\t\n\r\x20-\x7e]*$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;
const TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256_RE = /^0x[0-9a-f]{64}$/;
const META_LOWER_RE = /^st:eth:0x[0-9a-f]{132}$/;
const LOWER_HEX_RE = /^0x(?:[0-9a-f]{2})+$/;

const KINDS_SET: ReadonlySet<string> = new Set(BACKUP_INVENTORY_KINDS);
const PROFILES_SET: ReadonlySet<string> = new Set(BACKUP_INVENTORY_SESSION_PROFILES);

const INVALID_FILE: MessageDescriptor = { key: 'error.stealthExport.invalidFile' };
const INVALID_RECORD: MessageDescriptor = { key: 'error.stealthExport.invalidRecord' };

function defaultDisplayMessage(message: MessageDescriptor): string {
  return message.key;
}

/** Same backup inventory codec for browser and CLI; the caller controls presentation of fixed diagnostics. */
export function createBackupInventoryApi(
  UserFacingError: PortableErrorConstructor = PortableVaultError,
  displayMessage: (message: MessageDescriptor) => string = defaultDisplayMessage,
) {
  const { passphraseProblemMessage } = createKeystoreApi(UserFacingError, displayMessage);

  function refuse(key: PortableMessageKey, values?: Readonly<Record<string, string>>): never {
    throw new UserFacingError(values === undefined ? { key } : { key, values });
  }

  function invalid(bad: MessageDescriptor): never {
    throw new UserFacingError(bad);
  }

  function guarded<T>(fallback: MessageDescriptor, body: () => T): T {
    try {
      return body();
    } catch (error) {
      if (error instanceof UserFacingError) throw error;
      throw new UserFacingError(fallback);
    }
  }

  function subtle(): SubtleCrypto {
    const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
    if (s === undefined) return refuse('error.stealthExport.noWebCrypto');
    return s;
  }

  function randomSource(): Pick<Crypto, 'getRandomValues'> {
    const source = (globalThis as { crypto?: Partial<Crypto> }).crypto;
    if (typeof source?.getRandomValues !== 'function') return refuse('error.stealthExport.noWebCrypto');
    return source as Pick<Crypto, 'getRandomValues'>;
  }

  function randomBytes(n: number): Uint8Array<ArrayBuffer> {
    const b = new Uint8Array(n);
    randomSource().getRandomValues(b);
    return b;
  }

  function requireWebCrypto(): void {
    subtle();
    randomSource();
  }

  /** scrypt over NFKC passphrase, imported as a non-extractable AES-GCM key; temporary buffers are wiped. */
  async function derive(pass: string, salt: Uint8Array, N: number, r: number, p: number): Promise<CryptoKey> {
    const webCrypto = subtle();
    const passwordBytes = utf8ToBytes(pass.normalize('NFKC'));
    let raw: Uint8Array | undefined;
    try {
      raw = await scryptAsync(passwordBytes, salt, { N, r, p, dkLen: 32, maxmem: 2 ** 29 });
      return await webCrypto.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    } finally {
      passwordBytes.fill(0);
      raw?.fill(0);
    }
  }

  function aad(header: BackupInventoryHeader): Uint8Array<ArrayBuffer> {
    return utf8ToBytes(`${BACKUP_INVENTORY_DOMAIN}\n${canonicalize(header)}`);
  }

  function exportCost(N: number | undefined): number {
    const cost = N === undefined ? BACKUP_INVENTORY_SCRYPT.N : N;
    if (typeof cost !== 'number' || !Number.isInteger(cost) || cost < MIN_N || cost > MAX_N || (cost & (cost - 1)) !== 0) {
      return refuse('error.stealthExport.invalidScryptCost');
    }
    return cost;
  }

  function checkPassphrase(passphrase: unknown): string {
    const problem = passphraseProblemMessage(typeof passphrase === 'string' ? passphrase : '');
    if (problem !== undefined) throw new UserFacingError(problem);
    return passphrase as string;
  }

  function freshEnvelope(N: number): { kdf: BackupInventoryKdfParams; cipher: BackupInventoryCipherParams } {
    const fresh = randomBytes(28);
    return {
      kdf: Object.freeze({
        name: 'scrypt' as const,
        N,
        r: BACKUP_INVENTORY_SCRYPT.r,
        p: BACKUP_INVENTORY_SCRYPT.p,
        dkLen: 32 as const,
        salt: `0x${bytesToHex(fresh.subarray(0, 16))}`,
      }),
      cipher: Object.freeze({
        name: 'AES-256-GCM' as const,
        iv: `0x${bytesToHex(fresh.subarray(16))}`,
        tagLength: 128 as const,
      }),
    };
  }

  // --- strict field validators ---------------------------------------------------------------------------------------

  function exactObject(v: unknown, keys: readonly string[], bad: MessageDescriptor): Record<string, unknown> {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return invalid(bad);
    const actual = Object.keys(v).sort();
    const expected = [...keys].sort();
    if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) return invalid(bad);
    return v as Record<string, unknown>;
  }

  function safeInt(v: unknown, min: number, max: number, bad: MessageDescriptor): number {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) return invalid(bad);
    return v;
  }

  function lowerHex(v: unknown, minBytes: number, maxBytes: number, bad: MessageDescriptor): string {
    if (typeof v !== 'string' || v.length < 2 + 2 * minBytes || v.length > 2 + 2 * maxBytes || !LOWER_HEX_RE.test(v)) {
      return invalid(bad);
    }
    return v;
  }

  function validateTimestampString(v: unknown, bad: MessageDescriptor): string {
    if (typeof v !== 'string' || !TIME_RE.test(v)) return invalid(bad);
    const ms = Date.parse(v);
    if (!Number.isFinite(ms) || new Date(ms).toISOString() !== `${v.slice(0, 19)}.000Z`) return invalid(bad);
    return v;
  }

  function normalizeCreatedAt(v: unknown): string {
    const badTime: MessageDescriptor = { key: 'error.stealthExport.invalidTime' };
    if (v instanceof Date) {
      const ms = v.getTime();
      if (!Number.isFinite(ms)) return invalid(badTime);
      const truncated = new Date(ms - (((ms % 1000) + 1000) % 1000)).toISOString();
      return guarded(badTime, () => validateTimestampString(`${truncated.slice(0, 19)}Z`, badTime));
    }
    return validateTimestampString(v, badTime);
  }

  function validateSessionProfile(v: unknown, bad: MessageDescriptor): BackupSessionProfile {
    if (typeof v !== 'string' || !PROFILES_SET.has(v)) return invalid(bad);
    return v as BackupSessionProfile;
  }

  function validateFilename(v: unknown, bad: MessageDescriptor): string {
    if (typeof v !== 'string' || !FILENAME_RE.test(v) || v.includes('..')) return invalid(bad);
    return v;
  }

  function validateNotes(v: unknown, bad: MessageDescriptor): string {
    if (typeof v !== 'string' || v.length < 1 || v.length > BACKUP_INVENTORY_LIMITS.maxNotesLength || !PRINTABLE_ASCII.test(v)) {
      return invalid(bad);
    }
    return v;
  }

  function validateMetaAddress(v: unknown, bad: MessageDescriptor): string {
    if (typeof v !== 'string' || !META_LOWER_RE.test(v)) return invalid(bad);
    guarded(bad, () => decodeMetaAddress(v));
    return v;
  }

  function validateChainId(v: unknown, bad: MessageDescriptor): number {
    return safeInt(v, 1, Number.MAX_SAFE_INTEGER, bad);
  }

  function validateEntry(v: unknown, bad: MessageDescriptor, chainBad: MessageDescriptor): BackupInventoryEntry {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return invalid(bad);
    const rec = v as Record<string, unknown>;
    const allowed: string[] = [...ENTRY_BASE_KEYS];
    const hasChainKey = Object.prototype.hasOwnProperty.call(rec, 'chainId');
    const hasMetaKey = Object.prototype.hasOwnProperty.call(rec, 'metaAddress');
    if (hasChainKey) allowed.push('chainId');
    if (hasMetaKey) allowed.push('metaAddress');
    exactObject(rec, allowed, bad);

    const id = rec['id'];
    if (typeof id !== 'string' || !ID_RE.test(id)) return invalid(bad);
    const kind = rec['kind'];
    if (typeof kind !== 'string' || !KINDS_SET.has(kind)) return invalid(bad);
    const filename = validateFilename(rec['filename'], bad);
    const digest = rec['sha256'];
    if (typeof digest !== 'string' || !SHA256_RE.test(digest)) return invalid(bad);
    const byteLength = safeInt(rec['byteLength'], 1, BACKUP_INVENTORY_LIMITS.maxArtifactBytes, bad);
    const required = rec['required'];
    if (typeof required !== 'boolean') return invalid(bad);

    const rawChainId = hasChainKey ? rec['chainId'] : undefined;
    const chainId = rawChainId !== undefined ? validateChainId(rawChainId, chainBad) : undefined;
    const rawMetaAddress = hasMetaKey ? rec['metaAddress'] : undefined;
    const metaAddress = rawMetaAddress !== undefined ? validateMetaAddress(rawMetaAddress, bad) : undefined;

    return Object.freeze({
      id,
      kind: kind as BackupArtifactKind,
      filename,
      sha256: digest,
      byteLength,
      required,
      ...(chainId === undefined ? {} : { chainId }),
      ...(metaAddress === undefined ? {} : { metaAddress }),
    });
  }

  function validateKdf(v: unknown, bad: MessageDescriptor): BackupInventoryKdfParams {
    const k = exactObject(v, ['name', 'N', 'r', 'p', 'dkLen', 'salt'], bad);
    if (k['name'] !== 'scrypt' || k['dkLen'] !== 32) return invalid(bad);
    const N = safeInt(k['N'], MIN_N, MAX_N, bad);
    if ((N & (N - 1)) !== 0) return invalid(bad);
    return Object.freeze({
      name: 'scrypt' as const,
      N,
      r: safeInt(k['r'], 1, MAX_R, bad),
      p: safeInt(k['p'], 1, MAX_P, bad),
      dkLen: 32 as const,
      salt: lowerHex(k['salt'], 16, 64, bad),
    });
  }

  function validateCipher(v: unknown, bad: MessageDescriptor): BackupInventoryCipherParams {
    const c = exactObject(v, ['name', 'iv', 'tagLength'], bad);
    if (c['name'] !== 'AES-256-GCM' || c['tagLength'] !== 128) return invalid(bad);
    return Object.freeze({
      name: 'AES-256-GCM' as const,
      iv: lowerHex(c['iv'], 12, 12, bad),
      tagLength: 128 as const,
    });
  }

  function parseOuterText(raw: unknown): unknown {
    if (typeof raw !== 'string') return invalid(INVALID_FILE);
    if (raw.length > BACKUP_INVENTORY_LIMITS.maxFileBytes) return refuse('error.stealthExport.tooLarge');
    if (!ASCII_JSON.test(raw)) return invalid(INVALID_FILE);
    return guarded(INVALID_FILE, () => parseStrictJson(raw));
  }

  function shapedOuter(v: unknown): Record<string, unknown> {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return invalid(INVALID_FILE);
    const f = v as Record<string, unknown>;
    const family = BACKUP_INVENTORY_FORMAT.slice(0, BACKUP_INVENTORY_FORMAT.lastIndexOf('-v') + 2);
    const claimed = f['format'];
    if (
      typeof claimed === 'string' &&
      claimed !== BACKUP_INVENTORY_FORMAT &&
      claimed.startsWith(family) &&
      /^[0-9]+$/.test(claimed.slice(family.length))
    ) {
      return refuse('error.stealthExport.unsupportedVersion');
    }
    if (claimed !== BACKUP_INVENTORY_FORMAT) return invalid(INVALID_FILE);
    const version = f['version'];
    if (typeof version === 'number' && Number.isSafeInteger(version) && version !== 1) {
      return refuse('error.stealthExport.unsupportedVersion');
    }
    if (version !== 1) return invalid(INVALID_FILE);
    return exactObject(f, OUTER_KEYS, INVALID_FILE);
  }

  function parseOuterEnvelope(raw: unknown): { header: BackupInventoryHeader; ciphertext: string } {
    const f = shapedOuter(parseOuterText(raw));
    const sessionProfile = validateSessionProfile(f['sessionProfile'], INVALID_FILE);
    const createdAt = validateTimestampString(f['createdAt'], INVALID_FILE);
    const count = safeInt(f['count'], 1, BACKUP_INVENTORY_LIMITS.maxEntries, INVALID_FILE);
    const kdf = validateKdf(f['kdf'], INVALID_FILE);
    const cipher = validateCipher(f['cipher'], INVALID_FILE);
    const ciphertext = lowerHex(
      f['ciphertext'],
      BACKUP_INVENTORY_LIMITS.minCiphertextBytes,
      BACKUP_INVENTORY_LIMITS.maxCiphertextBytes,
      INVALID_FILE,
    );
    const header: BackupInventoryHeader = Object.freeze({
      format: BACKUP_INVENTORY_FORMAT,
      version: 1 as const,
      sessionProfile,
      createdAt,
      count,
      kdf,
      cipher,
    });
    return { header, ciphertext };
  }

  function validateDenseEntries(rawEntries: readonly unknown[]): BackupInventoryEntry[] {
    const len = rawEntries.length;
    const entries: BackupInventoryEntry[] = [];
    for (let i = 0; i < len; i++) {
      if (!Object.prototype.hasOwnProperty.call(rawEntries, i)) return invalid(INVALID_RECORD);
      entries.push(validateEntry(rawEntries[i], INVALID_RECORD, { key: 'error.stealthExport.invalidChain' }));
    }
    return entries;
  }

  function validateDocument(doc: unknown): BackupInventoryDocument {
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return invalid(INVALID_RECORD);
    const rec = doc as Record<string, unknown>;
    const hasNotesKey = Object.prototype.hasOwnProperty.call(rec, 'notes');
    exactObject(rec, hasNotesKey ? [...DOC_KEYS, 'notes'] : DOC_KEYS, INVALID_RECORD);
    if (rec['format'] !== BACKUP_INVENTORY_FORMAT || rec['version'] !== 1) return invalid(INVALID_RECORD);
    const sessionProfile = validateSessionProfile(rec['sessionProfile'], INVALID_RECORD);
    const createdAt = validateTimestampString(rec['createdAt'], { key: 'error.stealthExport.invalidTime' });
    const rawEntries = rec['entries'];
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) return invalid(INVALID_RECORD);
    if (rawEntries.length > BACKUP_INVENTORY_LIMITS.maxEntries) {
      return refuse('error.stealthExport.tooMany', { maximum: String(BACKUP_INVENTORY_LIMITS.maxEntries) });
    }
    const entries = validateDenseEntries(rawEntries);
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const id = (entries[i] as BackupInventoryEntry).id;
      if (seen.has(id)) return refuse('error.stealthExport.duplicate');
      seen.add(id);
      if (i > 0 && (entries[i - 1] as BackupInventoryEntry).id >= id) return invalid(INVALID_RECORD);
    }
    const rawNotes = hasNotesKey ? rec['notes'] : undefined;
    const notes = rawNotes !== undefined ? validateNotes(rawNotes, INVALID_RECORD) : undefined;
    return Object.freeze({
      format: BACKUP_INVENTORY_FORMAT,
      version: 1 as const,
      sessionProfile,
      createdAt,
      entries: Object.freeze(entries),
      ...(notes === undefined ? {} : { notes }),
    });
  }

  // --- public API ----------------------------------------------------------------------------------------------------

  function sha256Hex(bytes: Uint8Array): string {
    if (!(bytes instanceof Uint8Array)) return invalid(INVALID_RECORD);
    return `0x${bytesToHex(sha256(bytes))}`;
  }

  function buildInventoryEntry(input: BuildInventoryEntryInput): BackupInventoryEntry {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return invalid(INVALID_RECORD);
    const bytes = input.bytes;
    if (!(bytes instanceof Uint8Array)) return invalid(INVALID_RECORD);
    const byteLength = bytes.byteLength;
    if (byteLength === 0) return invalid(INVALID_RECORD);
    if (byteLength > BACKUP_INVENTORY_LIMITS.maxArtifactBytes) return refuse('error.stealthExport.tooLarge');
    const rawRequired = input.required;
    const required = rawRequired === undefined ? true : rawRequired;
    if (typeof required !== 'boolean') return invalid(INVALID_RECORD);

    const candidate: Record<string, unknown> = {
      id: input.id,
      kind: input.kind,
      filename: input.filename,
      sha256: sha256Hex(bytes),
      byteLength,
      required,
    };
    const rawChainId = input.chainId;
    if (rawChainId !== undefined) candidate['chainId'] = rawChainId;
    const rawMetaAddress = input.metaAddress;
    if (rawMetaAddress !== undefined) candidate['metaAddress'] = rawMetaAddress;
    return validateEntry(candidate, INVALID_RECORD, { key: 'error.stealthExport.invalidChain' });
  }

  function createBackupInventory(input: CreateBackupInventoryInput): BackupInventoryDocument {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return invalid(INVALID_RECORD);
    const sessionProfile = validateSessionProfile(input.sessionProfile, INVALID_RECORD);
    const createdAt = normalizeCreatedAt(input.createdAt);
    const rawEntries = input.entries;
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) return invalid(INVALID_RECORD);
    if (rawEntries.length > BACKUP_INVENTORY_LIMITS.maxEntries) {
      return refuse('error.stealthExport.tooMany', { maximum: String(BACKUP_INVENTORY_LIMITS.maxEntries) });
    }
    const validated = validateDenseEntries(rawEntries);
    const sorted = [...validated].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (let i = 1; i < sorted.length; i++) {
      if ((sorted[i - 1] as BackupInventoryEntry).id === (sorted[i] as BackupInventoryEntry).id) {
        return refuse('error.stealthExport.duplicate');
      }
    }
    const rawNotes = input.notes;
    const notes = rawNotes === undefined ? undefined : validateNotes(rawNotes, INVALID_RECORD);
    return Object.freeze({
      format: BACKUP_INVENTORY_FORMAT,
      version: 1 as const,
      sessionProfile,
      createdAt,
      entries: Object.freeze(sorted),
      ...(notes === undefined ? {} : { notes }),
    });
  }

  function inspectBackupInventoryHeader(raw: string): BackupInventoryHeader {
    return parseOuterEnvelope(raw).header;
  }

  async function sealBackupInventory(doc: BackupInventoryDocument, options: SealBackupInventoryOptions): Promise<string> {
    requireWebCrypto();
    const validatedDoc = validateDocument(doc);
    if (typeof options !== 'object' || options === null || Array.isArray(options)) return invalid(INVALID_RECORD);
    const passphrase = checkPassphrase(options.passphrase);
    const N = exportCost(options.N);

    const { kdf, cipher } = freshEnvelope(N);
    const header: BackupInventoryHeader = Object.freeze({
      format: BACKUP_INVENTORY_FORMAT,
      version: 1 as const,
      sessionProfile: validatedDoc.sessionProfile,
      createdAt: validatedDoc.createdAt,
      count: validatedDoc.entries.length,
      kdf,
      cipher,
    });
    const body =
      validatedDoc.notes === undefined
        ? { entries: validatedDoc.entries }
        : { entries: validatedDoc.entries, notes: validatedDoc.notes };
    const plain = utf8ToBytes(canonicalize(body));
    try {
      const ctByteLength = plain.length + TAG_BYTES;
      const shellLength = JSON.stringify({ ...header, ciphertext: '' }, null, 2).length;
      if (
        ctByteLength > BACKUP_INVENTORY_LIMITS.maxCiphertextBytes ||
        shellLength + 2 + 2 * ctByteLength > BACKUP_INVENTORY_LIMITS.maxFileBytes
      ) {
        return refuse('error.stealthExport.tooLarge');
      }
      const key = await derive(passphrase, hexToBytes(kdf.salt.slice(2)), kdf.N, kdf.r, kdf.p);
      const iv = hexToBytes(cipher.iv.slice(2)) as Uint8Array<ArrayBuffer>;
      const ct = new Uint8Array(
        await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad(header), tagLength: 128 }, key, plain),
      );
      return JSON.stringify({ ...header, ciphertext: `0x${bytesToHex(ct)}` }, null, 2);
    } finally {
      plain.fill(0);
    }
  }

  async function openBackupInventory(raw: string, passphrase: string): Promise<OpenedBackupInventory> {
    const { header, ciphertext } = parseOuterEnvelope(raw);
    if (typeof passphrase !== 'string') return refuse('error.stealthExport.wrongPassphraseOrModified');
    const key = await derive(passphrase, hexToBytes(header.kdf.salt.slice(2)), header.kdf.N, header.kdf.r, header.kdf.p);
    let plain: Uint8Array;
    try {
      const iv = hexToBytes(header.cipher.iv.slice(2)) as Uint8Array<ArrayBuffer>;
      plain = new Uint8Array(
        await subtle().decrypt(
          { name: 'AES-GCM', iv, additionalData: aad(header), tagLength: 128 },
          key,
          hexToBytes(ciphertext.slice(2)),
        ),
      );
    } catch {
      return refuse('error.stealthExport.wrongPassphraseOrModified');
    }

    try {
      for (let i = 0; i < plain.length; i++) {
        const b = plain[i] as number;
        if (b < 0x20 || b > 0x7e) return invalid(INVALID_FILE);
      }
      const plainText = guarded(INVALID_FILE, () => new TextDecoder('utf-8', { fatal: true }).decode(plain));
      const parsed = guarded(INVALID_FILE, () => parseStrictJson(plainText));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return invalid(INVALID_FILE);
      const rec = parsed as Record<string, unknown>;
      const hasNotes = Object.prototype.hasOwnProperty.call(rec, 'notes');
      exactObject(rec, hasNotes ? ['entries', 'notes'] : ['entries'], INVALID_FILE);

      const rawEntries = rec['entries'];
      if (!Array.isArray(rawEntries) || rawEntries.length !== header.count) return invalid(INVALID_FILE);
      const entries = rawEntries.map((item) => validateEntry(item, INVALID_FILE, INVALID_FILE));
      for (let i = 1; i < entries.length; i++) {
        if ((entries[i - 1] as BackupInventoryEntry).id >= (entries[i] as BackupInventoryEntry).id) {
          return invalid(INVALID_FILE);
        }
      }
      const notes = hasNotes ? validateNotes(rec['notes'], INVALID_FILE) : undefined;
      const canonicalBody = notes === undefined ? { entries } : { entries, notes };
      if (canonicalize(canonicalBody) !== plainText) return invalid(INVALID_FILE);

      const document: BackupInventoryDocument = Object.freeze({
        format: BACKUP_INVENTORY_FORMAT,
        version: 1 as const,
        sessionProfile: header.sessionProfile,
        createdAt: header.createdAt,
        entries: Object.freeze(entries),
        ...(notes === undefined ? {} : { notes }),
      });
      return Object.freeze({ header, document });
    } finally {
      plain.fill(0);
    }
  }

  /** Matches bytes to inventory claims. This does not open the artifacts or authorize discarding keys or journals. */
  function verifyBackupInventoryFiles(
    doc: BackupInventoryDocument,
    files: readonly BackupInventoryFileInput[],
    options: BackupInventoryVerificationOptions = {},
  ): BackupInventoryVerification {
    return matchSelection(doc, files, options, 'bytes');
  }

  /** Compare caller-computed digests after each file has been read and released. Never trust digests from an inventory as evidence of file possession. */
  function verifyBackupInventoryDigests(
    doc: BackupInventoryDocument,
    files: readonly BackupInventoryFileDigest[],
    options: BackupInventoryVerificationOptions = {},
  ): BackupInventoryVerification {
    return matchSelection(doc, files, options, 'digests');
  }

  function matchSelection(
    doc: BackupInventoryDocument,
    files: readonly unknown[],
    options: BackupInventoryVerificationOptions,
    source: 'bytes' | 'digests',
  ): BackupInventoryVerification {
    const validatedDoc = validateDocument(doc);
    if (!Array.isArray(files)) return invalid(INVALID_RECORD);
    if (files.length > BACKUP_INVENTORY_LIMITS.maxVerifyFiles) {
      return refuse('error.stealthExport.tooMany', { maximum: String(BACKUP_INVENTORY_LIMITS.maxVerifyFiles) });
    }
    if (typeof options !== 'object' || options === null || Array.isArray(options)) return invalid(INVALID_RECORD);

    const rawExpectedMeta = options.expectedMetaAddress;
    const expectedMeta = rawExpectedMeta === undefined ? undefined : validateMetaAddress(rawExpectedMeta, INVALID_RECORD);

    const rawExpectedChainIds = options.expectedChainIds;
    let expectedChains: ReadonlySet<number> | undefined;
    if (rawExpectedChainIds !== undefined) {
      if (!Array.isArray(rawExpectedChainIds)) return refuse('error.stealthExport.invalidChain');
      const set = new Set<number>();
      for (const cid of rawExpectedChainIds) {
        set.add(validateChainId(cid, { key: 'error.stealthExport.invalidChain' }));
      }
      expectedChains = set;
    }

    const rawRequireKeyBackup = options.requireKeyBackup;
    if (rawRequireKeyBackup !== undefined && typeof rawRequireKeyBackup !== 'boolean') {
      return invalid(INVALID_RECORD);
    }
    const rawHasUnresolvedPayments = options.hasUnresolvedPayments;
    if (rawHasUnresolvedPayments !== undefined && typeof rawHasUnresolvedPayments !== 'boolean') {
      return invalid(INVALID_RECORD);
    }
    const rawHasUnresolvedSweeps = options.hasUnresolvedSweeps;
    if (rawHasUnresolvedSweeps !== undefined && typeof rawHasUnresolvedSweeps !== 'boolean') {
      return invalid(INVALID_RECORD);
    }

    type Candidate = { filename: string; sha256: string; byteLength: number; consumed: boolean };
    const supplied = new Map<string, Candidate[]>();
    for (const rawItem of files as readonly unknown[]) {
      if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) return invalid(INVALID_RECORD);
      const item = rawItem as Record<string, unknown>;
      const filename = validateFilename(item['filename'], INVALID_RECORD);
      let digest: string;
      let byteLength: number;
      if (source === 'bytes') {
        const bytes = item['bytes'];
        if (!(bytes instanceof Uint8Array)) return invalid(INVALID_RECORD);
        byteLength = bytes.byteLength;
        if (byteLength > BACKUP_INVENTORY_LIMITS.maxArtifactBytes) return refuse('error.stealthExport.tooLarge');
        digest = sha256Hex(bytes);
      } else {
        const claimed = item['sha256'];
        if (typeof claimed !== 'string' || !SHA256_RE.test(claimed)) return invalid(INVALID_RECORD);
        digest = claimed;
        byteLength = safeInt(item['byteLength'], 0, BACKUP_INVENTORY_LIMITS.maxArtifactBytes, INVALID_RECORD);
      }
      const group = supplied.get(filename) ?? [];
      if (group.some((candidate) => candidate.sha256 === digest)) return refuse('error.stealthExport.duplicate');
      group.push({ filename, sha256: digest, byteLength, consumed: false });
      supplied.set(filename, group);
    }

    // Pass 1: exact (filename, sha256, byteLength) matches first, supporting multiple entries with the same fixed filename.
    const matchedById = new Map<string, BackupInventoryMatchedFile>();
    const unmatchedEntries: BackupInventoryEntry[] = [];
    for (const entry of validatedDoc.entries) {
      const candidate = supplied.get(entry.filename)?.find(
        (f) => !f.consumed && f.sha256 === entry.sha256 && f.byteLength === entry.byteLength,
      );
      if (candidate !== undefined) {
        candidate.consumed = true;
        matchedById.set(
          entry.id,
          Object.freeze({ entry, filename: candidate.filename, sha256: candidate.sha256, byteLength: candidate.byteLength }),
        );
      } else {
        unmatchedEntries.push(entry);
      }
    }

    // Two files may share a fixed export name only when each is independently identified by the inventory.
    for (const group of supplied.values()) {
      if (group.length > 1 && group.some((file) => !file.consumed)) return refuse('error.stealthExport.duplicate');
    }

    // Pass 2: remaining files matching an unmatched entry's filename are flagged as tampered; remaining entries are missing.
    const tampered: BackupInventoryTamperedFile[] = [];
    const missing: BackupInventoryEntry[] = [];
    for (const entry of unmatchedEntries) {
      const candidate = supplied.get(entry.filename)?.[0];
      if (candidate !== undefined && !candidate.consumed) {
        candidate.consumed = true;
        tampered.push(
          Object.freeze({
            entry,
            filename: candidate.filename,
            expectedSha256: entry.sha256,
            actualSha256: candidate.sha256,
            expectedByteLength: entry.byteLength,
            actualByteLength: candidate.byteLength,
          }),
        );
      } else {
        missing.push(entry);
      }
    }

    // Pass 3: remaining supplied files not matching any entry are reported as extra (sorted ascending by filename).
    const extra: BackupInventoryExtraFile[] = [...supplied.values()].flat()
      .filter((f) => !f.consumed)
      .sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
      .map((f) => Object.freeze({ filename: f.filename, sha256: f.sha256, byteLength: f.byteLength }));

    const matched: BackupInventoryMatchedFile[] = [];
    for (const entry of validatedDoc.entries) {
      const found = matchedById.get(entry.id);
      if (found !== undefined) matched.push(found);
    }

    // Policy & consistency blockers
    const blockers: BackupInventoryBlocker[] = [];
    if (tampered.length > 0) blockers.push('tampered-artifact');

    const metaAddresses = new Set<string>();
    for (const entry of validatedDoc.entries) {
      if (entry.metaAddress !== undefined) metaAddresses.add(entry.metaAddress);
    }
    const metaMismatch =
      metaAddresses.size > 1 || (expectedMeta !== undefined && [...metaAddresses].some((m) => m !== expectedMeta));
    if (metaMismatch) blockers.push('meta-address-mismatch');

    const chainMismatch =
      expectedChains !== undefined &&
      validatedDoc.entries.some((entry) => entry.chainId !== undefined && !expectedChains.has(entry.chainId));
    if (chainMismatch) blockers.push('chain-mismatch');

    if (missing.some((entry) => entry.required)) blockers.push('missing-required-artifact');

    const requireKey = rawRequireKeyBackup === true || validatedDoc.sessionProfile === 'tor-ephemeral';
    const hasVerifiedKey = matched.some((m) => m.entry.kind === 'seller-keystore-v1' || m.entry.kind === 'stealth-master-v1');
    if (requireKey && !hasVerifiedKey) blockers.push('missing-key-backup');

    if (rawHasUnresolvedPayments === true && !matched.some((m) => m.entry.kind === 'payment-journal-v1')) {
      blockers.push('missing-payment-journal');
    }
    if (rawHasUnresolvedSweeps === true && !matched.some((m) => m.entry.kind === 'sweep-journal-v1')) {
      blockers.push('missing-sweep-journal');
    }

    let status: BackupInventoryVerificationStatus;
    if (tampered.length > 0) status = 'tampered';
    else if (metaMismatch || chainMismatch) status = 'mismatched';
    else if (blockers.length > 0) status = 'incomplete';
    else status = 'complete';

    return Object.freeze({
      ok: blockers.length === 0,
      status,
      matched: Object.freeze(matched),
      missing: Object.freeze(missing),
      tampered: Object.freeze(tampered),
      extra: Object.freeze(extra),
      blockers: Object.freeze(blockers),
    });
  }

  return {
    BACKUP_INVENTORY_FORMAT,
    BACKUP_INVENTORY_DOMAIN,
    BACKUP_INVENTORY_FILENAME,
    BACKUP_INVENTORY_SESSION_PROFILES,
    BACKUP_INVENTORY_KINDS,
    BACKUP_INVENTORY_LIMITS,
    BACKUP_INVENTORY_SCRYPT,
    sha256Hex,
    buildInventoryEntry,
    createBackupInventory,
    inspectBackupInventoryHeader,
    sealBackupInventory,
    openBackupInventory,
    verifyBackupInventoryDigests,
    verifyBackupInventoryFiles,
  };
}

const DEFAULT_BACKUP_INVENTORY_API = createBackupInventoryApi();

export const {
  sha256Hex,
  buildInventoryEntry,
  createBackupInventory,
  inspectBackupInventoryHeader,
  sealBackupInventory,
  openBackupInventory,
  verifyBackupInventoryDigests,
  verifyBackupInventoryFiles,
} = DEFAULT_BACKUP_INVENTORY_API;
