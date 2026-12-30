import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { SecretBox, wipe } from '@ghostpay/secret-box';
import { keccak256, toHex, type Address } from 'viem';
import { ExternalPoolError, type ExternalPoolErrorCode, fail, isUserRefusal } from './errors.js';
import { isChainAllowed } from './guard.js';
import type { ExitRouteId, NoteState, PoolNote } from './types.js';

/** String key-value backend (IndexedDB, files, memory). Values handed to it are always ciphertext. */
export interface VaultStorage {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/** In-memory {@link VaultStorage}. */
export class MemoryVaultStorage implements VaultStorage {
  private readonly m = new Map<string, string>();
  public get(key: string): Promise<string | undefined> {
    return Promise.resolve(this.m.get(key));
  }
  public set(key: string, value: string): Promise<void> {
    this.m.set(key, value);
    return Promise.resolve();
  }
  public delete(key: string): Promise<void> {
    this.m.delete(key);
    return Promise.resolve();
  }
  public keys(): Promise<string[]> {
    return Promise.resolve([...this.m.keys()]);
  }
}

/** scrypt parameters (same family as the web keystore: N=2^17, r=8, p=1). */
export interface VaultKdf {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/** Production cost. Tests may lower N to 2^14 (the minimum). */
export const DEFAULT_VAULT_KDF: VaultKdf = Object.freeze({ N: 1 << 17, r: 8, p: 1 });
const MIN_N = 1 << 14;
const MAX_N = 1 << 20;
const MIN_PASSPHRASE = 10;
const HEADER = 'hdr';
const CHECK_PLAIN = 'ghostpay.ext-pools.vault.v1';
const TERMINAL: readonly NoteState[] = ['exited', 'ragequit'];
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_JSON_DEPTH = 16;
const INT_RE = /^(?:0|[1-9][0-9]{0,15})$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SLOT_KEY_RE = /^(?:hdr|scopes|idx:(?:notes|signers)|(?:note|signer|cache):[0-9a-f]{40})$/;

const NOTE_STATES: readonly NoteState[] = ['pending', 'confirmed', 'exiting', 'exited', 'ragequit', 'lost-sync'];
const ROUTES: readonly ExitRouteId[] = ['privacy-pools', 'railgun', 'tornado-fixed', 'aztec', 'mock-pool'];
const NOTE_KEYS = new Set([
  'noteId', 'routeId', 'chainId', 'asset', 'depositedAmount', 'depositor', 'depositTx', 'depositBlock', 'state', 'adapterData', 'createdAt',
]);

/**
 * @param unixSeconds Timestamp.
 * @returns The timestamp rounded down to the hour (EP-VAULT-6).
 * @throws ExternalPoolError INVALID_INPUT on negative or non-finite timestamps.
 */
export function roundToHour(unixSeconds: number): number {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds) || unixSeconds < 0) {
    fail('INVALID_INPUT', 'timestamp must be a non-negative finite number');
  }
  const r = Math.floor(unixSeconds / 3600) * 3600;
  return r === 0 ? 0 : r;
}

/**
 * Deterministic note id (spec 6.2).
 *
 * @param routeId Route.
 * @param chainId Chain.
 * @param depositTx Deposit transaction hash.
 * @param logIndex Log index of the deposit event.
 * @returns `keccak256` hex of the joined fields.
 * @throws ExternalPoolError INVALID_INPUT on malformed parameters.
 */
export function computeNoteId(routeId: ExitRouteId, chainId: number, depositTx: string, logIndex: number): string {
  if (!ROUTES.includes(routeId)) fail('INVALID_INPUT', 'invalid routeId');
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId <= 0) {
    fail('INVALID_INPUT', 'invalid chainId');
  }
  if (typeof depositTx !== 'string' || !/^0x[0-9a-fA-F]+$/.test(depositTx)) {
    fail('INVALID_INPUT', 'invalid depositTx');
  }
  if (typeof logIndex !== 'number' || !Number.isSafeInteger(logIndex) || Object.is(logIndex, -0) || logIndex < 0) {
    fail('INVALID_INPUT', 'invalid logIndex');
  }
  return keccak256(toHex(`${routeId}|${String(chainId)}|${depositTx.toLowerCase()}|${String(logIndex)}`));
}

/* ---------- strict JSON parser & codec (bigint and bytes) ---------- */

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

class StrictVaultJsonParser {
  private i = 0;
  public constructor(private readonly s: string) {}

  public parse(): unknown {
    this.ws();
    const v = this.value(0);
    this.ws();
    if (this.i !== this.s.length) fail('VAULT_CORRUPT', 'trailing JSON content');
    return v;
  }

