// Independent browser + Node ESM cryptographic recovery core for GhostPay backup formats.
// Uses only @noble/curves, @noble/hashes, and WebCrypto (crypto.subtle) with pure Uint8Array buffers.
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';

export const PUBLIC_FORMAT = 'ghostpay-stealth-public-v1' as const;
export const KEYPAIR_FORMAT = 'ghostpay-stealth-keypair-v1' as const;
export const MASTER_FORMAT = 'ghostpay-stealth-master-v1' as const;
export const BACKUP_INVENTORY_FORMAT = 'ghostpay-backup-inventory-v1' as const;

export const KEYPAIR_DOMAIN = 'GhostPay.stealth-keypair.v1' as const;
export const MASTER_DOMAIN = 'GhostPay.stealth-master.v1' as const;
export const KEYSTORE_DOMAIN = 'GhostPay.keystore.v1' as const;
export const BACKUP_INVENTORY_DOMAIN = 'GhostPay.backup-inventory.v1' as const;
// Detection only: this utility never opens a payment attempts journal. The value is copied from the app's fixed v1
// journal domain (apps/web/src/lib/attemptJournalPortable.ts); a parity test in test.mjs keeps the two identical.
const PAYMENT_JOURNAL_DOMAIN = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';

export const DERIVATION = 'eip5564-scheme1-adr0001' as const;
export const ARCHIVE_MAGIC = 'GPA1' as const;

export const BACKUP_KEY_KINDS: readonly string[] = Object.freeze([
  'seller-keystore-v1',
  'stealth-master-v1',
]);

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

export type BackupInventoryKind = (typeof BACKUP_INVENTORY_KINDS)[number];

export const LIMITS = Object.freeze({
  publicRecordBytes: 4096,
  keypairFileBytes: 1_048_576,
  masterFileBytes: 8192,
  sellerKeystoreBytes: 8192,
  maxPayments: 1024,
  maxAnnouncementBytes: 16_384,
  tagArchiveBytes: 20 * 1024 * 1024,
  maxTagRecords: 100_000,
  backupInventoryBytes: 262_144,
  maxBackupEntries: 256,
  maxBackupFiles: 1024,
  minBackupCiphertextBytes: 18,
  maxBackupCiphertextBytes: 130_560,
});

const MAX_BLOCK_NUMBER = (1n << 64n) - 1n;
const TAG_BYTES = 16;
const GPA_HEADER_BYTES = 24;
const GPA_IV_BYTES = 12;
const GPA_KDF_SCRYPT = 1;
const MIN_LOG2_N = 14;
const MAX_LOG2_N = 18;
const MAX_R = 8;
const MAX_P = 2;
const MAX_TAG_LABEL = 200;
const MAX_TAG_NOTES = 2000;
const MAX_INVENTORY_NOTES = 280;

const SCOPES = ['single', 'selected', 'all-discovered'] as const;
const SESSION_PROFILES = ['standard', 'tor-ephemeral'] as const;

const RECORD_KEYS = [
  'format',
  'version',
  'schemeId',
  'chainId',
  'stealthAddress',
  'publicKey',
  'ephemeralPublicKey',
  'viewTag',
  'announcement',
  'exportedAt',
] as const;
const LOCATOR_KEYS = ['blockHash', 'blockNumber', 'logIndex'] as const;
const KEYPAIR_KEYS = [
  'format',
  'version',
  'scope',
  'chainId',
  'count',
  'payments',
  'kdf',
  'cipher',
  'ciphertext',
] as const;
const MASTER_KEYS = [
  'format',
  'version',
  'schemeId',
  'derivation',
  'metaAddress',
  'spendingPublicKey',
  'viewingPublicKey',
  'exportedAt',
  'kdf',
  'cipher',
  'ciphertext',
] as const;
const KEYSTORE_KEYS = ['v', 'kdf', 'kdfParams', 'cipher', 'iv', 'meta', 'ciphertext'] as const;
const BACKUP_INVENTORY_KEYS = [
  'format',
  'version',
  'sessionProfile',
  'createdAt',
  'count',
  'kdf',
  'cipher',
  'ciphertext',
] as const;

const ASCII = /^[\t\n\r\x20-\x7e]*$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const RAW_LINES = [
  'GhostPay one-time payment private key',
  'This is a single EVM private key, not a seed phrase or recovery phrase.',
  'It controls only the address below, including any future deposits to it.',
  'Anyone who has this key can spend funds at this address.',
  '',
] as const;

export type RecoveryErrorCode =
  | 'conflict'
  | 'duplicate'
  | 'invalidAnnouncement'
  | 'invalidFile'
  | 'keyDoesNotMatch'
  | 'masterKeysDoNotMatch'
  | 'noWebCrypto'
  | 'notOwned'
  | 'sellerKeysDoNotMatch'
  | 'tooLarge'
  | 'unsupportedScheme'
  | 'unsupportedVersion'
  | 'wrongChain'
  | 'wrongMetaAddress'
  | 'wrongPassphraseOrModified';

const MESSAGES: Readonly<Record<RecoveryErrorCode, string>> = {
  conflict: 'two records share an address with different ephemeral keys',
  duplicate: 'the file contains a duplicate entry',
  invalidAnnouncement: 'the announcement is malformed',
  invalidFile: 'the file is not a valid recovery file',
  keyDoesNotMatch: 'a private key does not control its recorded address',
  masterKeysDoNotMatch: 'the master keys do not match the header public keys',
  noWebCrypto: 'this browser does not provide WebCrypto AES-GCM support',
  notOwned: 'the announcement does not belong to this master key pair',
  sellerKeysDoNotMatch: 'the decrypted seller keys do not match the meta-address and invoice signer in the file',
  tooLarge: 'the file is larger than the format allows',
  unsupportedScheme: 'only ERC-5564 scheme 1 is supported',
  unsupportedVersion: 'this format version is not supported by this reader',
  wrongChain: 'the file is for a different chain',
  wrongMetaAddress: 'the file belongs to a different meta-address',
  wrongPassphraseOrModified: 'wrong passphrase, or the file was modified',
};

/** Fixed-code refusal whose message never contains input or secret material. */
export class RecoveryError extends Error {
  readonly code: RecoveryErrorCode;

  constructor(code: RecoveryErrorCode) {
    super(MESSAGES[code]);
    this.name = 'RecoveryError';
    this.code = code;
  }
}

function fail(code: RecoveryErrorCode): never {
  throw new RecoveryError(code);
}

/** Best-effort in-memory wipe of byte buffers. */
export function wipe(...buffers: readonly (Uint8Array | undefined)[]): void {
  for (const b of buffers) {
    if (b instanceof Uint8Array) b.fill(0);
  }
}

function toOwnedArrayBufferBytes(src: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(src.byteLength));
  out.set(src);
  return out;
}

function subtle(): SubtleCrypto {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (s === undefined) fail('noWebCrypto');
  return s;
}

// --- Types ----------------------------------------------------------------------------------------------------------

export type KeypairScope = (typeof SCOPES)[number];
export type SessionProfile = (typeof SESSION_PROFILES)[number];

export interface Spec18KdfHeader {
  readonly name: 'scrypt';
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly dkLen: 32;
  readonly salt: string;
}

export interface Spec18CipherHeader {
  readonly name: 'AES-256-GCM';
  readonly iv: string;
  readonly tagLength: 128;
}

export interface StealthAnnouncementLocator {
  readonly blockHash: string;
  readonly blockNumber: string;
  readonly logIndex: number;
  readonly transactionHash?: string;
}

export interface StealthPublicRecord {
  readonly format: typeof PUBLIC_FORMAT;
  readonly version: 1;
  readonly schemeId: 1;
  readonly chainId: number;
  readonly stealthAddress: string;
  readonly publicKey: {
    readonly encoding: 'secp256k1-compressed';
    readonly value: string;
  };
  readonly ephemeralPublicKey: string;
  readonly viewTag: string;
  readonly announcement: StealthAnnouncementLocator;
  readonly exportedAt: string;
}

export interface StealthKeypairHeader {
  readonly format: typeof KEYPAIR_FORMAT;
  readonly version: 1;
  readonly scope: KeypairScope;
  readonly chainId: number;
  readonly count: number;
  readonly payments: readonly StealthPublicRecord[];
  readonly kdf: Spec18KdfHeader;
  readonly cipher: Spec18CipherHeader;
}

export interface DecryptedKeypairPayment {
  readonly record: StealthPublicRecord;
  readonly privateKey: Uint8Array;
}

export interface DecryptedKeypairFile {
  readonly header: StealthKeypairHeader;
  readonly payments: readonly DecryptedKeypairPayment[];
  readonly wipe: () => void;
}

export interface StealthMasterHeader {
  readonly format: typeof MASTER_FORMAT;
  readonly version: 1;
  readonly schemeId: 1;
  readonly derivation: typeof DERIVATION;
  readonly metaAddress: string;
  readonly spendingPublicKey: string;
  readonly viewingPublicKey: string;
  readonly exportedAt: string;
  readonly kdf: Spec18KdfHeader;
  readonly cipher: Spec18CipherHeader;
}

export interface DecryptedMasterFile {
  readonly header: StealthMasterHeader;
  readonly spendingKey: Uint8Array;
  readonly viewingKey: Uint8Array;
  readonly wipe: () => void;
}

export interface SellerKeystoreHeader {
  readonly version: 1;
  readonly metaAddress: string;
  readonly spendingPublicKey: string;
  readonly viewingPublicKey: string;
  readonly signer: string;
  readonly kdf: {
    readonly name: 'scrypt';
    readonly N: number;
    readonly r: number;
    readonly p: number;
    readonly salt: string;
  };
  readonly cipher: {
    readonly name: 'AES-256-GCM';
    readonly iv: string;
    readonly tagLength: 128;
  };
}

export interface DecryptedSellerKeystore {
  readonly header: SellerKeystoreHeader;
  readonly spendingKey: Uint8Array;
  readonly viewingKey: Uint8Array;
  readonly wipe: () => void;
}

export interface ParsedRawPrivateKey {
  readonly chainId: number;
  readonly stealthAddress: string;
  readonly privateKey: Uint8Array;
  readonly wipe: () => void;
}

