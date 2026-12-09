/**
 * GP-QR-OPTICAL-FINAL lane B: scripted scenarios of the GPQ1 multipart protocol, checked in lock-step against the
 * independent reference model (protocol-model.testutil.ts) AND against explicit expectations written by hand, so a
 * bug shared by model and implementation still has to survive the hand-written constant. Includes the external
 * (Python zlib/hashlib/base64) vectors. Invariants only: error CODES, never message strings.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { describe, expect, it } from 'vitest';
import { Assembler, DEFAULT_ASSEMBLY_MAX_AGE_MS } from './assembler.js';
import { QrExchangeError } from './errors.js';
import { crc32Ascii, encodeMultipart, sessionIdOf } from './multipart.js';
import {
  EXTERNAL_VECTORS,
  LockStep,
  MODEL,
  ModelAssembler,
  Rng,
  describeObserved,
  hex,
  modelB64Decode,
  modelB64Encode,
  modelCrc32,
  modelCrc32Msb,
  modelEncode,
  modelFrameText,
  modelParse,
  modelSessionId,
  observeAdd,
  patternBytes,
} from './protocol-model.testutil.js';
import type { ModelFrame, Observed } from './protocol-model.testutil.js';

const framesOf = (size: number, chunkChars?: number): string[] => {
  const e = modelEncode(patternBytes(size), chunkChars);
  if (!e.ok) throw new Error(`model encode failed: ${e.code}`);
  return e.frames;
};
const parsed = (frame: string | undefined): ModelFrame => {
  const p = modelParse(frame);
  if (p === null) throw new Error('fixture frame does not parse');
  return p;
};
const sha256Hex = (s: string): string => hex(sha256(new TextEncoder().encode(s)));

/** Add to the lock-step rig, fail with the first divergence between real and model, return the real outcome. */
function step(ls: LockStep, text: unknown): Observed {
  const r = ls.add(text);
  if (r.mismatch !== null) throw new Error(r.mismatch);
  return r.outcome;
}
function ok(ls: LockStep, text: unknown): Extract<Observed, { ok: true }> {
  const o = step(ls, text);
  if (!o.ok) throw new Error(`expected success, got ${describeObserved(o)}`);
  return o;
}
function rejects(ls: LockStep, text: unknown, code: string): void {
  const o = step(ls, text);
  expect(o.ok ? 'ok' : o.code).toBe(code);
}
function rawFrame(session: string, idx: string, tot: string, data: string): string {
  return `GPQ1/${session}/${idx}/${tot}/${modelCrc32(`${session}/${idx}/${tot}/${data}`).toString(16).padStart(8, '0')}/${data}`;
}
/** Non-canonical number text with the crc computed over the CANONICAL numbers: only the grammar can reject it. */
function numFrame(session: string, idxText: string, totText: string, idx: number, tot: number, data: string): string {
  return `GPQ1/${session}/${idxText}/${totText}/${modelCrc32(`${session}/${String(idx)}/${String(tot)}/${data}`).toString(16).padStart(8, '0')}/${data}`;
}
const alter = (data: string): string => `${data.startsWith('A') ? 'B' : 'A'}${data.slice(1)}`;
const range = (n: number): number[] => Array.from({ length: n }, (_v, i) => i);

