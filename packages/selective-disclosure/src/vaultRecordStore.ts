/**
 * Encrypted `AtomicRecordStore` over an untrusted ciphertext compare-and-swap backend (DESIGN.md section 7,
 * "Encrypted vault record store (pre-mount)"). Library code only: nothing in the package mounts it.
 *
 * Every logical record (key, value) is stored as one authenticated, padded blob under an opaque storage key:
 *
 * - keys: WebCrypto HKDF-SHA256 over the 32-byte root key, fixed salt, `info = "enc\0"+namespace` for AES-256-GCM and
 *   `info = "key\0"+namespace` for HMAC-SHA-256. Both CryptoKeys are non-extractable.
 * - storage key: `"sdr1." + base64url(HMAC(kKey, utf8(logicalKey)))`, so the backend never sees a logical key.
 * - plaintext: `u16be(len k) || k || u16be(len v) || v`, zero-padded to a multiple of 256 bytes.
 * - blob: `0x01 || iv(12, random per write) || AES-GCM(ciphertext || tag)`; AAD binds version label, namespace and
 *   storage key, and the plaintext embeds the logical key, so a blob cannot be moved to another slot or namespace.
 *
 * Compare-and-swap is two-phase because WebCrypto is async and cannot run inside one IndexedDB transaction: read the
 * current blob, decrypt and compare it with `expected`, encrypt `next` under a fresh IV, then ask the backend to swap
 * the exact old blob for the new one. Ciphertext equality is the version check; a fresh random IV makes an ABA
 * (same plaintext rewritten) impossible to confuse with the old blob.
 *
 * A record that fails to decode is NEVER replaced: `get` and `compareAndSwap` throw `RECORD_STORE_CORRUPT`. Backend
 * errors propagate unchanged (consumers map them to their own fail-closed result). Nothing is logged.
 */
import { SecretBox, SecretBoxError } from '@ghostpay/secret-box';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { DURABLE_REPLAY_KEY_PREFIX } from './durableReplay.js';
import type { AtomicRecordStore } from './durableRegistry.js';
import { SelectiveDisclosureError } from './types.js';

/**
 * Durable byte store with an atomic exact-bytes compare-and-swap. Contract:
 * - `compareAndSwap(k, expected, next)` compares the stored bytes with `expected` byte for byte (`null` = absent) and
 *   writes `next` (or deletes the record when `next` is `null`) as ONE atomic step. It resolves `true` only after the
 *   change is durably committed, and `false` when the stored bytes differ. It rejects when the outcome is unknown.
 * - `get` resolves `null` for an absent key.
 * - `keys(limit)` lists all storage keys and rejects when there are more than `limit`.
 */
export interface CiphertextCasBackend {
  get(storageKey: string): Promise<Uint8Array | null>;
  compareAndSwap(storageKey: string, expected: Uint8Array | null, next: Uint8Array | null): Promise<boolean>;
  keys(limit: number): Promise<string[]>;
}

export interface EncryptedAtomicRecordStoreOptions {
  readonly backend: CiphertextCasBackend;
  /** Exactly 32 bytes, from the unlocked vault session; independent of other vault keys. Not consumed or disposed. */
  readonly rootKey: SecretBox;
  /** Account/vault scope: non-empty, at most 256 UTF-16 units, no lone surrogates. Stable across backup/restore. */
  readonly namespace: string;
}

export interface SweepResult {
  readonly deleted: number;
  readonly kept: number;
  readonly skipped: number;
}