export interface AnnouncementInput {
  readonly schemeId?: number | string;
  readonly ephemeralPublicKey: string;
  readonly stealthAddress: string;
  readonly metadata?: string;
  readonly viewTag?: string;
}

export interface DerivedAnnouncementResult {
  readonly owned: boolean;
  readonly stealthAddress: string;
  readonly publicKey: string;
  readonly ephemeralPublicKey: string;
  readonly derivedViewTag: string;
  readonly announcedViewTag?: string;
  readonly viewTagMatches?: boolean;
  readonly privateKey?: Uint8Array;
  readonly wipe?: () => void;
}

export interface DerivedOwnedPaymentKey {
  readonly owned: true;
  readonly stealthAddress: string;
  readonly publicKey: string;
  readonly ephemeralPublicKey: string;
  readonly derivedViewTag: string;
  readonly announcedViewTag?: string;
  readonly viewTagMatches?: boolean;
  readonly privateKey: Uint8Array;
  readonly wipe: () => void;
}

export interface TagPayload {
  readonly stealthAddress: string;
  readonly announcementId: string;
  readonly logIndex: number;
  readonly clientLabel: string;
  readonly invoiceLabel?: string;
  readonly notes?: string;
}

export interface TagSnapshotEntry {
  readonly chainId: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly payload: TagPayload;
}

export interface TagArchiveHeader {
  readonly version: 1;
  readonly bytes: number;
  readonly kdf: {
    readonly name: 'scrypt';
    readonly N: number;
    readonly r: number;
    readonly p: number;
  };
  readonly cipher: {
    readonly name: 'AES-256-GCM';
    readonly tagLength: 128;
  };
}

export interface DecryptedTagArchive {
  readonly header: TagArchiveHeader;
  readonly createdAt: number;
  readonly keyVersion: number;
  readonly records: readonly TagSnapshotEntry[];
  readonly history: Readonly<Record<string, string>>;
  readonly historyChainIds: readonly string[];
}

export interface BackupInventoryEntry {
  readonly id: string;
  readonly kind: string;
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly required: boolean;
  readonly chainId?: number;
  readonly metaAddress?: string;
}

export interface BackupInventoryHeader {
  readonly format: typeof BACKUP_INVENTORY_FORMAT;
  readonly version: 1;
  readonly sessionProfile: SessionProfile;
  readonly createdAt: string;
  readonly count: number;
  readonly kdf: Spec18KdfHeader;
  readonly cipher: Spec18CipherHeader;
}

export interface OpenedBackupInventory {
  readonly header: BackupInventoryHeader;
  readonly entries: readonly BackupInventoryEntry[];
  readonly notes?: string;
}

export interface BackupFileInput {
  readonly filename: string;
  readonly bytes: Uint8Array;
}

export interface BackupFileDigestInput {
  readonly filename: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export type BackupEntryCheckStatus =
  | 'verified'
  | 'missing'
  | 'size-mismatch'
  | 'hash-mismatch'
  | 'duplicate-input';

export interface BackupEntryCheck {
  readonly id: string;
  readonly kind: string;
  readonly filename: string;
  readonly required: boolean;
  readonly expectedSha256: string;
  readonly expectedByteLength: number;
  readonly actualSha256?: string;
  readonly actualByteLength?: number;
  readonly status: BackupEntryCheckStatus;
  readonly ok: boolean;
  readonly chainId?: number;
  readonly metaAddress?: string;
}

export interface VerifyBackupInventoryOptions {
  readonly requireKeyBackup?: boolean;
  readonly expectedMetaAddress?: string;
  readonly allowExtraFiles?: boolean;
}

export interface BackupInventoryVerificationResult {
  readonly ok: boolean;
  readonly sessionProfile: SessionProfile;
  readonly keyBackupRequired: boolean;
  readonly hasKeyBackupEntry: boolean;
  readonly hasVerifiedKeyBackup: boolean;
  readonly results: readonly BackupEntryCheck[];
  readonly missingRequired: readonly string[];
  readonly missingOptional: readonly string[];
  readonly tampered: readonly string[];
  readonly extraFiles: readonly string[];
  readonly duplicateInputs: readonly string[];
  readonly reasons: readonly string[];
}

export type DetectedFormatKind =
  | 'sellerKeystore'
  | 'public'
  | 'keypair'
  | 'master'
  | 'rawPrivateKey'
  | 'tagArchive'
  | 'backupInventory'
  | 'paymentJournal'
  | 'unsupported'
  | 'tooLarge'
  | 'unknown';

export interface DetectedRecoveryFormat {
  readonly format: DetectedFormatKind;
  readonly label: string;
  readonly encrypted: boolean;
  readonly supported: boolean;
}

// --- Strict JSON & canonicalization ---------------------------------------------------------------------------------

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

interface StrictJsonLimits {
  readonly maxArrayItems?: number;
  readonly maxNodes?: number;
}

function parseStrictJson(s: string, limits: StrictJsonLimits = {}): unknown {
  let i = 0;
  let nodes = 0;
  const countNode = (): void => {
    nodes++;
    if (limits.maxNodes !== undefined && nodes > limits.maxNodes) fail('invalidFile');
  };
  const ws = (): void => {
    while (i < s.length) {
      const c = s[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') i++;
      else break;
    }
  };

  const parseString = (): string => {
    i++; // opening quote
    let out = '';
    for (;;) {
      if (i >= s.length) fail('invalidFile');
      const c = s[i];
      if (c === undefined) fail('invalidFile');
      if (c === '"') {
        i++;
        return out;
      }
      if (c.charCodeAt(0) < 0x20) fail('invalidFile');
      if (c !== '\\') {
        out += c;
        i++;
        continue;
      }
      const esc = s[i + 1];
      i += 2;
      if (esc !== undefined && Object.hasOwn(SIMPLE_ESCAPES, esc)) {
        out += SIMPLE_ESCAPES[esc];
      } else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i, i + 4))) {
        out += String.fromCharCode(Number.parseInt(s.slice(i, i + 4), 16));
        i += 4;
      } else {
        fail('invalidFile');
      }
    }
  };

  const parseValue = (depth: number): unknown => {
    if (depth > 8) fail('invalidFile');
    countNode();
    const c = s[i];
    if (c === '{') return parseObject(depth);
    if (c === '[') return parseArray(depth);
    if (c === '"') return parseString();
    if (s.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (s.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (s.startsWith('null', i)) {
      i += 4;
      return null;
    }
    const m = /^(?:0|[1-9][0-9]*)(?![-+.0-9eE])/.exec(s.slice(i, i + 32));
    if (m === null) fail('invalidFile');
    const n = Number(m[0]);
    if (!Number.isSafeInteger(n)) fail('invalidFile');
    i += m[0].length;
    return n;
  };

  const parseArray = (depth: number): unknown[] => {
    i++; // '['
    const out: unknown[] = [];
    ws();
    if (s[i] === ']') {
      i++;
      return out;
    }
    for (;;) {
      if (limits.maxArrayItems !== undefined && out.length >= limits.maxArrayItems) fail('invalidFile');
      ws();
      out.push(parseValue(depth + 1));
      ws();
      const c = s[i++];
      if (c === ']') return out;
      if (c !== ',') fail('invalidFile');
    }
  };

  const parseObject = (depth: number): Record<string, unknown> => {
    i++; // '{'
    const out = Object.create(null) as Record<string, unknown>;
    ws();
    if (s[i] === '}') {
      i++;
      return out;
    }
    for (;;) {
      ws();
      if (s[i] !== '"') fail('invalidFile');
      const key = parseString();
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') fail('invalidFile');
      if (Object.hasOwn(out, key)) fail('invalidFile');
      ws();
      if (s[i++] !== ':') fail('invalidFile');
      ws();
      out[key] = parseValue(depth + 1);
      ws();
      const c = s[i++];
      if (c === '}') return out;
      if (c !== ',') fail('invalidFile');
    }
  };

  ws();
  const value = parseValue(0);
  ws();
  if (i !== s.length) fail('invalidFile');
  return value;
}

/** Canonical JSON (Spec 18 §1.5 + booleans for backup-inventory body): code-point sorted keys, no whitespace. */
export function canonical(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) throw new TypeError('canonical: non-negative safe integers only');
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map((item) => canonical(item)).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const rec = v as Record<string, unknown>;
    const keys = Object.keys(rec).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`).join(',')}}`;
  }
  throw new TypeError('canonical: unsupported value');
}

function bytesToAsciiText(input: string | Uint8Array, maxBytes: number, allowSingleLeadingBom: boolean): string {
  if (typeof input === 'string') {
    const stripped = allowSingleLeadingBom && input.startsWith('\uFEFF') ? input.slice(1) : input;
    if (stripped.length > maxBytes) fail('tooLarge');
    if (!ASCII.test(stripped)) fail('invalidFile');
    return stripped;
  }
  if (!(input instanceof Uint8Array)) fail('invalidFile');
  let view = input;
  if (
    allowSingleLeadingBom
    && view.byteLength >= 3
    && view[0] === 0xef
    && view[1] === 0xbb
    && view[2] === 0xbf
  ) {
    view = view.subarray(3);
  }
  if (view.byteLength > maxBytes) fail('tooLarge');
  for (let i = 0; i < view.byteLength; i++) {
    const b = view[i];
    if (b === undefined) fail('invalidFile');
    if (!(b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e))) fail('invalidFile');
  }
  return new TextDecoder('ascii').decode(view);
}

function parseAsciiJson(input: string | Uint8Array, maxBytes: number, allowSingleLeadingBom = false): unknown {
  const text = bytesToAsciiText(input, maxBytes, allowSingleLeadingBom);
  return parseStrictJson(text);
}

// --- Field validators -----------------------------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function exactObject(v: unknown, keys: readonly string[], bad: RecoveryErrorCode): Record<string, unknown> {
  if (!isRecord(v)) fail(bad);
  const actual = Object.keys(v).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, idx) => k !== expected[idx])) fail(bad);
  return v;
}

function integer(v: unknown, min: number, max: number, bad: RecoveryErrorCode): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) fail(bad);
  return v;
}

