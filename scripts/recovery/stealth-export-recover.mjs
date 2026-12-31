#!/usr/bin/env node
// Independent reference decoder for the spec 18 stealth key export formats
// (docs/specs/18-stealth-keypair-export-formats.md): ghostpay-stealth-public-v1, ghostpay-stealth-keypair-v1,
// ghostpay-stealth-master-v1 and the raw private-key text, plus the legacy seller keystore v1 (`ghostpay-keystore.json`,
// docs/specs/18-seller-keystore-v1-format.md). Built only on node:crypto (scrypt, AES-256-GCM) and
// @noble/curves + @noble/hashes; it imports no GhostPay package or repository source, so a successful decode proves
// the files are recoverable without GhostPay. Every rule below is reimplemented from the format documents.
//
// Usage (the passphrase is read from stdin or a no-echo prompt, never from argv or the environment):
//   node scripts/recovery/stealth-export-recover.mjs <file> [--inspect] [--expected-chain <id>]
//        [--expected-meta-address <st:eth:0x...>] [--scan-announcement <json>|@<path>]... [--reveal-private-keys]
// Exit status: 0 success, 1 refused (fixed error code on stderr), 2 usage error.
import { createDecipheriv, scrypt } from 'node:crypto';
import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

export const PUBLIC_FORMAT = 'ghostpay-stealth-public-v1';
export const KEYPAIR_FORMAT = 'ghostpay-stealth-keypair-v1';
export const MASTER_FORMAT = 'ghostpay-stealth-master-v1';
export const KEYPAIR_DOMAIN = 'GhostPay.stealth-keypair.v1';
export const MASTER_DOMAIN = 'GhostPay.stealth-master.v1';
export const DERIVATION = 'eip5564-scheme1-adr0001';
/** Legacy seller keystore AAD domain (keystore format section 4). The keystore has no `format` field. */
export const KEYSTORE_DOMAIN = 'GhostPay.keystore.v1';
/** Format section 1.6 (keystore: keystore format section 1): bytes of the file text, checked before JSON parsing. */
export const LIMITS = Object.freeze({ publicRecordBytes: 4096, keypairFileBytes: 1_048_576, masterFileBytes: 8192, sellerKeystoreBytes: 8192, maxPayments: 1024 });

const MAX_BLOCK_NUMBER = (1n << 64n) - 1n;
const TAG_BYTES = 16;
const SCOPES = ['single', 'selected', 'all-discovered'];
const RECORD_KEYS = ['format', 'version', 'schemeId', 'chainId', 'stealthAddress', 'publicKey', 'ephemeralPublicKey', 'viewTag', 'announcement', 'exportedAt'];
const LOCATOR_KEYS = ['blockHash', 'blockNumber', 'logIndex'];
const KEYPAIR_KEYS = ['format', 'version', 'scope', 'chainId', 'count', 'payments', 'kdf', 'cipher', 'ciphertext'];
const MASTER_KEYS = ['format', 'version', 'schemeId', 'derivation', 'metaAddress', 'spendingPublicKey', 'viewingPublicKey', 'exportedAt', 'kdf', 'cipher', 'ciphertext'];
const KEYSTORE_KEYS = ['v', 'kdf', 'kdfParams', 'cipher', 'iv', 'meta', 'ciphertext'];
const ASCII = /^[\t\n\r\x20-\x7e]*$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const MESSAGES = {
  conflict: 'two records share an address with different ephemeral keys',
  duplicate: 'the file repeats a stealth address',
  invalidAnnouncement: 'the announcement is malformed',
  invalidFile: 'the file is not a valid stealth export',
  keyDoesNotMatch: 'a private key does not control its recorded address',
  masterKeysDoNotMatch: 'the master keys do not match the header public keys',
  notOwned: 'the announcement does not belong to this master key pair',
  sellerKeysDoNotMatch: 'the decrypted seller keys do not match the meta-address and invoice signer in the file',
  tooLarge: 'the file is larger than the format allows',
  unsupportedScheme: 'only ERC-5564 scheme 1 is supported',
  unsupportedVersion: 'this format version is not supported by this reader',
  wrongChain: 'the file is for a different chain',
  wrongMetaAddress: 'the file belongs to a different meta-address',
  wrongPassphraseOrModified: 'wrong passphrase, or the file was modified',
};

/** Fixed-code refusal; the message never contains input or secret material. */
export class RecoveryError extends Error {
  constructor(code) {
    super(MESSAGES[code] ?? code);
    this.name = 'RecoveryError';
    this.code = code;
  }
}

const fail = (code) => {
  throw new RecoveryError(code);
};

/** Best-effort in-memory wipe; JS strings cannot be wiped, so secrets stay in byte arrays wherever possible. */
export function wipe(...buffers) {
  for (const b of buffers) if (b instanceof Uint8Array) b.fill(0);
}

// --- strict JSON (format section 1.1): duplicate keys rejected; every number is a non-negative safe integer -------

function parseStrictJson(s) {
  let i = 0;
  const ws = () => {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t' || s[i] === '\n' || s[i] === '\r')) i++;
  };
  const value = (depth) => {
    if (depth > 8) fail('invalidFile');
    const c = s[i];
    if (c === '{') return object(depth);
    if (c === '[') return array(depth);
    if (c === '"') return string();
    for (const [word, v] of [['true', true], ['false', false], ['null', null]]) {
      if (s.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    const m = /^(?:0|[1-9][0-9]*)(?![-+.0-9eE])/.exec(s.slice(i, i + 32));
    if (m === null) fail('invalidFile');
    const n = Number(m[0]);
    if (!Number.isSafeInteger(n)) fail('invalidFile');
    i += m[0].length;
    return n;
  };
  const string = () => {
    i++;
    let out = '';
    for (;;) {
      if (i >= s.length) fail('invalidFile');
      const c = s[i];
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
      const e = s[i + 1];
      i += 2;
      const simple = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (e !== undefined && Object.hasOwn(simple, e)) out += simple[e];
      else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i, i + 4))) {
        out += String.fromCharCode(Number.parseInt(s.slice(i, i + 4), 16));
        i += 4;
      } else fail('invalidFile');
    }
  };
  const array = (depth) => {
    i++;
    const out = [];
    ws();
    if (s[i] === ']') {
      i++;
      return out;
    }
    for (;;) {
      ws();
      out.push(value(depth + 1));
      ws();
      const c = s[i++];
      if (c === ']') return out;
      if (c !== ',') fail('invalidFile');
    }
  };
  const object = (depth) => {
    i++;
    const out = Object.create(null);
    ws();
    if (s[i] === '}') {
      i++;
      return out;
    }
    for (;;) {
      ws();
      if (s[i] !== '"') fail('invalidFile');
      const key = string();
      if (Object.hasOwn(out, key)) fail('invalidFile');
      ws();
      if (s[i++] !== ':') fail('invalidFile');
      ws();
      out[key] = value(depth + 1);
      ws();
      const c = s[i++];
      if (c === '}') return out;
      if (c !== ',') fail('invalidFile');
    }
  };
  ws();
  const v = value(0);
  ws();
  if (i !== s.length) fail('invalidFile');
  return v;
}

