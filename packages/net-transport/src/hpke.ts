import { expand, extract } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { NetTransportError } from './errors.js';
import type { OhttpHpke, OpenedRequest } from './ohttp.js';

/** RFC 9180 KEM id for DHKEM(X25519, HKDF-SHA256). */
export const KEM_X25519_HKDF_SHA256 = 0x0020;
/** RFC 9180 KDF id for HKDF-SHA256. */
export const KDF_HKDF_SHA256 = 0x0001;
/** RFC 9180 AEAD id for AES-128-GCM. */
export const AEAD_AES_128_GCM = 0x0001;
/** RFC 9180 AEAD id for AES-256-GCM. */
export const AEAD_AES_256_GCM = 0x0002;

/** An X25519 key pair in raw 32-byte little-endian form. */
export interface X25519KeyPair {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
}

/** Gateway recipient key handle accepted by {@link createWebCryptoOhttpHpke}. */
export interface OhttpRecipientKey {
  readonly privateKey: Uint8Array;
  readonly publicKey?: Uint8Array;
}

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const EMPTY: Uint8Array = new Uint8Array(0);
const te = new TextEncoder();
const HPKE_VERSION = te.encode('HPKE-v1');
const KEM_SUITE_ID = Uint8Array.of(0x4b, 0x45, 0x4d, 0x00, 0x20); // "KEM" || I2OSP(0x0020, 2)
const X25519_PKCS8_PREFIX = hexToBytes('302e020100300506032b656e04220420');
const X25519_SPKI_PREFIX = hexToBytes('302a300506032b656e032100');
const X25519_BASEPOINT = (() => {
  const b = new Uint8Array(KEY_BYTES);
  b[0] = 9;
  return b;
})();

function decapFail(): never {
  throw new NetTransportError('OHTTP_DECAP', 'hpke operation failed');
}

function keyConfigFail(): never {
  throw new NetTransportError('OHTTP_KEYCONFIG', 'invalid hpke key configuration');
}

function zeroBytes(b: Uint8Array): void {
  b.fill(0);
}

function getCrypto(): Crypto {
  const c = globalThis.crypto;
  if (typeof c?.subtle === 'undefined' || typeof c.getRandomValues !== 'function') {
    throw new NetTransportError('UNSUPPORTED_ENV', 'WebCrypto SubtleCrypto unavailable');
  }
  return c;
}

function toArrayBuffer(b: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  return copy.buffer;
}

async function withCopiedBuffer<T>(b: Uint8Array, fn: (buf: ArrayBuffer) => Promise<T>): Promise<T> {
  const copy = new Uint8Array(b.byteLength);
  copy.set(b);
  try {
    return await fn(copy.buffer);
  } finally {
    zeroBytes(copy);
  }
}

function i2osp2(n: number): Uint8Array {
  return Uint8Array.of((n >>> 8) & 0xff, n & 0xff);
}

function hpkeSuiteId(kemId: number, kdfId: number, aeadId: number): Uint8Array {
  return concatBytes(te.encode('HPKE'), i2osp2(kemId), i2osp2(kdfId), i2osp2(aeadId));
}

function labeledExtract(suiteId: Uint8Array, salt: Uint8Array, label: string, ikm: Uint8Array): Uint8Array {
  const labeledIkm = concatBytes(HPKE_VERSION, suiteId, te.encode(label), ikm);
  try {
    return extract(sha256, labeledIkm, salt);
  } finally {
    zeroBytes(labeledIkm);
  }
}

function labeledExpand(
  suiteId: Uint8Array,
  prk: Uint8Array,
  label: string,
  info: Uint8Array,
  length: number,
): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > 255 * 32) decapFail();
  if (length === 0) return new Uint8Array(0);
  const labeledInfo = concatBytes(i2osp2(length), HPKE_VERSION, suiteId, te.encode(label), info);
  return expand(sha256, prk, labeledInfo, length);
}

function clampX25519(sk: Uint8Array): Uint8Array {
  const out = Uint8Array.from(sk);
  out[0] = (out[0] ?? 0) & 248;
  out[31] = ((out[31] ?? 0) & 127) | 64;
  return out;
}

function isAllZeroConstTime(b: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < b.length; i++) acc |= b[i] ?? 0;
  return acc === 0;
}

async function importX25519Private(sk: Uint8Array): Promise<CryptoKey> {
  if (!(sk instanceof Uint8Array) || sk.length !== KEY_BYTES) decapFail();
  const clamped = clampX25519(sk);
  const pkcs8 = concatBytes(X25519_PKCS8_PREFIX, clamped);
  try {
    return await withCopiedBuffer(pkcs8, (buf) =>
      getCrypto().subtle.importKey('pkcs8', buf, { name: 'X25519' }, false, ['deriveBits']),
    );
  } catch {
    decapFail();
  } finally {
    zeroBytes(clamped);
    zeroBytes(pkcs8);
  }
}