  private ws(): void {
    for (;;) {
      const c = this.s.charCodeAt(this.i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.i++;
      else return;
    }
  }

  private value(depth: number): unknown {
    if (depth >= MAX_JSON_DEPTH) fail('VAULT_CORRUPT', 'JSON depth exceeded');
    const ch = this.s[this.i];
    if (ch === '{') return this.object(depth);
    if (ch === '[') return this.array(depth);
    if (ch === '"') return this.string();
    if (ch === 't') return this.literal('true', true);
    if (ch === 'f') return this.literal('false', false);
    if (ch === 'n') return this.literal('null', null);
    return this.number();
  }

  private literal(word: string, v: boolean | null): boolean | null {
    if (!this.s.startsWith(word, this.i)) fail('VAULT_CORRUPT', 'invalid JSON literal');
    this.i += word.length;
    return v;
  }

  private number(): number {
    const start = this.i;
    while (this.i < this.s.length && /[-+.0-9eE]/.test(this.s[this.i]!)) this.i++;
    const tok = this.s.slice(start, this.i);
    if (!INT_RE.test(tok)) fail('VAULT_CORRUPT', 'invalid JSON number');
    const n = Number(tok);
    if (!Number.isSafeInteger(n)) fail('VAULT_CORRUPT', 'unsafe JSON integer');
    return n;
  }

  private string(): string {
    this.i++;
    let out = '';
    for (;;) {
      if (this.i >= this.s.length) fail('VAULT_CORRUPT', 'unterminated JSON string');
      const c = this.s.charCodeAt(this.i);
      if (c === 0x22) {
        this.i++;
        if (hasLoneSurrogate(out)) fail('VAULT_CORRUPT', 'unpaired surrogate in JSON string');
        return out;
      }
      if (c < 0x20) fail('VAULT_CORRUPT', 'control character in JSON string');
      if (c !== 0x5c) {
        out += this.s[this.i]!;
        this.i++;
        continue;
      }
      const esc = this.s[this.i + 1];
      this.i += 2;
      switch (esc) {
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        case '/':
          out += '/';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'u': {
          const hex = this.s.slice(this.i, this.i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('VAULT_CORRUPT', 'invalid unicode escape');
          out += String.fromCharCode(parseInt(hex, 16));
          this.i += 4;
          break;
        }
        default:
          fail('VAULT_CORRUPT', 'invalid JSON escape');
      }
    }
  }

  private array(depth: number): unknown[] {
    this.i++;
    const out: unknown[] = [];
    this.ws();
    if (this.s[this.i] === ']') {
      this.i++;
      return out;
    }
    for (;;) {
      this.ws();
      out.push(this.value(depth + 1));
      this.ws();
      const c = this.s[this.i++];
      if (c === ']') return out;
      if (c !== ',') fail('VAULT_CORRUPT', 'malformed JSON array');
    }
  }

  private object(depth: number): Record<string, unknown> {
    this.i++;
    const out: Record<string, unknown> = {};
    this.ws();
    if (this.s[this.i] === '}') {
      this.i++;
      return out;
    }
    for (;;) {
      this.ws();
      if (this.s[this.i] !== '"') fail('VAULT_CORRUPT', 'expected JSON property key');
      const key = this.string();
      if (FORBIDDEN_KEYS.has(key) || Object.hasOwn(out, key)) fail('VAULT_CORRUPT', 'forbidden or duplicate JSON key');
      this.ws();
      if (this.s[this.i++] !== ':') fail('VAULT_CORRUPT', 'expected JSON colon');
      this.ws();
      Object.defineProperty(out, key, { value: this.value(depth + 1), enumerable: true, writable: true, configurable: true });
      this.ws();
      const c = this.s[this.i++];
      if (c === '}') return out;
      if (c !== ',') fail('VAULT_CORRUPT', 'malformed JSON object');
    }
  }
}

function parseStrictVaultJson(text: string): unknown {
  if (typeof text !== 'string' || hasLoneSurrogate(text)) fail('VAULT_CORRUPT', 'vault JSON is malformed');
  return new StrictVaultJsonParser(text).parse();
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  try {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function enc(v: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (depth > MAX_JSON_DEPTH) fail('INVALID_INPUT', 'vault payload exceeds depth limit');
  if (typeof v === 'bigint') return { $b: v.toString() };
  let isBytes: boolean;
  let isSecret: boolean;
  let isArr: boolean;
  try {
    isBytes = v instanceof Uint8Array;
    isSecret = SecretBox.isSecretBox(v);
    isArr = Array.isArray(v);
  } catch {
    return fail('INVALID_INPUT', 'uninspectable value in vault payload');
  }
  if (isSecret) fail('INVALID_INPUT', 'cannot store SecretBox in vault JSON');
  if (isBytes) return { $u: bytesToHex(v as Uint8Array) };
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || Object.is(v, -0) || v < 0) fail('INVALID_INPUT', 'invalid number in vault payload');
    return v;
  }
  if (typeof v === 'string') {
    if (hasLoneSurrogate(v)) fail('INVALID_INPUT', 'unpaired surrogate in vault string');
    return v;
  }
  if (typeof v === 'boolean' || v === null) return v;
  if (isArr) {
    const arrObj = v as unknown[];
    if (seen.has(arrObj)) fail('INVALID_INPUT', 'cyclic array in vault payload');
    seen.add(arrObj);
    try {
      let descriptors: Record<string, PropertyDescriptor>;
      let arrLen = 0;
      let ownLen = 0;
      try {
        descriptors = Object.getOwnPropertyDescriptors(arrObj);
        arrLen = arrObj.length;
        ownLen = Reflect.ownKeys(descriptors).length;
      } catch {
        return fail('INVALID_INPUT', 'uninspectable array in vault payload');
      }
      if (ownLen !== arrLen + 1) fail('INVALID_INPUT', 'array has unexpected properties');
      const out: unknown[] = [];
      for (let i = 0; i < arrLen; i++) {
        const d = descriptors[String(i)];
        if (d === undefined || !Object.hasOwn(d, 'value')) fail('INVALID_INPUT', 'sparse or accessor array in vault payload');
        out.push(enc(d.value, depth + 1, seen));
      }
      return out;
    } finally {
      seen.delete(arrObj);
    }
  }
  if (typeof v === 'object') {
    if (!isPlainRecord(v)) fail('INVALID_INPUT', 'non-plain object in vault payload');
    if (seen.has(v)) fail('INVALID_INPUT', 'cyclic object in vault payload');
    seen.add(v);
    try {
      let descriptors: Record<string, PropertyDescriptor>;
      try {
        descriptors = Object.getOwnPropertyDescriptors(v);
      } catch {
        return fail('INVALID_INPUT', 'uninspectable object in vault payload');
      }
      const out: Record<string, unknown> = {};
      for (const k of Reflect.ownKeys(descriptors)) {
        if (typeof k !== 'string' || FORBIDDEN_KEYS.has(k)) fail('INVALID_INPUT', 'forbidden key in vault payload');
        const d = descriptors[k];
        if (d === undefined || !Object.hasOwn(d, 'value')) fail('INVALID_INPUT', 'accessor property in vault payload');
        if (d.enumerable) {
          Object.defineProperty(out, k, { value: enc(d.value, depth + 1, seen), enumerable: true, writable: true, configurable: true });
        }
      }
      return out;
    } finally {
      seen.delete(v);
    }
  }
  return fail('INVALID_INPUT', 'unsupported value type in vault payload');
}

function dec(v: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) fail('VAULT_CORRUPT', 'decoded value exceeds depth limit');
  if (Array.isArray(v)) return v.map((x) => dec(x, depth + 1));
  if (typeof v === 'object' && v !== null) {
    if (!isPlainRecord(v)) fail('VAULT_CORRUPT', 'decoded object has invalid prototype');
    const o = v;
    const keys = Object.keys(o);
    if (keys.length === 1 && keys[0] === '$b' && typeof o['$b'] === 'string' && /^-?\d{1,128}$/.test(o['$b'])) return BigInt(o['$b']);
    if (keys.length === 1 && keys[0] === '$u' && typeof o['$u'] === 'string' && /^(?:[0-9a-f]{2})*$/.test(o['$u'])) return hexToBytes(o['$u']);
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) fail('VAULT_CORRUPT', 'forbidden key in decoded object');
      Object.defineProperty(out, k, { value: dec(o[k], depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v;
}

function isAddr(v: unknown): v is Address {
  return typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);
}

function parseNote(v: unknown, errCode: ExternalPoolErrorCode = 'VAULT_CORRUPT'): PoolNote {
  const bad = (): never => fail(errCode, 'stored note has an invalid shape');
  let descriptors: Record<string, PropertyDescriptor>;
  try {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad();
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return bad();
    descriptors = Object.getOwnPropertyDescriptors(v);
  } catch {
    return bad();
  }
  const snap = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || !NOTE_KEYS.has(key)) return bad();
    const desc = descriptors[key];
    if (desc === undefined || !desc.enumerable || !Object.hasOwn(desc, 'value')) return bad();
    snap.set(key, desc.value);
  }
  if (snap.size !== NOTE_KEYS.size) return bad();

  const noteId = snap.get('noteId');
  const routeId = snap.get('routeId');
  const chainId = snap.get('chainId');
  const asset = snap.get('asset');
  const depositedAmount = snap.get('depositedAmount');
  const depositor = snap.get('depositor');
  const depositTx = snap.get('depositTx');
  const depositBlock = snap.get('depositBlock');
  const state = snap.get('state');
  const adapterData = snap.get('adapterData');
  const createdAt = snap.get('createdAt');
  if (
    typeof noteId !== 'string' || noteId.length === 0 ||
    typeof routeId !== 'string' || !ROUTES.includes(routeId as ExitRouteId) ||
    typeof chainId !== 'number' || !isChainAllowed(chainId) ||
    !(asset === 'native' || isAddr(asset)) ||
    typeof depositedAmount !== 'bigint' || depositedAmount < 0n || depositedAmount > MAX_UINT256 ||
    !isAddr(depositor) ||
    typeof depositTx !== 'string' || !/^0x[0-9a-fA-F]+$/.test(depositTx) ||
    typeof depositBlock !== 'bigint' || depositBlock < 0n || depositBlock > MAX_UINT256 ||
    typeof state !== 'string' || !NOTE_STATES.includes(state as NoteState) ||
    !(adapterData instanceof Uint8Array) ||
    typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || Object.is(createdAt, -0) || createdAt < 0
  ) {
    return bad();
  }
  let copiedData: Uint8Array;
  try {
    copiedData = new Uint8Array(adapterData);
  } catch {
    return bad();
  }
  return {
    noteId,
    routeId: routeId as ExitRouteId,
    chainId,
    asset,
    depositedAmount,
    depositor,
    depositTx: depositTx as `0x${string}`,
    depositBlock,
    state: state as NoteState,
    adapterData: copiedData,
    createdAt,
  };
}

/** Record of a note in the store. */
interface NoteRecord {
  readonly note: PoolNote;
  /** The note is `exiting` because of {@link Vault.startSelfExit}. Every other write of the note drops the mark. */
  readonly selfSent: boolean;
}

interface ScopeStatus {
  readonly status: 'complete' | 'incomplete';
  readonly reason: string;
  /** Finished notes whose amount still has an unspent coin (see `recoverNotes`). */
  readonly held: readonly string[];
}

const isIdList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.length > 0);