/** Format section 1.5: keys sorted by code point, no whitespace, decimal integers, JSON.stringify strings. */
export function canonical(v) {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v < 0) throw new TypeError('canonical: integers only');
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  throw new TypeError('canonical: unsupported value');
}

/** Size bound first, then the character set, then strict JSON; the ASCII rule makes characters equal bytes. */
function parseText(text, maxBytes) {
  if (typeof text !== 'string') fail('invalidFile');
  if (text.length > maxBytes) fail('tooLarge');
  if (!ASCII.test(text)) fail('invalidFile');
  try {
    return parseStrictJson(text);
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    return fail('invalidFile');
  }
}

// --- field validators: each returns the exact accepted value or throws `bad` ---------------------------------------

function exactObject(v, keys, bad) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(bad);
  const actual = Object.keys(v).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) fail(bad);
  return v;
}

function integer(v, min, max, bad) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) fail(bad);
  return v;
}

function lowerHex(v, minBytes, maxBytes, bad) {
  if (typeof v !== 'string' || v.length < 2 + 2 * minBytes || v.length > 2 + 2 * maxBytes || !/^0x(?:[0-9a-f]{2})+$/.test(v)) fail(bad);
  return v;
}

function compressedPoint(v, bad) {
  if (typeof v !== 'string' || !/^0x0[23][0-9a-f]{64}$/.test(v)) fail(bad);
  try {
    secp256k1.Point.fromBytes(hexToBytes(v.slice(2))).assertValidity();
  } catch {
    fail(bad);
  }
  return v;
}

/** EIP-55 checksum of 40 lowercase hex digits (keccak256 of their ASCII). */
export function checksumAddress(lower40) {
  const hash = bytesToHex(keccak_256(new TextEncoder().encode(lower40)));
  let out = '0x';
  for (let i = 0; i < 40; i++) out += Number.parseInt(hash[i], 16) >= 8 ? lower40[i].toUpperCase() : lower40[i];
  return out;
}

function eip55(v, bad) {
  if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v) || checksumAddress(v.slice(2).toLowerCase()) !== v) fail(bad);
  return v;
}

/** keccak256(uncompressed(P)[1:])[12:], EIP-55. */
export function addressOfPoint(pointBytes) {
  const xy = secp256k1.Point.fromBytes(pointBytes).toBytes(false).subarray(1);
  return checksumAddress(bytesToHex(keccak_256(xy).subarray(12)));
}

function timestamp(v, bad) {
  if (typeof v !== 'string' || !TIME.test(v)) fail(bad);
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== `${v.slice(0, 19)}.000Z`) fail(bad);
  return v;
}

function blockNumber(v, bad) {
  if (typeof v !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/.test(v) || BigInt(v) > MAX_BLOCK_NUMBER) fail(bad);
  return v;
}

/** A later version of the same format family is reported as unsupported; another identifier is never reinterpreted. */
function shaped(v, format, keys, bad) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(bad);
  const family = format.slice(0, format.lastIndexOf('-v') + 2);
  const claimed = v.format;
  if (typeof claimed === 'string' && claimed !== format && claimed.startsWith(family) && /^[0-9]+$/.test(claimed.slice(family.length))) fail('unsupportedVersion');
  if (claimed !== format) fail(bad);
  if (typeof v.version === 'number' && Number.isSafeInteger(v.version) && v.version !== 1) fail('unsupportedVersion');
  if (v.version !== 1) fail(bad);
  return exactObject(v, keys, bad);
}

function schemeOne(v, bad) {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v !== 1) fail('unsupportedScheme');
  if (v !== 1) fail(bad);
  return 1;
}

/** Format section 2. Returns a fresh record in the documented key order. */
function validateRecord(v, bad) {
  const r = shaped(v, PUBLIC_FORMAT, RECORD_KEYS, bad);
  const schemeId = schemeOne(r.schemeId, bad);
  const chainId = integer(r.chainId, 1, Number.MAX_SAFE_INTEGER, bad);
  const stealthAddress = eip55(r.stealthAddress, bad);
  const pk = exactObject(r.publicKey, ['encoding', 'value'], bad);
  if (pk.encoding !== 'secp256k1-compressed') fail(bad);
  const value = compressedPoint(pk.value, bad);
  const ephemeralPublicKey = compressedPoint(r.ephemeralPublicKey, bad);
  const viewTag = lowerHex(r.viewTag, 1, 1, bad);
  const hasTx = typeof r.announcement === 'object' && r.announcement !== null && Object.hasOwn(r.announcement, 'transactionHash');
  const a = exactObject(r.announcement, hasTx ? [...LOCATOR_KEYS, 'transactionHash'] : LOCATOR_KEYS, bad);
  const announcement = {
    blockHash: lowerHex(a.blockHash, 32, 32, bad),
    blockNumber: blockNumber(a.blockNumber, bad),
    logIndex: integer(a.logIndex, 0, Number.MAX_SAFE_INTEGER, bad),
  };
  if (hasTx) announcement.transactionHash = lowerHex(a.transactionHash, 32, 32, bad);
  const exportedAt = timestamp(r.exportedAt, bad);
  if (addressOfPoint(hexToBytes(value.slice(2))) !== stealthAddress) fail('keyDoesNotMatch');
  return {
    format: PUBLIC_FORMAT, version: 1, schemeId, chainId, stealthAddress,
    publicKey: { encoding: 'secp256k1-compressed', value }, ephemeralPublicKey, viewTag, announcement, exportedAt,
  };
}

