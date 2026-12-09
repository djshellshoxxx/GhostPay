/**
 * GP-QR-OPTICAL-FINAL lane B: independent reference model of the GPQ1 multipart protocol, plus the lock-step and
 * fuzz harness that compares it with the real `Assembler` / `encodeMultipart`.
 *
 * PART 1 (model) was written ONLY from the README "Chunk format" section and the public error-code list. It has
 * its own bitwise CRC-32 (plus an MSB-first cross-check form), its own base64url, its own strict frame parser and
 * its own state machine. It imports nothing from multipart.ts, assembler.ts or base64url.ts; the SHA-256 primitive
 * is the spec primitive from @noble/hashes. PART 2 (harness) imports the real implementation to drive it.
 * Expected values come from the model or from EXTERNAL_VECTORS (Python zlib/hashlib/base64, see
 * docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/protocol/external-vectors.py), never from the implementation.
 *
 * Model policy where the README is silent (each is exercised by tests and listed in LANE_B_PROTOCOL.md):
 *  - an accepted chunk (new or duplicate) refreshes the idle deadline; a rejected one never does;
 *  - idle expiry is `now - lastAccepted > maxAgeMs` (exactly maxAgeMs is still live), checked after the parse and
 *    before the session/conflict checks, on incomplete transfers only; it discards the transfer and rejects the chunk;
 *  - integrity (equal-length non-last chunks, canonical base64url, 1..32768 bytes, SHA-256 prefix) is checked when
 *    the last missing part arrives; failure discards everything;
 *  - after completion a repeated chunk of the same transfer returns the completed result again; a CRC-valid chunk
 *    with a different body is CHUNK_CONFLICT per README, but main returns the completed result: both are accepted
 *    (`alt`) and the state must be unchanged either way;
 *  - encode with an explicit chunkChars that would need more than 64 chunks is TOO_MANY_CHUNKS; the default size
 *    grows to fit 64 chunks.
 */
import v8 from 'node:v8';
import vm from 'node:vm';
import { sha256 } from '@noble/hashes/sha2.js';
import { Assembler } from './assembler.js';
import type { AddResult } from './assembler.js';
import { QrExchangeError } from './errors.js';

// ---------------------------------------------------------------------------------------------------------------
// PART 1: the model
// ---------------------------------------------------------------------------------------------------------------

export const MODEL = {
  maxPayload: 32768,
  maxChunks: 64,
  minChunkChars: 32,
  maxChunkChars: 700,
  defaultChunkChars: 400,
  maxTextLen: 737,
  defaultMaxAgeMs: 600_000,
} as const;

export type ModelErrorCode =
  | 'BAD_INPUT'
  | 'TOO_LARGE'
  | 'TOO_MANY_CHUNKS'
  | 'BAD_CHUNK'
  | 'SESSION_MISMATCH'
  | 'CHUNK_CONFLICT'
  | 'INTEGRITY_FAILED'
  | 'SESSION_EXPIRED';

/** Deterministic fill shared with the Python vector generator (external-vectors.py `pattern`). */
export function patternBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + (i >> 8) * 7 + 5) & 255;
  return out;
}

/** Bitwise reflected CRC-32 (poly 0xEDB88320). ASCII input only. */
export function modelCrc32(text: string): number {
  let reg = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    const byte = text.charCodeAt(i);
    if (byte > 127) throw new Error('modelCrc32: ASCII only');
    reg = (reg ^ byte) >>> 0;
    for (let bit = 0; bit < 8; bit++) reg = (reg & 1) === 1 ? ((reg >>> 1) ^ 0xedb88320) >>> 0 : reg >>> 1;
  }
  return (reg ^ 0xffffffff) >>> 0;
}

function reflectBits(value: number, width: number): number {
  let out = 0;
  for (let i = 0; i < width; i++) if (((value >>> i) & 1) === 1) out = (out | (1 << (width - 1 - i))) >>> 0;
  return out >>> 0;
}