interface Envelope {
  readonly iv: string;
  readonly ct: string;
}

function subtle(): SubtleCrypto {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (s === undefined) return fail('VAULT_LOCKED', 'Web Crypto is not available');
  return s;
}

function aadFor(vaultId: string, key: string): Uint8Array<ArrayBuffer> {
  return utf8ToBytes(`ghostpay.ext-pools.vault.v1|${vaultId}|${key}`);
}

/** Hash of a logical key so storage key names reveal neither addresses nor note ids. */
function slot(kind: string, id: string): string {
  return `${kind}:${bytesToHex(sha256(utf8ToBytes(id.toLowerCase()))).slice(0, 40)}`;
}

/**
 * Encrypted store for pool notes, stealth-signer references, scan scope status and proof caches.
 *
 * Every record is AES-256-GCM encrypted with a key from scrypt(passphrase). The derived key is held in a
 * {@link SecretBox}; the passphrase is never stored. The record's logical key and the vault id are bound as AAD, so
 * records cannot be swapped between slots.
 *
 * @security EP-VAULT-1: notes, mnemonics and spending material are only written encrypted; error messages are fixed
 *   text. EP-VAULT-3: a signer reference cannot be purged while a note still needs it, or while a finished note may still
 *   hold money. EP-VAULT-4: an incomplete scan
 *   scope blocks deposits. EP-VAULT-6: `createdAt` is rounded to the hour. This is a guardrail against logging and
 *   disk leaks, not a boundary against code running in the same page.
 */