/** Format section 3 import bounds, all checked before any KDF work. */
function kdfParams(v) {
  const k = exactObject(v, ['name', 'N', 'r', 'p', 'dkLen', 'salt'], 'invalidFile');
  if (k.name !== 'scrypt' || k.dkLen !== 32) fail('invalidFile');
  const N = integer(k.N, 1 << 14, 1 << 18, 'invalidFile');
  if ((N & (N - 1)) !== 0) fail('invalidFile');
  return { name: 'scrypt', N, r: integer(k.r, 1, 8, 'invalidFile'), p: integer(k.p, 1, 2, 'invalidFile'), dkLen: 32, salt: lowerHex(k.salt, 16, 64, 'invalidFile') };
}

function cipherParams(v) {
  const c = exactObject(v, ['name', 'iv', 'tagLength'], 'invalidFile');
  if (c.name !== 'AES-256-GCM' || c.tagLength !== 128) fail('invalidFile');
  return { name: 'AES-256-GCM', iv: lowerHex(c.iv, 12, 12, 'invalidFile'), tagLength: 128 };
}

// --- canonical bodies (format sections 4 and 5): fixed literals around 64-hex-digit scalars -----------------------

const keypairLiterals = (count) => ['{"privateKeys":["0x', ...Array(count - 1).fill('","0x'), '"]}'];
const MASTER_LITERALS = ['{"spendingKey":"0x', '","viewingKey":"0x', '"}'];
const sealedLength = (literals) => literals.reduce((sum, l) => sum + l.length, 0) + 64 * (literals.length - 1) + TAG_BYTES;

/** The plaintext must be exactly the canonical body; returns the 32-byte scalars or undefined (all wiped). */
function decodeBody(plain, literals) {
  const enc = literals.map((l) => Buffer.from(l, 'ascii'));
  if (plain.length !== enc.reduce((sum, p) => sum + p.length, 0) + 64 * (enc.length - 1)) return undefined;
  const keys = [];
  let at = 0;
  const nibble = (c) => (c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1);
  for (let i = 0; i < enc.length; i++) {
    for (const byte of enc[i]) {
      if (plain[at++] !== byte) {
        wipe(...keys);
        return undefined;
      }
    }
    if (i === enc.length - 1) break;
    const key = new Uint8Array(32);
    keys.push(key);
    for (let j = 0; j < 32; j++) {
      const hi = nibble(plain[at++]);
      const lo = nibble(plain[at++]);
      if (hi < 0 || lo < 0) {
        wipe(...keys);
        return undefined;
      }
      key[j] = (hi << 4) | lo;
    }
  }
  return keys;
}

/** A scalar k with 1 <= k < n (secp256k1 order). */
function inRange(key) {
  return key instanceof Uint8Array && secp256k1.utils.isValidSecretKey(key);
}

const compressedOf = (key) => `0x${bytesToHex(secp256k1.getPublicKey(key, true))}`;

/** True only when `key` is the private key of exactly this record's public key and address. */
function controls(key, record) {
  const pub = secp256k1.getPublicKey(key, true);
  return `0x${bytesToHex(pub)}` === record.publicKey.value && addressOfPoint(pub) === record.stealthAddress;
}

// --- envelope (format section 3) ----------------------------------------------------------------------------------

const scryptAsync = (pass, salt, N, r, p) => new Promise((ok, reject) => {
  scrypt(pass, salt, 32, { N, r, p, maxmem: 2 ** 29 }, (error, key) => (error ? reject(error) : ok(key)));
});

/**
 * scrypt over the NFKC passphrase, then AES-256-GCM with a 128-bit tag at the end of `sealed`. Wrong passphrase and
 * tampering are one error by design. The caller owns and wipes the returned plaintext.
 */
async function openSealed(passphrase, { salt, N, r, p, iv, sealed, aad }) {
  if (typeof passphrase !== 'string') fail('wrongPassphraseOrModified');
  const pass = Buffer.from(passphrase.normalize('NFKC'), 'utf8');
  let key;
  try {
    key = await scryptAsync(pass, salt, N, r, p);
  } finally {
    wipe(pass);
  }
  const parts = [];
  try {
    const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    d.setAAD(aad);
    d.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
    parts.push(d.update(sealed.subarray(0, sealed.length - TAG_BYTES)));
    parts.push(d.final());
    return Buffer.concat(parts);
  } catch {
    return fail('wrongPassphraseOrModified');
  } finally {
    wipe(key, ...parts);
  }
}

/** Spec 18 envelope (format section 3): AAD = UTF-8(DOMAIN + "\n" + canonical(header)). */
function openEnvelope(domain, header, ciphertextHex, passphrase) {
  return openSealed(passphrase, {
    salt: Buffer.from(header.kdf.salt.slice(2), 'hex'),
    N: header.kdf.N,
    r: header.kdf.r,
    p: header.kdf.p,
    iv: Buffer.from(header.cipher.iv.slice(2), 'hex'),
    sealed: Buffer.from(ciphertextHex.slice(2), 'hex'),
    aad: Buffer.from(`${domain}\n${canonical(header)}`, 'utf8'),
  });
}

// --- public API -----------------------------------------------------------------------------------------------------

/** Validates a `ghostpay-stealth-public-v1` record (format section 2). It is not authenticated: it holds no MAC. */
export function parsePublicRecord(text) {
  return validateRecord(parseText(text, LIMITS.publicRecordBytes), 'invalidFile');
}

/** Pretty JSON in the documented key order, no trailing newline: what a conforming exporter writes. */
export function serializePublicRecord(record) {
  return JSON.stringify(validateRecord(record, 'invalidFile'), null, 2);
}