function lowerHex(v: unknown, minBytes: number, maxBytes: number, bad: RecoveryErrorCode): string {
  if (
    typeof v !== 'string'
    || v.length < 2 + 2 * minBytes
    || v.length > 2 + 2 * maxBytes
    || !/^0x(?:[0-9a-f]{2})+$/.test(v)
  ) {
    fail(bad);
  }
  return v;
}

function bareHex(v: unknown, minBytes: number, maxBytes: number, bad: RecoveryErrorCode): string {
  if (
    typeof v !== 'string'
    || v.length < 2 * minBytes
    || v.length > 2 * maxBytes
    || !/^(?:[0-9a-f]{2})+$/.test(v)
  ) {
    fail(bad);
  }
  return v;
}

function compressedPoint(v: unknown, bad: RecoveryErrorCode): string {
  if (typeof v !== 'string' || !/^0x0[23][0-9a-f]{64}$/.test(v)) fail(bad);
  try {
    secp256k1.Point.fromBytes(hexToBytes(v.slice(2))).assertValidity();
  } catch {
    fail(bad);
  }
  return v;
}

/** EIP-55 checksum of 40 lowercase hex digits. */
export function checksumAddress(lower40: string): string {
  const hash = bytesToHex(keccak_256(utf8ToBytes(lower40)));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const digit = hash[i];
    const ch = lower40[i];
    if (digit === undefined || ch === undefined) fail('invalidFile');
    out += Number.parseInt(digit, 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

function eip55(v: unknown, bad: RecoveryErrorCode): string {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v) || checksumAddress(v.slice(2).toLowerCase()) !== v) {
    fail(bad);
  }
  return v;
}

/** keccak256(uncompressed(P)[1:])[12:], EIP-55 checksummed. */
export function addressOfPoint(pointBytes: Uint8Array): string {
  const xy = secp256k1.Point.fromBytes(pointBytes).toBytes(false).subarray(1);
  return checksumAddress(bytesToHex(keccak_256(xy).subarray(12)));
}

function timestamp(v: unknown, bad: RecoveryErrorCode): string {
  if (typeof v !== 'string' || !TIME.test(v)) fail(bad);
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== `${v.slice(0, 19)}.000Z`) fail(bad);
  return v;
}

function blockNumber(v: unknown, bad: RecoveryErrorCode): string {
  if (typeof v !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(v) || BigInt(v) > MAX_BLOCK_NUMBER) fail(bad);
  return v;
}

function shaped(
  v: unknown,
  format: string,
  keys: readonly string[],
  bad: RecoveryErrorCode,
): Record<string, unknown> {
  if (!isRecord(v)) fail(bad);
  const family = format.slice(0, format.lastIndexOf('-v') + 2);
  const claimed = v['format'];
  if (
    typeof claimed === 'string'
    && claimed !== format
    && claimed.startsWith(family)
    && /^[0-9]+$/.test(claimed.slice(family.length))
  ) {
    fail('unsupportedVersion');
  }
  if (claimed !== format) fail(bad);
  const version = v['version'];
  if (typeof version === 'number' && Number.isSafeInteger(version) && version !== 1) fail('unsupportedVersion');
  if (version !== 1) fail(bad);
  return exactObject(v, keys, bad);
}

function schemeOne(v: unknown, bad: RecoveryErrorCode): 1 {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v !== 1) fail('unsupportedScheme');
  if (v !== 1) fail(bad);
  return 1;
}

function normalizeExpectedMetaAddress(expected: string): string {
  if (typeof expected !== 'string' || !/^st:eth:0x[0-9a-fA-F]{132}$/.test(expected)) fail('invalidFile');
  const lowered = `st:eth:0x${expected.slice(9).toLowerCase()}`;
  metaAddressKeys(lowered, 'invalidFile');
  return lowered;
}

function metaAddressKeys(
  v: unknown,
  bad: RecoveryErrorCode,
): { readonly spendingPublicKey: string; readonly viewingPublicKey: string } {
  if (typeof v !== 'string' || !/^st:eth:0x[0-9a-f]{132}$/.test(v)) fail(bad);
  const spendingPublicKey = compressedPoint(`0x${v.slice(9, 75)}`, bad);
  const viewingPublicKey = compressedPoint(`0x${v.slice(75)}`, bad);
  if (spendingPublicKey === viewingPublicKey) fail(bad);
  return { spendingPublicKey, viewingPublicKey };
}

export function metaAddressOf(spendingPublicKey: string, viewingPublicKey: string): string {
  return `st:eth:0x${spendingPublicKey.slice(2)}${viewingPublicKey.slice(2)}`;
}

function kdfParams(v: unknown): Spec18KdfHeader {
  const k = exactObject(v, ['name', 'N', 'r', 'p', 'dkLen', 'salt'], 'invalidFile');
  if (k['name'] !== 'scrypt' || k['dkLen'] !== 32) fail('invalidFile');
  const N = integer(k['N'], 1 << MIN_LOG2_N, 1 << MAX_LOG2_N, 'invalidFile');
  if ((N & (N - 1)) !== 0) fail('invalidFile');
  return {
    name: 'scrypt',
    N,
    r: integer(k['r'], 1, MAX_R, 'invalidFile'),
    p: integer(k['p'], 1, MAX_P, 'invalidFile'),
    dkLen: 32,
    salt: lowerHex(k['salt'], 16, 64, 'invalidFile'),
  };
}

function cipherParams(v: unknown): Spec18CipherHeader {
  const c = exactObject(v, ['name', 'iv', 'tagLength'], 'invalidFile');
  if (c['name'] !== 'AES-256-GCM' || c['tagLength'] !== 128) fail('invalidFile');
  return {
    name: 'AES-256-GCM',
    iv: lowerHex(c['iv'], 12, 12, 'invalidFile'),
    tagLength: 128,
  };
}

function validateRecord(v: unknown, bad: RecoveryErrorCode): StealthPublicRecord {
  const r = shaped(v, PUBLIC_FORMAT, RECORD_KEYS, bad);
  const schemeId = schemeOne(r['schemeId'], bad);
  const chainId = integer(r['chainId'], 1, Number.MAX_SAFE_INTEGER, bad);
  const stealthAddress = eip55(r['stealthAddress'], bad);
  const pk = exactObject(r['publicKey'], ['encoding', 'value'], bad);
  if (pk['encoding'] !== 'secp256k1-compressed') fail(bad);
  const value = compressedPoint(pk['value'], bad);
  const ephemeralPublicKey = compressedPoint(r['ephemeralPublicKey'], bad);
  const viewTag = lowerHex(r['viewTag'], 1, 1, bad);
  const rawAnn = r['announcement'];
  const hasTx = isRecord(rawAnn) && Object.hasOwn(rawAnn, 'transactionHash');
  const a = exactObject(rawAnn, hasTx ? [...LOCATOR_KEYS, 'transactionHash'] : LOCATOR_KEYS, bad);
  const announcement: StealthAnnouncementLocator = hasTx
    ? {
        blockHash: lowerHex(a['blockHash'], 32, 32, bad),
        blockNumber: blockNumber(a['blockNumber'], bad),
        logIndex: integer(a['logIndex'], 0, Number.MAX_SAFE_INTEGER, bad),
        transactionHash: lowerHex(a['transactionHash'], 32, 32, bad),
      }
    : {
        blockHash: lowerHex(a['blockHash'], 32, 32, bad),
        blockNumber: blockNumber(a['blockNumber'], bad),
        logIndex: integer(a['logIndex'], 0, Number.MAX_SAFE_INTEGER, bad),
      };
  const exportedAt = timestamp(r['exportedAt'], bad);
  if (addressOfPoint(hexToBytes(value.slice(2))) !== stealthAddress) fail('keyDoesNotMatch');
  return {
    format: PUBLIC_FORMAT,
    version: 1,
    schemeId,
    chainId,
    stealthAddress,
    publicKey: { encoding: 'secp256k1-compressed', value },
    ephemeralPublicKey,
    viewTag,
    announcement,
    exportedAt,
  };
}

// --- Canonical scalar body parsing (no secrets turned into JS strings) ----------------------------------------------

const keypairLiterals = (count: number): readonly string[] => [
  '{"privateKeys":["0x',
  ...Array<string>(count - 1).fill('","0x'),
  '"]}',
];
const MASTER_LITERALS: readonly string[] = ['{"spendingKey":"0x', '","viewingKey":"0x', '"}'];
const KEYSTORE_LITERALS: readonly string[] = ['{"spendingKey":"', '","viewingKey":"', '","signingKey":"', '"}'];

function sealedLength(literals: readonly string[]): number {
  return literals.reduce((sum, l) => sum + l.length, 0) + 64 * (literals.length - 1) + TAG_BYTES;
}