async function importX25519Public(pk: Uint8Array): Promise<CryptoKey> {
  if (!(pk instanceof Uint8Array) || pk.length !== KEY_BYTES) decapFail();
  const spki = concatBytes(X25519_SPKI_PREFIX, pk);
  try {
    return await getCrypto().subtle.importKey('spki', toArrayBuffer(spki), { name: 'X25519' }, false, []);
  } catch {
    decapFail();
  }
}

async function x25519Dh(skBytes: Uint8Array, pkBytes: Uint8Array): Promise<Uint8Array> {
  const privKey = await importX25519Private(skBytes);
  const pubKey = await importX25519Public(pkBytes);
  let bits: ArrayBuffer;
  try {
    bits = await getCrypto().subtle.deriveBits({ name: 'X25519', public: pubKey }, privKey, 256);
  } catch {
    decapFail();
  }
  const shared = new Uint8Array(bits);
  if (shared.length !== KEY_BYTES || isAllZeroConstTime(shared)) {
    zeroBytes(shared);
    decapFail();
  }
  return shared;
}

/**
 * Computes the 32-byte X25519 public key from a 32-byte scalar.
 *
 * @throws {NetTransportError} `OHTTP_KEYCONFIG` if `privateKey` is not a 32-byte `Uint8Array`.
 */
export async function x25519PublicFromPrivate(privateKey: Uint8Array): Promise<Uint8Array> {
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== KEY_BYTES) keyConfigFail();
  return x25519Dh(privateKey, X25519_BASEPOINT);
}

/**
 * Derives an X25519 key pair deterministically using RFC 9180 §7.1.3 `DeriveKeyPair`.
 *
 * @throws {NetTransportError} `OHTTP_KEYCONFIG` if `ikm` is not a 32-byte `Uint8Array`.
 */
export async function deriveX25519KeyPair(ikm: Uint8Array): Promise<X25519KeyPair> {
  if (!(ikm instanceof Uint8Array) || ikm.length !== KEY_BYTES) keyConfigFail();
  const dkpPrk = labeledExtract(KEM_SUITE_ID, EMPTY, 'dkp_prk', ikm);
  try {
    const privateKey = labeledExpand(KEM_SUITE_ID, dkpPrk, 'sk', EMPTY, KEY_BYTES);
    const publicKey = await x25519Dh(privateKey, X25519_BASEPOINT);
    return { privateKey, publicKey };
  } finally {
    zeroBytes(dkpPrk);
  }
}

/** Generates a fresh random X25519 key pair using WebCrypto CSPRNG. */
export async function generateX25519KeyPair(): Promise<X25519KeyPair> {
  const seed = new Uint8Array(KEY_BYTES);
  getCrypto().getRandomValues(seed);
  try {
    return await deriveX25519KeyPair(seed);
  } finally {
    zeroBytes(seed);
  }
}

function keyLengthForAead(aeadId: number): number {
  if (aeadId === AEAD_AES_128_GCM) return 16;
  if (aeadId === AEAD_AES_256_GCM) return 32;
  decapFail();
}

function assertSupportedSuite(kemId: number, kdfId: number, aeadId: number): number {
  if (kemId !== KEM_X25519_HKDF_SHA256 || kdfId !== KDF_HKDF_SHA256) decapFail();
  return keyLengthForAead(aeadId);
}

interface ScheduleMaterial {
  readonly key: Uint8Array;
  readonly baseNonce: Uint8Array;
  readonly exporterSecret: Uint8Array;
  readonly suiteId: Uint8Array;
}

function deriveKeySchedule(aeadId: number, sharedSecret: Uint8Array, info: Uint8Array): ScheduleMaterial {
  const nk = keyLengthForAead(aeadId);
  const suiteId = hpkeSuiteId(KEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, aeadId);
  const pskIdHash = labeledExtract(suiteId, EMPTY, 'psk_id_hash', EMPTY);
  const infoHash = labeledExtract(suiteId, EMPTY, 'info_hash', info);
  const ksContext = concatBytes(Uint8Array.of(0), pskIdHash, infoHash);
  const secret = labeledExtract(suiteId, sharedSecret, 'secret', EMPTY);
  try {
    const key = labeledExpand(suiteId, secret, 'key', ksContext, nk);
    const baseNonce = labeledExpand(suiteId, secret, 'base_nonce', ksContext, NONCE_BYTES);
    const exporterSecret = labeledExpand(suiteId, secret, 'exp', ksContext, 32);
    return { key, baseNonce, exporterSecret, suiteId };
  } finally {
    zeroBytes(pskIdHash);
    zeroBytes(infoHash);
    zeroBytes(ksContext);
    zeroBytes(secret);
  }
}