/** Validates the full `ghostpay-stealth-keypair-v1` header (format section 4) without any KDF work. */
export function inspectKeypairFile(text) {
  const f = shaped(parseText(text, LIMITS.keypairFileBytes), KEYPAIR_FORMAT, KEYPAIR_KEYS, 'invalidFile');
  const scope = f.scope;
  if (typeof scope !== 'string' || !SCOPES.includes(scope)) fail('invalidFile');
  const chainId = integer(f.chainId, 1, Number.MAX_SAFE_INTEGER, 'invalidFile');
  const count = integer(f.count, 1, LIMITS.maxPayments, 'invalidFile');
  if ((scope === 'single' && count !== 1) || !Array.isArray(f.payments) || f.payments.length !== count) fail('invalidFile');
  const kdf = kdfParams(f.kdf);
  const cipher = cipherParams(f.cipher);
  const sealed = sealedLength(keypairLiterals(count));
  const ciphertext = lowerHex(f.ciphertext, sealed, sealed, 'invalidFile');
  const payments = f.payments.map((entry) => validateRecord(entry, 'invalidFile'));
  if (payments.some((p) => p.chainId !== chainId)) fail('invalidFile');
  const addresses = payments.map((p) => p.stealthAddress.toLowerCase());
  if (new Set(addresses).size !== addresses.length) fail('duplicate');
  if (addresses.some((a, i) => i > 0 && addresses[i - 1] >= a)) fail('invalidFile');
  return { header: { format: KEYPAIR_FORMAT, version: 1, scope, chainId, count, payments, kdf, cipher }, ciphertext };
}

/**
 * Atomic decryption of a keypair file: either every key is in range and controls its record, or nothing is returned
 * and every decrypted byte is wiped. The caller owns and wipes the returned `privateKey` arrays.
 */
export async function decryptKeypairFile(text, passphrase, { expectedChainId } = {}) {
  const { header, ciphertext } = inspectKeypairFile(text);
  if (expectedChainId !== undefined && expectedChainId !== header.chainId) fail('wrongChain');
  const plain = await openEnvelope(KEYPAIR_DOMAIN, header, ciphertext, passphrase);
  let keys;
  try {
    keys = decodeBody(plain, keypairLiterals(header.count));
    if (keys === undefined || !keys.every(inRange)) fail('invalidFile');
    if (header.payments.some((record, i) => !controls(keys[i], record))) fail('keyDoesNotMatch');
    return { header, payments: header.payments.map((record, i) => ({ record, privateKey: keys[i] })) };
  } catch (error) {
    if (keys !== undefined) wipe(...keys);
    throw error;
  } finally {
    wipe(plain);
  }
}

/** `st:eth:0x` + compressed spending key hex + compressed viewing key hex. */
export const metaAddressOf = (spendingPublicKey, viewingPublicKey) => `st:eth:0x${spendingPublicKey.slice(2)}${viewingPublicKey.slice(2)}`;

/** Validates the full `ghostpay-stealth-master-v1` header (format section 5) without any KDF work. */
export function inspectMasterFile(text) {
  const f = shaped(parseText(text, LIMITS.masterFileBytes), MASTER_FORMAT, MASTER_KEYS, 'invalidFile');
  const schemeId = schemeOne(f.schemeId, 'invalidFile');
  if (f.derivation !== DERIVATION) fail('invalidFile');
  const spendingPublicKey = compressedPoint(f.spendingPublicKey, 'invalidFile');
  const viewingPublicKey = compressedPoint(f.viewingPublicKey, 'invalidFile');
  if (spendingPublicKey === viewingPublicKey) fail('invalidFile');
  const metaAddress = metaAddressOf(spendingPublicKey, viewingPublicKey);
  if (f.metaAddress !== metaAddress) fail('invalidFile');
  const exportedAt = timestamp(f.exportedAt, 'invalidFile');
  const kdf = kdfParams(f.kdf);
  const cipher = cipherParams(f.cipher);
  const sealed = sealedLength(MASTER_LITERALS);
  const ciphertext = lowerHex(f.ciphertext, sealed, sealed, 'invalidFile');
  return { header: { format: MASTER_FORMAT, version: 1, schemeId, derivation: DERIVATION, metaAddress, spendingPublicKey, viewingPublicKey, exportedAt, kdf, cipher }, ciphertext };
}

/** Atomic decryption of a master backup; the caller owns and wipes `spendingKey` and `viewingKey`. */
export async function decryptMasterFile(text, passphrase) {
  const { header, ciphertext } = inspectMasterFile(text);
  const plain = await openEnvelope(MASTER_DOMAIN, header, ciphertext, passphrase);
  let keys;
  try {
    keys = decodeBody(plain, MASTER_LITERALS);
    if (keys === undefined || !keys.every(inRange)) fail('invalidFile');
    const [spendingKey, viewingKey] = keys;
    if (compressedOf(spendingKey) !== header.spendingPublicKey || compressedOf(viewingKey) !== header.viewingPublicKey) fail('masterKeysDoNotMatch');
    return { header, spendingKey, viewingKey };
  } catch (error) {
    if (keys !== undefined) wipe(...keys);
    throw error;
  } finally {
    wipe(plain);
  }
}

// --- legacy seller keystore v1 (docs/specs/18-seller-keystore-v1-format.md) --------------------------------------

/** Keystore format section 3: the only body GhostPay writes (lowercase hex, no `0x`, this key order, no whitespace). */
const KEYSTORE_LITERALS = ['{"spendingKey":"', '","viewingKey":"', '","signingKey":"', '"}'];

function bareHex(v, minBytes, maxBytes, bad) {
  if (typeof v !== 'string' || v.length < 2 * minBytes || v.length > 2 * maxBytes || !/^(?:[0-9a-f]{2})+$/.test(v)) fail(bad);
  return v;
}

/** Canonical `st:eth:0x` + two distinct compressed secp256k1 points in lowercase hex. */
function metaAddressKeys(v, bad) {
  if (typeof v !== 'string' || !/^st:eth:0x[0-9a-f]{132}$/.test(v)) fail(bad);
  const spendingPublicKey = compressedPoint(`0x${v.slice(9, 75)}`, bad);
  const viewingPublicKey = compressedPoint(`0x${v.slice(75)}`, bad);
  if (spendingPublicKey === viewingPublicKey) fail(bad);
  return { spendingPublicKey, viewingPublicKey };
}

/**
 * Validates the complete seller keystore header (keystore format sections 1 and 2) without any KDF work. Another
 * integer `v` is reported as unsupported and never reinterpreted. The header is bound into the AEAD, so it is
 * authenticated only by a successful decryption.
 */