function hexNibble(code: number | undefined): number {
  if (code === undefined) return -1;
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

function decodeBody(plain: Uint8Array, literals: readonly string[]): Uint8Array[] | undefined {
  const enc = literals.map((l) => utf8ToBytes(l));
  const expectedLen = enc.reduce((sum, p) => sum + p.byteLength, 0) + 64 * (enc.length - 1);
  if (plain.byteLength !== expectedLen) return undefined;
  const keys: Uint8Array[] = [];
  let at = 0;
  for (let i = 0; i < enc.length; i++) {
    const part = enc[i];
    if (part === undefined) {
      wipe(...keys);
      return undefined;
    }
    for (let k = 0; k < part.byteLength; k++) {
      if (plain[at++] !== part[k]) {
        wipe(...keys);
        return undefined;
      }
    }
    if (i === enc.length - 1) break;
    const key = new Uint8Array(32);
    keys.push(key);
    for (let j = 0; j < 32; j++) {
      const hi = hexNibble(plain[at++]);
      const lo = hexNibble(plain[at++]);
      if (hi < 0 || lo < 0) {
        wipe(...keys);
        return undefined;
      }
      key[j] = (hi << 4) | lo;
    }
  }
  return keys;
}

function inRange(key: Uint8Array): boolean {
  return key instanceof Uint8Array && secp256k1.utils.isValidSecretKey(key);
}

function compressedOf(key: Uint8Array): string {
  return `0x${bytesToHex(secp256k1.getPublicKey(key, true))}`;
}

function controls(key: Uint8Array, record: StealthPublicRecord): boolean {
  const pub = secp256k1.getPublicKey(key, true);
  return `0x${bytesToHex(pub)}` === record.publicKey.value && addressOfPoint(pub) === record.stealthAddress;
}

// --- WebCrypto AES-256-GCM + noble scrypt envelope opener -----------------------------------------------------------

interface SealedParams {
  readonly salt: Uint8Array;
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly iv: Uint8Array;
  readonly sealed: Uint8Array;
  readonly aad: Uint8Array;
}

async function openSealed(passphrase: string, params: SealedParams): Promise<Uint8Array> {
  if (typeof passphrase !== 'string') fail('wrongPassphraseOrModified');
  // Fail fast before expensive scrypt work if WebCrypto AES-GCM is unavailable (I1).
  const cryptoSubtle = subtle();
  const passBytes = utf8ToBytes(passphrase.normalize('NFKC'));
  let rawKey: Uint8Array | undefined;
  let cryptoKey: CryptoKey;
  try {
    rawKey = await scryptAsync(passBytes, params.salt, {
      N: params.N,
      r: params.r,
      p: params.p,
      dkLen: 32,
      maxmem: 2 ** 29,
    });
    const ownedKey = toOwnedArrayBufferBytes(rawKey);
    try {
      cryptoKey = await cryptoSubtle.importKey('raw', ownedKey, { name: 'AES-GCM' }, false, ['decrypt']);
    } finally {
      wipe(ownedKey);
    }
  } finally {
    wipe(passBytes, rawKey);
  }
  const ivCopy = toOwnedArrayBufferBytes(params.iv);
  const aadCopy = toOwnedArrayBufferBytes(params.aad);
  const sealedCopy = toOwnedArrayBufferBytes(params.sealed);
  try {
    const plainBuf = await cryptoSubtle.decrypt(
      { name: 'AES-GCM', iv: ivCopy, additionalData: aadCopy, tagLength: 128 },
      cryptoKey,
      sealedCopy,
    );
    return new Uint8Array(plainBuf);
  } catch {
    fail('wrongPassphraseOrModified');
  } finally {
    wipe(ivCopy, aadCopy, sealedCopy);
  }
}

function openSpecEnvelope(
  domain: string,
  header: { readonly kdf: Spec18KdfHeader; readonly cipher: Spec18CipherHeader },
  ciphertextHex: string,
  passphrase: string,
): Promise<Uint8Array> {
  return openSealed(passphrase, {
    salt: hexToBytes(header.kdf.salt.slice(2)),
    N: header.kdf.N,
    r: header.kdf.r,
    p: header.kdf.p,
    iv: hexToBytes(header.cipher.iv.slice(2)),
    sealed: hexToBytes(ciphertextHex.slice(2)),
    aad: utf8ToBytes(`${domain}\n${canonical(header)}`),
  });
}

// --- 1. Seller Keystore v1 (ghostpay-keystore.json, Spec 18b) -------------------------------------------------------

export function inspectSellerKeystore(
  input: string | Uint8Array,
  options: { readonly expectedMetaAddress?: string } = {},
): { readonly header: SellerKeystoreHeader; readonly ciphertext: string } {
  const f = parseAsciiJson(input, LIMITS.sellerKeystoreBytes, true);
  if (!isRecord(f)) fail('invalidFile');
  if (typeof f['v'] === 'number' && f['v'] !== 1) fail('unsupportedVersion');
  exactObject(f, KEYSTORE_KEYS, 'invalidFile');
  if (f['v'] !== 1 || f['kdf'] !== 'scrypt' || f['cipher'] !== 'AES-256-GCM') fail('invalidFile');
  const k = exactObject(f['kdfParams'], ['N', 'r', 'p', 'salt'], 'invalidFile');
  const N = integer(k['N'], 1 << MIN_LOG2_N, 1 << MAX_LOG2_N, 'invalidFile');
  if ((N & (N - 1)) !== 0) fail('invalidFile');
  const r = integer(k['r'], 1, MAX_R, 'invalidFile');
  const p = integer(k['p'], 1, MAX_P, 'invalidFile');
  const salt = bareHex(k['salt'], 16, 64, 'invalidFile');
  const iv = bareHex(f['iv'], 12, 12, 'invalidFile');
  const sealed = sealedLength(KEYSTORE_LITERALS);
  const ciphertext = bareHex(f['ciphertext'], sealed, sealed, 'invalidFile');
  const m = exactObject(f['meta'], ['metaAddress', 'signer'], 'invalidFile');
  const metaAddress = m['metaAddress'];
  const { spendingPublicKey, viewingPublicKey } = metaAddressKeys(metaAddress, 'invalidFile');
  const signer = m['signer'];
  if (typeof signer !== 'string' || !/^0[23][0-9a-f]{64}$/.test(signer)) fail('invalidFile');
  compressedPoint(`0x${signer}`, 'invalidFile');
  const header: SellerKeystoreHeader = {
    version: 1,
    metaAddress: metaAddress as string,
    spendingPublicKey,
    viewingPublicKey,
    signer,
    kdf: { name: 'scrypt', N, r, p, salt },
    cipher: { name: 'AES-256-GCM', iv, tagLength: 128 },
  };
  if (options.expectedMetaAddress !== undefined) {
    const want = normalizeExpectedMetaAddress(options.expectedMetaAddress);
    if (header.metaAddress !== want) fail('wrongMetaAddress');
  }
  return { header, ciphertext };
}

export async function decryptSellerKeystore(
  input: string | Uint8Array,
  passphrase: string,
  options: { readonly expectedMetaAddress?: string } = {},
): Promise<DecryptedSellerKeystore> {
  const { header, ciphertext } = inspectSellerKeystore(input, options);
  const { kdf, cipher } = header;
  const plain = await openSealed(passphrase, {
    salt: hexToBytes(kdf.salt),
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    iv: hexToBytes(cipher.iv),
    sealed: hexToBytes(ciphertext),
    aad: utf8ToBytes(
      `${KEYSTORE_DOMAIN}|${header.metaAddress}|${header.signer}|${String(kdf.N)}|${String(kdf.r)}|${String(kdf.p)}`,
    ),
  });
  let keys: Uint8Array[] | undefined;
  try {
    keys = decodeBody(plain, KEYSTORE_LITERALS);
    if (keys === undefined || keys.length !== 3 || !keys.every(inRange)) fail('invalidFile');
    const spendingKey = keys[0];
    const viewingKey = keys[1];
    const signingKey = keys[2];
    if (spendingKey === undefined || viewingKey === undefined || signingKey === undefined) fail('invalidFile');
    const derivedSigner = compressedOf(signingKey);
    if (
      compressedOf(spendingKey) !== header.spendingPublicKey
      || compressedOf(viewingKey) !== header.viewingPublicKey
      || derivedSigner !== `0x${header.signer}`
      || derivedSigner === header.spendingPublicKey
      || derivedSigner === header.viewingPublicKey
    ) {
      fail('sellerKeysDoNotMatch');
    }
    // Spec 18b §6: verify invoice-signing key and immediately wipe it; never expose it.
    wipe(signingKey);
    return {
      header,
      spendingKey,
      viewingKey,
      wipe: () => wipe(spendingKey, viewingKey),
    };
  } catch (error) {
    if (keys !== undefined) wipe(...keys);
    throw error;
  } finally {
    wipe(plain);
  }
}

// --- 2. Spec 18 Stealth Formats (public, keypair, master, raw) ------------------------------------------------------

export function parsePublicRecord(input: string | Uint8Array): StealthPublicRecord {
  return validateRecord(parseAsciiJson(input, LIMITS.publicRecordBytes, false), 'invalidFile');
}

export function inspectKeypairFile(
  input: string | Uint8Array,
  options: { readonly expectedChainId?: number } = {},
): { readonly header: StealthKeypairHeader; readonly ciphertext: string } {
  const f = shaped(parseAsciiJson(input, LIMITS.keypairFileBytes, false), KEYPAIR_FORMAT, KEYPAIR_KEYS, 'invalidFile');
  const rawScope = f['scope'];
  if (typeof rawScope !== 'string' || !(SCOPES as readonly string[]).includes(rawScope)) fail('invalidFile');
  const scope = rawScope as KeypairScope;
  const chainId = integer(f['chainId'], 1, Number.MAX_SAFE_INTEGER, 'invalidFile');
  const count = integer(f['count'], 1, LIMITS.maxPayments, 'invalidFile');
  const rawPayments = f['payments'];
  if ((scope === 'single' && count !== 1) || !Array.isArray(rawPayments) || rawPayments.length !== count) {
    fail('invalidFile');
  }
  const kdf = kdfParams(f['kdf']);
  const cipher = cipherParams(f['cipher']);
  const sealed = sealedLength(keypairLiterals(count));
  const ciphertext = lowerHex(f['ciphertext'], sealed, sealed, 'invalidFile');
  const payments = rawPayments.map((entry) => validateRecord(entry, 'invalidFile'));
  if (payments.some((p) => p.chainId !== chainId)) fail('invalidFile');
  const addresses = payments.map((p) => p.stealthAddress.toLowerCase());
  if (new Set(addresses).size !== addresses.length) fail('duplicate');
  for (let i = 1; i < addresses.length; i++) {
    const prev = addresses[i - 1];
    const curr = addresses[i];
    if (prev !== undefined && curr !== undefined && prev >= curr) fail('invalidFile');
  }
  if (options.expectedChainId !== undefined && options.expectedChainId !== chainId) fail('wrongChain');
  const header: StealthKeypairHeader = {
    format: KEYPAIR_FORMAT,
    version: 1,
    scope,
    chainId,
    count,
    payments,
    kdf,
    cipher,
  };
  return { header, ciphertext };
}

export async function decryptKeypairFile(
  input: string | Uint8Array,
  passphrase: string,
  options: { readonly expectedChainId?: number } = {},
): Promise<DecryptedKeypairFile> {
  const { header, ciphertext } = inspectKeypairFile(input, options);
  const plain = await openSpecEnvelope(KEYPAIR_DOMAIN, header, ciphertext, passphrase);
  let keys: Uint8Array[] | undefined;
  try {
    keys = decodeBody(plain, keypairLiterals(header.count));
    if (keys === undefined || keys.length !== header.count || !keys.every(inRange)) fail('invalidFile');
    for (let i = 0; i < header.payments.length; i++) {
      const record = header.payments[i];
      const key = keys[i];
      if (record === undefined || key === undefined || !controls(key, record)) fail('keyDoesNotMatch');
    }
    const payments: DecryptedKeypairPayment[] = header.payments.map((record, i) => ({
      record,
      privateKey: keys![i]!,
    }));
    return {
      header,
      payments,
      wipe: () => wipe(...payments.map((p) => p.privateKey)),
    };
  } catch (error) {
    if (keys !== undefined) wipe(...keys);
    throw error;
  } finally {
    wipe(plain);
  }
}

export function inspectMasterFile(
  input: string | Uint8Array,
  options: { readonly expectedMetaAddress?: string } = {},
): { readonly header: StealthMasterHeader; readonly ciphertext: string } {
  const f = shaped(parseAsciiJson(input, LIMITS.masterFileBytes, false), MASTER_FORMAT, MASTER_KEYS, 'invalidFile');
  const schemeId = schemeOne(f['schemeId'], 'invalidFile');
  if (f['derivation'] !== DERIVATION) fail('invalidFile');
  const spendingPublicKey = compressedPoint(f['spendingPublicKey'], 'invalidFile');
  const viewingPublicKey = compressedPoint(f['viewingPublicKey'], 'invalidFile');
  if (spendingPublicKey === viewingPublicKey) fail('invalidFile');
  const metaAddress = metaAddressOf(spendingPublicKey, viewingPublicKey);
  if (f['metaAddress'] !== metaAddress) fail('invalidFile');
  const exportedAt = timestamp(f['exportedAt'], 'invalidFile');
  const kdf = kdfParams(f['kdf']);
  const cipher = cipherParams(f['cipher']);
  const sealed = sealedLength(MASTER_LITERALS);
  const ciphertext = lowerHex(f['ciphertext'], sealed, sealed, 'invalidFile');
  if (options.expectedMetaAddress !== undefined) {
    const want = normalizeExpectedMetaAddress(options.expectedMetaAddress);
    if (metaAddress !== want) fail('wrongMetaAddress');
  }
  const header: StealthMasterHeader = {
    format: MASTER_FORMAT,
    version: 1,
    schemeId,
    derivation: DERIVATION,
    metaAddress,
    spendingPublicKey,
    viewingPublicKey,
    exportedAt,
    kdf,
    cipher,
  };
  return { header, ciphertext };
}

export async function decryptMasterFile(
  input: string | Uint8Array,
  passphrase: string,
  options: { readonly expectedMetaAddress?: string } = {},
): Promise<DecryptedMasterFile> {
  const { header, ciphertext } = inspectMasterFile(input, options);
  const plain = await openSpecEnvelope(MASTER_DOMAIN, header, ciphertext, passphrase);
  let keys: Uint8Array[] | undefined;
  try {
    keys = decodeBody(plain, MASTER_LITERALS);
    if (keys === undefined || keys.length !== 2 || !keys.every(inRange)) fail('invalidFile');
    const spendingKey = keys[0];
    const viewingKey = keys[1];
    if (spendingKey === undefined || viewingKey === undefined) fail('invalidFile');
    if (compressedOf(spendingKey) !== header.spendingPublicKey || compressedOf(viewingKey) !== header.viewingPublicKey) {
      fail('masterKeysDoNotMatch');
    }
    return {
      header,
      spendingKey,
      viewingKey,
      wipe: () => wipe(spendingKey, viewingKey),
    };
  } catch (error) {
    if (keys !== undefined) wipe(...keys);
    throw error;
  } finally {
    wipe(plain);
  }
}

export function parseRawPrivateKeyText(
  input: string | Uint8Array,
  options: { readonly expectedChainId?: number } = {},
): ParsedRawPrivateKey {
  const text = bytesToAsciiText(input, LIMITS.publicRecordBytes, false);
  if (!text.endsWith('\n')) fail('invalidFile');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length !== 8 || RAW_LINES.some((l, i) => lines[i] !== l)) fail('invalidFile');
  const chainMatch = /^Chain ID: ([1-9][0-9]*)$/.exec(lines[5] ?? '');
  const addrMatch = /^Address: (0x[0-9a-fA-F]{40})$/.exec(lines[6] ?? '');
  const keyMatch = /^Private key: 0x([0-9a-f]{64})$/.exec(lines[7] ?? '');
  if (chainMatch === null || addrMatch === null || keyMatch === null) fail('invalidFile');
  const chainId = integer(Number(chainMatch[1]), 1, Number.MAX_SAFE_INTEGER, 'invalidFile');
  const stealthAddress = eip55(addrMatch[1], 'invalidFile');
  if (options.expectedChainId !== undefined && options.expectedChainId !== chainId) fail('wrongChain');
  const privateKey = hexToBytes(keyMatch[1]!);
  if (!inRange(privateKey)) {
    wipe(privateKey);
    fail('invalidFile');
  }
  if (addressOfPoint(secp256k1.getPublicKey(privateKey, true)) !== stealthAddress) {
    wipe(privateKey);
    fail('keyDoesNotMatch');
  }
  return {
    chainId,
    stealthAddress,
    privateKey,
    wipe: () => wipe(privateKey),
  };
}