async function aesGcmSeal(keyBytes: Uint8Array, nonce: Uint8Array, plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  try {
    const k = await withCopiedBuffer(keyBytes, (buf) =>
      getCrypto().subtle.importKey('raw', buf, { name: 'AES-GCM' }, false, ['encrypt']),
    );
    const ct = await withCopiedBuffer(nonce, (iv) =>
      getCrypto().subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: toArrayBuffer(aad), tagLength: 128 },
        k,
        toArrayBuffer(plaintext),
      ),
    );
    return new Uint8Array(ct);
  } catch {
    decapFail();
  }
}

async function aesGcmOpen(keyBytes: Uint8Array, nonce: Uint8Array, ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  if (ciphertext.length < 16) decapFail();
  try {
    const k = await withCopiedBuffer(keyBytes, (buf) =>
      getCrypto().subtle.importKey('raw', buf, { name: 'AES-GCM' }, false, ['decrypt']),
    );
    const pt = await withCopiedBuffer(nonce, (iv) =>
      getCrypto().subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: toArrayBuffer(aad), tagLength: 128 },
        k,
        toArrayBuffer(ciphertext),
      ),
    );
    return new Uint8Array(pt);
  } catch {
    decapFail();
  }
}

function deriveKemSharedSecret(dh: Uint8Array, pkE: Uint8Array, pkR: Uint8Array): Uint8Array {
  const kemContext = concatBytes(pkE, pkR);
  const eaePrk = labeledExtract(KEM_SUITE_ID, EMPTY, 'eae_prk', dh);
  try {
    return labeledExpand(KEM_SUITE_ID, eaePrk, 'shared_secret', kemContext, KEY_BYTES);
  } finally {
    zeroBytes(eaePrk);
  }
}

/**
 * Deterministic RFC 9180 Base-mode single-shot encryption with caller-supplied ephemeral scalar.
 * Exposed for RFC 9180 / RFC 9458 KATs; production callers should use {@link createWebCryptoOhttpHpke}.
 */
export async function sealBaseWithEphemeral(a: {
  readonly aeadId: number;
  readonly recipientPublicKey: Uint8Array;
  readonly ephemeralPrivateKey: Uint8Array;
  readonly info: Uint8Array;
  readonly plaintext: Uint8Array;
  readonly aad?: Uint8Array;
}): Promise<{
  readonly enc: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly exportSecret: (context: Uint8Array, length: number) => Promise<Uint8Array>;
}> {
  if (!(a.recipientPublicKey instanceof Uint8Array) || a.recipientPublicKey.length !== KEY_BYTES) decapFail();
  if (!(a.ephemeralPrivateKey instanceof Uint8Array) || a.ephemeralPrivateKey.length !== KEY_BYTES) decapFail();
  if (!(a.info instanceof Uint8Array) || !(a.plaintext instanceof Uint8Array)) decapFail();
  const aad = a.aad ?? EMPTY;
  const enc = await x25519Dh(a.ephemeralPrivateKey, X25519_BASEPOINT);
  const dh = await x25519Dh(a.ephemeralPrivateKey, a.recipientPublicKey);
  let sharedSecret = EMPTY;
  let schedule: ScheduleMaterial | undefined;
  try {
    sharedSecret = deriveKemSharedSecret(dh, enc, a.recipientPublicKey);
    schedule = deriveKeySchedule(a.aeadId, sharedSecret, a.info);
    const ciphertext = await aesGcmSeal(schedule.key, schedule.baseNonce, a.plaintext, aad);
    const expSecret = schedule.exporterSecret;
    const suiteId = schedule.suiteId;
    return {
      enc,
      ciphertext,
      exportSecret: (context: Uint8Array, length: number): Promise<Uint8Array> =>
        Promise.resolve(labeledExpand(suiteId, expSecret, 'sec', context, length)),
    };
  } finally {
    zeroBytes(dh);
    zeroBytes(sharedSecret);
    if (schedule !== undefined) {
      zeroBytes(schedule.key);
      zeroBytes(schedule.baseNonce);
    }
  }
}

function parseRecipientHandle(handle: unknown): { privateKey: Uint8Array; publicKey?: Uint8Array } {
  if (typeof handle !== 'object' || handle === null) decapFail();
  const rec = handle as { privateKey?: unknown; publicKey?: unknown };
  if (!(rec.privateKey instanceof Uint8Array) || rec.privateKey.length !== KEY_BYTES) decapFail();
  if (rec.publicKey !== undefined && (!(rec.publicKey instanceof Uint8Array) || rec.publicKey.length !== KEY_BYTES)) {
    decapFail();
  }
  return rec.publicKey === undefined
    ? { privateKey: rec.privateKey }
    : { privateKey: rec.privateKey, publicKey: rec.publicKey };
}