export function inspectSellerKeystore(text) {
  const f = parseText(text, LIMITS.sellerKeystoreBytes);
  if (typeof f !== 'object' || f === null || Array.isArray(f)) fail('invalidFile');
  if (typeof f.v === 'number' && f.v !== 1) fail('unsupportedVersion');
  exactObject(f, KEYSTORE_KEYS, 'invalidFile');
  if (f.v !== 1 || f.kdf !== 'scrypt' || f.cipher !== 'AES-256-GCM') fail('invalidFile');
  const k = exactObject(f.kdfParams, ['N', 'r', 'p', 'salt'], 'invalidFile');
  const N = integer(k.N, 1 << 14, 1 << 18, 'invalidFile');
  if ((N & (N - 1)) !== 0) fail('invalidFile');
  const r = integer(k.r, 1, 8, 'invalidFile');
  const p = integer(k.p, 1, 2, 'invalidFile');
  const salt = bareHex(k.salt, 16, 64, 'invalidFile');
  const iv = bareHex(f.iv, 12, 12, 'invalidFile');
  const sealed = sealedLength(KEYSTORE_LITERALS);
  const ciphertext = bareHex(f.ciphertext, sealed, sealed, 'invalidFile');
  const m = exactObject(f.meta, ['metaAddress', 'signer'], 'invalidFile');
  const { spendingPublicKey, viewingPublicKey } = metaAddressKeys(m.metaAddress, 'invalidFile');
  if (typeof m.signer !== 'string' || !/^0[23][0-9a-f]{64}$/.test(m.signer)) fail('invalidFile');
  compressedPoint(`0x${m.signer}`, 'invalidFile');
  return {
    header: {
      version: 1, metaAddress: m.metaAddress, spendingPublicKey, viewingPublicKey, signer: m.signer,
      kdf: { name: 'scrypt', N, r, p, salt }, cipher: { name: 'AES-256-GCM', iv, tagLength: 128 },
    },
    ciphertext,
  };
}

/**
 * Atomic decryption of a seller keystore: all three keys must be in range, match the meta-address and invoice signer
 * in the file, and the signer must differ from both stealth keys. The invoice-signing key is verified and wiped here,
 * never returned; the caller owns and wipes `spendingKey` and `viewingKey`.
 */
export async function decryptSellerKeystore(text, passphrase) {
  const { header, ciphertext } = inspectSellerKeystore(text);
  const { kdf, cipher } = header;
  const plain = await openSealed(passphrase, {
    salt: Buffer.from(kdf.salt, 'hex'),
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    iv: Buffer.from(cipher.iv, 'hex'),
    sealed: Buffer.from(ciphertext, 'hex'),
    aad: Buffer.from(`${KEYSTORE_DOMAIN}|${header.metaAddress}|${header.signer}|${kdf.N}|${kdf.r}|${kdf.p}`, 'utf8'),
  });
  let keys;
  try {
    keys = decodeBody(plain, KEYSTORE_LITERALS);
    if (keys === undefined || !keys.every(inRange)) fail('invalidFile');
    const [spendingKey, viewingKey, signingKey] = keys;
    const signer = compressedOf(signingKey);
    if (compressedOf(spendingKey) !== header.spendingPublicKey || compressedOf(viewingKey) !== header.viewingPublicKey
      || signer !== `0x${header.signer}` || signer === header.spendingPublicKey || signer === header.viewingPublicKey) fail('sellerKeysDoNotMatch');
    wipe(signingKey);
    return { header, spendingKey, viewingKey };
  } catch (error) {
    if (keys !== undefined) wipe(...keys);
    throw error;
  } finally {
    wipe(plain);
  }
}

/**
 * ADR-0001 scheme 1 from the master pair (format section 5): S = p_view*R, s_h = keccak256(S), view tag = s_h[0],
 * p_stealth = (p_spend + s_h) mod n. Ownership requires a matching address and any claimed public key. A deep-scan payment
 * whose announced view tag differs is still recovered. A match is ownership, not payment confirmation or finality.
 * Returns `privateKey` (caller wipes) only when the announcement belongs to this pair.
 */
export function deriveFromAnnouncement(pair, announcement) {
  if (typeof pair !== 'object' || pair === null || Array.isArray(pair)) fail('invalidFile');
  const { spendingKey, viewingKey } = pair;
  if (!(spendingKey instanceof Uint8Array) || spendingKey.byteLength !== 32 || !inRange(spendingKey)) fail('invalidFile');
  if (!(viewingKey instanceof Uint8Array) || viewingKey.byteLength !== 32 || !inRange(viewingKey)) fail('invalidFile');
  if (typeof announcement !== 'object' || announcement === null || Array.isArray(announcement)) fail('invalidAnnouncement');
  // A format claim commits to the full public-record schema. Never silently
  // reinterpret a malformed or later version as a bare announcement.
  const record = Object.hasOwn(announcement, 'format') ? validateRecord(announcement, 'invalidAnnouncement') : undefined;
  const scheme = announcement.schemeId;
  if (scheme !== undefined && scheme !== 1 && scheme !== '1' && scheme !== 1n) fail('unsupportedScheme');
  const eph = typeof announcement.ephemeralPublicKey === 'string' ? announcement.ephemeralPublicKey.toLowerCase() : undefined;
  compressedPoint(eph, 'invalidAnnouncement');
  const announced = announcement.stealthAddress;
  if (typeof announced !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(announced)) fail('invalidAnnouncement');
  const metadata = announcement.metadata;
  if (metadata !== undefined && (typeof metadata !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(metadata))) fail('invalidAnnouncement');
  let shared;
  let sh;
  let privateKey;
  let keepKey = false;
  try {
    shared = secp256k1.getSharedSecret(viewingKey, hexToBytes(eph.slice(2)), true);
    sh = keccak_256(shared);
    const derivedViewTag = `0x${bytesToHex(sh.subarray(0, 1))}`;
    const field = secp256k1.Point.Fn;
    // Hash output is not a canonical scalar. Reduce it before adding the secret.
    const tweak = field.create(field.fromBytes(sh, true));
    privateKey = field.toBytes(field.add(field.fromBytes(spendingKey), tweak));
    if (!inRange(privateKey)) fail('notOwned');
    const pub = secp256k1.getPublicKey(privateKey, true);
    const publicKey = `0x${bytesToHex(pub)}`;
    const stealthAddress = addressOfPoint(pub);
    const owned = stealthAddress.toLowerCase() === announced.toLowerCase()
      && (record === undefined || record.publicKey.value === publicKey);
    const announcedViewTag = record?.viewTag ?? metadata?.slice(0, 4).toLowerCase();
    const result = {
      owned,
      stealthAddress,
      publicKey,
      ephemeralPublicKey: eph,
      derivedViewTag,
      ...(announcedViewTag === undefined ? {} : { announcedViewTag }),
    };
    if (!owned) return result;
    keepKey = true;
    return { ...result, privateKey };
  } finally {
    wipe(shared, sh);
    if (!keepKey) wipe(privateKey);
  }
}