/** Second, structurally different CRC-32 form: MSB-first (poly 0x04C11DB7) with explicit input/output reflection. */
export function modelCrc32Msb(text: string): number {
  let reg = 0xffffffff;
  for (let i = 0; i < text.length; i++) {
    const byte = text.charCodeAt(i);
    if (byte > 127) throw new Error('modelCrc32Msb: ASCII only');
    reg = (reg ^ (reflectBits(byte, 8) << 24)) >>> 0;
    for (let bit = 0; bit < 8; bit++) reg = (reg & 0x80000000) !== 0 ? ((reg << 1) ^ 0x04c11db7) >>> 0 : (reg << 1) >>> 0;
  }
  return (reflectBits(reg, 32) ^ 0xffffffff) >>> 0;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** base64url without padding. */
export function modelB64Encode(bytes: Uint8Array): string {
  let acc = 0;
  let bits = 0;
  let out = '';
  for (const b of bytes) {
    acc = ((acc << 8) | b) >>> 0;
    bits += 8;
    while (bits >= 6) {
      out += B64.charAt((acc >>> (bits - 6)) & 63);
      bits -= 6;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B64.charAt((acc << (6 - bits)) & 63);
  return out;
}

/** Strict canonical base64url decode: no padding, alphabet only, length % 4 != 1, spare bits zero. null if invalid. */
export function modelB64Decode(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const v = B64.indexOf(text.charAt(i));
    if (v < 0) return null;
    acc = ((acc << 6) | v) >>> 0;
    bits += 6;
    if (bits >= 8) {
      out.push((acc >>> (bits - 8)) & 255);
      bits -= 8;
      acc &= (1 << bits) - 1;
    }
  }
  if (acc !== 0) return null;
  return Uint8Array.from(out);
}

export function hex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}

/** First 8 bytes of SHA-256(payload) as 16 lowercase hex digits. */
export function modelSessionId(payload: Uint8Array): string {
  return hex(sha256(payload).subarray(0, 8));
}

export interface ModelFrame {
  readonly session: string;
  readonly index: number;
  readonly total: number;
  readonly data: string;
}

function crcField(session: string, index: number, total: number, data: string): string {
  return modelCrc32(`${session}/${String(index)}/${String(total)}/${data}`).toString(16).padStart(8, '0');
}

/** Builds frame text with a VALID crc, whatever the other fields say (also used to forge out-of-range counts). */
export function modelFrameText(session: string, index: number, total: number, data: string): string {
  return `GPQ1/${session}/${String(index)}/${String(total)}/${crcField(session, index, total, data)}/${data}`;
}

const CANON_DEC = /^(0|[1-9][0-9]*)$/;
const SESSION_HEX = /^[0-9a-f]{16}$/;
const CRC_HEX = /^[0-9a-f]{8}$/;
const B64_CHARS = /^[A-Za-z0-9_-]+$/;

/** Strict parse; null on ANY deviation from the README grammar. */
export function modelParse(text: unknown): ModelFrame | null {
  if (typeof text !== 'string' || text.length > MODEL.maxTextLen) return null;
  const f = text.split('/');
  if (f.length !== 6) return null;
  const magic = f[0] ?? '';
  const session = f[1] ?? '';
  const idx = f[2] ?? '';
  const tot = f[3] ?? '';
  const crc = f[4] ?? '';
  const data = f[5] ?? '';
  if (magic !== 'GPQ1' || !SESSION_HEX.test(session) || !CANON_DEC.test(idx) || !CANON_DEC.test(tot)) return null;
  if (!CRC_HEX.test(crc) || !B64_CHARS.test(data) || data.length > MODEL.maxChunkChars) return null;
  const index = Number(idx);
  const total = Number(tot);
  if (total < 1 || total > MODEL.maxChunks || index >= total) return null;
  if (crcField(session, index, total, data) !== crc) return null;
  return { session, index, total, data };
}

export type ModelEncodeResult =
  | { readonly ok: true; readonly frames: string[]; readonly session: string; readonly total: number }
  | { readonly ok: false; readonly code: ModelErrorCode };

/** Reference encoder. `chunkChars === undefined` means the default size, grown to fit 64 chunks. */
export function modelEncode(payload: unknown, chunkChars?: unknown): ModelEncodeResult {
  if (!(payload instanceof Uint8Array) || payload.length === 0) return { ok: false, code: 'BAD_INPUT' };
  if (payload.length > MODEL.maxPayload) return { ok: false, code: 'TOO_LARGE' };
  if (
    chunkChars !== undefined &&
    (typeof chunkChars !== 'number' ||
      !Number.isInteger(chunkChars) ||
      chunkChars < MODEL.minChunkChars ||
      chunkChars > MODEL.maxChunkChars)
  ) {
    return { ok: false, code: 'BAD_INPUT' };
  }
  const body = modelB64Encode(payload);
  let size = chunkChars ?? MODEL.defaultChunkChars;
  if (Math.ceil(body.length / size) > MODEL.maxChunks) {
    if (chunkChars !== undefined) return { ok: false, code: 'TOO_MANY_CHUNKS' };
    size = Math.ceil(body.length / MODEL.maxChunks);
  }
  const total = Math.ceil(body.length / size);
  const session = modelSessionId(payload);
  const frames: string[] = [];
  for (let i = 0; i < total; i++) frames.push(modelFrameText(session, i, total, body.slice(i * size, (i + 1) * size)));
  return { ok: true, frames, session, total };
}

export type ModelOutcome =
  | {
      readonly ok: true;
      readonly progress: number;
      readonly received: number;
      readonly total: number;
      readonly complete: boolean;
      readonly payload?: Uint8Array;
    }
  | { readonly ok: false; readonly code: ModelErrorCode };

export interface ModelStep {
  readonly outcome: ModelOutcome;
  /** An equally acceptable outcome where the README and current main differ (completed-state conflict). */
  readonly alt?: ModelOutcome;
}

export interface ModelSnapshot {
  readonly session: string | null;
  readonly missing: readonly number[];
  readonly received: number;
  readonly total: number;
  readonly complete: boolean;
  readonly lastAccepted: number | null;
}

const fail = (code: ModelErrorCode): ModelStep => ({ outcome: { ok: false, code } });

export class ModelAssembler {
  readonly #now: () => number;
  readonly #maxAgeMs: number;
  #session: string | null = null;
  #total = 0;
  #parts: (string | undefined)[] = [];
  #received = 0;
  #payload: Uint8Array | null = null;
  #lastAccepted = 0;

  constructor(options: { readonly now: () => number; readonly maxAgeMs?: number }) {
    const max = options.maxAgeMs ?? MODEL.defaultMaxAgeMs;
    if (!Number.isSafeInteger(max) || max <= 0) throw new QrExchangeError('BAD_INPUT');
    this.#maxAgeMs = max;
    this.#now = options.now;
  }

  get session(): string | null {
    return this.#session;
  }

  missing(): number[] {
    if (this.#session === null || this.#payload !== null) return [];
    const out: number[] = [];
    this.#parts.forEach((p, i) => {
      if (p === undefined) out.push(i);
    });
    return out;
  }

  snapshot(): ModelSnapshot {
    return {
      session: this.#session,
      missing: this.missing(),
      received: this.#received,
      total: this.#total,
      complete: this.#payload !== null,
      lastAccepted: this.#session === null ? null : this.#lastAccepted,
    };
  }

  /** Time (in the injected clock) after which an incomplete transfer is expired; null when no live deadline. */
  deadline(): number | null {
    return this.#session !== null && this.#payload === null ? this.#lastAccepted + this.#maxAgeMs : null;
  }

  reset(): void {
    this.#session = null;
    this.#total = 0;
    this.#parts = [];
    this.#received = 0;
    this.#payload = null;
  }

  #result(): ModelOutcome {
    const base = { progress: this.#total === 0 ? 0 : this.#received / this.#total, received: this.#received, total: this.#total };
    return this.#payload === null
      ? { ok: true, ...base, complete: false }
      : { ok: true, ...base, complete: true, payload: Uint8Array.from(this.#payload) };
  }

  add(text: unknown): ModelStep {
    const f = modelParse(text);
    if (f === null) return fail('BAD_CHUNK');
    const now = this.#now();
    if (this.#session !== null && this.#payload === null && now - this.#lastAccepted > this.#maxAgeMs) {
      this.reset();
      return fail('SESSION_EXPIRED');
    }
    if (this.#session !== null && (f.session !== this.#session || f.total !== this.#total)) return fail('SESSION_MISMATCH');
    if (this.#session === null) {
      this.#session = f.session;
      this.#total = f.total;
      this.#parts = new Array<string | undefined>(f.total).fill(undefined);
    }
    const held = this.#parts[f.index];
    if (held !== undefined && held !== f.data) {
      const conflict = fail('CHUNK_CONFLICT').outcome;
      return this.#payload !== null ? { outcome: conflict, alt: this.#result() } : { outcome: conflict };
    }
    if (held === undefined) {
      this.#parts[f.index] = f.data;
      this.#received++;
    }
    this.#lastAccepted = now;
    if (this.#payload === null && this.#received === this.#total) {
      const bytes = this.#verify();
      if (bytes === null) {
        this.reset();
        return fail('INTEGRITY_FAILED');
      }
      this.#payload = bytes;
    }
    return { outcome: this.#result() };
  }

  #verify(): Uint8Array | null {
    const parts = this.#parts as string[];
    const first = parts[0] ?? '';
    for (let i = 0; i < parts.length; i++) {
      const len = (parts[i] ?? '').length;
      if (i < parts.length - 1 ? len !== first.length : len > first.length) return null;
    }
    const bytes = modelB64Decode(parts.join(''));
    if (bytes === null || bytes.length < 1 || bytes.length > MODEL.maxPayload) return null;
    return modelSessionId(bytes) === this.#session ? bytes : null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// External vectors (Python) and their type
// ---------------------------------------------------------------------------------------------------------------

export interface ExternalVectorCase {
  readonly size: number;
  readonly chunkChars: number | null;
  readonly tooManyChunks?: true;
  readonly session?: string;
  readonly n?: number;
  readonly framesSha256?: string;
  readonly maxFrameLen?: number;
  readonly frames?: readonly string[];
  readonly first?: string;
  readonly last?: string;
}

export interface ExternalVectors {
  readonly crc32: readonly { readonly text: string; readonly crc32: string }[];
  readonly sessions: readonly { readonly size: number; readonly session: string }[];
  readonly cases: readonly ExternalVectorCase[];
}

// ---------------------------------------------------------------------------------------------------------------
// PART 2: harness (drives the REAL implementation)
// ---------------------------------------------------------------------------------------------------------------

/** mulberry32: small seeded PRNG (Math.random is banned by lint and not reproducible). */
export class Rng {
  #s: number;
  constructor(seed: number) {
    this.#s = seed >>> 0;
  }
  /** float in [0, 1) */
  next(): number {
    this.#s = (this.#s + 0x6d2b79f5) >>> 0;
    let t = this.#s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** integer in [0, n) */
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  range(lo: number, hi: number): number {
    return lo + this.int(hi - lo + 1);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    if (xs.length === 0) throw new Error('Rng.pick on empty list');
    return xs[this.int(xs.length)] as T;
  }
  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = this.int(256);
    return out;
  }
  shuffle<T>(xs: readonly T[]): T[] {
    const a = xs.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const tmp = a[i] as T;
      a[i] = a[j] as T;
      a[j] = tmp;
    }
    return a;
  }
}

/** Derives an independent per-case seed from the base seed (so one case can be replayed alone). */
export function caseSeed(base: number, index: number): number {
  let z = (base + Math.imul(index + 1, 0x9e3779b1)) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return (z ^ (z >>> 16)) >>> 0;
}

export interface SutLike {
  add(text: string): AddResult;
  reset(): void;
  missing(): readonly number[];
  readonly session: string | null;
}
export type SutFactory = (options: { readonly now: () => number; readonly maxAgeMs?: number }) => SutLike;
export const realSut: SutFactory = (options) =>
  new Assembler(options.maxAgeMs === undefined ? { now: options.now } : { now: options.now, maxAgeMs: options.maxAgeMs });

export type Observed =
  | {
      readonly ok: true;
      readonly progress: number;
      readonly received: number;
      readonly total: number;
      readonly complete: boolean;
      readonly payload: Uint8Array | undefined;
    }
  | { readonly ok: false; readonly code: string };

/** Runs one add on the SUT, mapping every thrown value to a code string (never the scanned text). */
export function observeAdd(sut: SutLike, text: unknown): Observed {
  try {
    const r = sut.add(text as string);
    return { ok: true, progress: r.progress, received: r.received, total: r.total, complete: r.complete, payload: r.payload };
  } catch (e) {
    if (e instanceof QrExchangeError) return { ok: false, code: e.code };
    return { ok: false, code: `OTHER:${e instanceof Error ? e.name : typeof e}` };
  }
}

const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined): boolean => {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

function matches(real: Observed, want: ModelOutcome): boolean {
  if (!real.ok || !want.ok) return !real.ok && !want.ok && real.code === want.code;
  return (
    real.progress === want.progress &&
    real.received === want.received &&
    real.total === want.total &&
    real.complete === want.complete &&
    sameBytes(real.payload, want.payload)
  );
}

export function describeObserved(o: Observed | ModelOutcome): string {
  if (!o.ok) return `error ${o.code}`;
  const payload = 'payload' in o && o.payload !== undefined ? ` payload=${String(o.payload.length)}B` : '';
  return `ok received=${String(o.received)}/${String(o.total)} progress=${String(o.progress)} complete=${String(o.complete)}${payload}`;
}

/** 'primary' | 'alt' | null (mismatch) */
export function compareOutcome(real: Observed, step: ModelStep): 'primary' | 'alt' | null {
  if (matches(real, step.outcome)) return 'primary';
  if (step.alt !== undefined && matches(real, step.alt)) return 'alt';
  return null;
}

/** Real assembler and model advanced together on one injected clock; every call compares everything observable. */
export class LockStep {
  t: number;
  readonly real: SutLike;
  readonly model: ModelAssembler;
  altHits = 0;
  constructor(options: { readonly maxAgeMs?: number; readonly start?: number; readonly sut?: SutFactory } = {}) {
    this.t = options.start ?? 1_000;
    const now = (): number => this.t;
    const o = options.maxAgeMs === undefined ? { now } : { now, maxAgeMs: options.maxAgeMs };
    this.real = (options.sut ?? realSut)(o);
    this.model = new ModelAssembler(o);
  }
  /** Returns a mismatch description, or null when real and model agree (outcome AND observable state). */
  add(text: unknown): { readonly outcome: Observed; readonly mismatch: string | null } {
    const step = this.model.add(text);
    const real = observeAdd(this.real, text);
    const which = compareOutcome(real, step);
    if (which === null) {
      const alt = step.alt === undefined ? '' : ` or ${describeObserved(step.alt)}`;
      return { outcome: real, mismatch: `add: real ${describeObserved(real)} / model ${describeObserved(step.outcome)}${alt}` };
    }
    if (which === 'alt') this.altHits++;
    return { outcome: real, mismatch: this.compareState() };
  }
  reset(): string | null {
    this.real.reset();
    this.model.reset();
    return this.compareState();
  }
  compareState(): string | null {
    const snap = this.model.snapshot();
    if (this.real.session !== snap.session) return `session: real ${String(this.real.session)} / model ${String(snap.session)}`;
    const missing = this.real.missing();
    if (missing.length !== snap.missing.length || missing.some((v, i) => v !== snap.missing[i])) {
      return `missing(): real [${missing.join(',')}] / model [${snap.missing.join(',')}]`;
    }
    return null;
  }
}

// ----- fuzz operations ------------------------------------------------------------------------------------------

export type FuzzOp =
  | { readonly k: 'add'; readonly label: string; readonly text: unknown }
  | { readonly k: 'reset' }
  | { readonly k: 'tick'; readonly dt: number }
  /** advance the clock so that `now - lastAccepted === maxAge + delta` (resolved against the model at run time) */
  | { readonly k: 'boundary'; readonly delta: number }
  | { readonly k: 'back'; readonly dt: number };

export interface Template {
  readonly payload: Uint8Array;
  readonly chunkChars: number | undefined;
  readonly session: string;
  readonly total: number;
  readonly frames: readonly string[];
  readonly conflicts: readonly string[];
  readonly forgedShort: readonly string[];
  /** same payload, other chunk size (same session, other total) when it differs */
  readonly sibling: readonly string[];
}

const OTHER_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function alterBody(rng: Rng, data: string): string {
  const pos = rng.int(data.length);
  let c = OTHER_CHARS.charAt(rng.int(64));
  while (c === data.charAt(pos)) c = OTHER_CHARS.charAt(rng.int(64));
  return data.slice(0, pos) + c + data.slice(pos + 1);
}

export function buildTemplate(rng: Rng, size: number, chunkChars: number | undefined, withSibling: boolean): Template {
  const payload = rng.bytes(size);
  let enc = modelEncode(payload, chunkChars);
  let cc = chunkChars;
  if (!enc.ok) {
    cc = undefined;
    enc = modelEncode(payload);
  }
  if (!enc.ok) throw new Error('buildTemplate: model could not encode');
  const parsed = enc.frames.map((f) => modelParse(f) as ModelFrame);
  const conflicts = parsed.map((p) => modelFrameText(p.session, p.index, p.total, alterBody(rng, p.data)));
  const forgedShort = parsed.map((p) => modelFrameText(p.session, p.index, p.total, p.data.slice(0, Math.max(1, p.data.length - 1 - rng.int(3)))));
  let sibling: string[] = [];
  if (withSibling) {
    const other = modelEncode(payload, cc === 100 ? 200 : 100);
    if (other.ok && other.total !== enc.total) sibling = other.frames;
  }
  return { payload, chunkChars: cc, session: enc.session, total: enc.total, frames: enc.frames, conflicts, forgedShort, sibling };
}

/** Pool of transfers used by the fuzz and stress tests; sizes biased to small n but covering n=1 and n=64. */
export function buildPool(rng: Rng, count: number): Template[] {
  const pool: Template[] = [];
  const sizes = [1, 2, 3, 5, 24, 25, 100, 299, 300, 301, 399, 400, 401, 700, 1024, 1500, 2048, 3000, 4800];
  const chunks: (number | undefined)[] = [undefined, 32, 33, 40, 100, 200, 400, 700];
  for (let i = 0; i < count; i++) {
    const size = rng.chance(0.05) ? rng.pick([16384, 32768, 32767, 20000]) : rng.pick(sizes);
    pool.push(buildTemplate(rng, size, rng.pick(chunks), rng.chance(0.6)));
  }
  return pool;
}

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function garbageText(rng: Rng): string {
  switch (rng.int(9)) {
    case 0:
      return '';
    case 1:
      return 'not a chunk';
    case 2:
      return 'GPQ1';
    case 3: {
      let s = 'GPQ1/';
      const n = rng.int(80);
      for (let i = 0; i < n; i++) s += rng.pick(['/', '0', '1', 'a', 'f', 'G', '=', ' ', '\n', '-', '_']);
      return s;
    }
    case 4: {
      let s = '';
      const n = rng.int(900);
      for (let i = 0; i < n; i++) s += String.fromCharCode(rng.int(0x250));
      return s;
    }
    case 5:
      return `GPQ1/${'0'.repeat(16)}/0/1/${'0'.repeat(8)}/${ALNUM.charAt(rng.int(64)).repeat(rng.range(1, 900))}`;
    case 6:
      return '/'.repeat(rng.range(1, 3000));
    case 7:
      return 'GPQ1/'.repeat(rng.range(1, 200));
    default:
      return `GPQ1/${'f'.repeat(16)}/${'9'.repeat(rng.range(1, 400))}/1/${'a'.repeat(8)}/QQ`;
  }
}

/** Mutations of a valid frame text; the MODEL decides the expected outcome of whatever comes out. */
export function corruptText(rng: Rng, text: string): string {
  switch (rng.int(14)) {
    case 0: {
      // flip a crc hex digit
      const at = text.split('/').slice(0, 4).join('/').length + 1 + rng.int(8);
      const c = text.charAt(at) === '0' ? '1' : '0';
      return text.slice(0, at) + c + text.slice(at + 1);
    }
    case 1: {
      const at = rng.int(text.length);
      return text.slice(0, at) + String.fromCharCode(text.charCodeAt(at) ^ (1 << rng.int(7))) + text.slice(at + 1);
    }
    case 2:
      return text.slice(0, rng.int(text.length));
    case 3:
      return text + rng.pick(['A', '=', '\n', ' ', '/', '-', 'é']);
    case 4:
      return text.replace('GPQ1', rng.pick(['GPQ2', 'gpq1', 'GPQ', 'GPQ1 ']));
    case 5: {
      const f = text.split('/');
      f[2] = rng.pick(['00', '01', '+1', '-0', '1.0', ' 1', '1e0', '０']);
      return f.join('/');
    }
    case 6: {
      const f = text.split('/');
      f[3] = rng.pick(['0', '00', '65', '100', '064', '-1', '']);
      return f.join('/');
    }
    case 7: {
      const f = text.split('/');
      f[1] = (f[1] ?? '').toUpperCase();
      return f.join('/');
    }
    case 8: {
      const f = text.split('/');
      f[4] = (f[4] ?? '').toUpperCase();
      return f.join('/');
    }
    case 9: {
      const f = text.split('/');
      const tmp = f[2] ?? '';
      f[2] = f[3] ?? '';
      f[3] = tmp;
      return f.join('/');
    }
    case 10:
      return text.replace(/\/([^/]*)$/, (_m, d: string) => `/${d}=`);
    case 11:
      return text.replace(/\/([^/]*)$/, (_m, d: string) => `/${d.slice(0, Math.max(0, d.length - 1))}+`);
    case 12:
      return text.replace(/\/([^/]*)$/, '/');
    default:
      return text.split('/').slice(0, 5).join('/');
  }
}

/** Valid-CRC frame with out-of-range counts or index (the README grammar rejects them). */
export function forgedCountText(rng: Rng, t: Template): string {
  const p = modelParse(t.frames[rng.int(t.frames.length)]) as ModelFrame;
  switch (rng.int(5)) {
    case 0:
      return modelFrameText(p.session, p.index, 65, p.data);
    case 1:
      return modelFrameText(p.session, p.index, 0, p.data);
    case 2:
      return modelFrameText(p.session, p.total, p.total, p.data);
    case 3:
      return modelFrameText(p.session, p.total + rng.range(1, 30), p.total, p.data);
    default:
      return modelFrameText(p.session, p.index, 64 + rng.range(1, 30), p.data);
  }
}

const isAscii = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 127) return false;
  return true;
};

/**
 * One deviation from the README grammar in an otherwise valid frame, with a crc that is self-consistent (computed over
 * the literal text, or over the canonical numbers) so that only the grammar itself can reject it.
 */
export function grammarForgedText(rng: Rng, t: Template): string {
  const p = modelParse(t.frames[rng.int(t.frames.length)]) as ModelFrame;
  let session = p.session;
  let idx = String(p.index);
  let tot = String(p.total);
  let data = p.data;
  switch (rng.int(12)) {
    case 0:
      session = session.toUpperCase().replace(/[0-9]/g, 'A');
      break;
    case 1:
      session = session.slice(1);
      break;
    case 2:
      session = `${session}0`;
      break;
    case 3:
      session = `g${session.slice(1)}`;
      break;
    case 4:
      idx = rng.pick([`0${idx}`, `00${idx}`, `${idx}.0`, `+${idx}`, ` ${idx}`, `-${idx}`]);
      break;
    case 5:
      tot = rng.pick([`0${tot}`, `+${tot}`, `${tot}.0`, `${tot}e0`, ` ${tot}`, `0x${tot}`]);
      break;
    case 6:
      data = `${data.slice(0, Math.max(0, data.length - 1))}=`;
      break;
    case 7:
      data = `${data.slice(0, Math.max(0, data.length - 1))}+`;
      break;
    case 8:
      data = `${data.slice(0, Math.max(0, data.length - 1))}${rng.pick([' ', '\n', '/', '.', '\u00e9', '\u0000'])}`;
      break;
    case 9:
      data = '';
      break;
    case 10:
      data = 'A'.repeat(rng.range(701, 760));
      break;
    default:
      idx = String(p.total);
      break;
  }
  const canonical = rng.chance(0.5);
  const src = canonical ? `${session}/${String(p.index)}/${String(p.total)}/${data}` : `${session}/${idx}/${tot}/${data}`;
  const crc = isAscii(src) ? modelCrc32(src).toString(16).padStart(8, '0') : '00000000';
  return `GPQ1/${session}/${idx}/${tot}/${crc}/${data}`;
}

export interface FuzzCaseOptions {
  readonly maxAgeMs: number;
  readonly ops: readonly FuzzOp[];
}

const MAX_AGES = [1, 2, 3, 50, 100, 1_000, 60_000, 600_000];

export function genCase(rng: Rng, pool: readonly Template[]): FuzzCaseOptions {
  const maxAgeMs = rng.pick(MAX_AGES);
  const main = rng.pick(pool);
  const other = rng.pick(pool);
  const ops: FuzzOp[] = [];
  const target = rng.range(4, 70);
  let lastValid: string | undefined;
  const addValid = (t: Template, label: string): void => {
    const text = t.frames[rng.int(t.frames.length)] as string;
    lastValid = text;
    ops.push({ k: 'add', label, text });
  };
  while (ops.length < target) {
    const r = rng.next();
    if (r < 0.3) addValid(main, 'valid');
    else if (r < 0.34) {
      for (const i of rng.shuffle(main.frames.map((_f, k) => k))) {
        lastValid = main.frames[i];
        ops.push({ k: 'add', label: 'valid', text: lastValid });
      }
    } else if (r < 0.42) ops.push({ k: 'add', label: 'dup', text: lastValid ?? (main.frames[0]) });
    else if (r < 0.48) ops.push({ k: 'add', label: 'conflict', text: main.conflicts[rng.int(main.conflicts.length)] as string });
    else if (r < 0.52) ops.push({ k: 'add', label: 'forgedShort', text: main.forgedShort[rng.int(main.forgedShort.length)] as string });
    else if (r < 0.58) ops.push({ k: 'add', label: 'foreign', text: other.frames[rng.int(other.frames.length)] as string });
    else if (r < 0.62 && main.sibling.length > 0) ops.push({ k: 'add', label: 'sibling', text: main.sibling[rng.int(main.sibling.length)] as string });
    else if (r < 0.7) ops.push({ k: 'add', label: 'corrupt', text: corruptText(rng, main.frames[rng.int(main.frames.length)] as string) });
    else if (r < 0.73) ops.push({ k: 'add', label: 'garbage', text: garbageText(rng) });
    else if (r < 0.75) ops.push({ k: 'add', label: 'nonstring', text: rng.pick<unknown>([null, undefined, 42, {}, [], true, 7n, Symbol('x')]) });
    else if (r < 0.76) ops.push({ k: 'add', label: 'forgedCount', text: forgedCountText(rng, main) });
    else if (r < 0.79) ops.push({ k: 'add', label: 'grammar', text: grammarForgedText(rng, main) });
    else if (r < 0.83) ops.push({ k: 'reset' });
    else if (r < 0.91) ops.push({ k: 'tick', dt: rng.int(Math.max(1, Math.floor(maxAgeMs / 2)) + 1) });
    else if (r < 0.96) ops.push({ k: 'boundary', delta: rng.pick([-1, 0, 0, 1, 1]) });
    else if (r < 0.98) ops.push({ k: 'tick', dt: maxAgeMs * rng.range(2, 5) + rng.int(10) });
    else ops.push({ k: 'back', dt: rng.int(Math.max(1, maxAgeMs)) });
  }
  return { maxAgeMs, ops };
}

export function describeOp(op: FuzzOp): string {
  switch (op.k) {
    case 'reset':
      return 'reset()';
    case 'tick':
      return `tick(+${String(op.dt)})`;
    case 'back':
      return `tick(-${String(op.dt)})`;
    case 'boundary':
      return `boundary(maxAge${op.delta >= 0 ? '+' : ''}${String(op.delta)})`;
    case 'add': {
      const t = op.text;
      const shown = typeof t === 'string' ? (t.length > 90 ? `${t.slice(0, 60)}...(${String(t.length)} chars)` : t) : `<${typeof t}>`;
      return `add[${op.label}](${JSON.stringify(shown)})`;
    }
  }
}

export interface FuzzFailure {
  readonly opIndex: number;
  readonly reason: string;
}

export interface RunStats {
  ops: number;
  adds: number;
  accepted: number;
  rejectedByCode: Record<string, number>;
  completions: number;
  /** transfers that went from incomplete to complete (not counting completed-state re-adds) */
  newCompletions: number;
  expiries: number;
  /** SESSION_EXPIRED where the clock was exactly 1 past the deadline / accepted adds exactly on the deadline */
  expiredOneTickPast: number;
  acceptedExactlyAtDeadline: number;
  integrityFailures: number;
  altHits: number;
  byLabel: Record<string, number>;
}

export const newStats = (): RunStats => ({
  ops: 0,
  adds: 0,
  accepted: 0,
  rejectedByCode: {},
  completions: 0,
  newCompletions: 0,
  expiries: 0,
  expiredOneTickPast: 0,
  acceptedExactlyAtDeadline: 0,
  integrityFailures: 0,
  altHits: 0,
  byLabel: {},
});

/** Replays `ops` against a fresh real assembler and a fresh model in lock-step. Returns the first divergence. */
export function runOps(maxAgeMs: number, ops: readonly FuzzOp[], sut: SutFactory = realSut, stats?: RunStats): FuzzFailure | null {
  const ls = new LockStep({ maxAgeMs, sut });
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] as FuzzOp;
    if (stats !== undefined) stats.ops++;
    let mismatch: string | null = null;
    switch (op.k) {
      case 'tick':
        ls.t += op.dt;
        break;
      case 'back':
        // Clock regression is deliberately NOT applied: main keeps the old deadline, PR #890 treats a regression as
        // expiry (finding F-D-01), so the model does not pin either. The op stays so seeded sequences are stable.
        break;
      case 'boundary': {
        const dl = ls.model.deadline();
        if (dl !== null) ls.t = Math.max(ls.t, dl + op.delta);
        break;
      }
      case 'reset':
        mismatch = ls.reset();
        break;
      case 'add': {
        const before = stats === undefined ? null : ls.model.snapshot();
        const deadline = stats === undefined ? null : ls.model.deadline();
        const r = ls.add(op.text);
        mismatch = r.mismatch;
        if (stats !== undefined) {
          if (before !== null && !before.complete && ls.model.snapshot().complete) stats.newCompletions++;
          if (deadline !== null && !r.outcome.ok && r.outcome.code === 'SESSION_EXPIRED' && ls.t - deadline === 1) stats.expiredOneTickPast++;
          if (deadline !== null && r.outcome.ok && ls.t === deadline) stats.acceptedExactlyAtDeadline++;
          stats.adds++;
          stats.byLabel[op.label] = (stats.byLabel[op.label] ?? 0) + 1;
          if (r.outcome.ok) {
            stats.accepted++;
            if (r.outcome.complete && r.outcome.received === r.outcome.total) stats.completions++;
          } else {
            stats.rejectedByCode[r.outcome.code] = (stats.rejectedByCode[r.outcome.code] ?? 0) + 1;
            if (r.outcome.code === 'SESSION_EXPIRED') stats.expiries++;
            if (r.outcome.code === 'INTEGRITY_FAILED') stats.integrityFailures++;
          }
        }
        break;
      }
    }
    if (mismatch !== null) {
      if (stats !== undefined) stats.altHits += ls.altHits;
      return { opIndex: i, reason: mismatch };
    }
  }
  if (stats !== undefined) stats.altHits += ls.altHits;
  return null;
}