export class Vault {
  private constructor(
    private readonly storage: VaultStorage,
    private readonly id: string,
    private key: SecretBox | null,
  ) {}

  /**
   * Creates a new vault (fails if one exists in `storage`).
   *
   * @param storage Backend.
   * @param passphrase At least 10 characters.
   * @param kdf scrypt cost; `N` must be a power of two in 2^14..2^20.
   * @throws ExternalPoolError INVALID_INPUT, VAULT_CORRUPT when a vault already exists.
   */
  public static async create(storage: VaultStorage, passphrase: string, kdf: VaultKdf = DEFAULT_VAULT_KDF): Promise<Vault> {
    if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
      fail('INVALID_INPUT', `passphrase must have at least ${String(MIN_PASSPHRASE)} characters`);
    }
    Vault.checkKdf(kdf);
    if ((await storage.get(HEADER)) !== undefined) fail('VAULT_CORRUPT', 'a vault already exists in this storage');
    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const vaultId = bytesToHex(salt);
    const key = await Vault.derive(passphrase, salt, kdf);
    const v = new Vault(storage, vaultId, key);
    try {
      const check = await v.seal(HEADER, utf8ToBytes(CHECK_PLAIN));
      await storage.set(HEADER, JSON.stringify({ v: 1, kdf: 'scrypt', N: kdf.N, r: kdf.r, p: kdf.p, salt: vaultId, check }));
      return await v.init();
    } catch (e) {
      v.lock();
      throw e;
    }
  }

  /**
   * Opens an existing vault.
   *
   * @param storage Backend.
   * @param passphrase Passphrase.
   * @throws ExternalPoolError VAULT_BAD_PASSPHRASE (wrong passphrase and tampering are indistinguishable), VAULT_CORRUPT.
   */
  public static async open(storage: VaultStorage, passphrase: string): Promise<Vault> {
    if (typeof passphrase !== 'string') return fail('VAULT_BAD_PASSPHRASE', 'wrong passphrase or damaged vault');
    const text = await storage.get(HEADER);
    if (text === undefined) return fail('VAULT_CORRUPT', 'no vault in this storage');
    if (typeof text !== 'string') return fail('VAULT_CORRUPT', 'vault header is malformed');
    const parsed = parseStrictVaultJson(text);
    if (!isPlainRecord(parsed)) return fail('VAULT_CORRUPT', 'vault header is malformed');
    const h = parsed;
    const { N, r, p, salt, check } = h as { N?: unknown; r?: unknown; p?: unknown; salt?: unknown; check?: unknown };
    if (h['v'] !== 1 || h['kdf'] !== 'scrypt' || typeof N !== 'number' || typeof r !== 'number' || typeof p !== 'number' || typeof salt !== 'string' || !/^[0-9a-f]{32}$/.test(salt)) {
      return fail('VAULT_CORRUPT', 'vault header is malformed');
    }
    for (const k of Object.keys(h)) {
      if (k !== 'v' && k !== 'kdf' && k !== 'N' && k !== 'r' && k !== 'p' && k !== 'salt' && k !== 'check') {
        return fail('VAULT_CORRUPT', 'vault header is malformed');
      }
    }
    Vault.checkKdf({ N, r, p });
    const key = await Vault.derive(passphrase, hexToBytes(salt), { N, r, p });
    const v = new Vault(storage, salt, key);
    try {
      const plain = await v.unseal(HEADER, check);
      try {
        if (bytesToHex(plain) !== bytesToHex(utf8ToBytes(CHECK_PLAIN))) throw new Error('x');
      } finally {
        wipe(plain);
      }
    } catch {
      v.lock();
      return fail('VAULT_BAD_PASSPHRASE', 'wrong passphrase or damaged vault');
    }
    try {
      return await v.init();
    } catch (e) {
      v.lock();
      throw e;
    }
  }

  private static checkKdf(k: VaultKdf): void {
    if (typeof k !== 'object' || k === null) fail('INVALID_INPUT', 'invalid scrypt parameters');
    if (!Number.isInteger(k.N) || k.N < MIN_N || k.N > MAX_N || (k.N & (k.N - 1)) !== 0) fail('INVALID_INPUT', 'invalid scrypt N');
    if (!Number.isInteger(k.r) || k.r < 1 || k.r > 16 || !Number.isInteger(k.p) || k.p < 1 || k.p > 4) fail('INVALID_INPUT', 'invalid scrypt r/p');
  }

  private static async derive(pass: string, salt: Uint8Array, k: VaultKdf): Promise<SecretBox> {
    const passBytes = utf8ToBytes(pass.normalize('NFKC'));
    try {
      const raw = await scryptAsync(passBytes, salt, { N: k.N, r: k.r, p: k.p, dkLen: 32, maxmem: 2 ** 31 });
      return SecretBox.copyOf(raw, { label: 'ext-vault-key' });
    } finally {
      wipe(passBytes);
    }
  }

  /** Wipes the key and clears cached scopes. Further operations throw VAULT_LOCKED. Idempotent. */
  public lock(): void {
    this.key?.dispose();
    this.key = null;
    this.scopes.clear();
  }

  /** @returns Whether the vault can still be used. */
  public get unlocked(): boolean {
    return this.key !== null && !this.key.disposed;
  }

  private async withKey<T>(fn: (k: CryptoKey) => Promise<T>): Promise<T> {
    if (this.key === null || this.key.disposed) return fail('VAULT_LOCKED', 'vault is locked');
    return this.key.useAsync(async (raw) => {
      const ck = await subtle().importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      return fn(ck);
    });
  }

  private async seal(logicalKey: string, plain: Uint8Array): Promise<Envelope> {
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const ct = await this.withKey(async (k) =>
      new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aadFor(this.id, logicalKey), tagLength: 128 }, k, plain as Uint8Array<ArrayBuffer>)),
    );
    return { iv: bytesToHex(iv), ct: bytesToHex(ct) };
  }

  private async unseal(logicalKey: string, env: unknown): Promise<Uint8Array> {
    if (!isPlainRecord(env)) return fail('VAULT_CORRUPT', 'record envelope is malformed');
    for (const k of Object.keys(env)) {
      if (k !== 'iv' && k !== 'ct') return fail('VAULT_CORRUPT', 'record envelope is malformed');
    }
    const { iv, ct } = env as { iv?: unknown; ct?: unknown };
    if (typeof iv !== 'string' || typeof ct !== 'string' || !/^[0-9a-f]{24}$/.test(iv) || !/^(?:[0-9a-f]{2}){16,}$/.test(ct)) {
      return fail('VAULT_CORRUPT', 'record envelope is malformed');
    }
    return this.withKey(async (k) => {
      try {
        return new Uint8Array(
          await subtle().decrypt({ name: 'AES-GCM', iv: hexToBytes(iv) as Uint8Array<ArrayBuffer>, additionalData: aadFor(this.id, logicalKey), tagLength: 128 }, k, hexToBytes(ct)),
        );
      } catch {
        return fail('VAULT_CORRUPT', 'record failed authentication');
      }
    });
  }

  private async putJson(slotKey: string, logicalKey: string, value: unknown): Promise<void> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    const plain = utf8ToBytes(JSON.stringify(enc(value)));
    try {
      await this.storage.set(slotKey, JSON.stringify(await this.seal(logicalKey, plain)));
    } finally {
      wipe(plain);
    }
  }

  private async getJson(slotKey: string, logicalKey: string): Promise<unknown> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    const text = await this.storage.get(slotKey);
    if (text === undefined) return undefined;
    if (typeof text !== 'string') return fail('VAULT_CORRUPT', 'record is not a string');
    const env = parseStrictVaultJson(text);
    const plain = await this.unseal(logicalKey, env);
    try {
      const decodedText = new TextDecoder('utf-8', { fatal: true }).decode(plain);
      return dec(parseStrictVaultJson(decodedText));
    } catch (e) {
      if (e instanceof ExternalPoolError) throw e;
      return fail('VAULT_CORRUPT', 'record plaintext is not valid JSON');
    } finally {
      wipe(plain);
    }
  }

  private async init(): Promise<this> {
    const sc = await this.getJson('scopes', 'scopes');
    if (sc === undefined) return this;
    if (!isPlainRecord(sc)) return fail('VAULT_CORRUPT', 'scopes record is malformed');
    for (const [k, v] of Object.entries(sc)) {
      if (k.length === 0 || FORBIDDEN_KEYS.has(k) || !isPlainRecord(v)) return fail('VAULT_CORRUPT', 'scopes entry is malformed');
      const { status, reason, held = [] } = v;
      if ((status !== 'incomplete' && status !== 'complete') || typeof reason !== 'string' || !isIdList(held)) {
        return fail('VAULT_CORRUPT', 'scopes entry is malformed');
      }
      this.scopes.set(k, { status, reason, held });
    }
    return this;
  }

  /* ---------- notes ---------- */

  private async readIndex(name: string): Promise<string[]> {
    const v = await this.getJson(`idx:${name}`, `idx:${name}`);
    if (v === undefined) return [];
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return fail('VAULT_CORRUPT', 'index record is malformed');
    return v;
  }

  private async addToIndex(name: string, id: string): Promise<void> {
    const cur = await this.readIndex(name);
    if (!cur.includes(id)) await this.putJson(`idx:${name}`, `idx:${name}`, [...cur, id]);
  }

  /**
   * Stores or replaces a note. `createdAt` is rounded to the hour (EP-VAULT-6). A note is never moved back to an
   * earlier lifecycle state (`lost-sync` may always be set unless the note is already terminal).
   *
   * @param note Note.
   * @throws ExternalPoolError VAULT_LOCKED when locked; INVALID_INPUT on malformed note; NOTE_STATE on regression or terminal change.
   */
  public async putNote(note: PoolNote): Promise<void> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    const valid = parseNote(note, 'INVALID_INPUT');
    const n: PoolNote = { ...valid, createdAt: roundToHour(valid.createdAt) };
    const old = await this.getNote(n.noteId);
    if (old !== undefined) {
      if (TERMINAL.includes(old.state) && n.state !== old.state) {
        return fail('NOTE_STATE', 'note is already finished');
      }
      if (NOTE_STATES.indexOf(n.state) < NOTE_STATES.indexOf(old.state) && n.state !== 'lost-sync') {
        return fail('NOTE_STATE', 'refusing to move a note back to an earlier state');
      }
    }
    await this.putJson(slot('note', n.noteId), `note:${n.noteId}`, n);
    await this.addToIndex('notes', n.noteId);
  }

  /**
   * @param noteId Note id.
   * @returns The note or `undefined`.
   * @throws ExternalPoolError VAULT_LOCKED when locked; VAULT_CORRUPT on tampering; INVALID_INPUT on empty/non-string id.
   */
  public async getNote(noteId: string): Promise<PoolNote | undefined> {
    return (await this.readNote(noteId))?.note;
  }

  private async readNote(noteId: string): Promise<NoteRecord | undefined> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (typeof noteId !== 'string' || noteId.length === 0) fail('INVALID_INPUT', 'noteId must be a non-empty string');
    const v = await this.getJson(slot('note', noteId), `note:${noteId}`);
    if (v === undefined) return undefined;
    if (!isPlainRecord(v) || !Object.hasOwn(v, 'selfSent')) return { note: parseNote(v, 'VAULT_CORRUPT'), selfSent: false };
    const { selfSent, ...rest } = v;
    const note = parseNote(rest, 'VAULT_CORRUPT');
    if (selfSent !== true || note.state !== 'exiting') return fail('VAULT_CORRUPT', 'stored note has an invalid shape');
    return { note, selfSent };
  }

  /** @returns Every note, ordered by deposit block then id. */
  public async listNotes(): Promise<PoolNote[]> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    const out: PoolNote[] = [];
    for (const id of await this.readIndex('notes')) {
      const n = await this.getNote(id);
      if (n !== undefined) out.push(n);
    }
    return out.sort((a, b) =>
      a.depositBlock === b.depositBlock ? (a.noteId < b.noteId ? -1 : a.noteId > b.noteId ? 1 : 0) : a.depositBlock < b.depositBlock ? -1 : 1,
    );
  }

  /**
   * Moves a note to a new state.
   *
   * @param noteId Note id.
   * @param state New state.
   * @throws ExternalPoolError VAULT_LOCKED when locked; NOTE_NOT_FOUND; NOTE_STATE when the note is already terminal or the move goes backwards.
   */
  public async setState(noteId: string, state: NoteState): Promise<PoolNote> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (typeof state !== 'string' || !NOTE_STATES.includes(state)) fail('INVALID_INPUT', 'invalid note state');
    const n = await this.getNote(noteId);
    if (n === undefined) return fail('NOTE_NOT_FOUND', 'unknown note');
    if (TERMINAL.includes(n.state) && n.state !== state) return fail('NOTE_STATE', 'note is already finished');
    const next = { ...n, state };
    await this.putNote(next);
    return next;
  }

  /**
   * Stores a `confirmed` note as `exiting` for a transaction that the user sends. Call it before the wallet is asked, so
   * that a crash between the two cannot lead to a second exit.
   *
   * @param noteId Note id.
   * @throws ExternalPoolError VAULT_LOCKED, NOTE_NOT_FOUND, or NOTE_STATE when the note is not `confirmed`.
   */
  public async startSelfExit(noteId: string): Promise<PoolNote> {
    const n = await this.getNote(noteId);
    if (n === undefined) return fail('NOTE_NOT_FOUND', 'unknown note');
    if (n.state !== 'confirmed') return fail('NOTE_STATE', 'note is not confirmed');
    const next: PoolNote = { ...n, state: 'exiting' };
    // One write for the state and the mark: a crash leaves both or none.
    await this.putJson(slot('note', noteId), `note:${noteId}`, { ...next, selfSent: true });
    return next;
  }

  /**
   * Takes {@link startSelfExit} back after the user refused in the wallet: the note is `confirmed` again. Drop the
   * prepared transaction then.
   *
   * @param noteId Note id.
   * @param walletError What the wallet threw. It must carry the refusal code, EIP-1193 `4001` or `ACTION_REJECTED`. A
   *   wallet inside the app throws the same code when the user cancels before signing.
   * @throws ExternalPoolError VAULT_LOCKED, NOTE_NOT_FOUND, or NOTE_STATE in every other case.
   * @security The only way back from `exiting`. A timeout or a lost connection does not count, because the transaction may
   *   have been sent. A reverted transaction does not count either: its calldata is public and anyone can send it again.
   *   Send the same transaction once more instead; it spends the same coin, so it cannot pay twice.
   */
  public async cancelSelfExit(noteId: string, walletError: unknown): Promise<PoolNote> {
    const record = await this.readNote(noteId);
    if (record === undefined) return fail('NOTE_NOT_FOUND', 'unknown note');
    if (!record.selfSent) return fail('NOTE_STATE', 'no self-sent exit of this note is open');
    if (!isUserRefusal(walletError)) return fail('NOTE_STATE', 'the wallet did not report a refusal, so the transaction may have been sent');
    const next: PoolNote = { ...record.note, state: 'confirmed' };
    await this.putJson(slot('note', noteId), `note:${noteId}`, next);
    return next;
  }

  /* ---------- stealth signer references (EP-VAULT-3) ---------- */

  /**
   * Records how to re-derive the signer of a depositor address (a derivation index or label, never a key).
   *
   * @param depositor S1.
   * @param ref Non-secret derivation reference.
   */
  public async registerSigner(depositor: Address, ref: string): Promise<void> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (!isAddr(depositor) || typeof ref !== 'string') fail('INVALID_INPUT', 'invalid signer reference arguments');
    await this.putJson(slot('signer', depositor), `signer:${depositor.toLowerCase()}`, { depositor, ref });
    await this.addToIndex('signers', depositor.toLowerCase());
  }

  /**
   * @param depositor S1.
   * @returns The stored reference or `undefined`.
   */
  public async getSignerRef(depositor: Address): Promise<string | undefined> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (!isAddr(depositor)) fail('INVALID_INPUT', 'invalid depositor address');
    const v = (await this.getJson(slot('signer', depositor), `signer:${depositor.toLowerCase()}`)) as { ref?: unknown } | undefined;
    return typeof v?.ref === 'string' ? v.ref : undefined;
  }

  /**
   * Forgets a signer reference ("rotate and forget" hygiene).
   *
   * @param depositor S1.
   * @throws ExternalPoolError VAULT_LOCKED when locked; KEY_REQUIRED_FOR_NOTE while any note of this depositor is not
   *   `exited` or `ragequit`, or is a held note (see {@link heldNotes}).
   * @security Privacy Pools can only `ragequit` from the depositor address, so losing S1 would strand the funds.
   */
  public async purgeSigner(depositor: Address): Promise<void> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (!isAddr(depositor)) fail('INVALID_INPUT', 'invalid depositor address');
    const own = (await this.listNotes()).filter((n) => n.depositor.toLowerCase() === depositor.toLowerCase());
    if (own.some((n) => !TERMINAL.includes(n.state))) return fail('KEY_REQUIRED_FOR_NOTE', 'a live pool note still needs this one-time address key');
    const held = [...this.scopes.values()].flatMap((s) => s.held);
    if (own.some((n) => held.includes(n.noteId))) {
      return fail('KEY_REQUIRED_FOR_NOTE', 'a finished note of this one-time address may still hold money; its emergency exit needs this key');
    }
    await this.storage.delete(slot('signer', depositor));
  }

  /* ---------- scan scopes (EP-VAULT-4) ---------- */

  private readonly scopes = new Map<string, ScopeStatus>();

  /**
   * Marks a scan scope (`<route>:<chainId>`) complete or incomplete.
   *
   * @param scope Scope id.
   * @param status New status.
   * @param reason Short non-secret reason.
   * @param held New list for {@link heldNotes}. Left out: the list stays as it is.
   */
  public async setScope(scope: string, status: 'complete' | 'incomplete', reason = '', held?: readonly string[]): Promise<void> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (typeof scope !== 'string' || scope.length === 0 || FORBIDDEN_KEYS.has(scope)) fail('INVALID_INPUT', 'invalid scope id');
    if (status !== 'complete' && status !== 'incomplete') fail('INVALID_INPUT', 'invalid scope status');
    if (typeof reason !== 'string') fail('INVALID_INPUT', 'invalid scope reason');
    if (held !== undefined && !isIdList(held)) return fail('INVALID_INPUT', 'invalid list of held notes');
    const entry: ScopeStatus = { status, reason, held: held === undefined ? this.heldNotes(scope) : [...held] };
    const next = new Map(this.scopes);
    next.set(scope, entry);
    await this.putJson('scopes', 'scopes', Object.fromEntries(next));
    this.scopes.set(scope, entry);
  }

  /**
   * Finished notes of a scope whose amount had more unspent coins than open notes in the last scan that could decide it.
   * One of them still holds money. {@link purgeSigner} keeps the keys of their one-time addresses.
   *
   * @param scope Scope id.
   * @returns Note ids.
   */
  public heldNotes(scope: string): readonly string[] {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    return [...(this.scopes.get(scope)?.held ?? [])];
  }

  /**
   * @param scope Scope id.
   * @throws ExternalPoolError VAULT_LOCKED when locked; SCOPE_INCOMPLETE when the last scan reported an error.
   * @security Prevents re-using a deposit index that an unseen deposit already took (SDK README semantics).
   */
  public assertDepositAllowed(scope: string): void {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (typeof scope !== 'string' || scope.length === 0) fail('INVALID_INPUT', 'invalid scope id');
    const s = this.scopes.get(scope);
    if (s?.status === 'incomplete') fail('SCOPE_INCOMPLETE', `scan of ${scope} is incomplete${s.reason === '' ? '' : `: ${s.reason}`}`);
  }

  /* ---------- proof-input cache (EP-VAULT-5) ---------- */

  /**
   * @param noteId Note id.
   * @param data Bytes needed to rebuild proof inputs offline (tree leaves, association set).
   */
  public async putCache(noteId: string, data: Uint8Array): Promise<void> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (typeof noteId !== 'string' || noteId.length === 0 || !(data instanceof Uint8Array)) {
      fail('INVALID_INPUT', 'invalid cache payload');
    }
    await this.putJson(slot('cache', noteId), `cache:${noteId}`, { data });
  }

  /**
   * @param noteId Note id.
   * @returns Cached bytes or `undefined`.
   */
  public async getCache(noteId: string): Promise<Uint8Array | undefined> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    if (typeof noteId !== 'string' || noteId.length === 0) fail('INVALID_INPUT', 'invalid cache noteId');
    const v = (await this.getJson(slot('cache', noteId), `cache:${noteId}`)) as { data?: unknown } | undefined;
    return v?.data instanceof Uint8Array ? v.data : undefined;
  }

  /* ---------- export / import ---------- */

  /**
   * @returns A JSON string of all stored (already encrypted) records, safe to write to disk.
   * @throws ExternalPoolError VAULT_LOCKED when the vault is locked.
   */
  public async exportBundle(): Promise<string> {
    if (!this.unlocked) fail('VAULT_LOCKED', 'vault is locked');
    const entries: Record<string, string> = {};
    for (const k of await this.storage.keys()) {
      const v = await this.storage.get(k);
      if (v !== undefined) entries[k] = v;
    }
    return JSON.stringify({ v: 1, entries });
  }

  /**
   * Imports a bundle into an empty storage (header included) and opens it.
   *
   * @param storage Empty, disposable backend exclusively owned by the caller during import and cleanup.
   * @param bundle Text from {@link exportBundle}.
   * @param passphrase Passphrase of the exported vault.
   * @throws ExternalPoolError VAULT_CORRUPT, VAULT_BAD_PASSPHRASE, or the original backend error after verified cleanup.
   * @security This backend has no transaction or compare-and-swap guarantee. Keep it unpublished until all
   *   required records are independently verified. A failed import attempts to delete every attempted write;
   *   if cleanup cannot be verified, discard the target and retain the original backup. This is not atomic
   *   publication, durable crash rollback, or validation of every encrypted record in a successful import.
   */
  public static async importBundle(storage: VaultStorage, bundle: string, passphrase: string): Promise<Vault> {
    if (typeof bundle !== 'string') return fail('VAULT_CORRUPT', 'bundle is not valid JSON');
    const parsed = parseStrictVaultJson(bundle);
    if (!isPlainRecord(parsed)) return fail('VAULT_CORRUPT', 'bundle is malformed');
    if (parsed['v'] !== 1 || !isPlainRecord(parsed['entries'])) return fail('VAULT_CORRUPT', 'bundle is malformed');
    for (const k of Object.keys(parsed)) {
      if (k !== 'v' && k !== 'entries') return fail('VAULT_CORRUPT', 'bundle is malformed');
    }
    if ((await storage.keys()).length !== 0) return fail('VAULT_CORRUPT', 'target storage is not empty');
    const entries = Object.entries(parsed['entries']);
    if (!entries.every(([k, v]) => SLOT_KEY_RE.test(k) && typeof v === 'string')) {
      return fail('VAULT_CORRUPT', 'bundle has a bad record');
    }
    const attempted: string[] = [];
    try {
      for (const [k, v] of entries) {
        // A backend may write successfully and then reject its acknowledgement.
        attempted.push(k);
        await storage.set(k, v as string);
      }
      return await Vault.open(storage, passphrase);
    } catch (e) {
      let clean = true;
      for (const k of attempted) {
        try {
          await storage.delete(k);
        } catch {
          clean = false;
        }
      }
      try {
        if ((await storage.keys()).length !== 0) clean = false;
      } catch {
        clean = false;
      }
      if (!clean) return fail('VAULT_CORRUPT', 'import failed; discard target storage');
      throw e;
    }
  }
}