const RAW_LINES = [
  'GhostPay one-time payment private key',
  'This is a single EVM private key, not a seed phrase or recovery phrase.',
  'It controls only the address below, including any future deposits to it.',
  'Anyone who has this key can spend funds at this address.',
  '',
];

/**
 * Parses `ghostpay-stealth-private-key.txt` (format section 6): exact lines, LF endings, final LF, and a key that
 * controls the stated address. The caller owns and wipes `privateKey`.
 */
export function parseRawPrivateKeyText(text) {
  if (typeof text !== 'string' || text.length > LIMITS.publicRecordBytes || !ASCII.test(text) || !text.endsWith('\n')) fail('invalidFile');
  const lines = text.slice(0, -1).split('\n');
  if (lines.length !== 8 || RAW_LINES.some((l, i) => lines[i] !== l)) fail('invalidFile');
  const chain = /^Chain ID: ([1-9][0-9]*)$/.exec(lines[5]);
  const addr = /^Address: (0x[0-9a-fA-F]{40})$/.exec(lines[6]);
  const key = /^Private key: 0x([0-9a-f]{64})$/.exec(lines[7]);
  if (chain === null || addr === null || key === null) fail('invalidFile');
  const chainId = integer(Number(chain[1]), 1, Number.MAX_SAFE_INTEGER, 'invalidFile');
  const stealthAddress = eip55(addr[1], 'invalidFile');
  const privateKey = hexToBytes(key[1]);
  if (!inRange(privateKey)) {
    wipe(privateKey);
    fail('invalidFile');
  }
  if (addressOfPoint(secp256k1.getPublicKey(privateKey, true)) !== stealthAddress) {
    wipe(privateKey);
    fail('keyDoesNotMatch');
  }
  return { chainId, stealthAddress, privateKey };
}

/**
 * Routes a text to its parser by its claimed `format`, by the raw-key text heading, or, for the legacy seller keystore
 * (which has no `format`), by its integer `v`: 1 is read, any other integer is an unsupported keystore version.
 */
export function detectFormat(text) {
  return classify(text).kind;
}

/** `kind` as detectFormat reports it, plus `keystoreFamily` for any seller keystore version, supported or not. */
function classify(text) {
  const none = { kind: undefined, keystoreFamily: false };
  if (typeof text !== 'string') return none;
  if (text.startsWith(`${RAW_LINES[0]}\n`)) return { kind: 'rawPrivateKey', keystoreFamily: false };
  if (text.length > LIMITS.keypairFileBytes || !ASCII.test(text)) return none;
  let v;
  try {
    v = parseStrictJson(text);
  } catch {
    return none;
  }
  const obj = typeof v === 'object' && v !== null && !Array.isArray(v) ? v : undefined;
  const format = obj?.format;
  const spec18 = (kind) => ({ kind, keystoreFamily: false });
  if (format === PUBLIC_FORMAT) return spec18('public');
  if (format === KEYPAIR_FORMAT) return spec18('keypair');
  if (format === MASTER_FORMAT) return spec18('master');
  if (typeof format === 'string' && /^ghostpay-stealth-(?:public|keypair|master)-v[0-9]+$/.test(format)) return spec18('unsupported');
  if (obj !== undefined && format === undefined && typeof obj.v === 'number') return { kind: obj.v === 1 ? 'sellerKeystore' : 'unsupported', keystoreFamily: true };
  return none;
}

// --- CLI ------------------------------------------------------------------------------------------------------------

const USAGE = `usage: node scripts/recovery/stealth-export-recover.mjs <file> [options]
  --inspect                  validate and print public information only (incompatible with --reveal-private-keys
                             and --scan-announcement)
  --expected-chain <id>      require this chain in a payment, public or raw-key file (also with --inspect)
                             a master backup or seller keystore is chain-neutral and refuses this option
  --expected-meta-address <st:eth:0x...>
                             master backup or seller keystore only: refuse a file for another meta-address,
                             before the passphrase is read (also with --inspect). The header is authenticated only
                             by decryption, so a match under --inspect is not proof the file belongs to you
  --scan-announcement <json> master backup or seller keystore only: derive the one-time address for an announcement
                             given as JSON ({"ephemeralPublicKey","stealthAddress"[,"metadata"]}) or @<path>;
                             repeatable
  --reveal-private-keys      also print one-time payment private keys (never master or seller keys) to stdout
The passphrase is read from standard input, or from a no-echo prompt on a terminal. It is never accepted as an
argument or environment variable.
Keep payment private keys away from a holder of your private viewing key: together with the public announcement,
they allow reconstruction of the master spending key and spending of your other discoverable scheme-1 payments.
The payer of a payment can do the same with that payment's key, because the payer chose its ephemeral secret:
never send a revealed payment key to the payer (for example, as a refund). Send funds instead.`;

class UsageError extends Error {}

function parseArgs(argv) {
  const opts = { file: undefined, inspect: false, reveal: false, expectedChainId: undefined, expectedMetaAddress: undefined, announcements: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--inspect') opts.inspect = true;
    else if (a === '--reveal-private-keys') opts.reveal = true;
    else if (a === '--expected-chain') {
      const v = argv[++i];
      if (v === undefined || !/^[1-9][0-9]{0,15}$/.test(v) || !Number.isSafeInteger(Number(v))) throw new UsageError('--expected-chain needs a positive chain id');
      opts.expectedChainId = Number(v);
    } else if (a === '--expected-meta-address') {
      const v = argv[++i];
      if (v === undefined || !/^st:eth:0x[0-9a-fA-F]{132}$/.test(v)) throw new UsageError('--expected-meta-address needs an st:eth:0x meta-address');
      // Files carry the canonical lowercase form; hex case in the argument does not matter.
      opts.expectedMetaAddress = `st:eth:0x${v.slice(9).toLowerCase()}`;
    } else if (a === '--scan-announcement') {
      const v = argv[++i];
      if (v === undefined) throw new UsageError('--scan-announcement needs a JSON value or @<path>');
      opts.announcements.push(v);
    } else if (a === '-h' || a === '--help') throw new UsageError('');
    else if (a.startsWith('-')) throw new UsageError('unknown option');
    else if (opts.file === undefined) opts.file = a;
    else throw new UsageError('only one file may be given');
  }
  if (opts.inspect && opts.reveal) throw new UsageError('--inspect and --reveal-private-keys cannot be used together');
  // --inspect never decrypts, so a derivation request would otherwise be ignored while the run still succeeded.
  if (opts.inspect && opts.announcements.length > 0) throw new UsageError('--inspect and --scan-announcement cannot be used together');
  if (opts.file === undefined) throw new UsageError('a file is required');
  return opts;
}

