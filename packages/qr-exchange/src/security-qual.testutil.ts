/**
 * Lane D security qualification helpers (test-only). Everything here is an INDEPENDENT reference: the CRC, the
 * session hash (node:crypto) and the chunk grammar are re-implemented without the package's regex, CRC table or
 * noble hash, so a regression in the production code cannot also change the oracle.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { QrExchangeError } from './index.js';
import type { Assembler, QrExchangeErrorCode } from './index.js';

/** QR_SEC_FULL=1 runs the full tiers (100,000 malformed frames, 10,000 isolation cases). */
export const FULL = process.env['QR_SEC_FULL'] === '1';
/** QR_SEC_EVIDENCE=1 writes result JSON under docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/. */
export const WRITE_EVIDENCE = process.env['QR_SEC_EVIDENCE'] === '1';

export function writeEvidence(name: string, value: unknown): void {
  if (!WRITE_EVIDENCE) return;
  const dir = fileURLToPath(new URL('../../../docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/', import.meta.url));
  mkdirSync(dir, { recursive: true });
  writeFileSync(dir + name, JSON.stringify(value, null, 2) + '\n');
}

/** Deterministic PRNG (mulberry32). Math.random is lint-banned and would not be reproducible. */
export class Prng {
  #s: number;
  constructor(seed: number) {
    this.#s = seed >>> 0;
  }
  next(): number {
    this.#s = (this.#s + 0x6d2b79f5) >>> 0;
    let t = this.#s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }
  bytes(n: number): Uint8Array {
    return Uint8Array.from({ length: n }, () => this.int(256));
  }
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      [items[i], items[j]] = [items[j]!, items[i]!];
    }
    return items;
  }
}