/**
 * Real RFC 9180 / RFC 9458 HPKE provider backed by WebCrypto X25519 + AES-GCM and HKDF-SHA256.
 * Supports `DHKEM(X25519, HKDF-SHA256)` + `HKDF-SHA256` + (`AES-128-GCM` | `AES-256-GCM`).
 */
export function createWebCryptoOhttpHpke(): OhttpHpke {
  return {
    supports(kemId: number, kdfId: number, aeadId: number): boolean {
      return (
        kemId === KEM_X25519_HKDF_SHA256 &&
        kdfId === KDF_HKDF_SHA256 &&
        (aeadId === AEAD_AES_128_GCM || aeadId === AEAD_AES_256_GCM)
      );
    },

    randomBytes(n: number): Uint8Array {
      if (!Number.isInteger(n) || n < 0 || n > 65_536) decapFail();
      const out = new Uint8Array(n);
      if (n > 0) getCrypto().getRandomValues(out);
      return out;
    },

    async sealRequest(a) {
      assertSupportedSuite(a.kemId, a.kdfId, a.aeadId);
      const kpE = await generateX25519KeyPair();
      try {
        return await sealBaseWithEphemeral({
          aeadId: a.aeadId,
          recipientPublicKey: a.recipientPublicKey,
          ephemeralPrivateKey: kpE.privateKey,
          info: a.info,
          plaintext: a.plaintext,
        });
      } finally {
        zeroBytes(kpE.privateKey);
      }
    },

    async openRequest(a): Promise<OpenedRequest> {
      assertSupportedSuite(a.kemId, a.kdfId, a.aeadId);
      if (!(a.enc instanceof Uint8Array) || a.enc.length !== KEY_BYTES) decapFail();
      if (!(a.info instanceof Uint8Array) || !(a.ciphertext instanceof Uint8Array)) decapFail();
      const rec = parseRecipientHandle(a.recipient);
      const pkR = rec.publicKey ?? (await x25519Dh(rec.privateKey, X25519_BASEPOINT));
      const dh = await x25519Dh(rec.privateKey, a.enc);
      let sharedSecret = EMPTY;
      let schedule: ScheduleMaterial | undefined;
      try {
        sharedSecret = deriveKemSharedSecret(dh, a.enc, pkR);
        schedule = deriveKeySchedule(a.aeadId, sharedSecret, a.info);
        const plaintext = await aesGcmOpen(schedule.key, schedule.baseNonce, a.ciphertext, EMPTY);
        const expSecret = schedule.exporterSecret;
        const suiteId = schedule.suiteId;
        return {
          plaintext,
          exportSecret: (context: Uint8Array, length: number): Promise<Uint8Array> =>
            Promise.resolve(labeledExpand(suiteId, expSecret, 'sec', context, length)),
        };
      } finally {
        zeroBytes(dh);
        zeroBytes(sharedSecret);
        if (schedule !== undefined) {
          zeroBytes(schedule.key);
          zeroBytes(schedule.baseNonce);
        }
      }
    },

    async sealResponse(a): Promise<Uint8Array> {
      const nk = assertSupportedSuite(KEM_X25519_HKDF_SHA256, a.kdfId, a.aeadId);
      const secretLen = Math.max(nk, NONCE_BYTES);
      if (!(a.secret instanceof Uint8Array) || a.secret.length !== secretLen) decapFail();
      if (!(a.salt instanceof Uint8Array) || a.salt.length < secretLen) decapFail();
      if (!(a.plaintext instanceof Uint8Array)) decapFail();
      const prk = extract(sha256, a.secret, a.salt);
      const key = expand(sha256, prk, te.encode('key'), nk);
      const nonce = expand(sha256, prk, te.encode('nonce'), NONCE_BYTES);
      try {
        return await aesGcmSeal(key, nonce, a.plaintext, EMPTY);
      } finally {
        zeroBytes(prk);
        zeroBytes(key);
        zeroBytes(nonce);
      }
    },

    async openResponse(a): Promise<Uint8Array> {
      const nk = assertSupportedSuite(KEM_X25519_HKDF_SHA256, a.kdfId, a.aeadId);
      const secretLen = Math.max(nk, NONCE_BYTES);
      if (!(a.secret instanceof Uint8Array) || a.secret.length !== secretLen) decapFail();
      if (!(a.salt instanceof Uint8Array) || a.salt.length < secretLen) decapFail();
      if (!(a.ciphertext instanceof Uint8Array)) decapFail();
      const prk = extract(sha256, a.secret, a.salt);
      const key = expand(sha256, prk, te.encode('key'), nk);
      const nonce = expand(sha256, prk, te.encode('nonce'), NONCE_BYTES);
      try {
        return await aesGcmOpen(key, nonce, a.ciphertext, EMPTY);
      } finally {
        zeroBytes(prk);
        zeroBytes(key);
        zeroBytes(nonce);
      }
    },
  };
}