/** Reads at most `max + 1` bytes so an oversized file is refused without loading it whole. */
function readBounded(path, max) {
  const fd = openSync(path, 'r');
  let buf;
  try {
    buf = Buffer.alloc(max + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > max) fail('tooLarge');
    return buf.subarray(0, total).toString('latin1');
  } finally {
    wipe(buf);
    closeSync(fd);
  }
}

function announcementsFrom(values) {
  const out = [];
  for (const v of values) {
    if (typeof v !== 'string') fail('invalidAnnouncement');
    let raw;
    if (v.startsWith('@')) {
      raw = readBounded(v.slice(1), LIMITS.keypairFileBytes);
    } else {
      if (v.length > LIMITS.keypairFileBytes) fail('tooLarge');
      raw = v;
    }
    let parsed;
    try {
      if (!ASCII.test(raw)) throw new UsageError('--scan-announcement is not valid JSON');
      parsed = parseStrictJson(raw);
    } catch {
      throw new UsageError('--scan-announcement is not valid JSON');
    }
    // Accepts a bare announcement, a public record, or an object wrapping an announcement (as in the vectors).
    for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
      if (out.length >= LIMITS.maxPayments) fail('tooLarge');
      const wrapped = item?.format === undefined && item?.ephemeralPublicKey === undefined
        && item?.announcement?.ephemeralPublicKey !== undefined;
      out.push(wrapped ? item.announcement : item);
    }
  }
  return out;
}

export const MAX_PASSPHRASE_BYTES = 4096;

/** Passphrase from stdin (one trailing newline removed) or a raw-mode terminal prompt that echoes nothing. */
async function readPassphrase(stdin, stderr) {
  if (!stdin.isTTY) {
    const chunks = [];
    let all;
    let totalBytes = 0;
    try {
      for await (const c of stdin) {
        const buf = c instanceof Uint8Array ? c : Buffer.from(String(c), 'utf8');
        chunks.push(buf);
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_PASSPHRASE_BYTES) throw new UsageError('passphrase too long');
      }
      all = Buffer.concat(chunks, totalBytes);
      const text = all.toString('utf8').replace(/\r?\n$/, '');
      if (text === '') throw new UsageError('no passphrase on standard input');
      return text;
    } finally {
      // A failed or cancelled pipe must erase chunks already received as well as the complete input buffer.
      wipe(all);
      for (const chunk of chunks) wipe(chunk);
    }
  }
  stderr.write('Passphrase (not echoed): ');
  let rawModeEnabled = false;
  try {
    stdin.setRawMode(true);
    rawModeEnabled = true;
    stdin.resume();
    stdin.setEncoding('utf8');
    return await new Promise((ok, reject) => {
      let pass = '';
      let settled = false;
      const cleanup = () => {
        stdin.off('data', onData);
        stdin.off('end', onEnd);
        stdin.off('close', onEnd);
        stdin.off('error', onError);
      };
      const succeed = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        pass = '';
        ok(value);
      };
      const failPrompt = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        pass = '';
        reject(error);
      };
      const onEnd = () => failPrompt(new UsageError('cancelled'));
      const onError = () => failPrompt(new UsageError('cancelled'));
      const onData = (chunk) => {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        for (const ch of text) {
          if (ch === '\r' || ch === '\n') {
            succeed(pass);
            return;
          }
          if (ch === '\u0003' || ch === '\u0004') {
            failPrompt(new UsageError('cancelled'));
            return;
          }
          // Erase a whole code point: slicing one UTF-16 unit would leave half of an emoji in the passphrase. No
          // RegExp here: its legacy static properties would keep the unerased passphrase reachable.
          if (ch === '\u007f' || ch === '\b') pass = pass.slice(0, (pass.codePointAt(pass.length - 2) ?? 0) > 0xffff ? -2 : -1);
          else {
            const nextPass = pass + ch;
            if (Buffer.byteLength(nextPass, 'utf8') > MAX_PASSPHRASE_BYTES) {
              failPrompt(new UsageError('passphrase too long'));
              return;
            }
            pass = nextPass;
          }
        }
      };
      stdin.on('data', onData);
      stdin.on('end', onEnd);
      stdin.on('close', onEnd);
      stdin.on('error', onError);
    });
  } finally {
    if (rawModeEnabled) stdin.setRawMode(false);
    stdin.pause();
    stderr.write('\n');
  }
}

const hex = (bytes) => `0x${bytesToHex(bytes)}`;
const OWNERSHIP_NOTE = 'A key/address match proves key ownership only; it is not payment confirmation or finality.';
/** EF BB BF as `readBounded` returns it (latin1). */
const UTF8_BOM = 'ï»¿';
const HEADER_ONLY_NOTE = 'Header only: the identity shown is not authenticated until the file is decrypted with its passphrase.';