export const VAULT_STORAGE_KEY_PREFIX = 'sdr1.';
export const VAULT_MAX_KEY_BYTES = 512;
export const VAULT_MAX_VALUE_BYTES = 1024;
const VERSION = 1;
const IV_LEN = 12;
const TAG_LEN = 16;
const BLOCK = 256;
const HEADER = 1 + IV_LEN;
const MAX_PLAIN = 2 + VAULT_MAX_KEY_BYTES + 2 + VAULT_MAX_VALUE_BYTES;
const MAX_PADDED = Math.ceil(MAX_PLAIN / BLOCK) * BLOCK;
/** Largest valid blob; backends use it to bound what they accept. */
export const VAULT_MAX_BLOB_BYTES = HEADER + MAX_PADDED + TAG_LEN;
const MIN_BLOB = HEADER + BLOCK + TAG_LEN;
const MAX_NAMESPACE_LENGTH = 256;
const MAX_SWEEP_LIMIT = 1_000_000;
/** Largest accepted sweep time (2106-02-07 in unix seconds). A millisecond clock (`Date.now()`) is refused, never read as
 * a far-future second that would expire every replay mark at once. */
const MAX_SWEEP_NOW_SEC = 2 ** 32 - 1;
/** Exact shape of a storage key this store writes: prefix + unpadded base64url of a 32-byte HMAC. */
const STORAGE_KEY_RE = /^sdr1\.[A-Za-z0-9_-]{43}$/;
const SALT = utf8ToBytes('GhostPay/sd/vault-record/v1');
const AAD_PREFIX = utf8ToBytes('GhostPay/sd/vault-record/v1\0');
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const REPLAY_VALUE_RE = /^v1:(0|[1-9][0-9]{0,15})$/;
const decoder = new TextDecoder('utf-8', { fatal: true });

const badInput = (): SelectiveDisclosureError => new SelectiveDisclosureError('BAD_INPUT');
const corrupt = (): SelectiveDisclosureError => new SelectiveDisclosureError('RECORD_STORE_CORRUPT');

function checkText(s: unknown, maxBytes: number, minBytes: number): Uint8Array<ArrayBuffer> {
  if (typeof s !== 'string' || LONE_SURROGATE_RE.test(s)) throw badInput();
  const b = new Uint8Array(utf8ToBytes(s));
  if (b.length < minBytes || b.length > maxBytes) throw badInput();
  return b;
}

function base64url(b: Uint8Array): string {
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d |= a[i]! ^ b[i]!;
  return d === 0;
}

function parseReplayBound(value: string): number | null {
  const m = REPLAY_VALUE_RE.exec(value);
  if (m === null) return null;
  const bound = Number(m[1]);
  return Number.isSafeInteger(bound) ? bound : null;
}

export class EncryptedAtomicRecordStore implements AtomicRecordStore {
  private constructor(
    private readonly backend: CiphertextCasBackend,
    private readonly namespaceBytes: Uint8Array,
    private readonly aes: CryptoKey,
    private readonly mac: CryptoKey,
  ) {}