// --- 3. Offline ERC-5564 scheme-1 stealth payment key derivation ----------------------------------------------------

/** Strict, bounded parser for Step 2 public record / announcement JSON inputs (M2). */
export function parseAnnouncementJson(
  input: string | Uint8Array,
  maxBytes = LIMITS.maxAnnouncementBytes,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseAsciiJson(input, maxBytes, false);
  } catch (error) {
    if (error instanceof RecoveryError && error.code === 'tooLarge') throw error;
    fail('invalidAnnouncement');
  }
  if (!isRecord(parsed)) fail('invalidAnnouncement');
  return parsed;
}

function rejectInvalidFormatClaim(obj: Record<string, unknown>): void {
  if (!Object.hasOwn(obj, 'format') || obj['format'] === undefined) return;
  const claimed = obj['format'];
  if (typeof claimed === 'string') {
    if (claimed === PUBLIC_FORMAT) return;
    if (/^ghostpay-stealth-public-v[0-9]+$/.test(claimed)) fail('unsupportedVersion');
  }
  fail('invalidAnnouncement');
}

function extractAnnouncementFields(input: unknown): {
  readonly ephemeralPublicKey: string;
  readonly stealthAddress: string;
  readonly announcedViewTag?: string;
  readonly expectedPublicKey?: string;
} {
  if (!isRecord(input)) fail('invalidAnnouncement');
  const candidate =
    !Object.hasOwn(input, 'format') && input['ephemeralPublicKey'] === undefined && isRecord(input['announcement']) && input['announcement']['ephemeralPublicKey'] !== undefined
      ? input['announcement']
      : input;
  rejectInvalidFormatClaim(candidate);
  if (candidate['format'] === PUBLIC_FORMAT) {
    const rec = validateRecord(candidate, 'invalidAnnouncement');
    return {
      ephemeralPublicKey: rec.ephemeralPublicKey,
      stealthAddress: rec.stealthAddress,
      announcedViewTag: rec.viewTag,
      expectedPublicKey: rec.publicKey.value,
    };
  }
  const scheme = candidate['schemeId'];
  if (scheme !== undefined && scheme !== 1 && scheme !== '1') fail('unsupportedScheme');
  const rawEph = candidate['ephemeralPublicKey'];
  const eph = typeof rawEph === 'string' ? rawEph.toLowerCase() : undefined;
  const ephemeralPublicKey = compressedPoint(eph, 'invalidAnnouncement');
  const announced = candidate['stealthAddress'];
  if (typeof announced !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(announced)) fail('invalidAnnouncement');
  const metadata = candidate['metadata'];
  const viewTag = candidate['viewTag'];
  let announcedViewTag: string | undefined;
  if (metadata !== undefined) {
    if (typeof metadata !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(metadata)) fail('invalidAnnouncement');
    announcedViewTag = `0x${metadata.slice(2, 4).toLowerCase()}`;
  } else if (viewTag !== undefined) {
    if (typeof viewTag !== 'string' || !/^0x[0-9a-fA-F]{2}$/.test(viewTag)) fail('invalidAnnouncement');
    announcedViewTag = viewTag.toLowerCase();
  }
  return announcedViewTag === undefined
    ? { ephemeralPublicKey, stealthAddress: announced }
    : { ephemeralPublicKey, stealthAddress: announced, announcedViewTag };
}

/**
 * ADR-0001 / ERC-5564 scheme-1 derivation matching scripts/recovery/stealth-export-recover.mjs.
 * Noble handles secret scalar operations. The caller can erase owned byte buffers, not library temporaries.
 * Returns `{ owned: false }` without `privateKey` when the announcement belongs to another seller.
 */