/** Bitwise CRC-32/IEEE (no table) over UTF-16 code units' low byte; the oracle only uses it on ASCII text. */
export function refCrc32(s: string): number {
  let c = 0xffffffff;
  for (let i = 0; i < s.length; i++) {
    c ^= s.charCodeAt(i) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function refCrcHex(session: string, index: string, total: string, data: string): string {
  return refCrc32(`${session}/${index}/${total}/${data}`).toString(16).padStart(8, '0');
}

/** First 8 bytes of SHA-256 via node:crypto (independent of @noble/hashes). */
export function refSessionId(payload: Uint8Array): string {
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/** Build a frame text with a CRC computed over the given raw field strings. */
export function frame(session: string, index: string, total: string, data: string, crc?: string): string {
  return `GPQ1/${session}/${index}/${total}/${crc ?? refCrcHex(session, index, total, data)}/${data}`;
}

export interface RefChunk {
  readonly session: string;
  readonly index: number;
  readonly total: number;
  readonly data: string;
}

const HEX = '0123456789abcdef';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const DIGITS = '0123456789';
const every = (s: string, alphabet: string): boolean => {
  for (const ch of s) if (!alphabet.includes(ch)) return false;
  return true;
};
/** Canonical decimal: ASCII digits only, no sign, no leading zero (except "0"), at most 2 digits. */
const canonicalDecimal = (s: string): boolean => s.length >= 1 && s.length <= 2 && every(s, DIGITS) && (s === '0' || s[0] !== '0');

/** Independent grammar oracle for one chunk text (no regular expressions). */
export function refParse(text: unknown): RefChunk | null {
  if (typeof text !== 'string' || text.length > 737) return null;
  const f = text.split('/');
  if (f.length !== 6 || f[0] !== 'GPQ1') return null;
  const [, session, idx, tot, crc, data] = f as [string, string, string, string, string, string];
  if (session.length !== 16 || !every(session, HEX)) return null;
  if (!canonicalDecimal(idx) || !canonicalDecimal(tot) || tot === '0') return null;
  if (crc.length !== 8 || !every(crc, HEX)) return null;
  if (data.length === 0 || data.length > 700 || !every(data, B64URL)) return null;
  const index = Number(idx);
  const total = Number(tot);
  if (total > 64 || index >= total) return null;
  if (refCrcHex(session, idx, tot, data) !== crc) return null;
  return { session, index, total, data };
}

/** Canonical re-serialization of parsed fields. */
export function serialize(c: RefChunk): string {
  return frame(c.session, String(c.index), String(c.total), c.data);
}

/** Error-shape invariant: only QrExchangeError with an allowed code and its fixed, content-free message. */
export function checkError(e: unknown, allowed: readonly QrExchangeErrorCode[], input: unknown): QrExchangeErrorCode {
  if (!(e instanceof QrExchangeError)) throw new Error(`non-QrExchangeError thrown: ${Object.prototype.toString.call(e)}`);
  if (!allowed.includes(e.code)) throw new Error(`unexpected code ${e.code}`);
  if (e.message !== new QrExchangeError(e.code).message) throw new Error(`message for ${e.code} is not the fixed message`);
  if (typeof input === 'string' && input.length >= 8 && e.message.includes(input)) throw new Error('error message contains input');
  return e.code;
}

export interface Snap {
  readonly session: string | null;
  readonly missing: readonly number[];
}
export function snap(a: Assembler): Snap {
  return { session: a.session, missing: [...a.missing()] };
}
export function expectSameSnap(a: Assembler, before: Snap): void {
  expect(snap(a)).toEqual(before);
}

/** Independent model of the documented Assembler semantics (single transfer, no clock). */
export type Outcome =
  | { readonly kind: 'error'; readonly codes: readonly QrExchangeErrorCode[]; readonly stateful: boolean }
  | { readonly kind: 'progress'; readonly received: number; readonly total: number }
  | { readonly kind: 'complete'; readonly payload: Uint8Array };

export class RefAssembler {
  session: string | null = null;
  total = 0;
  parts = new Map<number, string>();
  done: Uint8Array | null = null;

  /** Predict and apply the result of adding one already-parsed chunk. */
  apply(c: RefChunk): Outcome {
    if (this.session === null) {
      this.session = c.session;
      this.total = c.total;
    } else if (c.session !== this.session || c.total !== this.total) {
      return { kind: 'error', codes: ['SESSION_MISMATCH'], stateful: false };
    }
    if (this.done !== null) {
      // main returns the cached result; PR #890 throws CHUNK_CONFLICT for a different body. Both keep the payload.
      return this.parts.get(c.index) === c.data
        ? { kind: 'complete', payload: this.done }
        : { kind: 'error', codes: ['CHUNK_CONFLICT'], stateful: false };
    }
    const held = this.parts.get(c.index);
    if (held !== undefined && held !== c.data) return { kind: 'error', codes: ['CHUNK_CONFLICT'], stateful: false };
    if (held === undefined) this.parts.set(c.index, c.data);
    if (this.parts.size < this.total) return { kind: 'progress', received: this.parts.size, total: this.total };
    const ordered = Array.from({ length: this.total }, (_, i) => this.parts.get(i)!);
    const size = ordered[0]!.length;
    const lengthsOk = ordered.every((p, i) => (i === ordered.length - 1 ? p.length <= size : p.length === size));
    const body = ordered.join('');
    const bytes = lengthsOk && body.length % 4 !== 1 ? Uint8Array.from(Buffer.from(body, 'base64url')) : null;
    if (
      bytes === null ||
      bytes.length === 0 ||
      bytes.length > 32 * 1024 ||
      Buffer.from(bytes).toString('base64url') !== body ||
      refSessionId(bytes) !== this.session
    ) {
      this.reset();
      return { kind: 'error', codes: ['INTEGRITY_FAILED'], stateful: true };
    }
    this.done = bytes;
    return { kind: 'complete', payload: bytes };
  }

  missing(): number[] {
    if (this.session === null || this.done !== null) return [];
    return Array.from({ length: this.total }, (_, i) => i).filter((i) => !this.parts.has(i));
  }

  reset(): void {
    this.session = null;
    this.total = 0;
    this.parts = new Map();
    this.done = null;
  }
}

/** Split base64url text into a chosen chunk size and build valid frames with a chosen (possibly forged) session. */
export function framesFor(payload: Uint8Array, chunkChars: number, session = refSessionId(payload)): string[] {
  const body = Buffer.from(payload).toString('base64url');
  const total = Math.ceil(body.length / chunkChars);
  return Array.from({ length: total }, (_, i) =>
    frame(session, String(i), String(total), body.slice(i * chunkChars, (i + 1) * chunkChars)),
  );
}

/** Greedy delta-minimisation: shortest prefix-preserving deletion that still fails. */
export function minimize(input: string, fails: (s: string) => boolean): string {
  let cur = input;
  let progress = true;
  while (progress && cur.length > 0) {
    progress = false;
    for (let step = Math.max(1, cur.length >> 1); step >= 1 && !progress; step >>= 1) {
      for (let i = 0; i + step <= cur.length; i += step) {
        const cand = cur.slice(0, i) + cur.slice(i + step);
        if (fails(cand)) {
          cur = cand;
          progress = true;
          break;
        }
      }
    }
  }
  return cur;
}