  public static async create(opts: EncryptedAtomicRecordStoreOptions): Promise<EncryptedAtomicRecordStore> {
    const { backend, rootKey, namespace } = opts;
    if (
      typeof backend !== 'object' ||
      backend === null ||
      typeof backend.get !== 'function' ||
      typeof backend.compareAndSwap !== 'function' ||
      typeof backend.keys !== 'function' ||
      typeof namespace !== 'string' ||
      namespace.length === 0 ||
      namespace.length > MAX_NAMESPACE_LENGTH ||
      LONE_SURROGATE_RE.test(namespace)
    ) {
      throw badInput();
    }
    if (!SecretBox.isSecretBox(rootKey) || rootKey.disposed || rootKey.length !== 32) {
      throw new SelectiveDisclosureError('BAD_SECRET');
    }
    const ns = utf8ToBytes(namespace);
    const derive = async (
      base: CryptoKey,
      label: string,
      alg: AesKeyGenParams | HmacKeyGenParams,
      usages: KeyUsage[],
    ): Promise<CryptoKey> =>
      crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: SALT, info: new Uint8Array([...utf8ToBytes(label), 0, ...ns]) },
        base,
        alg,
        false,
        usages,
      );
    try {
      // useAsync lends a fresh copy of the root key and wipes it when this callback settles.
      const keys = await rootKey.useAsync(async (raw) => {
        const base = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, 'HKDF', false, ['deriveKey']);
        return {
          aes: await derive(base, 'enc', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
          mac: await derive(base, 'key', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
        };
      });
      return new EncryptedAtomicRecordStore(backend, ns, keys.aes, keys.mac);
    } catch (e) {
      if (e instanceof SecretBoxError) throw new SelectiveDisclosureError('BAD_SECRET');
      throw e;
    }
  }

  /** Opaque storage key of a logical key in this namespace. Exposed for tests and for backends' key hygiene checks. */
  public async storageKeyFor(key: string): Promise<string> {
    return this.storageKeyOfBytes(checkText(key, VAULT_MAX_KEY_BYTES, 1));
  }

  public async get(key: string): Promise<string | null> {
    const k = checkText(key, VAULT_MAX_KEY_BYTES, 1);
    const sk = await this.storageKeyOfBytes(k);
    const raw = await this.backend.get(sk);
    return raw === null ? null : (await this.decode(raw, sk, key)).value;
  }

  public async compareAndSwap(key: string, expected: string | null, next: string): Promise<boolean> {
    const k = checkText(key, VAULT_MAX_KEY_BYTES, 1);
    const v = checkText(next, VAULT_MAX_VALUE_BYTES, 0);
    if (expected !== null) checkText(expected, VAULT_MAX_VALUE_BYTES, 0);
    const sk = await this.storageKeyOfBytes(k);
    const raw = await this.backend.get(sk);
    const current = raw === null ? null : (await this.decode(raw, sk, key)).value;
    if (current !== expected) return false;
    const blob = await this.encode(k, v, sk);
    const won = await this.backend.compareAndSwap(sk, raw, blob);
    if (typeof won !== 'boolean') throw corrupt();
    return won;
  }

  /**
   * Deletes replay records (`DURABLE_REPLAY_KEY_PREFIX`, value `v1:<bound>`) whose bound has passed, exactly as
   * `DurableReplayStore` reclaims them (`bound <= nowSec`). A record that does not decode, or a replay record whose
   * value is not canonical, counts as `skipped` and is never touched. Registry records and live replay records count
   * as `kept`. Each delete swaps the exact blob read for `null`, so a record another tab extended meanwhile is `kept`.
   * `nowSec` MUST come from the same clock the `DurableReplayStore` uses, in unix SECONDS. Throws `BAD_INPUT` for a bad
   * `nowSec` (including any value above 2^32 - 1, which catches a millisecond clock) or `limit`; storage keys not in this
   * store's format count as `skipped` and are never read; the backend throws when it holds more than `limit` records (nothing is deleted then).
   */
  public async sweepExpiredReplayRecords(nowSec: number, limit: number): Promise<SweepResult> {
    if (!Number.isSafeInteger(nowSec) || nowSec < 0 || nowSec > MAX_SWEEP_NOW_SEC) throw badInput();
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SWEEP_LIMIT) throw badInput();
    const storageKeys = await this.backend.keys(limit);
    if (!Array.isArray(storageKeys) || storageKeys.length > limit) throw badInput();
    let deleted = 0;
    let kept = 0;
    let skipped = 0;
    for (const sk of storageKeys) {
      // A key this store cannot have written (another app, a future format) is skipped, never read or deleted, so one
      // foreign entry cannot make every sweep fail.
      if (typeof sk !== 'string' || !STORAGE_KEY_RE.test(sk)) {
        skipped += 1;
        continue;
      }
      const raw = await this.backend.get(sk);
      if (raw === null) {
        skipped += 1; // vanished since listing
        continue;
      }
      let rec: { key: string; value: string };
      try {
        rec = await this.decode(raw, sk, undefined);
      } catch (e) {
        if (!(e instanceof SelectiveDisclosureError)) throw e;
        skipped += 1;
        continue;
      }
      if (!rec.key.startsWith(DURABLE_REPLAY_KEY_PREFIX)) {
        kept += 1;
        continue;
      }
      const bound = parseReplayBound(rec.value);
      if (bound === null) {
        skipped += 1;
        continue;
      }
      if (bound > nowSec) {
        kept += 1;
        continue;
      }
      if (await this.backend.compareAndSwap(sk, raw, null)) deleted += 1;
      else kept += 1;
    }
    return { deleted, kept, skipped };
  }

  private async storageKeyOfBytes(k: Uint8Array<ArrayBuffer>): Promise<string> {
    return VAULT_STORAGE_KEY_PREFIX + base64url(new Uint8Array(await crypto.subtle.sign('HMAC', this.mac, k)));
  }

  private aad(storageKey: string): Uint8Array<ArrayBuffer> {
    return new Uint8Array([...AAD_PREFIX, ...this.namespaceBytes, 0, ...utf8ToBytes(storageKey)]);
  }

  private async encode(k: Uint8Array, v: Uint8Array, storageKey: string): Promise<Uint8Array> {
    const plain = new Uint8Array(Math.ceil((4 + k.length + v.length) / BLOCK) * BLOCK);
    plain[0] = k.length >> 8;
    plain[1] = k.length & 0xff;
    plain.set(k, 2);
    plain[2 + k.length] = v.length >> 8;
    plain[3 + k.length] = v.length & 0xff;
    plain.set(v, 4 + k.length);
    const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.aad(storageKey) }, this.aes, plain),
    );
    const blob = new Uint8Array(HEADER + ct.length);
    blob[0] = VERSION;
    blob.set(iv, 1);
    blob.set(ct, HEADER);
    return blob;
  }

  /** Strict decode. `expectedKey` undefined (sweep): the embedded key must hash to `storageKey` instead. */
  private async decode(raw: unknown, storageKey: string, expectedKey: string | undefined): Promise<{ key: string; value: string }> {
    if (!(raw instanceof Uint8Array)) throw corrupt();
    const blob = raw as Uint8Array<ArrayBuffer>;
    if (raw.length < MIN_BLOB || raw.length > VAULT_MAX_BLOB_BYTES || (raw.length - HEADER - TAG_LEN) % BLOCK !== 0) {
      throw corrupt();
    }
    if (raw[0] !== VERSION) throw corrupt();
    let plain: Uint8Array<ArrayBuffer>;
    try {
      plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: blob.slice(1, HEADER), additionalData: this.aad(storageKey) },
          this.aes,
          blob.slice(HEADER),
        ),
      );
    } catch {
      throw corrupt();
    }
    const kLen = (plain[0]! << 8) | plain[1]!;
    if (kLen < 1 || kLen > VAULT_MAX_KEY_BYTES || 4 + kLen > plain.length) throw corrupt();
    const vLen = (plain[2 + kLen]! << 8) | plain[3 + kLen]!;
    const end = 4 + kLen + vLen;
    if (vLen > VAULT_MAX_VALUE_BYTES || end > plain.length || Math.ceil(end / BLOCK) * BLOCK !== plain.length) {
      throw corrupt();
    }
    for (let i = end; i < plain.length; i += 1) if (plain[i] !== 0) throw corrupt();
    const kBytes = plain.subarray(2, 2 + kLen);
    let key: string;
    let value: string;
    try {
      key = decoder.decode(kBytes);
      value = decoder.decode(plain.subarray(4 + kLen, end));
    } catch {
      throw corrupt();
    }
    if (expectedKey !== undefined) {
      if (key !== expectedKey) throw corrupt();
    } else if (!equalBytes(utf8ToBytes(await this.storageKeyOfBytes(kBytes)), utf8ToBytes(storageKey))) {
      throw corrupt();
    }
    return { key, value };
  }
}