/** Runs the CLI; returns the exit status. Secrets reach `stdout` only with --reveal-private-keys. */
export async function main(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  let opts;
  const secrets = [];
  try {
    opts = parseArgs(argv);
    const raw = readBounded(opts.file, LIMITS.keypairFileBytes);
    // GhostPay reads a selected keystore with Blob.text(), which drops one leading UTF-8 byte-order mark, so a keystore
    // re-saved by an editor that adds one still imports there. Do the same here, for any seller keystore version (so a
    // later version is still reported as unsupported); Spec 18 files keep refusing every non-ASCII byte.
    const text = raw.startsWith(UTF8_BOM) && classify(raw.slice(UTF8_BOM.length)).keystoreFamily ? raw.slice(UTF8_BOM.length) : raw;
    const kind = detectFormat(text);
    if (kind === 'unsupported') fail('unsupportedVersion');
    if (kind === undefined) fail('invalidFile');
    if (kind === 'master' && opts.expectedChainId !== undefined) throw new UsageError('--expected-chain cannot verify a chain-neutral master backup');
    if (kind === 'sellerKeystore' && opts.expectedChainId !== undefined) throw new UsageError('--expected-chain cannot verify a chain-neutral seller keystore');
    const holdsMasterPair = kind === 'master' || kind === 'sellerKeystore';
    if (opts.announcements.length > 0 && !holdsMasterPair) throw new UsageError('--scan-announcement needs a master backup or seller keystore file');
    if (opts.expectedMetaAddress !== undefined && !holdsMasterPair) throw new UsageError('--expected-meta-address needs a master backup or seller keystore file');
    /** Refuses another seller's file from its header, before any passphrase is requested. */
    const expectMetaAddress = (metaAddress) => {
      if (opts.expectedMetaAddress !== undefined && metaAddress !== opts.expectedMetaAddress) fail('wrongMetaAddress');
    };
    /** One-time keys for the given announcements; only owned keys are kept, and only printed with the flag. */
    const derive = (pair, announcements) => announcements.map((a) => {
      const d = deriveFromAnnouncement(pair, a);
      if (d.privateKey !== undefined) secrets.push(d.privateKey);
      const { privateKey, ...pub } = d;
      return opts.reveal && privateKey !== undefined ? { ...pub, privateKey: hex(privateKey) } : pub;
    });
    const out = { format: kind };
    if (kind === 'public') {
      out.record = parsePublicRecord(text);
      if (opts.expectedChainId !== undefined && opts.expectedChainId !== out.record.chainId) fail('wrongChain');
      out.note = 'Public record only: it holds no secret and is not authenticated. ' + OWNERSHIP_NOTE;
    } else if (kind === 'rawPrivateKey') {
      const raw = parseRawPrivateKeyText(text);
      secrets.push(raw.privateKey);
      if (opts.expectedChainId !== undefined && opts.expectedChainId !== raw.chainId) fail('wrongChain');
      out.chainId = raw.chainId;
      out.stealthAddress = raw.stealthAddress;
      if (opts.reveal) out.privateKey = hex(raw.privateKey);
      out.note = 'Plaintext private-key file: delete it once the key is imported.';
    } else if (kind === 'keypair') {
      const header = inspectKeypairFile(text).header;
      if (opts.expectedChainId !== undefined && opts.expectedChainId !== header.chainId) fail('wrongChain');
      if (opts.inspect) out.header = header;
      else {
        const passphrase = await readPassphrase(stdin, stderr);
        const { header, payments } = await decryptKeypairFile(text, passphrase, { expectedChainId: opts.expectedChainId });
        for (const p of payments) secrets.push(p.privateKey);
        out.scope = header.scope;
        out.chainId = header.chainId;
        out.count = header.count;
        out.payments = payments.map(({ record, privateKey }) => ({
          stealthAddress: record.stealthAddress,
          publicKey: record.publicKey.value,
          announcement: record.announcement,
          ...(opts.reveal ? { privateKey: hex(privateKey) } : {}),
        }));
        out.verified = 'every key decrypted, is in range and controls its recorded public key and address';
        out.note = OWNERSHIP_NOTE;
      }
    } else if (kind === 'master') {
      const header = inspectMasterFile(text).header;
      expectMetaAddress(header.metaAddress);
      if (opts.inspect) {
        out.header = header;
        out.note = HEADER_ONLY_NOTE;
      } else {
        const announcements = announcementsFrom(opts.announcements);
        const passphrase = await readPassphrase(stdin, stderr);
        const master = await decryptMasterFile(text, passphrase);
        secrets.push(master.spendingKey, master.viewingKey);
        out.metaAddress = master.header.metaAddress;
        out.spendingPublicKey = master.header.spendingPublicKey;
        out.viewingPublicKey = master.header.viewingPublicKey;
        out.verified = 'both master keys decrypted, are in range and match the header public keys';
        out.announcements = derive(master, announcements);
        out.note = 'Master keys are never printed. ' + OWNERSHIP_NOTE + ' The view tag is a scan filter only.';
      }
    } else {
      const header = inspectSellerKeystore(text).header;
      expectMetaAddress(header.metaAddress);
      if (opts.inspect) {
        out.header = header;
        out.note = HEADER_ONLY_NOTE;
      } else {
        const announcements = announcementsFrom(opts.announcements);
        const passphrase = await readPassphrase(stdin, stderr);
        const seller = await decryptSellerKeystore(text, passphrase);
        secrets.push(seller.spendingKey, seller.viewingKey);
        out.metaAddress = seller.header.metaAddress;
        out.spendingPublicKey = seller.header.spendingPublicKey;
        out.viewingPublicKey = seller.header.viewingPublicKey;
        out.signer = seller.header.signer;
        out.verified = 'all three seller keys decrypted, are in range and distinct, and match the meta-address and invoice signer in the file';
        out.announcements = derive(seller, announcements);
        out.note = 'Seller keys are never printed; import this file into GhostPay to restore invoice signing. ' + OWNERSHIP_NOTE
          + ' The view tag is a scan filter only.';
      }
    }
    stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return out.announcements?.some((a) => !a.owned) ? 1 : 0;
  } catch (error) {
    if (error instanceof UsageError) {
      if (error.message !== '') stderr.write(`error: ${error.message}\n`);
      stderr.write(`${USAGE}\n`);
      return 2;
    }
    if (error instanceof RecoveryError) {
      stderr.write(`error: ${error.code}: ${error.message}\n`);
      return 1;
    }
    if (error?.code === 'ENOENT' || error?.code === 'EISDIR' || error?.code === 'EACCES') {
      stderr.write(`error: cannot read the file (${error.code})\n`);
      return 2;
    }
    stderr.write('error: unexpected failure\n');
    return 1;
  } finally {
    wipe(...secrets);
  }
}

// Both sides resolved: Node keeps symlinks in argv[1] only. Inline, since this script is copied and run on its own.
const startedHere = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false; // Imported: argv[1] is absent or names no file.
  }
};
if (startedHere()) {
  process.exitCode = await main(process.argv.slice(2));
}