export function deriveFromAnnouncement(
  pair: { readonly spendingKey: Uint8Array; readonly viewingKey: Uint8Array },
  announcement: AnnouncementInput | StealthPublicRecord | Record<string, unknown>,
): DerivedAnnouncementResult {
  if (!inRange(pair.spendingKey) || !inRange(pair.viewingKey)) fail('invalidFile');
  const fields = extractAnnouncementFields(announcement);
  let shared: Uint8Array | undefined;
  let sh: Uint8Array | undefined;
  let privateKey: Uint8Array | undefined;
  let keepPrivateKey = false;
  try {
    shared = secp256k1.getSharedSecret(pair.viewingKey, hexToBytes(fields.ephemeralPublicKey.slice(2)), true);
    sh = keccak_256(shared);
    wipe(shared);
    shared = undefined;
    const derivedViewTag = `0x${bytesToHex(sh.subarray(0, 1))}`;
    // A 32-byte hash can exceed the scalar field order. Reduce the tweak before adding it.
    const field = secp256k1.Point.Fn;
    const tweak = field.create(field.fromBytes(sh, true));
    privateKey = field.toBytes(field.add(field.fromBytes(pair.spendingKey), tweak));
    wipe(sh);
    sh = undefined;
    if (!inRange(privateKey)) fail('notOwned');
    const pub = secp256k1.getPublicKey(privateKey, true);
    const publicKey = `0x${bytesToHex(pub)}`;
    const stealthAddress = addressOfPoint(pub);
    const addressMatches = stealthAddress.toLowerCase() === fields.stealthAddress.toLowerCase();
    const pubKeyMatches = fields.expectedPublicKey === undefined || publicKey === fields.expectedPublicKey;
    const owned = addressMatches && pubKeyMatches;
    const tagExtras =
      fields.announcedViewTag === undefined
        ? {}
        : {
            announcedViewTag: fields.announcedViewTag,
            viewTagMatches: fields.announcedViewTag === derivedViewTag,
          };
    if (!owned) {
      return {
        owned: false,
        stealthAddress,
        publicKey,
        ephemeralPublicKey: fields.ephemeralPublicKey,
        derivedViewTag,
        ...tagExtras,
      };
    }
    const ownedKey = privateKey;
    keepPrivateKey = true;
    return {
      owned: true,
      stealthAddress,
      publicKey,
      ephemeralPublicKey: fields.ephemeralPublicKey,
      derivedViewTag,
      ...tagExtras,
      privateKey: ownedKey,
      wipe: () => wipe(ownedKey),
    };
  } finally {
    wipe(shared, sh);
    if (!keepPrivateKey) wipe(privateKey);
  }
}

/**
 * Strict fail-closed scheme-1 payment key derivation: throws RecoveryError('notOwned') if derived address mismatches.
 */
export function deriveStealthPaymentKey(
  pair: { readonly spendingKey: Uint8Array; readonly viewingKey: Uint8Array },
  announcement: AnnouncementInput | StealthPublicRecord | Record<string, unknown>,
): DerivedOwnedPaymentKey {
  const res = deriveFromAnnouncement(pair, announcement);
  if (!res.owned || res.privateKey === undefined || res.wipe === undefined) {
    wipe(res.privateKey);
    fail('notOwned');
  }
  return {
    owned: true,
    stealthAddress: res.stealthAddress,
    publicKey: res.publicKey,
    ephemeralPublicKey: res.ephemeralPublicKey,
    derivedViewTag: res.derivedViewTag,
    ...(res.announcedViewTag === undefined ? {} : { announcedViewTag: res.announcedViewTag }),
    ...(res.viewTagMatches === undefined ? {} : { viewTagMatches: res.viewTagMatches }),
    privateKey: res.privateKey,
    wipe: res.wipe,
  };
}

// --- 4. Encrypted Tag Archive (.gpa / GPA1) -------------------------------------------------------------------------

/** True when everything after the magic is a complete GPA1 archive layout: length, KDF id and scrypt parameters. */
function hasGpa1Layout(bytes: Uint8Array): boolean {
  if (bytes.byteLength > LIMITS.tagArchiveBytes || bytes.byteLength < GPA_HEADER_BYTES + GPA_IV_BYTES + TAG_BYTES) return false;
  const [kdf, log2N = 0, r = 0, p = 0] = bytes.subarray(4, 8);
  return kdf === GPA_KDF_SCRYPT && log2N >= MIN_LOG2_N && log2N <= MAX_LOG2_N && r >= 1 && r <= MAX_R && p >= 1 && p <= MAX_P;
}

function parseGpaHeader(bytes: Uint8Array): {
  readonly N: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Uint8Array;
  readonly iv: Uint8Array;
  readonly sealed: Uint8Array;
  readonly aad: Uint8Array;
} {
  if (!(bytes instanceof Uint8Array)) fail('invalidFile');
  // A later magic (GPA2 to GPA9) is a newer version, reported before size and layout checks as in tag-archive-portable.ts.
  // One exception, fixed by the frozen vector tags-bad-008: "GPA2" on an otherwise complete GPA1 layout is a wrong magic.
  if (
    bytes.byteLength >= 4
    && bytes[0] === 0x47
    && bytes[1] === 0x50
    && bytes[2] === 0x41
    && bytes[3] !== undefined
    && bytes[3] >= 0x32
    && bytes[3] <= 0x39
    && !(bytes[3] === 0x32 && hasGpa1Layout(bytes))
  ) {
    fail('unsupportedVersion');
  }
  if (bytes.byteLength > LIMITS.tagArchiveBytes) fail('tooLarge');
  if (bytes.byteLength < GPA_HEADER_BYTES + GPA_IV_BYTES + TAG_BYTES) fail('invalidFile');
  if (
    bytes[0] !== 0x47
    || bytes[1] !== 0x50
    || bytes[2] !== 0x41
    || bytes[3] !== 0x31
    || bytes[4] !== GPA_KDF_SCRYPT
  ) {
    fail('invalidFile');
  }
  const log2N = bytes[5];
  const r = bytes[6];
  const p = bytes[7];
  if (
    log2N === undefined
    || r === undefined
    || p === undefined
    || log2N < MIN_LOG2_N
    || log2N > MAX_LOG2_N
    || r < 1
    || r > MAX_R
    || p < 1
    || p > MAX_P
  ) {
    fail('invalidFile');
  }
  return {
    N: 2 ** log2N,
    r,
    p,
    salt: bytes.slice(8, GPA_HEADER_BYTES),
    iv: bytes.slice(GPA_HEADER_BYTES, GPA_HEADER_BYTES + GPA_IV_BYTES),
    sealed: bytes.slice(GPA_HEADER_BYTES + GPA_IV_BYTES),
    aad: bytes.slice(0, GPA_HEADER_BYTES),
  };
}

export function inspectTagArchive(bytes: Uint8Array): TagArchiveHeader {
  const h = parseGpaHeader(bytes);
  return {
    version: 1,
    bytes: bytes.byteLength,
    kdf: { name: 'scrypt', N: h.N, r: h.r, p: h.p },
    cipher: { name: 'AES-256-GCM', tagLength: 128 },
  };
}

function optionalTagText(v: unknown, maxLen: number): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') fail('invalidFile');
  const clean = v.trim();
  if (clean.length > maxLen) fail('invalidFile');
  return clean === '' ? undefined : clean;
}

function validateTagPayload(raw: unknown): TagPayload {
  if (!isRecord(raw)) fail('invalidFile');
  const allowed = new Set(['stealthAddress', 'announcementId', 'logIndex', 'clientLabel', 'invoiceLabel', 'notes']);
  if (Object.keys(raw).some((k) => !allowed.has(k))) fail('invalidFile');
  const rawLabel = raw['clientLabel'];
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  if (label === '' || label.length > MAX_TAG_LABEL) fail('invalidFile');
  const addr = raw['stealthAddress'];
  if (typeof addr !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(addr)) fail('invalidFile');
  const annId = raw['announcementId'];
  if (typeof annId !== 'string' || !/^0x[0-9a-fA-F]{64}:\d{1,9}$/.test(annId)) fail('invalidFile');
  const logIndex = integer(raw['logIndex'], 0, Number.MAX_SAFE_INTEGER, 'invalidFile');
  const invoiceLabel = optionalTagText(raw['invoiceLabel'], MAX_TAG_LABEL);
  const notes = optionalTagText(raw['notes'], MAX_TAG_NOTES);
  return {
    stealthAddress: addr.toLowerCase(),
    announcementId: annId.toLowerCase(),
    logIndex,
    clientLabel: label,
    ...(invoiceLabel === undefined ? {} : { invoiceLabel }),
    ...(notes === undefined ? {} : { notes }),
  };
}

export async function decryptTagArchive(bytes: Uint8Array, passphrase: string): Promise<DecryptedTagArchive> {
  const h = parseGpaHeader(bytes);
  const plain = await openSealed(passphrase, h);
  try {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    } catch {
      fail('invalidFile');
    }
    const parsed = parseStrictJson(text, { maxArrayItems: LIMITS.maxTagRecords, maxNodes: LIMITS.maxTagRecords * 20 });
    if (!isRecord(parsed)) fail('invalidFile');
    // Check authenticated version before exact v1 keys: later versions may change the schema.
    const ver = parsed['version'];
    if (typeof ver !== 'number' || !Number.isSafeInteger(ver)) fail('invalidFile');
    if (ver > 1) fail('unsupportedVersion');
    if (ver !== 1) fail('invalidFile');
    const doc = exactObject(parsed, ['version', 'createdAt', 'keyVersion', 'records', 'history'], 'invalidFile');
    const createdAt = integer(doc['createdAt'], 0, Number.MAX_SAFE_INTEGER, 'invalidFile');
    const keyVersion = integer(doc['keyVersion'], 0, Number.MAX_SAFE_INTEGER, 'invalidFile');
    const list = doc['records'];
    if (!Array.isArray(list) || list.length > LIMITS.maxTagRecords) fail('invalidFile');
    const records: TagSnapshotEntry[] = list.map((item) => {
      const e = exactObject(item, ['chainId', 'createdAt', 'updatedAt', 'payload'], 'invalidFile');
      return {
        chainId: integer(e['chainId'], 1, Number.MAX_SAFE_INTEGER, 'invalidFile'),
        createdAt: integer(e['createdAt'], 0, Number.MAX_SAFE_INTEGER, 'invalidFile'),
        updatedAt: integer(e['updatedAt'], 0, Number.MAX_SAFE_INTEGER, 'invalidFile'),
        payload: validateTagPayload(e['payload']),
      };
    });
    const rawHistory = doc['history'];
    if (!isRecord(rawHistory)) fail('invalidFile');
    const history: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawHistory)) {
      if (!/^[1-9]\d{0,9}$/.test(k) || typeof v !== 'string') fail('invalidFile');
      history[k] = v;
    }
    return {
      header: {
        version: 1,
        bytes: bytes.byteLength,
        kdf: { name: 'scrypt', N: h.N, r: h.r, p: h.p },
        cipher: { name: 'AES-256-GCM', tagLength: 128 },
      },
      createdAt,
      keyVersion,
      records,
      history,
      historyChainIds: Object.keys(history).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    };
  } finally {
    wipe(plain);
  }
}

// --- 5. Authenticated Encrypted Backup Inventory (ghostpay-backup-inventory-v1) -------------------------------------