/** Delta-debugging minimizer (ddmin): shrinks `items` while `fails(items)` stays true. */
export function minimize<T>(items: readonly T[], fails: (xs: readonly T[]) => boolean): T[] {
  let cur = items.slice();
  let granularity = 2;
  while (cur.length >= 2) {
    const chunk = Math.ceil(cur.length / granularity);
    let reduced = false;
    for (let start = 0; start < cur.length; start += chunk) {
      const candidate = [...cur.slice(0, start), ...cur.slice(start + chunk)];
      if (candidate.length > 0 && fails(candidate)) {
        cur = candidate;
        granularity = Math.max(granularity - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (granularity >= cur.length) break;
      granularity = Math.min(granularity * 2, cur.length);
    }
  }
  if (cur.length === 1 && !fails(cur)) return items.slice();
  return cur;
}

export interface FuzzMismatch {
  readonly caseIndex: number;
  readonly seed: number;
  readonly maxAgeMs: number;
  readonly originalOps: number;
  readonly minimized: readonly FuzzOp[];
  readonly reason: string;
}

/** Minimizes a failing case and formats seed + minimal sequence for the failure message. */
export function reportMismatch(baseSeed: number, caseIndex: number, c: FuzzCaseOptions, sut: SutFactory = realSut): FuzzMismatch {
  const first = runOps(c.maxAgeMs, c.ops, sut);
  const min = minimize(c.ops, (xs) => runOps(c.maxAgeMs, xs, sut) !== null);
  const finalFail = runOps(c.maxAgeMs, min, sut) ?? first;
  return {
    caseIndex,
    seed: baseSeed,
    maxAgeMs: c.maxAgeMs,
    originalOps: c.ops.length,
    minimized: min,
    reason: finalFail === null ? 'unknown' : `op #${String(finalFail.opIndex)}: ${finalFail.reason}`,
  };
}

export function formatMismatch(m: FuzzMismatch): string {
  return [
    `MISMATCH seed=${String(m.seed)} case=${String(m.caseIndex)} (replay: QR_PROTO_SEED=${String(m.seed)} QR_PROTO_CASE=${String(m.caseIndex)})`,
    `maxAgeMs=${String(m.maxAgeMs)} originalOps=${String(m.originalOps)} minimizedOps=${String(m.minimized.length)}`,
    m.reason,
    ...m.minimized.map((op, i) => `  ${String(i)}: ${describeOp(op)}`),
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// Heap / gc measurement helper (shared by the fuzz and stress tests)
// ---------------------------------------------------------------------------------------------------------------

export interface MemSample {
  readonly heapUsed: number;
  readonly rss: number;
  readonly external: number;
  readonly arrayBuffers: number;
  readonly gc: boolean;
}

type GcFn = () => void;

let gcProbe: { readonly fn: GcFn | null; readonly source: string } | undefined;

/**
 * gc() if obtainable: already exposed (node --expose-gc / NODE_OPTIONS), else enabled at runtime through
 * v8.setFlagsFromString + a vm context (a documented Node technique, no config change). null when unavailable.
 */
export function gcAccess(): { readonly fn: GcFn | null; readonly source: string } {
  if (gcProbe !== undefined) return gcProbe;
  const exposed = (globalThis as { gc?: unknown }).gc;
  if (typeof exposed === 'function') {
    gcProbe = { fn: exposed as GcFn, source: 'globalThis.gc (--expose-gc)' };
    return gcProbe;
  }
  try {
    v8.setFlagsFromString('--expose-gc');
    const fn = vm.runInNewContext('gc') as unknown;
    if (typeof fn === 'function') {
      gcProbe = { fn: fn as GcFn, source: 'v8.setFlagsFromString + vm.runInNewContext' };
      return gcProbe;
    }
  } catch {
    /* fall through */
  }
  gcProbe = { fn: null, source: 'unavailable' };
  return gcProbe;
}

export function sampleMemory(forceGc: boolean): MemSample {
  const gc = forceGc ? gcAccess().fn : null;
  if (gc !== null) {
    gc();
    gc();
  }
  const m = process.memoryUsage();
  return { heapUsed: m.heapUsed, rss: m.rss, external: m.external, arrayBuffers: m.arrayBuffers, gc: gc !== null };
}

export const FULL = process.env['QR_PROTO_FULL'] === '1';

// ---------------------------------------------------------------------------------------------------------------
// EXTERNAL_VECTORS: generated by `python3 -I external-vectors.py --ts` (zlib / hashlib / base64). Do not hand edit.
// ---------------------------------------------------------------------------------------------------------------
export const EXTERNAL_VECTORS: ExternalVectors = {"crc32":[{"text":"","crc32":"00000000"},{"text":"a","crc32":"e8b7be43"},{"text":"abc","crc32":"352441c2"},{"text":"123456789","crc32":"cbf43926"},{"text":"The quick brown fox jumps over the lazy dog","crc32":"414fa339"},{"text":"GPQ1","crc32":"b945fd07"},{"text":"0123456789abcdef/0/1/AAAA","crc32":"05a52616"},{"text":"0123456789abcdef/63/64/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","crc32":"abae3960"},{"text":"-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_-_","crc32":"74fc182c"}],"sessions":[{"size":1,"session":"e77b9a9ae9e30b0d"},{"size":2,"session":"b246f9d683efc171"},{"size":3,"session":"df7cab720c374a36"},{"size":4,"session":"8822e5132460dfee"},{"size":5,"session":"e4a1f94a32936683"},{"size":23,"session":"9af7937f731958d4"},{"size":24,"session":"270097ea39f6b3a9"},{"size":25,"session":"ebd086755ea2f5ce"},{"size":299,"session":"f02d2ca5dc4c8a18"},{"size":300,"session":"b55e803be391e1fb"},{"size":301,"session":"912defeb180ddb88"},{"size":399,"session":"92ee9bbeccf86bd7"},{"size":400,"session":"d6a422e75eb8a0e5"},{"size":401,"session":"a8d4540a0da8c4dc"},{"size":1024,"session":"de739f47a3402c40"},{"size":4800,"session":"f5fc172a5936ee4b"},{"size":16384,"session":"d30700e85930c667"},{"size":32767,"session":"3cfff4d9a8470f29"},{"size":32768,"session":"5cd698549825f4c0"}],"cases":[{"size":1,"chunkChars":null,"session":"e77b9a9ae9e30b0d","n":1,"framesSha256":"bd3b5e6a09fabc8deedb0c19d8a683df84f6aa0184b8ecd3bf8ab6b3377f44c0","maxFrameLen":37,"frames":["GPQ1/e77b9a9ae9e30b0d/0/1/8e602ebc/BQ"]},{"size":1,"chunkChars":32,"session":"e77b9a9ae9e30b0d","n":1,"framesSha256":"bd3b5e6a09fabc8deedb0c19d8a683df84f6aa0184b8ecd3bf8ab6b3377f44c0","maxFrameLen":37,"frames":["GPQ1/e77b9a9ae9e30b0d/0/1/8e602ebc/BQ"]},{"size":1,"chunkChars":33,"session":"e77b9a9ae9e30b0d","n":1,"framesSha256":"bd3b5e6a09fabc8deedb0c19d8a683df84f6aa0184b8ecd3bf8ab6b3377f44c0","maxFrameLen":37,"frames":["GPQ1/e77b9a9ae9e30b0d/0/1/8e602ebc/BQ"]},{"size":1,"chunkChars":400,"session":"e77b9a9ae9e30b0d","n":1,"framesSha256":"bd3b5e6a09fabc8deedb0c19d8a683df84f6aa0184b8ecd3bf8ab6b3377f44c0","maxFrameLen":37,"frames":["GPQ1/e77b9a9ae9e30b0d/0/1/8e602ebc/BQ"]},{"size":1,"chunkChars":700,"session":"e77b9a9ae9e30b0d","n":1,"framesSha256":"bd3b5e6a09fabc8deedb0c19d8a683df84f6aa0184b8ecd3bf8ab6b3377f44c0","maxFrameLen":37,"frames":["GPQ1/e77b9a9ae9e30b0d/0/1/8e602ebc/BQ"]},{"size":2,"chunkChars":null,"session":"b246f9d683efc171","n":1,"framesSha256":"dba47740c1f273cb50e2bd0c3cd0c16655a3f32494ab3a220964f287c2457944","maxFrameLen":38,"frames":["GPQ1/b246f9d683efc171/0/1/31e17406/BSQ"]},{"size":2,"chunkChars":32,"session":"b246f9d683efc171","n":1,"framesSha256":"dba47740c1f273cb50e2bd0c3cd0c16655a3f32494ab3a220964f287c2457944","maxFrameLen":38,"frames":["GPQ1/b246f9d683efc171/0/1/31e17406/BSQ"]},{"size":2,"chunkChars":33,"session":"b246f9d683efc171","n":1,"framesSha256":"dba47740c1f273cb50e2bd0c3cd0c16655a3f32494ab3a220964f287c2457944","maxFrameLen":38,"frames":["GPQ1/b246f9d683efc171/0/1/31e17406/BSQ"]},{"size":2,"chunkChars":400,"session":"b246f9d683efc171","n":1,"framesSha256":"dba47740c1f273cb50e2bd0c3cd0c16655a3f32494ab3a220964f287c2457944","maxFrameLen":38,"frames":["GPQ1/b246f9d683efc171/0/1/31e17406/BSQ"]},{"size":2,"chunkChars":700,"session":"b246f9d683efc171","n":1,"framesSha256":"dba47740c1f273cb50e2bd0c3cd0c16655a3f32494ab3a220964f287c2457944","maxFrameLen":38,"frames":["GPQ1/b246f9d683efc171/0/1/31e17406/BSQ"]},{"size":3,"chunkChars":null,"session":"df7cab720c374a36","n":1,"framesSha256":"664fd13b678b8ebf87c6739d4e19214a1eac9a2f31f4a826f689a0e4ad3f80a2","maxFrameLen":39,"frames":["GPQ1/df7cab720c374a36/0/1/3ec5a31d/BSRD"]},{"size":3,"chunkChars":32,"session":"df7cab720c374a36","n":1,"framesSha256":"664fd13b678b8ebf87c6739d4e19214a1eac9a2f31f4a826f689a0e4ad3f80a2","maxFrameLen":39,"frames":["GPQ1/df7cab720c374a36/0/1/3ec5a31d/BSRD"]},{"size":3,"chunkChars":33,"session":"df7cab720c374a36","n":1,"framesSha256":"664fd13b678b8ebf87c6739d4e19214a1eac9a2f31f4a826f689a0e4ad3f80a2","maxFrameLen":39,"frames":["GPQ1/df7cab720c374a36/0/1/3ec5a31d/BSRD"]},{"size":3,"chunkChars":400,"session":"df7cab720c374a36","n":1,"framesSha256":"664fd13b678b8ebf87c6739d4e19214a1eac9a2f31f4a826f689a0e4ad3f80a2","maxFrameLen":39,"frames":["GPQ1/df7cab720c374a36/0/1/3ec5a31d/BSRD"]},{"size":3,"chunkChars":700,"session":"df7cab720c374a36","n":1,"framesSha256":"664fd13b678b8ebf87c6739d4e19214a1eac9a2f31f4a826f689a0e4ad3f80a2","maxFrameLen":39,"frames":["GPQ1/df7cab720c374a36/0/1/3ec5a31d/BSRD"]},{"size":4,"chunkChars":null,"session":"8822e5132460dfee","n":1,"framesSha256":"ece1fb2ad348ac1c8c478670e80c87d3504385f60d8e7e78a39d1a77a448d701","maxFrameLen":41,"frames":["GPQ1/8822e5132460dfee/0/1/00513972/BSRDYg"]},{"size":4,"chunkChars":32,"session":"8822e5132460dfee","n":1,"framesSha256":"ece1fb2ad348ac1c8c478670e80c87d3504385f60d8e7e78a39d1a77a448d701","maxFrameLen":41,"frames":["GPQ1/8822e5132460dfee/0/1/00513972/BSRDYg"]},{"size":4,"chunkChars":33,"session":"8822e5132460dfee","n":1,"framesSha256":"ece1fb2ad348ac1c8c478670e80c87d3504385f60d8e7e78a39d1a77a448d701","maxFrameLen":41,"frames":["GPQ1/8822e5132460dfee/0/1/00513972/BSRDYg"]},{"size":4,"chunkChars":400,"session":"8822e5132460dfee","n":1,"framesSha256":"ece1fb2ad348ac1c8c478670e80c87d3504385f60d8e7e78a39d1a77a448d701","maxFrameLen":41,"frames":["GPQ1/8822e5132460dfee/0/1/00513972/BSRDYg"]},{"size":4,"chunkChars":700,"session":"8822e5132460dfee","n":1,"framesSha256":"ece1fb2ad348ac1c8c478670e80c87d3504385f60d8e7e78a39d1a77a448d701","maxFrameLen":41,"frames":["GPQ1/8822e5132460dfee/0/1/00513972/BSRDYg"]},{"size":5,"chunkChars":null,"session":"e4a1f94a32936683","n":1,"framesSha256":"338ba2bfc0505cd44fa87008aec8f8f27213054646d11b1c97306bdabfe71234","maxFrameLen":42,"frames":["GPQ1/e4a1f94a32936683/0/1/39694b46/BSRDYoE"]},{"size":5,"chunkChars":32,"session":"e4a1f94a32936683","n":1,"framesSha256":"338ba2bfc0505cd44fa87008aec8f8f27213054646d11b1c97306bdabfe71234","maxFrameLen":42,"frames":["GPQ1/e4a1f94a32936683/0/1/39694b46/BSRDYoE"]},{"size":5,"chunkChars":33,"session":"e4a1f94a32936683","n":1,"framesSha256":"338ba2bfc0505cd44fa87008aec8f8f27213054646d11b1c97306bdabfe71234","maxFrameLen":42,"frames":["GPQ1/e4a1f94a32936683/0/1/39694b46/BSRDYoE"]},{"size":5,"chunkChars":400,"session":"e4a1f94a32936683","n":1,"framesSha256":"338ba2bfc0505cd44fa87008aec8f8f27213054646d11b1c97306bdabfe71234","maxFrameLen":42,"frames":["GPQ1/e4a1f94a32936683/0/1/39694b46/BSRDYoE"]},{"size":5,"chunkChars":700,"session":"e4a1f94a32936683","n":1,"framesSha256":"338ba2bfc0505cd44fa87008aec8f8f27213054646d11b1c97306bdabfe71234","maxFrameLen":42,"frames":["GPQ1/e4a1f94a32936683/0/1/39694b46/BSRDYoE"]},{"size":23,"chunkChars":null,"session":"9af7937f731958d4","n":1,"framesSha256":"a5021a5f74c02c29059dacf2e4ffeb5b7b111586568206ead93458755159e684","maxFrameLen":66,"frames":["GPQ1/9af7937f731958d4/0/1/604544d4/BSRDYoGgv979HDtaeZi31vUUM1JxkK8"]},{"size":23,"chunkChars":32,"session":"9af7937f731958d4","n":1,"framesSha256":"a5021a5f74c02c29059dacf2e4ffeb5b7b111586568206ead93458755159e684","maxFrameLen":66,"frames":["GPQ1/9af7937f731958d4/0/1/604544d4/BSRDYoGgv979HDtaeZi31vUUM1JxkK8"]},{"size":23,"chunkChars":33,"session":"9af7937f731958d4","n":1,"framesSha256":"a5021a5f74c02c29059dacf2e4ffeb5b7b111586568206ead93458755159e684","maxFrameLen":66,"frames":["GPQ1/9af7937f731958d4/0/1/604544d4/BSRDYoGgv979HDtaeZi31vUUM1JxkK8"]},{"size":23,"chunkChars":400,"session":"9af7937f731958d4","n":1,"framesSha256":"a5021a5f74c02c29059dacf2e4ffeb5b7b111586568206ead93458755159e684","maxFrameLen":66,"frames":["GPQ1/9af7937f731958d4/0/1/604544d4/BSRDYoGgv979HDtaeZi31vUUM1JxkK8"]},{"size":23,"chunkChars":700,"session":"9af7937f731958d4","n":1,"framesSha256":"a5021a5f74c02c29059dacf2e4ffeb5b7b111586568206ead93458755159e684","maxFrameLen":66,"frames":["GPQ1/9af7937f731958d4/0/1/604544d4/BSRDYoGgv979HDtaeZi31vUUM1JxkK8"]},{"size":24,"chunkChars":null,"session":"270097ea39f6b3a9","n":1,"framesSha256":"a57506ea397bd5fd1c3cf45b67b4bda7892832a6833763f17cfb15ede62defb5","maxFrameLen":67,"frames":["GPQ1/270097ea39f6b3a9/0/1/e9a8cde7/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O"]},{"size":24,"chunkChars":32,"session":"270097ea39f6b3a9","n":1,"framesSha256":"a57506ea397bd5fd1c3cf45b67b4bda7892832a6833763f17cfb15ede62defb5","maxFrameLen":67,"frames":["GPQ1/270097ea39f6b3a9/0/1/e9a8cde7/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O"]},{"size":24,"chunkChars":33,"session":"270097ea39f6b3a9","n":1,"framesSha256":"a57506ea397bd5fd1c3cf45b67b4bda7892832a6833763f17cfb15ede62defb5","maxFrameLen":67,"frames":["GPQ1/270097ea39f6b3a9/0/1/e9a8cde7/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O"]},{"size":24,"chunkChars":400,"session":"270097ea39f6b3a9","n":1,"framesSha256":"a57506ea397bd5fd1c3cf45b67b4bda7892832a6833763f17cfb15ede62defb5","maxFrameLen":67,"frames":["GPQ1/270097ea39f6b3a9/0/1/e9a8cde7/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O"]},{"size":24,"chunkChars":700,"session":"270097ea39f6b3a9","n":1,"framesSha256":"a57506ea397bd5fd1c3cf45b67b4bda7892832a6833763f17cfb15ede62defb5","maxFrameLen":67,"frames":["GPQ1/270097ea39f6b3a9/0/1/e9a8cde7/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O"]},{"size":25,"chunkChars":null,"session":"ebd086755ea2f5ce","n":1,"framesSha256":"783ee007ebc17b9394c6d1f3587a4b7febcfd1a3fbd004c80f017bd84e4507d1","maxFrameLen":69,"frames":["GPQ1/ebd086755ea2f5ce/0/1/ae85a68c/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7Q"]},{"size":25,"chunkChars":32,"session":"ebd086755ea2f5ce","n":2,"framesSha256":"5b63bd7bf6e08a6ee4bfab301f6c3d770efe4a1b63b78f1e18e51888e98a5279","maxFrameLen":67,"frames":["GPQ1/ebd086755ea2f5ce/0/2/1af401f4/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","GPQ1/ebd086755ea2f5ce/1/2/9d795472/7Q"]},{"size":25,"chunkChars":33,"session":"ebd086755ea2f5ce","n":2,"framesSha256":"c3d10be83cee937fafebd5263293e505ea76ad4c5463b9dc969b0cc93d30e158","maxFrameLen":68,"frames":["GPQ1/ebd086755ea2f5ce/0/2/d0758886/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","GPQ1/ebd086755ea2f5ce/1/2/0098699f/Q"]},{"size":25,"chunkChars":400,"session":"ebd086755ea2f5ce","n":1,"framesSha256":"783ee007ebc17b9394c6d1f3587a4b7febcfd1a3fbd004c80f017bd84e4507d1","maxFrameLen":69,"frames":["GPQ1/ebd086755ea2f5ce/0/1/ae85a68c/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7Q"]},{"size":25,"chunkChars":700,"session":"ebd086755ea2f5ce","n":1,"framesSha256":"783ee007ebc17b9394c6d1f3587a4b7febcfd1a3fbd004c80f017bd84e4507d1","maxFrameLen":69,"frames":["GPQ1/ebd086755ea2f5ce/0/1/ae85a68c/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7Q"]},{"size":299,"chunkChars":null,"session":"f02d2ca5dc4c8a18","n":1,"framesSha256":"dfcc0c481140c21ecd16267b798ecea14d5e37e36e555cf513361e929ec3e6d6","maxFrameLen":434,"frames":["GPQ1/f02d2ca5dc4c8a18/0/1/d5d69bd8/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyI"]},{"size":299,"chunkChars":32,"session":"f02d2ca5dc4c8a18","n":13,"framesSha256":"2679eb157c3c2bce17679094ffd431ad8407a015850c4655e89c1028be99e447","maxFrameLen":69,"frames":["GPQ1/f02d2ca5dc4c8a18/0/13/714a6171/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","GPQ1/f02d2ca5dc4c8a18/1/13/8d1e77d3/7QwrSmmIp8blBCNCYYCfvt38GzpZeJe2","GPQ1/f02d2ca5dc4c8a18/2/13/2877f59c/1fQTMlFwj67N7AsqSWiHpsXkAyJBYH-e","GPQ1/f02d2ca5dc4c8a18/3/13/4e93ede0/vdz7GjlYd5a11PMSMVBvjq3M6wopSGeG","GPQ1/f02d2ca5dc4c8a18/4/13/53c8418a/pcTjAiFAX36dvNv6GThXdpW00_IRME9u","GPQ1/f02d2ca5dc4c8a18/5/13/e7fa1876/jazL6gkoR2aFpMPiASA_Xn2cu9r5GDdW","GPQ1/f02d2ca5dc4c8a18/6/13/57dd4bbd/dZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-","GPQ1/f02d2ca5dc4c8a18/7/13/128da06c/XXybutn4FzZVdJOy0fAPLk1si6rJ6Acm","GPQ1/f02d2ca5dc4c8a18/8/13/4ce45728/RWSDosHg_x49XHuaudj3FjVUc5Kx0O8O","GPQ1/f02d2ca5dc4c8a18/9/13/f54ec937/LUxriqnI5wYlRGOCocDf_h08W3qZuNf2","GPQ1/f02d2ca5dc4c8a18/10/13/404224e0/FTRTcpGwz-4NLEtqiajH5gwrSmmIp8bl","GPQ1/f02d2ca5dc4c8a18/11/13/d8d18a30/BCNCYYCfvt38GzpZeJe21fQTMlFwj67N","GPQ1/f02d2ca5dc4c8a18/12/13/0eec6de1/7AsqSWiHpsXkAyI"]},{"size":299,"chunkChars":33,"session":"f02d2ca5dc4c8a18","n":13,"framesSha256":"c6a33bd81bddc20713614ecb39276e58ac87f9ccc9308e7488e5c516df73bf43","maxFrameLen":70,"first":"GPQ1/f02d2ca5dc4c8a18/0/13/4dcc4149/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","last":"GPQ1/f02d2ca5dc4c8a18/12/13/fe3a8c5d/AyI"},{"size":299,"chunkChars":400,"session":"f02d2ca5dc4c8a18","n":1,"framesSha256":"dfcc0c481140c21ecd16267b798ecea14d5e37e36e555cf513361e929ec3e6d6","maxFrameLen":434,"first":"GPQ1/f02d2ca5dc4c8a18/0/1/d5d69bd8/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyI","last":"GPQ1/f02d2ca5dc4c8a18/0/1/d5d69bd8/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":299,"chunkChars":700,"session":"f02d2ca5dc4c8a18","n":1,"framesSha256":"dfcc0c481140c21ecd16267b798ecea14d5e37e36e555cf513361e929ec3e6d6","maxFrameLen":434,"first":"GPQ1/f02d2ca5dc4c8a18/0/1/d5d69bd8/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyI","last":"GPQ1/f02d2ca5dc4c8a18/0/1/d5d69bd8/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":300,"chunkChars":null,"session":"b55e803be391e1fb","n":1,"framesSha256":"23dd62e790be79e406bf816a6630380306e55a27c943c0c57bb98d2c49394806","maxFrameLen":435,"frames":["GPQ1/b55e803be391e1fb/0/1/3886ebdf/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB"]},{"size":300,"chunkChars":32,"session":"b55e803be391e1fb","n":13,"framesSha256":"aed2c84e29203fd90a2968418451f3d1010367f2a67da3c2adf43aeeb5449201","maxFrameLen":69,"frames":["GPQ1/b55e803be391e1fb/0/13/6543694b/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","GPQ1/b55e803be391e1fb/1/13/99177fe9/7QwrSmmIp8blBCNCYYCfvt38GzpZeJe2","GPQ1/b55e803be391e1fb/2/13/3c7efda6/1fQTMlFwj67N7AsqSWiHpsXkAyJBYH-e","GPQ1/b55e803be391e1fb/3/13/5a9ae5da/vdz7GjlYd5a11PMSMVBvjq3M6wopSGeG","GPQ1/b55e803be391e1fb/4/13/47c149b0/pcTjAiFAX36dvNv6GThXdpW00_IRME9u","GPQ1/b55e803be391e1fb/5/13/f3f3104c/jazL6gkoR2aFpMPiASA_Xn2cu9r5GDdW","GPQ1/b55e803be391e1fb/6/13/43d44387/dZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-","GPQ1/b55e803be391e1fb/7/13/0684a856/XXybutn4FzZVdJOy0fAPLk1si6rJ6Acm","GPQ1/b55e803be391e1fb/8/13/58ed5f12/RWSDosHg_x49XHuaudj3FjVUc5Kx0O8O","GPQ1/b55e803be391e1fb/9/13/e147c10d/LUxriqnI5wYlRGOCocDf_h08W3qZuNf2","GPQ1/b55e803be391e1fb/10/13/865af45a/FTRTcpGwz-4NLEtqiajH5gwrSmmIp8bl","GPQ1/b55e803be391e1fb/11/13/1ec95a8a/BCNCYYCfvt38GzpZeJe21fQTMlFwj67N","GPQ1/b55e803be391e1fb/12/13/6cb74be4/7AsqSWiHpsXkAyJB"]},{"size":300,"chunkChars":33,"session":"b55e803be391e1fb","n":13,"framesSha256":"c8be2ab7070098188c7876f3cea673e25c927961615e9d2b66753825ca1eca25","maxFrameLen":70,"first":"GPQ1/b55e803be391e1fb/0/13/8bd491f3/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","last":"GPQ1/b55e803be391e1fb/12/13/a693d2af/AyJB"},{"size":300,"chunkChars":400,"session":"b55e803be391e1fb","n":1,"framesSha256":"23dd62e790be79e406bf816a6630380306e55a27c943c0c57bb98d2c49394806","maxFrameLen":435,"first":"GPQ1/b55e803be391e1fb/0/1/3886ebdf/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/b55e803be391e1fb/0/1/3886ebdf/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":300,"chunkChars":700,"session":"b55e803be391e1fb","n":1,"framesSha256":"23dd62e790be79e406bf816a6630380306e55a27c943c0c57bb98d2c49394806","maxFrameLen":435,"first":"GPQ1/b55e803be391e1fb/0/1/3886ebdf/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/b55e803be391e1fb/0/1/3886ebdf/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":301,"chunkChars":null,"session":"912defeb180ddb88","n":2,"framesSha256":"0f30d24c422662523d79e953223702c019469c15d06b96b1ab6c849965fa264b","maxFrameLen":435,"frames":["GPQ1/912defeb180ddb88/0/2/fc637344/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","GPQ1/912defeb180ddb88/1/2/8154e44a/YA"]},{"size":301,"chunkChars":32,"session":"912defeb180ddb88","n":13,"framesSha256":"9152b854908e586853328acaefae289643051c712e81f80a2f0b18a60867b40b","maxFrameLen":69,"frames":["GPQ1/912defeb180ddb88/0/13/b0fda71c/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","GPQ1/912defeb180ddb88/1/13/4ca9b1be/7QwrSmmIp8blBCNCYYCfvt38GzpZeJe2","GPQ1/912defeb180ddb88/2/13/e9c033f1/1fQTMlFwj67N7AsqSWiHpsXkAyJBYH-e","GPQ1/912defeb180ddb88/3/13/8f242b8d/vdz7GjlYd5a11PMSMVBvjq3M6wopSGeG","GPQ1/912defeb180ddb88/4/13/927f87e7/pcTjAiFAX36dvNv6GThXdpW00_IRME9u","GPQ1/912defeb180ddb88/5/13/264dde1b/jazL6gkoR2aFpMPiASA_Xn2cu9r5GDdW","GPQ1/912defeb180ddb88/6/13/966a8dd0/dZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-","GPQ1/912defeb180ddb88/7/13/d33a6601/XXybutn4FzZVdJOy0fAPLk1si6rJ6Acm","GPQ1/912defeb180ddb88/8/13/8d539145/RWSDosHg_x49XHuaudj3FjVUc5Kx0O8O","GPQ1/912defeb180ddb88/9/13/34f90f5a/LUxriqnI5wYlRGOCocDf_h08W3qZuNf2","GPQ1/912defeb180ddb88/10/13/73808ec3/FTRTcpGwz-4NLEtqiajH5gwrSmmIp8bl","GPQ1/912defeb180ddb88/11/13/eb132013/BCNCYYCfvt38GzpZeJe21fQTMlFwj67N","GPQ1/912defeb180ddb88/12/13/5a732935/7AsqSWiHpsXkAyJBYA"]},{"size":301,"chunkChars":33,"session":"912defeb180ddb88","n":13,"framesSha256":"5ed5238c0da4ac693c62d69b52df608d1a7f67448b1c69c18609db3079d163ed","maxFrameLen":70,"first":"GPQ1/912defeb180ddb88/0/13/7e0eeb6a/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","last":"GPQ1/912defeb180ddb88/12/13/f28cbcd3/AyJBYA"},{"size":301,"chunkChars":400,"session":"912defeb180ddb88","n":2,"framesSha256":"0f30d24c422662523d79e953223702c019469c15d06b96b1ab6c849965fa264b","maxFrameLen":435,"first":"GPQ1/912defeb180ddb88/0/2/fc637344/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/912defeb180ddb88/1/2/8154e44a/YA"},{"size":301,"chunkChars":700,"session":"912defeb180ddb88","n":1,"framesSha256":"2f3599abebb3868aa5fd3548faeb53b21fffc2df78db0ded41e60101fa139ed4","maxFrameLen":437,"first":"GPQ1/912defeb180ddb88/0/1/6a4c41f4/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYA","last":"GPQ1/912defeb180ddb88/0/1/6a4c41f4/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":399,"chunkChars":null,"session":"92ee9bbeccf86bd7","n":2,"framesSha256":"13669c7609f221949007f09c53bb4644c19f1c408d7054226e396bc34685f567","maxFrameLen":435,"first":"GPQ1/92ee9bbeccf86bd7/0/2/ebcc6d62/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/92ee9bbeccf86bd7/1/2/e86abda4/YH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRM"},{"size":399,"chunkChars":32,"session":"92ee9bbeccf86bd7","n":17,"framesSha256":"59f01cd9f9f5f83112b305ed17a33653c17016260451c64f99948b3980259dce","maxFrameLen":69,"first":"GPQ1/92ee9bbeccf86bd7/0/17/334cfdf3/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","last":"GPQ1/92ee9bbeccf86bd7/16/17/a3bdb199/jKvK6QgnRmWEo8LhAB8-"},{"size":399,"chunkChars":33,"session":"92ee9bbeccf86bd7","n":17,"framesSha256":"8aa193fbe34638e97dafaf150f01d8b4cbdf684d77681147fa68c6fc49d7640e","maxFrameLen":70,"first":"GPQ1/92ee9bbeccf86bd7/0/17/4e38a5d9/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","last":"GPQ1/92ee9bbeccf86bd7/16/17/71fbbeb0/AB8-"},{"size":399,"chunkChars":400,"session":"92ee9bbeccf86bd7","n":2,"framesSha256":"13669c7609f221949007f09c53bb4644c19f1c408d7054226e396bc34685f567","maxFrameLen":435,"first":"GPQ1/92ee9bbeccf86bd7/0/2/ebcc6d62/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/92ee9bbeccf86bd7/1/2/e86abda4/YH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRM"},{"size":399,"chunkChars":700,"session":"92ee9bbeccf86bd7","n":1,"framesSha256":"43446da55d479069a890ff69c211cfce307ab93ee2f52f0c53305172745bf170","maxFrameLen":567,"first":"GPQ1/92ee9bbeccf86bd7/0/1/ec52211d/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-","last":"GPQ1/92ee9bbeccf86bd7/0/1/ec52211d/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":400,"chunkChars":null,"session":"d6a422e75eb8a0e5","n":2,"framesSha256":"459a0849d2c71640d789fd2ca2f5e12ea303dac23f2041b85824abc11ab23c2c","maxFrameLen":435,"first":"GPQ1/d6a422e75eb8a0e5/0/2/a3d60892/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/d6a422e75eb8a0e5/1/2/56356e96/YH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRM"},{"size":400,"chunkChars":32,"session":"d6a422e75eb8a0e5","n":17,"framesSha256":"636709e02c396ce59a791f01cc7f733ad9ae863fe049bc30ee45dbe7b477c472","maxFrameLen":69,"first":"GPQ1/d6a422e75eb8a0e5/0/17/8b850aaf/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","last":"GPQ1/d6a422e75eb8a0e5/16/17/e9f01cc3/jKvK6QgnRmWEo8LhAB8-XQ"},{"size":400,"chunkChars":33,"session":"d6a422e75eb8a0e5","n":17,"framesSha256":"29bfc00c9fc0d2451aa106756665f0e10b30d1b155039337b6ee420aaa6fc989","maxFrameLen":70,"first":"GPQ1/d6a422e75eb8a0e5/0/17/2c5d71f1/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","last":"GPQ1/d6a422e75eb8a0e5/16/17/419f0dd9/AB8-XQ"},{"size":400,"chunkChars":400,"session":"d6a422e75eb8a0e5","n":2,"framesSha256":"459a0849d2c71640d789fd2ca2f5e12ea303dac23f2041b85824abc11ab23c2c","maxFrameLen":435,"first":"GPQ1/d6a422e75eb8a0e5/0/2/a3d60892/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/d6a422e75eb8a0e5/1/2/56356e96/YH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRM"},{"size":400,"chunkChars":700,"session":"d6a422e75eb8a0e5","n":1,"framesSha256":"8327af35ade31140074c0282cb92248bcfb1f497daca6f843e0dd5d9b0e289ae","maxFrameLen":569,"first":"GPQ1/d6a422e75eb8a0e5/0/1/88d80d68/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XQ","last":"GPQ1/d6a422e75eb8a0e5/0/1/88d80d68/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":401,"chunkChars":null,"session":"a8d4540a0da8c4dc","n":2,"framesSha256":"3c78428d7157a53615b079f93d981e3f9e3f785fd1953b3a981225fad11213e6","maxFrameLen":435,"first":"GPQ1/a8d4540a0da8c4dc/0/2/9f7484c3/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/a8d4540a0da8c4dc/1/2/f17ec3c7/YH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRM"},{"size":401,"chunkChars":32,"session":"a8d4540a0da8c4dc","n":17,"framesSha256":"4e4a89323deb1c609d0d577cf891aae449abb619618b37082b3e221cb95218cf","maxFrameLen":69,"first":"GPQ1/a8d4540a0da8c4dc/0/17/5f8748e1/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","last":"GPQ1/a8d4540a0da8c4dc/16/17/40921c2a/jKvK6QgnRmWEo8LhAB8-XXw"},{"size":401,"chunkChars":33,"session":"a8d4540a0da8c4dc","n":17,"framesSha256":"9e60b604515c1889e41e99dbabe7dd2d2e042cd10054182ee9f8daf4314d9b57","maxFrameLen":70,"first":"GPQ1/a8d4540a0da8c4dc/0/17/bded1f24/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","last":"GPQ1/a8d4540a0da8c4dc/16/17/230066a3/AB8-XXw"},{"size":401,"chunkChars":400,"session":"a8d4540a0da8c4dc","n":2,"framesSha256":"3c78428d7157a53615b079f93d981e3f9e3f785fd1953b3a981225fad11213e6","maxFrameLen":435,"first":"GPQ1/a8d4540a0da8c4dc/0/2/9f7484c3/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/a8d4540a0da8c4dc/1/2/f17ec3c7/YH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRM"},{"size":401,"chunkChars":700,"session":"a8d4540a0da8c4dc","n":1,"framesSha256":"86180d13d13fd5488c439c568718ffec3d18a4115a87f3555220d3eda10fafc2","maxFrameLen":570,"first":"GPQ1/a8d4540a0da8c4dc/0/1/683c198f/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXw","last":"GPQ1/a8d4540a0da8c4dc/0/1/683c198f/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21"},{"size":1024,"chunkChars":null,"session":"de739f47a3402c40","n":4,"framesSha256":"fe8d13e61eb769dd4a2a4bf49a45a3a563ca0b785d9d535757fa8fb1fc4a4665","maxFrameLen":435,"first":"GPQ1/de739f47a3402c40/0/4/97bd0dc9/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/de739f47a3402c40/3/4/c4542a43/FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5"},{"size":1024,"chunkChars":32,"session":"de739f47a3402c40","n":43,"framesSha256":"929bec371d98530d7812b405ae7e2d5efc260fc13740845bde100a311fb4df97","maxFrameLen":69,"first":"GPQ1/de739f47a3402c40/0/43/7f109efe/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O","last":"GPQ1/de739f47a3402c40/42/43/8a3a1f00/Kkloh6bF5AMiQWB_nr3c-w"},{"size":1024,"chunkChars":33,"session":"de739f47a3402c40","n":42,"framesSha256":"ddd22030330d1d3c20947e71a522646ebb4d42ad92b5b0579267831a278b4bed","maxFrameLen":70,"first":"GPQ1/de739f47a3402c40/0/42/ff5b92cf/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7","last":"GPQ1/de739f47a3402c40/41/42/7a967014/AMiQWB_nr3c-w"},{"size":1024,"chunkChars":400,"session":"de739f47a3402c40","n":4,"framesSha256":"fe8d13e61eb769dd4a2a4bf49a45a3a563ca0b785d9d535757fa8fb1fc4a4665","maxFrameLen":435,"first":"GPQ1/de739f47a3402c40/0/4/97bd0dc9/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/de739f47a3402c40/3/4/c4542a43/FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5"},{"size":1024,"chunkChars":700,"session":"de739f47a3402c40","n":2,"framesSha256":"81bad3be6226ab17ccd3c12436cd6999a591f134075c1a03c24590e08ff2fb17","maxFrameLen":735,"first":"GPQ1/de739f47a3402c40/0/2/b4ba0337/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gUkQ2KBoL_e_Rw7WnmYt9b1FDNScZCvzu0TMlFwj67N7AsqSWiH","last":"GPQ1/de739f47a3402c40/1/2/c04b3971/psXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXd"},{"size":4800,"chunkChars":null,"session":"f5fc172a5936ee4b","n":16,"framesSha256":"fc5f6f4b9f174b81a2efaed78e534f68bb1de6d577c4f383e6fbee571e4bf2af","maxFrameLen":437,"first":"GPQ1/f5fc172a5936ee4b/0/16/5562ed95/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/f5fc172a5936ee4b/15/16/38e5bb63/aIemxeQDIkFgf5693PsaOVh3lrXU8xIxUG-OrczrCilIZ4alxOMCIUBffp282_o"},{"size":4800,"chunkChars":32,"tooManyChunks":true},{"size":4800,"chunkChars":33,"tooManyChunks":true},{"size":4800,"chunkChars":400,"session":"f5fc172a5936ee4b","n":16,"framesSha256":"fc5f6f4b9f174b81a2efaed78e534f68bb1de6d577c4f383e6fbee571e4bf2af","maxFrameLen":437,"first":"GPQ1/f5fc172a5936ee4b/0/16/5562ed95/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/f5fc172a5936ee4b/15/16/38e5bb63/aIemxeQDIkFgf5693PsaOVh3lrXU8xIxUG-OrczrCilIZ4alxOMCIUBffp282_o"},{"size":4800,"chunkChars":700,"session":"f5fc172a5936ee4b","n":10,"framesSha256":"f09369a0fec9018f3e3ac5511fb234eb997eff33113e5419cbea54b6b599e7e3","maxFrameLen":736,"first":"GPQ1/f5fc172a5936ee4b/0/10/e347b7b9/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gUkQ2KBoL_e_Rw7WnmYt9b1FDNScZCvzu0TMlFwj67N7AsqSWiH","last":"GPQ1/f5fc172a5936ee4b/9/10/9fccc62f/rs3sCypJaIemxeQDIkFgf5693PsaOVh3lrXU8xIxUG-OrczrCilIZ4alxOMCIUBf"},{"size":16384,"chunkChars":null,"session":"d30700e85930c667","n":55,"framesSha256":"54b6d26d125e80a3c4385b716804f714e13bf1bad7940a63afa2e1ee2427f8c7","maxFrameLen":437,"first":"GPQ1/d30700e85930c667/0/55/1d87053f/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/d30700e85930c667/54/55/2dc319e3/dpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6Qg"},{"size":16384,"chunkChars":32,"tooManyChunks":true},{"size":16384,"chunkChars":33,"tooManyChunks":true},{"size":16384,"chunkChars":400,"session":"d30700e85930c667","n":55,"framesSha256":"54b6d26d125e80a3c4385b716804f714e13bf1bad7940a63afa2e1ee2427f8c7","maxFrameLen":437,"first":"GPQ1/d30700e85930c667/0/55/1d87053f/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJB","last":"GPQ1/d30700e85930c667/54/55/2dc319e3/dpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6Qg"},{"size":16384,"chunkChars":700,"session":"d30700e85930c667","n":32,"framesSha256":"f418aa474d7ad7f0f4aedf7001d7bf8c865f5ff247165fb15429ee307fc45952","maxFrameLen":737,"first":"GPQ1/d30700e85930c667/0/32/5c6f9e1b/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gUkQ2KBoL_e_Rw7WnmYt9b1FDNScZCvzu0TMlFwj67N7AsqSWiH","last":"GPQ1/d30700e85930c667/31/32/504e6c80/i6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h0"},{"size":32767,"chunkChars":null,"session":"3cfff4d9a8470f29","n":64,"framesSha256":"47b9d416517e5447fe251078c26ccd29c7d76c03b5690984fc90ecb51cd42529","maxFrameLen":720,"first":"GPQ1/3cfff4d9a8470f29/0/64/768ab863/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gUkQ2KBoL_e_Rw7WnmYt9b1FDNScZCvzu0","last":"GPQ1/3cfff4d9a8470f29/63/64/f9768bff/GeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5"},{"size":32767,"chunkChars":32,"tooManyChunks":true},{"size":32767,"chunkChars":33,"tooManyChunks":true},{"size":32767,"chunkChars":400,"tooManyChunks":true},{"size":32767,"chunkChars":700,"session":"3cfff4d9a8470f29","n":63,"framesSha256":"ce3957bd5efe505cacdfc489844ffcb7bbe28015c24473121bcba8f06c81c1d1","maxFrameLen":737,"first":"GPQ1/3cfff4d9a8470f29/0/63/20a39433/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gUkQ2KBoL_e_Rw7WnmYt9b1FDNScZCvzu0TMlFwj67N7AsqSWiH","last":"GPQ1/3cfff4d9a8470f29/62/63/61b50c14/GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6r"},{"size":32768,"chunkChars":null,"session":"5cd698549825f4c0","n":64,"framesSha256":"c44aa3bbf70a2ce7b770b20628f2945023debb64448a7cc232b67a18d1bea6db","maxFrameLen":720,"first":"GPQ1/5cd698549825f4c0/0/64/e903107e/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gUkQ2KBoL_e_Rw7WnmYt9b1FDNScZCvzu0","last":"GPQ1/5cd698549825f4c0/63/64/3f75b954/GeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5"},{"size":32768,"chunkChars":32,"tooManyChunks":true},{"size":32768,"chunkChars":33,"tooManyChunks":true},{"size":32768,"chunkChars":400,"tooManyChunks":true},{"size":32768,"chunkChars":700,"session":"5cd698549825f4c0","n":63,"framesSha256":"02a6be15efdfcc2038e8cad5e5db1eac246bdc575f28fa84660ab07511795c1c","maxFrameLen":737,"first":"GPQ1/5cd698549825f4c0/0/63/963d2736/BSRDYoGgv979HDtaeZi31vUUM1JxkK_O7QwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gwrSmmIp8blBCNCYYCfvt38GzpZeJe21fQTMlFwj67N7AsqSWiHpsXkAyJBYH-evdz7GjlYd5a11PMSMVBvjq3M6wopSGeGpcTjAiFAX36dvNv6GThXdpW00_IRME9ujazL6gkoR2aFpMPiASA_Xn2cu9r5GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6rJ6AcmRWSDosHg_x49XHuaudj3FjVUc5Kx0O8OLUxriqnI5wYlRGOCocDf_h08W3qZuNf2FTRTcpGwz-4NLEtqiajH5gUkQ2KBoL_e_Rw7WnmYt9b1FDNScZCvzu0TMlFwj67N7AsqSWiH","last":"GPQ1/5cd698549825f4c0/62/63/09e7752a/GDdWdZSz0vEQL05tjKvK6QgnRmWEo8LhAB8-XXybutn4FzZVdJOy0fAPLk1si6r"}]};