describe('model primitives agree with external (Python) vectors', () => {
  it('CRC-32: both model forms and the implementation match zlib.crc32', () => {
    expect(EXTERNAL_VECTORS.crc32.length).toBeGreaterThanOrEqual(9);
    for (const v of EXTERNAL_VECTORS.crc32) {
      const fmt = (n: number): string => n.toString(16).padStart(8, '0');
      expect(fmt(modelCrc32(v.text)), `bitwise reflected, ${JSON.stringify(v.text.slice(0, 20))}`).toBe(v.crc32);
      expect(fmt(modelCrc32Msb(v.text)), `msb-first, ${JSON.stringify(v.text.slice(0, 20))}`).toBe(v.crc32);
      expect(fmt(crc32Ascii(v.text)), `implementation, ${JSON.stringify(v.text.slice(0, 20))}`).toBe(v.crc32);
    }
    expect(EXTERNAL_VECTORS.crc32.find((v) => v.text === '123456789')?.crc32).toBe('cbf43926');
  });

  it('session ids (SHA-256 prefix) match hashlib for the model and the implementation', () => {
    for (const v of EXTERNAL_VECTORS.sessions) {
      expect(modelSessionId(patternBytes(v.size))).toBe(v.session);
      expect(sessionIdOf(patternBytes(v.size))).toBe(v.session);
    }
  });

  it('model and implementation encoders reproduce every external frame list (hash, count, sizes, samples)', () => {
    let checked = 0;
    for (const v of EXTERNAL_VECTORS.cases) {
      const payload = patternBytes(v.size);
      const cc = v.chunkChars ?? undefined;
      const m = modelEncode(payload, cc);
      let realFrames: string[] | null = null;
      let realCode = 'NONE';
      try {
        realFrames = encodeMultipart(payload, cc === undefined ? {} : { chunkChars: cc });
      } catch (e) {
        realCode = e instanceof QrExchangeError ? e.code : 'OTHER';
      }
      if (v.tooManyChunks === true) {
        expect(m, `model ${String(v.size)}/${String(cc)}`).toEqual({ ok: false, code: 'TOO_MANY_CHUNKS' });
        expect(realCode, `real ${String(v.size)}/${String(cc)}`).toBe('TOO_MANY_CHUNKS');
        checked++;
        continue;
      }
      expect(m.ok).toBe(true);
      expect(realFrames, `real ${String(v.size)}/${String(cc)} ${realCode}`).not.toBeNull();
      for (const frames of [m.ok ? m.frames : [], realFrames ?? []]) {
        expect(frames.length).toBe(v.n);
        expect(sha256Hex(frames.join('\n'))).toBe(v.framesSha256);
        expect(Math.max(...frames.map((f) => f.length))).toBe(v.maxFrameLen);
        expect(parsed(frames[0]).session).toBe(v.session);
        if (v.frames !== undefined) expect(frames).toEqual(v.frames);
        if (v.first !== undefined) expect(frames[0]).toBe(v.first);
        if (v.last !== undefined) expect(frames[frames.length - 1]?.startsWith(v.last)).toBe(true);
      }
      checked++;
    }
    expect(checked).toBe(EXTERNAL_VECTORS.cases.length);
    expect(checked).toBeGreaterThanOrEqual(90);
  });

  it('model base64url equals Node base64url for 3000 random byte strings and rejects every non-canonical form', () => {
    const rng = new Rng(0xb64);
    for (let i = 0; i < 3000; i++) {
      const b = rng.bytes(rng.int(60));
      const enc = modelB64Encode(b);
      expect(enc).toBe(Buffer.from(b).toString('base64url'));
      expect(modelB64Decode(enc)).toEqual(b);
    }
    for (const bad of ['A', 'AAAAA', 'AB', 'AAB', 'QQ=', 'QQ==', 'Q Q', 'QQ\n', '+Q', 'Q/', 'é', 'AAA=', 'B']) {
      expect(modelB64Decode(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(modelB64Decode('QQ')).toEqual(Uint8Array.of(0x41));
    expect(modelB64Decode('')).toEqual(new Uint8Array(0));
  });
});

describe('encoder equals the model for the full size x chunkChars matrix', () => {
  const sizes = [1, 2, 3, 299, 300, 301, 399, 400, 401, 1024, 4096, 16384, 32767, 32768];
  const sizesChars: (number | undefined)[] = [undefined, 32, 33, 100, 400, 699, 700];
  it('byte-identical frames or identical error code; every frame <= 737 chars; n <= 64', () => {
    let cells = 0;
    for (const size of sizes) {
      for (const cc of sizesChars) {
        const payload = patternBytes(size);
        const m = modelEncode(payload, cc);
        let got: string[] | string;
        try {
          got = encodeMultipart(payload, cc === undefined ? {} : { chunkChars: cc });
        } catch (e) {
          got = e instanceof QrExchangeError ? e.code : 'OTHER';
        }
        if (m.ok) {
          expect(got, `${String(size)}/${String(cc)}`).toEqual(m.frames);
          expect(m.frames.length).toBeLessThanOrEqual(MODEL.maxChunks);
          for (const f of m.frames) expect(f.length).toBeLessThanOrEqual(MODEL.maxTextLen);
          const lens = m.frames.map((f) => (parsed(f).data).length);
          for (const l of lens.slice(0, -1)) expect(l).toBe(lens[0]);
          expect(lens[lens.length - 1]).toBeLessThanOrEqual(lens[0] ?? 0);
        } else {
          expect(got, `${String(size)}/${String(cc)}`).toBe(m.code);
        }
        cells++;
      }
    }
    expect(cells).toBe(sizes.length * sizesChars.length);
  });

  it('boundaries: 1 byte -> 1 chunk, 32768 bytes -> exactly 64 chunks of 683 chars, 32769 TOO_LARGE, empty BAD_INPUT', () => {
    expect(framesOf(1)).toHaveLength(1);
    const max = framesOf(32768);
    expect(max).toHaveLength(64);
    expect(parsed(max[0]).data).toHaveLength(683);
    expect(Math.max(...max.map((f) => f.length))).toBe(720); // README capacity table
    expect(() => encodeMultipart(new Uint8Array(32769))).toThrowError(expect.objectContaining({ code: 'TOO_LARGE' }));
    expect(modelEncode(new Uint8Array(32769))).toEqual({ ok: false, code: 'TOO_LARGE' });
    expect(() => encodeMultipart(new Uint8Array(0))).toThrowError(expect.objectContaining({ code: 'BAD_INPUT' }));
    expect(() => encodeMultipart(new Uint8Array(32768).fill(7))).not.toThrow();
  });

  it.each([31, 701, 32.5, Number.NaN, 0, -32, Number.POSITIVE_INFINITY])('rejects chunkChars %s as BAD_INPUT', (cc) => {
    expect(modelEncode(patternBytes(10), cc)).toEqual({ ok: false, code: 'BAD_INPUT' });
    expect(() => encodeMultipart(patternBytes(10), { chunkChars: cc })).toThrowError(expect.objectContaining({ code: 'BAD_INPUT' }));
  });

  it('non-Uint8Array payloads are BAD_INPUT', () => {
    for (const bad of [null, undefined, 'abc', [1, 2, 3], new ArrayBuffer(4), {}]) {
      expect(() => encodeMultipart(bad as Uint8Array)).toThrowError(expect.objectContaining({ code: 'BAD_INPUT' }));
    }
  });
});

describe('correct reconstruction (sizes x chunk sizes x orders)', () => {
  const sizes = [1, 2, 399, 400, 401, 1024, 16384, 32768];
  const chars: (number | undefined)[] = [32, 400, 700, undefined];
  const orders: [string, (n: number, rng: Rng) => number[]][] = [
    ['in order', (n) => range(n)],
    ['reversed (last chunk first)', (n) => range(n).reverse()],
    ['shuffled', (n, rng) => rng.shuffle(range(n))],
    ['every frame shown twice, shuffled', (n, rng) => rng.shuffle([...range(n), ...range(n)])],
  ];
  it('payload bytes, progress, received, total and exact missing() after every frame', () => {
    const rng = new Rng(0x5eed);
    let transfers = 0;
    let frameCount = 0;
    for (const size of sizes) {
      for (const cc of chars) {
        const m = modelEncode(patternBytes(size), cc);
        if (!m.ok) {
          expect(m.code).toBe('TOO_MANY_CHUNKS');
          continue;
        }
        const n = m.total;
        for (const [label, order] of orders) {
          const ls = new LockStep({ maxAgeMs: 60_000 });
          const held = new Set<number>();
          const seq = order(n, rng);
          for (let k = 0; k < seq.length; k++) {
            const i = seq[k] as number;
            const was = held.size;
            held.add(i);
            const o = ok(ls, m.frames[i]);
            frameCount++;
            expect(o.total, `${label} ${String(size)}/${String(cc)}`).toBe(n);
            expect(o.received).toBe(held.size);
            expect(o.progress).toBe(held.size / n);
            expect(o.received).toBeGreaterThanOrEqual(was);
            const expectedMissing = range(n).filter((x) => !held.has(x));
            expect([...ls.real.missing()]).toEqual(expectedMissing);
            expect(ls.real.session).toBe(m.session);
            if (held.size === n) {
              expect(o.complete).toBe(true);
              expect(o.payload).toEqual(patternBytes(size));
              expect(ls.real.missing()).toEqual([]);
            } else {
              expect(o.complete).toBe(false);
              expect(o.payload).toBeUndefined();
            }
          }
          transfers++;
        }
      }
    }
    expect(transfers).toBeGreaterThanOrEqual(100);
    expect(frameCount).toBeGreaterThan(1500);
  });

  it('n = 1 and n = 64 transfers complete on their last frame', () => {
    const one = framesOf(1);
    expect(one).toHaveLength(1);
    const a = new Assembler();
    expect(a.add(one[0] as string)).toMatchObject({ complete: true, received: 1, total: 1, progress: 1 });
    const sixtyFour = framesOf(32768);
    expect(sixtyFour).toHaveLength(64);
    const b = new Assembler();
    for (let i = 0; i < 63; i++) expect(b.add(sixtyFour[i] as string).complete).toBe(false);
    expect(b.missing()).toEqual([63]);
    const r = b.add(sixtyFour[63] as string);
    expect(r).toMatchObject({ complete: true, received: 64, total: 64, progress: 1 });
    expect(r.payload).toEqual(patternBytes(32768));
  });
});

describe('rejected input never changes state and never extends the idle deadline', () => {
  const MAX = 100;
  const T0 = 1_000;
  const payload = patternBytes(1100);
  const base = framesOf(1100, 400); // 4 frames of 400/400/400/267 chars
  const b0 = parsed(base[0]);
  const b2 = parsed(base[2]);
  const session = b0.session;
  const foreign = framesOf(1101, 400);
  const otherTotal = framesOf(1100, 200);
  const hugeData = 'A'.repeat(701);
  expect(base).toHaveLength(4);
  expect(otherTotal.length).not.toBe(4);

  const cases: [string, unknown, 'BAD_CHUNK' | 'SESSION_MISMATCH' | 'CHUNK_CONFLICT'][] = [
    ['null', null, 'BAD_CHUNK'],
    ['undefined', undefined, 'BAD_CHUNK'],
    ['number', 42, 'BAD_CHUNK'],
    ['object', { toString: () => base[1] }, 'BAD_CHUNK'],
    ['array holding a valid frame', [base[1]], 'BAD_CHUNK'],
    ['String object', Object(base[1]), 'BAD_CHUNK'],
    ['empty string', '', 'BAD_CHUNK'],
    ['plain text', 'hello world', 'BAD_CHUNK'],
    ['bare magic', 'GPQ1', 'BAD_CHUNK'],
    ['wrong magic GPQ2', (base[1] as string).replace('GPQ1', 'GPQ2'), 'BAD_CHUNK'],
    ['lowercase magic', (base[1] as string).replace('GPQ1', 'gpq1'), 'BAD_CHUNK'],
    ['leading space', ` ${base[1] as string}`, 'BAD_CHUNK'],
    ['trailing newline', `${base[1] as string}\n`, 'BAD_CHUNK'],
    ['trailing space', `${base[1] as string} `, 'BAD_CHUNK'],
    ['NUL byte', `${base[1] as string}\0`, 'BAD_CHUNK'],
    ['crc one digit wrong', (base[1] as string).replace(/\/([0-9a-f]{8})\//, (_m, c: string) => `/${c.startsWith('0') ? '1' : '0'}${c.slice(1)}/`), 'BAD_CHUNK'],
    ['body char changed without crc update', (base[1] as string).slice(0, -3) + 'AAA', 'BAD_CHUNK'],
    ['body truncated by one', (base[1] as string).slice(0, -1), 'BAD_CHUNK'],
    ['body extended by one', `${base[1] as string}A`, 'BAD_CHUNK'],
    ['uppercase crc hex (valid value)', (base[1] as string).replace(/\/([0-9a-f]{8})\//, (_m, c: string) => `/${c.toUpperCase().replace(/^(\d+)$/, '$1')}/`).replace(/\/(\d{8})\//, '/0000000A/'), 'BAD_CHUNK'],
    ['uppercase session with self-consistent crc', rawFrame(session.toUpperCase().replace(/[0-9]/g, 'A'), '1', '4', parsed(base[1]).data), 'BAD_CHUNK'],
    ['15-char session with self-consistent crc', rawFrame(session.slice(1), '1', '4', parsed(base[1]).data), 'BAD_CHUNK'],
    ['17-char session with self-consistent crc', rawFrame(`${session}a`, '1', '4', parsed(base[1]).data), 'BAD_CHUNK'],
    ['non-hex session with self-consistent crc', rawFrame(`g${session.slice(1)}`, '1', '4', parsed(base[1]).data), 'BAD_CHUNK'],
    ['index with leading zero (crc over canonical numbers)', numFrame(session, '01', '4', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index zero-padded twice (crc over canonical numbers)', numFrame(session, '001', '4', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index 00 for 0 (crc over canonical numbers)', numFrame(session, '00', '4', 0, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index plus sign', numFrame(session, '+1', '4', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index negative', rawFrame(session, '-1', '4', parsed(base[1]).data), 'BAD_CHUNK'],
    ['index decimal point', numFrame(session, '1.0', '4', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index exponent', numFrame(session, '1e0', '4', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index hex', numFrame(session, '0x1', '4', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index empty', rawFrame(session, '', '4', parsed(base[1]).data), 'BAD_CHUNK'],
    ['total with leading zero (crc over canonical numbers)', numFrame(session, '1', '04', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['total zero-padded twice (crc over canonical numbers)', numFrame(session, '1', '004', 1, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['total 0', modelFrameText(session, 0, 0, parsed(base[1]).data), 'BAD_CHUNK'],
    ['total 65', modelFrameText(session, 1, 65, parsed(base[1]).data), 'BAD_CHUNK'],
    ['total 100', modelFrameText(session, 1, 100, parsed(base[1]).data), 'BAD_CHUNK'],
    ['total huge digits', rawFrame(session, '1', '9'.repeat(30), parsed(base[1]).data), 'BAD_CHUNK'],
    ['index == total', modelFrameText(session, 4, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index > total', modelFrameText(session, 9, 4, parsed(base[1]).data), 'BAD_CHUNK'],
    ['index 64 of 64', modelFrameText(session, 64, 64, parsed(base[1]).data), 'BAD_CHUNK'],
    ['empty body (self-consistent crc)', rawFrame(session, '1', '4', ''), 'BAD_CHUNK'],
    ['padded body "="', rawFrame(session, '1', '4', `${parsed(base[1]).data.slice(0, 398)}=`), 'BAD_CHUNK'],
    ['body with "+"', rawFrame(session, '1', '4', `${parsed(base[1]).data.slice(0, 399)}+`), 'BAD_CHUNK'],
    ['body with "/" (7 fields)', rawFrame(session, '1', '4', `${parsed(base[1]).data.slice(0, 200)}/${parsed(base[1]).data.slice(201)}`), 'BAD_CHUNK'],
    ['body with space', rawFrame(session, '1', '4', ` ${parsed(base[1]).data.slice(1)}`), 'BAD_CHUNK'],
    ['body with non-ASCII', `GPQ1/${session}/1/4/00000000/${parsed(base[1]).data.slice(0, 399)}é`, 'BAD_CHUNK'],
    ['body 701 chars (valid crc)', rawFrame(session, '1', '4', hugeData), 'BAD_CHUNK'],
    ['4-field text only', `GPQ1/${session}/1/4`, 'BAD_CHUNK'],
    ['extra field', `${base[1] as string}/x`, 'BAD_CHUNK'],
    ['foreign session, same total', foreign[1], 'SESSION_MISMATCH'],
    ['foreign session, other total', framesOf(5000, 400)[0], 'SESSION_MISMATCH'],
    ['same session, other total (re-chunked)', otherTotal[0], 'SESSION_MISMATCH'],
    ['same session, forged total 5 (valid crc)', modelFrameText(session, 1, 5, parsed(base[1]).data), 'SESSION_MISMATCH'],
    ['same session, forged total 64 (valid crc)', modelFrameText(session, 1, 64, parsed(base[1]).data), 'SESSION_MISMATCH'],
    ['same session, forged total 1 (valid crc)', modelFrameText(session, 0, 1, parsed(base[1]).data), 'SESSION_MISMATCH'],
    ['valid frame of random other session', modelFrameText('0123456789abcdef', 1, 4, parsed(base[1]).data), 'SESSION_MISMATCH'],
    ['held index 0 with another body', modelFrameText(session, 0, 4, alter(b0.data)), 'CHUNK_CONFLICT'],
    ['held index 2 with another body', modelFrameText(session, 2, 4, alter(b2.data)), 'CHUNK_CONFLICT'],
    ['held index 0 with shorter body', modelFrameText(session, 0, 4, b0.data.slice(0, 399)), 'CHUNK_CONFLICT'],
    ['held index 2 with longer body', modelFrameText(session, 2, 4, `${b2.data}A`), 'CHUNK_CONFLICT'],
  ];

  /** t=1000 f0, t=1050 f2 (deadline 1150). Optionally apply the rejected input to ONE of two identical rigs. */
  const build = (): { a: LockStep; b: LockStep } => {
    const mk = (): LockStep => {
      const ls = new LockStep({ maxAgeMs: MAX, start: T0 });
      ok(ls, base[0]);
      ls.t = T0 + 50;
      ok(ls, base[2]);
      return ls;
    };
    return { a: mk(), b: mk() };
  };
  const sameObservable = (a: LockStep, b: LockStep): void => {
    expect(a.real.session).toBe(b.real.session);
    expect([...a.real.missing()]).toEqual([...b.real.missing()]);
    expect(a.model.snapshot()).toEqual(b.model.snapshot());
  };

  it('fixture sanity: the control rig holds frames 0 and 2 of a 4-frame transfer', () => {
    const { a } = build();
    expect(a.real.session).toBe(session);
    expect([...a.real.missing()]).toEqual([1, 3]);
    expect(payload).toHaveLength(1100);
  });

  it.each(cases)('%s', (_label, input, code) => {
    for (const rejectAt of [T0 + 51, T0 + 100, T0 + 150]) {
      // Branch 1: the rejected input arrives; deadline (last accepted 1050 + 100 = 1150) must be unchanged.
      const { a, b } = build();
      a.t = b.t = rejectAt;
      const rejected = step(a, input);
      expect(rejected.ok ? 'ok' : rejected.code, `reject at ${String(rejectAt)}`).toBe(code);
      sameObservable(a, b);

      // Branch 1a: first frame at the exact old deadline is still accepted by both and gives the same result.
      a.t = b.t = T0 + 150;
      const ra = ok(a, base[1]);
      const rb = ok(b, base[1]);
      expect({ ...ra, payload: undefined }).toEqual({ ...rb, payload: undefined });
      expect(ra.received).toBe(3);
      expect(ra.total).toBe(4);
      expect([...a.real.missing()]).toEqual([3]);
      sameObservable(a, b);
    }
    for (const rejectAt of [T0 + 51, T0 + 100, T0 + 150]) {
      // Branch 2: one tick past the old deadline both must expire (a rejected input must not have extended it).
      const { a, b } = build();
      a.t = b.t = rejectAt;
      const rejected = step(a, input);
      expect(rejected.ok ? 'ok' : rejected.code).toBe(code);
      a.t = b.t = T0 + 151;
      rejects(a, base[1], 'SESSION_EXPIRED');
      rejects(b, base[1], 'SESSION_EXPIRED');
      expect(a.real.session).toBeNull();
      expect([...a.real.missing()]).toEqual([]);
      sameObservable(a, b);
      // and a fresh transfer starts cleanly from the same frame
      expect(ok(a, base[1]).received).toBe(1);
    }
  });

  it('rejected input arriving AFTER the deadline does not discard lazily-held state and does not revive it', () => {
    const { a } = build();
    a.t = T0 + 151; // expired but nothing has noticed yet
    rejects(a, 'garbage', 'BAD_CHUNK');
    rejects(a, framesOf(50, 400)[0], 'SESSION_EXPIRED'); // a valid foreign frame observes the expiry first
    expect(a.real.session).toBeNull();
    const { a: c } = build();
    c.t = T0 + 151;
    rejects(c, 'garbage', 'BAD_CHUNK');
    rejects(c, base[1], 'SESSION_EXPIRED'); // garbage did not refresh the deadline
  });

  it('exhaustive: every single-bit flip, truncation, deletion and extension of a held and a missing frame is BAD_CHUNK', () => {
    const { a, b } = build();
    a.t = b.t = T0 + 90;
    let attempts = 0;
    for (const frame of [base[0] as string, base[1] as string, base[3] as string]) {
      const variants: string[] = [];
      for (let i = 0; i < frame.length; i++) {
        for (let bit = 0; bit < 8; bit++) variants.push(frame.slice(0, i) + String.fromCharCode(frame.charCodeAt(i) ^ (1 << bit)) + frame.slice(i + 1));
        variants.push(frame.slice(0, i)); // truncation
        variants.push(frame.slice(0, i) + frame.slice(i + 1)); // deletion
      }
      for (const ch of ['A', '=', '/', ' ', '\n', '0', 'é']) variants.push(frame + ch, ch + frame);
      for (const v of variants) {
        const o = observeAdd(a.real, v);
        const want = a.model.add(v);
        attempts++;
        expect(want.outcome).toEqual({ ok: false, code: 'BAD_CHUNK' });
        expect(o.ok ? 'ok' : o.code).toBe('BAD_CHUNK');
      }
    }
    expect(attempts).toBeGreaterThan(7000);
    sameObservable(a, b);
    a.t = b.t = T0 + 150;
    expect(ok(a, base[1]).received).toBe(3);
    expect(ok(b, base[1]).received).toBe(3);
    const c = build();
    c.a.t = c.b.t = T0 + 90;
    for (let i = 0; i < 300; i++) observeAdd(c.a.real, (base[1] as string).slice(0, i));
    c.a.t = c.b.t = T0 + 151;
    rejects(c.a, base[1], 'SESSION_EXPIRED');
    rejects(c.b, base[1], 'SESSION_EXPIRED');
  });

  it('error objects carry fixed messages and never the scanned text', () => {
    const secrets = [base[1] as string, session, b0.data.slice(0, 40), 'SECRET-PLAINTEXT-MARKER'];
    const ls = new LockStep({ maxAgeMs: MAX, start: T0 });
    ok(ls, base[0]);
    for (const input of [`${base[1] as string}A`, 'SECRET-PLAINTEXT-MARKER', foreign[1], modelFrameText(session, 0, 4, alter(b0.data)), modelFrameText(session, 1, 5, b0.data)]) {
      try {
        ls.real.add(input as string);
        throw new Error('expected a rejection');
      } catch (e) {
        expect(e).toBeInstanceOf(QrExchangeError);
        const msg = (e as Error).message;
        for (const s of secrets) expect(msg.includes(s)).toBe(false);
        expect(msg.length).toBeLessThan(100);
      }
    }
  });
});

describe('scenarios', () => {
  it('missing frames: missing() is exact at every point and shrinks only on new accepted frames', () => {
    const f = framesOf(2000, 200); // 2667 chars -> 14 frames
    const n = f.length;
    expect(n).toBe(14);
    const ls = new LockStep({ maxAgeMs: 10_000 });
    expect([...ls.real.missing()]).toEqual([]);
    const order = [13, 0, 7, 7, 3, 12, 1];
    const held = new Set<number>();
    for (const i of order) {
      ok(ls, f[i]);
      held.add(i);
      expect([...ls.real.missing()]).toEqual(range(n).filter((x) => !held.has(x)));
    }
    // returned array is a copy
    const m = ls.real.missing() as number[];
    m.push(99);
    m.length = 0;
    expect([...ls.real.missing()]).toEqual(range(n).filter((x) => !held.has(x)));
  });

  it('conflicting body for a held index: CHUNK_CONFLICT, state unchanged, the genuine frame still accepted', () => {
    const f = framesOf(900, 200);
    const ls = new LockStep({ maxAgeMs: 10_000 });
    ok(ls, f[1]);
    const p = parsed(f[1]);
    rejects(ls, modelFrameText(p.session, p.index, p.total, alter(p.data)), 'CHUNK_CONFLICT');
    expect(ok(ls, f[1]).received).toBe(1); // genuine duplicate still fine
    expect([...ls.real.missing()]).toEqual(range(f.length).filter((i) => i !== 1));
    for (const i of range(f.length)) ok(ls, f[i]);
    expect(ls.real.session).toBe(p.session);
  });

  it('conflicting frame for a NOT yet held index is accepted, then integrity fails at the end and everything is discarded', () => {
    const f = framesOf(900, 200);
    const ls = new LockStep({ maxAgeMs: 10_000 });
    const forged = f.map((frame, i) => (i === 2 ? modelFrameText(parsed(frame).session, 2, f.length, alter(parsed(frame).data)) : frame));
    for (const i of range(f.length - 1)) ok(ls, forged[i]);
    rejects(ls, forged[f.length - 1], 'INTEGRITY_FAILED');
    expect(ls.real.session).toBeNull();
    expect([...ls.real.missing()]).toEqual([]);
    // the genuine transfer works afterwards, from scratch
    for (const i of range(f.length)) ok(ls, f[i]);
    expect(ls.real.session).toBe(parsed(f[0]).session);
  });

  it('integrity failures with valid CRCs: wrong hash, spare bits, bad length shape; none ever completes with a payload', () => {
    const wrongHash = [modelFrameText('0123456789abcdef', 0, 2, 'A'.repeat(40)), modelFrameText('0123456789abcdef', 1, 2, 'A'.repeat(20))];
    const spare = ((): string[] => {
      // 'AB' decodes to byte 0 with spare bits 0001: non-canonical, even though session = hash of the decoded byte
      const s = modelSessionId(Uint8Array.of(0));
      return [modelFrameText(s, 0, 1, 'AB')];
    })();
    const oddLen = ((): string[] => [modelFrameText(modelSessionId(Uint8Array.of(0)), 0, 1, 'AAAAA')])();
    for (const [label, frames] of [['wrong hash', wrongHash], ['spare bits', spare], ['length%4==1', oddLen]] as const) {
      const ls = new LockStep({ maxAgeMs: 10_000 });
      for (const fr of frames.slice(0, -1)) ok(ls, fr);
      rejects(ls, frames[frames.length - 1], 'INTEGRITY_FAILED');
      expect(ls.real.session, label).toBeNull();
      expect([...ls.real.missing()]).toEqual([]);
    }
    // uneven non-last chunk lengths: either rejected eagerly (state unchanged) or INTEGRITY_FAILED at the end, never complete
    const payload = patternBytes(300);
    const body = modelB64Encode(payload);
    const session = modelSessionId(payload);
    const cuts = [[0, 100], [100, 250], [250, body.length]] as const; // 100, 150, 150 chars: uneven
    const uneven = cuts.map(([a, b], i) => modelFrameText(session, i, 3, body.slice(a, b)));
    const a = new Assembler();
    let completed = false;
    for (const fr of uneven) {
      try {
        completed = a.add(fr).complete || completed;
      } catch (e) {
        expect(['INTEGRITY_FAILED', 'BAD_CHUNK', 'CHUNK_CONFLICT']).toContain((e as QrExchangeError).code);
      }
    }
    expect(completed).toBe(false);
    expect(new ModelAssembler({ now: () => 0 }).add(uneven[0]).outcome.ok).toBe(true);
    // the model says INTEGRITY_FAILED on the third frame
    const m = new ModelAssembler({ now: () => 0 });
    m.add(uneven[0]);
    m.add(uneven[1]);
    expect(m.add(uneven[2]).outcome).toEqual({ ok: false, code: 'INTEGRITY_FAILED' });
    // a last chunk LONGER than the others is also invalid
    const longLast = [modelFrameText(session, 0, 2, body.slice(0, 100)), modelFrameText(session, 1, 2, body.slice(100))];
    const m2 = new ModelAssembler({ now: () => 0 });
    m2.add(longLast[0]);
    expect(m2.add(longLast[1]).outcome).toEqual({ ok: false, code: 'INTEGRITY_FAILED' });
    const a2 = new Assembler();
    a2.add(longLast[0] as string);
    expect(() => a2.add(longLast[1] as string)).toThrowError(expect.objectContaining({ code: 'INTEGRITY_FAILED' }));
  });

  it('payload larger than 32768 bytes cannot be assembled: INTEGRITY_FAILED after 64 x 700 chars', () => {
    const big = patternBytes(33600); // 44800 base64url chars = 64 chunks of 700
    const body = modelB64Encode(big);
    expect(body).toHaveLength(44800);
    const session = modelSessionId(big);
    const frames = range(64).map((i) => modelFrameText(session, i, 64, body.slice(i * 700, (i + 1) * 700)));
    const ls = new LockStep({ maxAgeMs: 10_000 });
    for (const i of range(63)) ok(ls, frames[i]);
    rejects(ls, frames[63], 'INTEGRITY_FAILED');
    expect(ls.real.session).toBeNull();
  });

  it('session mismatch: interleaved transfers A and B; first transfer wins, state intact, B works after reset', () => {
    const A = framesOf(1500, 300);
    const B = framesOf(1501, 300);
    expect(A.length).toBe(B.length);
    const ls = new LockStep({ maxAgeMs: 10_000 });
    const heldA = new Set<number>();
    for (const i of range(A.length)) {
      const o = ok(ls, A[i]);
      heldA.add(i);
      if (i < A.length - 1) {
        rejects(ls, B[i], 'SESSION_MISMATCH');
        rejects(ls, B[(i + 1) % B.length], 'SESSION_MISMATCH');
        expect(ls.real.session).toBe(parsed(A[0]).session);
        expect(o.received).toBe(heldA.size);
      }
    }
    // A complete; B frames still mismatch (completed transfer keeps its session) until reset
    for (const fr of B) rejects(ls, fr, 'SESSION_MISMATCH');
    expect(ls.reset()).toBeNull();
    for (const i of range(B.length)) {
      ok(ls, B[i]);
      if (i < B.length - 1) rejects(ls, A[i], 'SESSION_MISMATCH');
    }
    expect(ls.real.session).toBe(parsed(B[0]).session);
  });

  it('expiry boundary: exactly maxAgeMs idle is live, maxAgeMs + 1 expires; accepted frames (new or duplicate) refresh', () => {
    const f = framesOf(900, 200);
    for (const maxAge of [1, 2, 100, 600_000]) {
      const live = new LockStep({ maxAgeMs: maxAge, start: 5_000 });
      ok(live, f[0]);
      live.t += maxAge;
      expect(ok(live, f[1]).received).toBe(2);
      live.t += maxAge; // exactly maxAge since the last accepted frame
      expect(ok(live, f[1]).received).toBe(2); // duplicate refreshes
      live.t += maxAge;
      expect(ok(live, f[2]).received).toBe(3);
      live.t += maxAge + 1;
      rejects(live, f[3], 'SESSION_EXPIRED');
      expect(live.real.session).toBeNull();
      expect(ok(live, f[3]).received).toBe(1);

      const dead = new LockStep({ maxAgeMs: maxAge, start: 5_000 });
      ok(dead, f[0]);
      dead.t += maxAge + 1;
      rejects(dead, f[0], 'SESSION_EXPIRED'); // even the very same frame
      expect(ok(dead, f[0]).received).toBe(1);
    }
  });

  it('default expiry is 10 minutes, boundary exact; completed transfers never expire', () => {
    expect(DEFAULT_ASSEMBLY_MAX_AGE_MS).toBe(MODEL.defaultMaxAgeMs);
    const f = framesOf(900, 200);
    const ls = new LockStep({ start: 0 }); // no maxAgeMs -> default
    ok(ls, f[0]);
    ls.t = 600_000;
    ok(ls, f[1]);
    ls.t = 1_200_000;
    ok(ls, f[2]); // 600000 after the previous accepted frame: live
    ls.t = 1_800_001;
    rejects(ls, f[3], 'SESSION_EXPIRED');
    for (const i of range(f.length)) ok(ls, f[i]);
    ls.t += 10 ** 12;
    expect(ok(ls, f[0]).complete).toBe(true);
    expect(ls.real.session).toBe(parsed(f[0]).session);
    expect([...ls.real.missing()]).toEqual([]);
  });

  it('rejects invalid maxAgeMs; forward expiry is exact', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 2 ** 53, Number.MAX_VALUE]) {
      expect(() => new Assembler({ maxAgeMs: bad })).toThrowError(expect.objectContaining({ code: 'BAD_INPUT' }));
    }
    const f = framesOf(900, 200);
    const ls = new LockStep({ maxAgeMs: 100, start: 10_000 });
    ok(ls, f[0]);
    ls.t = 10_100;
    expect(ok(ls, f[1]).received).toBe(2);
    ls.t = 10_200;
    expect(ok(ls, f[2]).received).toBe(3);
    ls.t = 10_301;
    rejects(ls, f[3], 'SESSION_EXPIRED');
  });

  it('a clock that goes backwards ends in one of two documented outcomes, never a wrong state', () => {
    // main keeps the transfer (negative elapsed is not expired); PR #890 fails closed with SESSION_EXPIRED (F-D-01).
    const f = framesOf(900, 200);
    let t = 10_000;
    const a = new Assembler({ maxAgeMs: 100, now: () => t });
    a.add(f[0] as string);
    t = 5_000;
    let received: number | null = null;
    try {
      received = a.add(f[1] as string).received;
    } catch (e) {
      expect(e).toMatchObject({ code: 'SESSION_EXPIRED' });
    }
    if (received === null) {
      expect(a.session).toBeNull();
      expect([...a.missing()]).toEqual([]);
    } else {
      expect(received).toBe(2);
      expect(a.session).toBe(parsed(f[0]).session);
    }
  });

  it('interrupted scanning: long pause, restart from the same frames, both orders of recovery', () => {
    const f = framesOf(1200, 300);
    const ls = new LockStep({ maxAgeMs: 30_000, start: 0 });
    ok(ls, f[0]);
    ok(ls, f[2]);
    ls.t = 29_999;
    ok(ls, f[1]); // user resumes just in time
    ls.t += 30_001; // phone put down
    rejects(ls, f[3], 'SESSION_EXPIRED'); // the next frame reports the stale transfer
    expect(ls.real.session).toBeNull();
    for (const i of [3, 1, 0, 2, 5, 4]) ok(ls, f[i]); // rescan everything, any order
    expect(ls.real.session).toBe(parsed(f[0]).session);
    expect([...ls.real.missing()]).toEqual([]);
  });

  it('unexpected ordering: last chunk first reveals the total; reverse order completes', () => {
    const f = framesOf(2500, 250);
    const ls = new LockStep({ maxAgeMs: 10_000 });
    const first = ok(ls, f[f.length - 1]);
    expect(first.total).toBe(f.length);
    expect(first.received).toBe(1);
    expect([...ls.real.missing()]).toEqual(range(f.length - 1));
    for (let i = f.length - 2; i >= 0; i--) ok(ls, f[i]);
    expect(ls.real.session).toBe(parsed(f[0]).session);
    expect([...ls.real.missing()]).toEqual([]);
  });

  it('repeated resets: reset is idempotent, clears partial and completed transfers, and the assembler stays usable', () => {
    const A = framesOf(900, 200);
    const B = framesOf(901, 200);
    const ls = new LockStep({ maxAgeMs: 100, start: 0 });
    expect(ls.reset()).toBeNull(); // reset when empty
    expect(ls.reset()).toBeNull();
    for (let cycle = 0; cycle < 300; cycle++) {
      const src = cycle % 2 === 0 ? A : B;
      const cut = cycle % src.length;
      for (const i of range(cut)) ok(ls, src[i]);
      ls.t += cycle % 7 === 0 ? 101 : 3; // sometimes the half-transfer is already expired when we reset
      expect(ls.reset()).toBeNull();
      expect(ls.real.session).toBeNull();
      expect([...ls.real.missing()]).toEqual([]);
      if (cycle % 5 === 0) for (const i of range(src.length)) ok(ls, src[i]);
      if (cycle % 5 === 0) expect(ls.reset()).toBeNull();
    }
    // after all that the first accepted frame has no memory of earlier transfers
    expect(ok(ls, A[0]).received).toBe(1);
  });

  it('completed state: repeated frames return the completed result (fresh payload copy), foreign frames mismatch, never expires', () => {
    const f = framesOf(900, 200);
    const original = patternBytes(900);
    const ls = new LockStep({ maxAgeMs: 100, start: 0 });
    let last: Extract<Observed, { ok: true }> | undefined;
    for (const i of range(f.length)) last = ok(ls, f[i]);
    expect(last?.complete).toBe(true);
    const other = framesOf(901, 200);
    for (let round = 0; round < 3; round++) {
      ls.t += 1_000;
      for (const i of [f.length - 1, 0, 2, 0]) {
        const o = ok(ls, f[i]);
        expect(o).toMatchObject({ complete: true, received: f.length, total: f.length, progress: 1 });
        expect(o.payload).toEqual(original);
        (o.payload as Uint8Array).fill(0xee); // tampering with a returned copy must not leak into state
      }
      rejects(ls, other[0], 'SESSION_MISMATCH');
      rejects(ls, framesOf(900, 100)[0], 'SESSION_MISMATCH'); // same payload, other chunking -> other total
      rejects(ls, 'garbage', 'BAD_CHUNK');
      expect([...ls.real.missing()]).toEqual([]);
    }
    // conflicting body after completion: README says CHUNK_CONFLICT; main returns the completed result. Both accepted,
    // state must be unchanged either way and the model records which one was observed.
    const p = parsed(f[1]);
    const conflict = modelFrameText(p.session, p.index, p.total, alter(p.data));
    const before = ls.altHits;
    const o = step(ls, conflict);
    expect(o.ok ? o.complete : o.code).toBe(o.ok ? true : 'CHUNK_CONFLICT');
    expect(ls.altHits - before).toBe(o.ok ? 1 : 0);
    expect(ok(ls, f[1]).payload).toEqual(original);
    // reset then the same transfer restarts from scratch
    expect(ls.reset()).toBeNull();
    expect(ok(ls, f[0])).toMatchObject({ complete: false, received: 1 });
  });

  it('two independent assemblers do not share state', () => {
    const A = framesOf(900, 200);
    const B = framesOf(901, 200);
    const a = new Assembler();
    const b = new Assembler();
    for (let i = 0; i < A.length; i++) a.add(A[i] as string);
    for (let i = B.length - 1; i >= 0; i--) b.add(B[i] as string);
    expect(a.session).toBe(parsed(A[0]).session);
    expect(b.session).toBe(parsed(B[0]).session);
    expect(a.add(A[0] as string).payload).toEqual(patternBytes(900));
    expect(b.add(B[0] as string).payload).toEqual(patternBytes(901));
  });
});

describe('resource exhaustion and hostile strings', () => {
  const f = framesOf(900, 200);
  const timed = (fn: () => void): number => {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };

  it('oversized and adversarial strings are rejected quickly, with state untouched', () => {
    const ls = new LockStep({ maxAgeMs: 100, start: 0 });
    ok(ls, f[0]);
    const session = parsed(f[0]).session;
    const hostile: [string, string][] = [
      ['1 MiB of A', 'A'.repeat(1 << 20)],
      ['10 MiB of A', 'A'.repeat(10 << 20)],
      ['valid prefix + 5 MiB body', `GPQ1/${session}/1/5/00000000/${'A'.repeat(5 << 20)}`],
      ['10^6 slashes', '/'.repeat(1_000_000)],
      ['200k repeats of the magic', 'GPQ1/'.repeat(200_000)],
      ['100k-digit index', `GPQ1/${session}/${'9'.repeat(100_000)}/5/00000000/QQ`],
      ['100k-digit total', `GPQ1/${session}/1/${'9'.repeat(100_000)}/00000000/QQ`],
      ['738-char text (700 body + longest header)', `GPQ1/${session}/63/64/00000000/${'A'.repeat(701)}`],
      ['astral characters', '\u{1F600}'.repeat(100_000)],
      ['lone surrogates', '\ud800'.repeat(100_000)],
    ];
    for (const [label, text] of hostile) {
      let o: Observed | undefined;
      const ms = timed(() => {
        o = observeAdd(ls.real, text);
      });
      expect(o?.ok === false ? o.code : 'ok', label).toBe('BAD_CHUNK');
      expect(ls.model.add(text).outcome, label).toEqual({ ok: false, code: 'BAD_CHUNK' });
      expect(ms, `${label} took ${ms.toFixed(1)} ms`).toBeLessThan(2_000);
      expect(ls.compareState()).toBeNull();
    }
    ls.t = 101;
    rejects(ls, f[1], 'SESSION_EXPIRED');
  });

  it('64-chunk limit: 64 accepted, 65 rejected even with a valid crc; the 700-char body limit holds', () => {
    const big = framesOf(32768);
    const a = new Assembler();
    for (const fr of big) a.add(fr);
    const p = parsed(big[0]);
    expect(modelParse(modelFrameText(p.session, 0, 65, p.data))).toBeNull();
    expect(() => new Assembler().add(modelFrameText(p.session, 0, 65, p.data))).toThrowError(expect.objectContaining({ code: 'BAD_CHUNK' }));
    expect(() => new Assembler().add(modelFrameText(p.session, 0, 64, 'A'.repeat(701)))).toThrowError(expect.objectContaining({ code: 'BAD_CHUNK' }));
    expect(() => new Assembler().add(modelFrameText(p.session, 0, 64, 'A'.repeat(700)))).not.toThrow();
  });

  it('a transfer of 64 x 700 chars held in memory is bounded: partial state never exceeds one transfer', () => {
    // 63 of 64 forged frames: still just one transfer's worth of parts; the 64th frame tips integrity
    const session = '0123456789abcdef';
    const ls = new LockStep({ maxAgeMs: 100_000 });
    for (const i of range(63)) ok(ls, modelFrameText(session, i, 64, 'A'.repeat(700)));
    // a second 64-frame attempt from another session must not be buffered: mismatch for every frame
    for (const i of range(64)) rejects(ls, modelFrameText('fedcba9876543210', i, 64, 'A'.repeat(700)), 'SESSION_MISMATCH');
    expect(ls.real.session).toBe(session);
    expect([...ls.real.missing()]).toEqual([63]);
  });
});