export function inspectBackupInventory(
  input: string | Uint8Array,
): { readonly header: BackupInventoryHeader; readonly ciphertext: string } {
  const f = shaped(
    parseAsciiJson(input, LIMITS.backupInventoryBytes, false),
    BACKUP_INVENTORY_FORMAT,
    BACKUP_INVENTORY_KEYS,
    'invalidFile',
  );
  const rawProfile = f['sessionProfile'];
  if (typeof rawProfile !== 'string' || !(SESSION_PROFILES as readonly string[]).includes(rawProfile)) {
    fail('invalidFile');
  }
  const sessionProfile = rawProfile as SessionProfile;
  const createdAt = timestamp(f['createdAt'], 'invalidFile');
  const count = integer(f['count'], 1, LIMITS.maxBackupEntries, 'invalidFile');
  const kdf = kdfParams(f['kdf']);
  const cipher = cipherParams(f['cipher']);
  const ciphertext = lowerHex(
    f['ciphertext'],
    LIMITS.minBackupCiphertextBytes,
    LIMITS.maxBackupCiphertextBytes,
    'invalidFile',
  );
  const header: BackupInventoryHeader = {
    format: BACKUP_INVENTORY_FORMAT,
    version: 1,
    sessionProfile,
    createdAt,
    count,
    kdf,
    cipher,
  };
  return { header, ciphertext };
}

const BACKUP_KIND_SET: ReadonlySet<string> = new Set<string>(BACKUP_INVENTORY_KINDS);

function validateSafeFilename(v: unknown): string {
  if (
    typeof v !== 'string'
    || v.length < 1
    || v.length > 128
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v)
    || v.includes('..')
  ) {
    fail('invalidFile');
  }
  return v;
}

function validateInventoryEntry(raw: unknown): BackupInventoryEntry {
  if (!isRecord(raw)) fail('invalidFile');
  const allowed = new Set(['id', 'kind', 'filename', 'sha256', 'byteLength', 'required', 'chainId', 'metaAddress']);
  if (Object.keys(raw).some((k) => !allowed.has(k))) fail('invalidFile');
  const id = raw['id'];
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) fail('invalidFile');
  const kind = raw['kind'];
  if (typeof kind !== 'string' || !BACKUP_KIND_SET.has(kind)) fail('invalidFile');
  const filename = validateSafeFilename(raw['filename']);
  const digest = lowerHex(raw['sha256'], 32, 32, 'invalidFile');
  const byteLength = integer(raw['byteLength'], 1, LIMITS.tagArchiveBytes, 'invalidFile');
  const required = raw['required'];
  if (typeof required !== 'boolean') fail('invalidFile');
  const hasChainId = Object.hasOwn(raw, 'chainId');
  const hasMetaAddress = Object.hasOwn(raw, 'metaAddress');
  const chainId = hasChainId ? integer(raw['chainId'], 1, Number.MAX_SAFE_INTEGER, 'invalidFile') : undefined;
  let metaAddress: string | undefined;
  if (hasMetaAddress) {
    metaAddressKeys(raw['metaAddress'], 'invalidFile');
    metaAddress = raw['metaAddress'] as string;
  }
  return {
    id,
    kind,
    filename,
    sha256: digest,
    byteLength,
    required,
    ...(chainId === undefined ? {} : { chainId }),
    ...(metaAddress === undefined ? {} : { metaAddress }),
  };
}

export async function decryptBackupInventory(
  input: string | Uint8Array,
  passphrase: string,
): Promise<OpenedBackupInventory> {
  const { header, ciphertext } = inspectBackupInventory(input);
  const plain = await openSpecEnvelope(BACKUP_INVENTORY_DOMAIN, header, ciphertext, passphrase);
  try {
    // Spec 19 (M4): decrypted plaintext bytes must be strictly printable ASCII (0x20..0x7e).
    for (let i = 0; i < plain.byteLength; i++) {
      const b = plain[i];
      if (b === undefined || b < 0x20 || b > 0x7e) fail('invalidFile');
    }
    const text = new TextDecoder('ascii').decode(plain);
    const rawDoc = parseStrictJson(text, { maxArrayItems: LIMITS.maxBackupEntries, maxNodes: LIMITS.maxBackupEntries * 32 });
    if (!isRecord(rawDoc)) fail('invalidFile');
    const hasNotes = Object.hasOwn(rawDoc, 'notes');
    const doc = exactObject(rawDoc, hasNotes ? ['entries', 'notes'] : ['entries'], 'invalidFile');
    const rawEntries = doc['entries'];
    if (!Array.isArray(rawEntries) || rawEntries.length !== header.count) fail('invalidFile');
    let notes: string | undefined;
    if (hasNotes) {
      const n = doc['notes'];
      if (typeof n !== 'string' || !/^[\x20-\x7e]{1,280}$/.test(n) || n.length > MAX_INVENTORY_NOTES) {
        fail('invalidFile');
      }
      notes = n;
    }
    const entries = rawEntries.map((item) => validateInventoryEntry(item));
    // Spec 19 (H2): unique strictly ascending id only; multiple entries may share a fixed secret-free filename.
    const seenIds = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (seenIds.has(entry.id)) fail('duplicate');
      seenIds.add(entry.id);
      if (i > 0) {
        const prev = entries[i - 1]!;
        if (prev.id >= entry.id) fail('invalidFile');
      }
    }
    const canonicalObj = notes === undefined ? { entries } : { entries, notes };
    if (canonical(canonicalObj) !== text) fail('invalidFile');
    return notes === undefined ? { header, entries } : { header, entries, notes };
  } finally {
    wipe(plain);
  }
}

/** Computes SHA-256 and byteLength for a single bounded backup file buffer. */
export function hashBackupBytes(bytes: Uint8Array): { readonly sha256: string; readonly byteLength: number } {
  if (!(bytes instanceof Uint8Array)) fail('invalidFile');
  if (bytes.byteLength > LIMITS.tagArchiveBytes) fail('tooLarge');
  return {
    sha256: `0x${bytesToHex(sha256(bytes))}`,
    byteLength: bytes.byteLength,
  };
}

/** Two-pass Spec 19 verification over pre-hashed backup file digests (allows bounded streaming in the browser UI). */
export function verifyBackupInventoryDigests(
  opened: OpenedBackupInventory,
  digests: readonly BackupFileDigestInput[],
  options: VerifyBackupInventoryOptions = {},
): BackupInventoryVerificationResult {
  const list: unknown = digests;
  if (!Array.isArray(list)) fail('invalidFile');
  if (list.length > LIMITS.maxBackupFiles) fail('tooLarge');
  const validated: BackupFileDigestInput[] = [];
  for (let idx = 0; idx < list.length; idx++) {
    const raw: unknown = list[idx];
    if (!isRecord(raw)) fail('invalidFile');
    const filename = raw['filename'];
    const digest = raw['sha256'];
    const byteLength = raw['byteLength'];
    if (
      typeof filename !== 'string'
      || typeof digest !== 'string'
      || !/^0x[0-9a-f]{64}$/.test(digest)
      || typeof byteLength !== 'number'
      || !Number.isSafeInteger(byteLength)
      || byteLength < 0
    ) {
      fail('invalidFile');
    }
    if (byteLength > LIMITS.tagArchiveBytes) fail('tooLarge');
    validated.push({ filename: validateSafeFilename(filename), sha256: digest, byteLength });
  }

  const expectedCountByName = new Map<string, number>();
  for (const entry of opened.entries) {
    expectedCountByName.set(entry.filename, (expectedCountByName.get(entry.filename) ?? 0) + 1);
  }
  // Different snapshots can have a fixed filename. The same bytes cannot
  // supply two entries, even if the authenticated inventory lists them twice.
  const providedCountByName = new Map<string, number>();
  const seenFiles = new Set<string>();
  const duplicateNameSet = new Set<string>();
  for (const d of validated) {
    const identity = d.filename + ':' + d.sha256;
    if (seenFiles.has(identity)) duplicateNameSet.add(d.filename);
    seenFiles.add(identity);
    providedCountByName.set(d.filename, (providedCountByName.get(d.filename) ?? 0) + 1);
  }

  // Flag filenames provided more times than expected (including any unlisted duplicate filename).
  for (const [name, providedCount] of providedCountByName.entries()) {
    const allowedCount = Math.max(1, expectedCountByName.get(name) ?? 0);
    if (providedCount > allowedCount) {
      duplicateNameSet.add(name);
    }
  }
  const duplicateInputs = [...duplicateNameSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const extraNameSet = new Set<string>();
  for (const name of providedCountByName.keys()) {
    if (!expectedCountByName.has(name)) {
      extraNameSet.add(name);
    }
  }
  const extraFiles = [...extraNameSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const normalizedExpectedMeta =
    options.expectedMetaAddress === undefined
      ? undefined
      : normalizeExpectedMetaAddress(options.expectedMetaAddress);

  const reasonSet = new Set<string>();
  const seenMetaAddresses = new Set<string>();
  let metaMismatch = false;
  let hasKeyBackupEntry = false;

  for (const entry of opened.entries) {
    if (BACKUP_KEY_KINDS.includes(entry.kind)) hasKeyBackupEntry = true;
    if (entry.metaAddress !== undefined) {
      seenMetaAddresses.add(entry.metaAddress);
      if (normalizedExpectedMeta !== undefined && entry.metaAddress !== normalizedExpectedMeta) {
        metaMismatch = true;
        reasonSet.add('One or more inventory entries belong to a different seller meta-address than expected.');
      }
    }
  }
  if (seenMetaAddresses.size > 1) {
    metaMismatch = true;
    reasonSet.add('Inventory entries reference conflicting seller meta-addresses.');
  }

  // Two-pass matching:
  // Pass 1: consume exact (filename, sha256, byteLength) matches first (supports shared secret-free filenames).
  // Pass 2: pair remaining unmatched input files with unmatched entries of the same filename as tampered.
  const usedDigest = new Array<boolean>(validated.length).fill(false);
  const matchedCheck = new Array<BackupEntryCheck | undefined>(opened.entries.length).fill(undefined);
  let hasVerifiedKeyBackup = false;

  for (let i = 0; i < opened.entries.length; i++) {
    const entry = opened.entries[i]!;
    if (duplicateNameSet.has(entry.filename)) continue;
    for (let j = 0; j < validated.length; j++) {
      if (usedDigest[j]) continue;
      const d = validated[j]!;
      if (d.filename === entry.filename && d.byteLength === entry.byteLength && d.sha256 === entry.sha256) {
        usedDigest[j] = true;
        if (BACKUP_KEY_KINDS.includes(entry.kind)) hasVerifiedKeyBackup = true;
        matchedCheck[i] = {
          id: entry.id,
          kind: entry.kind,
          filename: entry.filename,
          required: entry.required,
          expectedSha256: entry.sha256,
          expectedByteLength: entry.byteLength,
          actualSha256: d.sha256,
          actualByteLength: d.byteLength,
          status: 'verified',
          ok: true,
          ...(entry.chainId === undefined ? {} : { chainId: entry.chainId }),
          ...(entry.metaAddress === undefined ? {} : { metaAddress: entry.metaAddress }),
        };
        break;
      }
    }
  }

  const missingRequired: string[] = [];
  const missingOptional: string[] = [];
  const tampered: string[] = [];

  for (let i = 0; i < opened.entries.length; i++) {
    if (matchedCheck[i] !== undefined) continue;
    const entry = opened.entries[i]!;
    if (duplicateNameSet.has(entry.filename)) {
      tampered.push(entry.filename);
      reasonSet.add('Duplicate input files were provided for one or more filenames.');
      matchedCheck[i] = {
        id: entry.id,
        kind: entry.kind,
        filename: entry.filename,
        required: entry.required,
        expectedSha256: entry.sha256,
        expectedByteLength: entry.byteLength,
        status: 'duplicate-input',
        ok: false,
        ...(entry.chainId === undefined ? {} : { chainId: entry.chainId }),
        ...(entry.metaAddress === undefined ? {} : { metaAddress: entry.metaAddress }),
      };
      continue;
    }

    let pairedIdx = -1;
    for (let j = 0; j < validated.length; j++) {
      if (usedDigest[j]) continue;
      if (validated[j]!.filename === entry.filename) {
        pairedIdx = j;
        break;
      }
    }

    if (pairedIdx !== -1) {
      usedDigest[pairedIdx] = true;
      const d = validated[pairedIdx]!;
      const status: BackupEntryCheckStatus =
        d.byteLength !== entry.byteLength ? 'size-mismatch' : 'hash-mismatch';
      tampered.push(entry.filename);
      reasonSet.add(
        status === 'size-mismatch'
          ? 'One or more backup files did not match the expected byte length.'
          : 'One or more backup files failed SHA-256 checksum verification.',
      );
      matchedCheck[i] = {
        id: entry.id,
        kind: entry.kind,
        filename: entry.filename,
        required: entry.required,
        expectedSha256: entry.sha256,
        expectedByteLength: entry.byteLength,
        actualSha256: d.sha256,
        actualByteLength: d.byteLength,
        status,
        ok: false,
        ...(entry.chainId === undefined ? {} : { chainId: entry.chainId }),
        ...(entry.metaAddress === undefined ? {} : { metaAddress: entry.metaAddress }),
      };
      continue;
    }

    if (entry.required) {
      missingRequired.push(entry.filename);
      reasonSet.add('One or more required backup files are missing.');
    } else {
      missingOptional.push(entry.filename);
    }
    matchedCheck[i] = {
      id: entry.id,
      kind: entry.kind,
      filename: entry.filename,
      required: entry.required,
      expectedSha256: entry.sha256,
      expectedByteLength: entry.byteLength,
      status: 'missing',
      ok: false,
      ...(entry.chainId === undefined ? {} : { chainId: entry.chainId }),
      ...(entry.metaAddress === undefined ? {} : { metaAddress: entry.metaAddress }),
    };
  }

  if (duplicateInputs.length > 0) {
    reasonSet.add('Duplicate input files were provided for one or more filenames.');
  }

  const keyBackupRequired =
    opened.header.sessionProfile === 'tor-ephemeral' || options.requireKeyBackup === true;
  if (keyBackupRequired && !hasVerifiedKeyBackup) {
    reasonSet.add(
      'Tor/ephemeral backup set requires a verified seller-keystore-v1 or stealth-master-v1 key backup before closing the browser.',
    );
  }
  const allowExtra = options.allowExtraFiles ?? true;
  if (!allowExtra && extraFiles.length > 0) {
    reasonSet.add('One or more unexpected unlisted files were selected.');
  }

  const results: BackupEntryCheck[] = matchedCheck.map((c) => c!);
  const reasons = [...reasonSet];

  const ok =
    missingRequired.length === 0
    && tampered.length === 0
    && duplicateInputs.length === 0
    && !metaMismatch
    && (!keyBackupRequired || hasVerifiedKeyBackup)
    && (allowExtra || extraFiles.length === 0);

  return {
    ok,
    sessionProfile: opened.header.sessionProfile,
    keyBackupRequired,
    hasKeyBackupEntry,
    hasVerifiedKeyBackup,
    results,
    missingRequired,
    missingOptional,
    tampered,
    extraFiles,
    duplicateInputs,
    reasons,
  };
}

export function verifyBackupInventory(
  opened: OpenedBackupInventory,
  files: readonly BackupFileInput[],
  options: VerifyBackupInventoryOptions = {},
): BackupInventoryVerificationResult {
  const list: unknown = files;
  if (!Array.isArray(list)) fail('invalidFile');
  if (list.length > LIMITS.maxBackupFiles) fail('tooLarge');
  const digests: BackupFileDigestInput[] = [];
  for (let idx = 0; idx < list.length; idx++) {
    const raw: unknown = list[idx];
    if (!isRecord(raw)) fail('invalidFile');
    const filename = raw['filename'];
    const bytes = raw['bytes'];
    if (typeof filename !== 'string' || !(bytes instanceof Uint8Array)) {
      fail('invalidFile');
    }
    if (bytes.byteLength > LIMITS.tagArchiveBytes) fail('tooLarge');
    digests.push({ filename, ...hashBackupBytes(bytes) });
  }
  return verifyBackupInventoryDigests(opened, digests, options);
}

// --- 6. Auto-detection helper ---------------------------------------------------------------------------------------

export function detectRecoveryFormat(bytes: Uint8Array): DetectedRecoveryFormat {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    return { format: 'unknown', label: 'Empty or invalid input', encrypted: false, supported: false };
  }

  // Binary .gpa tag archive magic
  if (bytes.byteLength >= 4 && bytes[0] === 0x47 && bytes[1] === 0x50 && bytes[2] === 0x41) {
    if (bytes[3] === 0x31) {
      return { format: 'tagArchive', label: 'Encrypted Tag Archive (.gpa / GPA1)', encrypted: true, supported: true };
    }
    return { format: 'unsupported', label: 'Unsupported Tag Archive version', encrypted: true, supported: false };
  }

  // Check for single leading UTF-8 BOM (permitted for Seller Keystore v1 only)
  const hasBom = bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const view = hasBom ? bytes.subarray(3) : bytes;

  if (view.byteLength > LIMITS.keypairFileBytes) {
    return {
      format: 'tooLarge',
      label: 'File exceeds non-archive backup size limit (1 MiB)',
      encrypted: false,
      supported: false,
    };
  }
  {
    let asciiOnly = true;
    for (let i = 0; i < view.byteLength; i++) {
      const b = view[i];
      if (b === undefined || !(b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e))) {
        asciiOnly = false;
        break;
      }
    }
    if (asciiOnly) {
      const text = new TextDecoder('ascii').decode(view);
      // The payment attempts journal is a different GhostPay file that this utility cannot open. Recognize only its
      // exact fixed v1 domain, and never after a BOM: the offline journal reader refuses a BOM-prefixed file too.
      if (!hasBom && text.startsWith(PAYMENT_JOURNAL_DOMAIN)) {
        return {
          format: 'paymentJournal',
          label: 'Encrypted Payment Attempts Journal (not a recovery backup)',
          encrypted: true,
          supported: false,
        };
      }
      if (!hasBom && text.startsWith(`${RAW_LINES[0]}\n`)) {
        return {
          format: 'rawPrivateKey',
          label: 'Raw One-Time Payment Private Key (.txt)',
          encrypted: false,
          supported: true,
        };
      }
      let parsed: unknown;
      try {
        parsed = parseStrictJson(text);
      } catch {
        return { format: 'unknown', label: 'Unrecognized file format', encrypted: false, supported: false };
      }
      if (isRecord(parsed)) {
        const claimed = parsed['format'];
        if (claimed === undefined && typeof parsed['v'] === 'number') {
          if (parsed['v'] === 1) {
            return {
              format: 'sellerKeystore',
              label: 'Encrypted Seller Keystore (v1)',
              encrypted: true,
              supported: true,
            };
          }
          return {
            format: 'unsupported',
            label: 'Unsupported Seller Keystore version',
            encrypted: true,
            supported: false,
          };
        }
        if (!hasBom && typeof claimed === 'string') {
          if (claimed === PUBLIC_FORMAT) {
            return {
              format: 'public',
              label: 'Public Stealth Payment Record (v1)',
              encrypted: false,
              supported: true,
            };
          }
          if (claimed === KEYPAIR_FORMAT) {
            return {
              format: 'keypair',
              label: 'Encrypted Stealth Payment Keys (v1)',
              encrypted: true,
              supported: true,
            };
          }
          if (claimed === MASTER_FORMAT) {
            return {
              format: 'master',
              label: 'Encrypted Master Stealth Backup (v1)',
              encrypted: true,
              supported: true,
            };
          }
          if (claimed === BACKUP_INVENTORY_FORMAT) {
            return {
              format: 'backupInventory',
              label: 'Encrypted Backup Inventory (v1)',
              encrypted: true,
              supported: true,
            };
          }
          if (/^ghostpay-(?:stealth-(?:public|keypair|master)|backup-inventory)-v[0-9]+$/.test(claimed)) {
            return {
              format: 'unsupported',
              label: 'Unsupported GhostPay backup format version',
              encrypted: false,
              supported: false,
            };
          }
        }
      }
    }
  }

  return { format: 'unknown', label: 'Unrecognized file format', encrypted: false, supported: false };
}
