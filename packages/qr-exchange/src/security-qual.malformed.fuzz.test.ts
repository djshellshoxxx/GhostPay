/**
 * Lane D: deterministic malformed-frame fuzz of parseChunk and Assembler.add through the public API.
 * Fast tier: 3,000 cases. QR_SEC_FULL=1: 100,000 cases. QR_SEC_EVIDENCE=1 writes malformed-fuzz-results.json.
 * Oracle: an independent grammar parser (security-qual.testutil.ts, no regex, table-free CRC, node:crypto SHA-256).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Assembler,
  QrExchangeError,
  decodeQrImage,
  encodeMultipart,
  loadJsQrDecoder,
  parseChunk,
  parsePublicMetaQr,
  parseSettingsExchange,
  qrMatrix,
  qrSvgPath,
} from './index.js';
import type { AddResult, Frame, QrMatrix } from './index.js';
import {
  FULL,
  Prng,
  RefAssembler,
  checkError,
  frame,
  minimize,
  refCrcHex,
  refParse,
  serialize,
  snap,
  writeEvidence,
} from './security-qual.testutil.js';
import type { RefChunk } from './security-qual.testutil.js';

const SEED = 0x5ec0d1;
const CASES = FULL ? 100_000 : 3_000;
const MAX_CASE_MS = 250;

const SPECIAL = [
  '\n', '\r', '\r\n', '\0', ' ', '\t', '\v', '\f', ' ', '​', '‌', '‍', '⁠', '﻿', ' ', ' ',
  '٣', '०', '１', '０', '／', '∕', '⁄', 'А', 'а', 'е', 'ѕ', 'Α',
  '\ud800', '\udfff', '\u{1d7d8}', '/', '//', '=', '==', '+', '.', '%2F', ':', 'G', 'g', 'F', 'f', 'A', '-', '_', '0', '9', 'z',
];
const BOUNDARY_NUMS = [
  '-1', '0', '1', '2', '63', '64', '65', '99', '100', '01', '00', '1e1', '0x10', ' 1', '1 ', '+1', '１', '١', '1.0',
  '', '000', 'NaN', 'Infinity', '0.5', '1_0', '​1', '1\n', '6‍4', '0b1', '1n',
];

interface Case {
  readonly cat: string;
  readonly input: unknown;
  readonly coerce?: () => number;
}

function asciiChar(p: Prng): string {
  return String.fromCharCode(p.int(128));
}

function mutateOnce(p: Prng, s: string): string {
  const pos = s.length === 0 ? 0 : p.int(s.length);
  switch (p.int(8)) {
    case 0:
      return s.slice(0, pos) + (p.int(2) === 0 ? p.pick(SPECIAL) : asciiChar(p)) + s.slice(pos + 1);
    case 1:
      return s.slice(0, pos) + String.fromCharCode((s.charCodeAt(pos) || 0) ^ (1 << p.int(7))) + s.slice(pos + 1);
    case 2:
      return s.slice(0, p.int(s.length + 1));
    case 3:
      return s + Array.from({ length: 1 + p.int(10) }, () => (p.int(3) === 0 ? p.pick(SPECIAL) : asciiChar(p))).join('');
    case 4:
      return s.slice(0, pos) + '/' + s.slice(pos);
    case 5: {
      const slashes = [...s].flatMap((c, i) => (c === '/' ? [i] : []));
      if (slashes.length === 0) return s + '/';
      const at = p.pick(slashes);
      return s.slice(0, at) + '//' + s.slice(at + 1);
    }
    case 6:
      return p.pick(SPECIAL) + s;
    default:
      return s + p.pick(SPECIAL);
  }
}

function fieldsOf(s: string): string[] {
  return s.split('/');
}

/** Replace one field with a boundary value; CRC is recomputed over the raw fields (so only the grammar can reject). */
function boundaryField(p: Prng, valid: string): string {
  const [, session = '', idx = '', tot = '', crc = '', data = ''] = fieldsOf(valid);
  const f = { session, idx, tot, data };
  const which = p.int(6);
  if (which === 0) f.idx = p.pick(BOUNDARY_NUMS);
  else if (which === 1) f.tot = p.pick(BOUNDARY_NUMS);
  else if (which === 2) {
    f.idx = p.pick(BOUNDARY_NUMS);
    f.tot = p.pick(BOUNDARY_NUMS);
  } else if (which === 3) {
    f.session = p.pick([session.toUpperCase(), session.slice(1), session + '0', session.slice(0, 15) + 'g', session.slice(0, 15) + '０', ' ' + session.slice(1)]);
  } else if (which === 4) {
    f.data = p.pick([data + '=', data + '==', data.replace(/^./, '+'), data + '.', data + ' ', data + '\n', '', 'A'.repeat(701), 'A'.repeat(700), data + 'а']);
  } else {
    const ok = refCrcHex(f.session, f.idx, f.tot, f.data);
    return frame(f.session, f.idx, f.tot, f.data, p.pick([ok.toUpperCase(), ok.slice(1), ok + '0', '0x' + ok.slice(2), crc, ' ' + ok.slice(1), ok.replace(/^./, '０')]));
  }
  const crcMode = p.int(3);
  const crcText = crcMode === 0 ? crc : crcMode === 1 ? refCrcHex(f.session, f.idx, f.tot, f.data) : refCrcHex(f.session, String(Number(f.idx)), String(Number(f.tot)), f.data);
  return frame(f.session, f.idx, f.tot, f.data, crcText);
}

function randomFromAlphabet(p: Prng, alphabet: string, n: number): string {
  return Array.from({ length: n }, () => alphabet[p.int(alphabet.length)]).join('');
}

/** Grammar-based generator: random fields, CRC correct 70% of the time; a fraction are fully valid frames. */
function grammarFrame(p: Prng): string {
  const hex = '0123456789abcdef';
  const session = p.int(10) === 0 ? randomFromAlphabet(p, hex + 'ABCDEFg', 15 + p.int(3)) : randomFromAlphabet(p, hex, 16);
  const total = p.int(5) === 0 ? p.pick(BOUNDARY_NUMS) : String(1 + p.int(p.int(2) === 0 ? 64 : 99));
  const idx = p.int(5) === 0 ? p.pick(BOUNDARY_NUMS) : String(p.int(Math.max(1, Number(total) || 1) + (p.int(4) === 0 ? 2 : 0)));
  const b64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const len = p.int(8) === 0 ? p.pick([0, 1, 699, 700, 701, 702]) : 1 + p.int(120);
  let data = randomFromAlphabet(p, b64, len);
  if (p.int(10) === 0 && data.length > 0) data = mutateOnce(p, data);
  const crc = p.int(10) < 7 ? undefined : randomFromAlphabet(p, hex, 8);
  return frame(session, idx, total, data, crc);
}

function huge(): string[] {
  const MB = 1 << 20;
  const base = encodeMultipart(Uint8Array.from({ length: 200 }, (_, i) => i))[0]!;
  const longData = (n: number): string => frame('0123456789abcdef', '0', '1', 'A'.repeat(n));
  return [
    'GPQ1/' + 'a'.repeat(MB),
    base + 'A'.repeat(MB - base.length),
    '/'.repeat(MB),
    'GPQ1/'.repeat(MB / 8),
    '\0'.repeat(MB),
    '１'.repeat(MB / 2),
    longData(700), // 735 chars: valid, accepted
    longData(701), // 736 chars: CRC valid but data over 700
    longData(702), // 737 chars: at the text cap, data over 700
    longData(703), // 738 chars: over the text cap
  ];
}

function nonStrings(valid: string): { input: unknown; coerce: () => number }[] {
  let n = 0;
  const count = (): number => n;
  const spy = <T>(v: T): T => {
    n++;
    return v;
  };
  const trap = (): never => {
    throw new Error('proxy trap touched');
  };
  const hostile = new Proxy({}, { get: trap, has: trap, ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap });
  const values: unknown[] = [
    null, undefined, 0, -1, 1, NaN, Infinity, 1n, true, false, Symbol('gpq'), {}, [], [valid], [valid, valid],
    { toString: () => spy(valid) }, { valueOf: () => spy(valid) }, { [Symbol.toPrimitive]: () => spy(valid) },
    Object(valid) as unknown, () => valid, new TextEncoder().encode(valid), hostile,
    new Proxy(Object(valid) as object, {}), Object.create(null) as object, new Date(0), /GPQ1/,
    { length: 10, 0: 'G' }, new Map([[0, valid]]),
  ];
  return values.map((input) => ({ input, coerce: count }));
}

interface Failure {
  readonly case: number;
  readonly cat: string;
  readonly reason: string;
  readonly input: string;
  readonly minimized?: string;
}

const describeInput = (v: unknown): string =>
  typeof v === 'string' ? JSON.stringify(v.length > 200 ? v.slice(0, 200) + `...(+${String(v.length - 200)})` : v) : Object.prototype.toString.call(v);

/** parseChunk invariants against the oracle; returns a failure reason or null. */
function checkParse(input: unknown): { reason: string | null; accepted: RefChunk | null } {
  const oracle = refParse(input);
  let parsed: RefChunk;
  try {
    parsed = parseChunk(input);
  } catch (e) {
    try {
      checkError(e, ['BAD_CHUNK'], input);
    } catch (bad) {
      return { reason: (bad as Error).message, accepted: null };
    }
    return { reason: oracle === null ? null : 'parser rejected a frame the oracle accepts', accepted: null };
  }
  if (oracle === null) return { reason: 'parser accepted a frame the oracle rejects', accepted: null };
  const plain = { session: parsed.session, index: parsed.index, total: parsed.total, data: parsed.data };
  if (JSON.stringify(plain) !== JSON.stringify(oracle)) return { reason: 'parsed fields differ from oracle', accepted: null };
  if (serialize(plain) !== input) return { reason: 'accepted text is not the canonical re-serialization', accepted: null };
  if (refParse(serialize(plain)) === null) return { reason: 'accepted frame has an invalid CRC', accepted: null };
  return { reason: null, accepted: plain };
}

class AssemblerHarness {
  asm = new Assembler({ now: () => 0 });
  ref = new RefAssembler();
  victimFrames: string[] = [];
  victim: Uint8Array = new Uint8Array();
  checks = 0;

  constructor(private readonly p: Prng) {
    this.reseed();
  }

  reseed(): void {
    this.asm.reset();
    this.ref.reset();
    this.victim = this.p.bytes(300 + this.p.int(1500));
    this.victimFrames = encodeMultipart(this.victim, { chunkChars: 32 + this.p.int(100) });
    // Hold a strict subset so later frames can still change state.
    const hold = this.victimFrames.filter((_, i) => i % 2 === 0 && i < this.victimFrames.length - 1);
    for (const f of hold) this.feed(f);
  }

  /** Feed one input; returns a failure reason or null. */
  feed(input: unknown): string | null {
    const before = snap(this.asm);
    const parsed = refParse(input);
    let result: AddResult | undefined;
    let error: unknown;
    try {
      result = this.asm.add(input as string);
    } catch (e) {
      error = e;
    }
    if (parsed === null) {
      if (result !== undefined) return 'Assembler accepted a malformed frame';
      try {
        checkError(error, ['BAD_CHUNK'], input);
      } catch (bad) {
        return (bad as Error).message;
      }
      if (JSON.stringify(snap(this.asm)) !== JSON.stringify(before)) return 'Assembler state changed on rejected frame';
      return null;
    }
    const out = this.ref.apply(parsed);
    if (out.kind === 'error') {
      if (result !== undefined && !(out.codes.includes('CHUNK_CONFLICT') && result.complete)) return `expected ${out.codes.join('|')}, got a result`;
      if (result === undefined) {
        try {
          checkError(error, out.codes, input);
        } catch (bad) {
          return (bad as Error).message;
        }
      }
      if (!out.stateful && JSON.stringify(snap(this.asm)) !== JSON.stringify(before)) return 'state changed on SESSION_MISMATCH/CHUNK_CONFLICT';
    } else if (error !== undefined) {
      return `unexpected throw: ${error instanceof QrExchangeError ? error.code : 'non-QrExchangeError'}`;
    } else if (out.kind === 'progress') {
      if (result!.complete || result!.received !== out.received || result!.total !== out.total) return 'progress differs from model';
    } else if (!result!.complete || Buffer.compare(Buffer.from(result!.payload!), Buffer.from(out.payload)) !== 0) {
      return 'completed payload differs from model';
    }
    if (JSON.stringify(snap(this.asm)) !== JSON.stringify({ session: this.ref.session, missing: this.ref.missing() })) return 'state differs from model';
    return null;
  }

  /** Periodic deep check: received count via a duplicate, then completion with exactly the victim bytes. */
  finishAndCheck(): string | null {
    this.checks++;
    if (this.ref.session === null || this.ref.done !== null) return null;
    const held = [...this.ref.parts.keys()][0];
    if (held !== undefined) {
      const dup = this.victimFrames[held];
      if (dup !== undefined && refParse(dup)?.session === this.ref.session) {
        const r = this.asm.add(dup);
        if (r.received !== this.ref.parts.size) return 'received count drifted';
      }
    }
    if (this.ref.session !== refParse(this.victimFrames[0])!.session) return null;
    let last: AddResult | undefined;
    for (const f of this.victimFrames) last = this.asm.add(f);
    if (last?.complete !== true || Buffer.compare(Buffer.from(last.payload!), Buffer.from(this.victim)) !== 0) return 'victim did not complete with its exact bytes';
    return null;
  }
}

describe('malformed-frame fuzz (parseChunk + Assembler.add, public API)', () => {
  it(`holds every invariant over ${String(CASES)} deterministic cases (seed 0x${SEED.toString(16)})`, { timeout: FULL ? 900_000 : 60_000 }, () => {
    const p = new Prng(SEED);
    const payloads = [1, 2, 3, 10, 100, 500, 2000, 32 * 1024].map((n) => p.bytes(n));
    const valid = payloads.flatMap((b, i) => encodeMultipart(b, i % 2 === 0 || b.length > 16_000 ? {} : { chunkChars: 32 + p.int(669) }));
    const hugeInputs = huge();
    const harness = new AssemblerHarness(p);
    const cats: Record<string, { total: number; accepted: number }> = {};
    const codes: Record<string, number> = {};
    const failures: Failure[] = [];
    let maxMs = 0;
    const started = performance.now();

    for (let i = 0; i < CASES; i++) {
      const base = p.pick(valid);
      const k = p.int(100);
      let c: Case;
      if (k < 14) c = { cat: 'char-flip', input: mutateOnce(p, base) };
      else if (k < 22) {
        let s = base;
        for (let m = 2 + p.int(3); m > 0; m--) s = mutateOnce(p, s);
        c = { cat: 'multi-mutation', input: s };
      } else if (k < 30) c = { cat: 'truncate', input: base.slice(0, p.int(base.length)) };
      else if (k < 36) c = { cat: 'extend', input: base + Array.from({ length: 1 + p.int(40) }, () => asciiChar(p)).join('') };
      else if (k < 42) {
        const pre = p.pick(SPECIAL);
        c = { cat: 'prefix-suffix', input: p.int(2) === 0 ? pre + base : base + pre };
      } else if (k < 47) {
        // Recompute the CRC over data with an appended special char so only anchoring/charset can reject it.
        const f = fieldsOf(base);
        const data = f[5]! + p.pick(['\n', '\r\n', '\0', ' ', '​', ' ']);
        c = { cat: 'suffix-valid-crc', input: frame(f[1]!, f[2]!, f[3]!, data) };
      } else if (k < 52) {
        const f = fieldsOf(base);
        const j = 1 + p.int(5);
        f[j] = f[j]!.toUpperCase() === f[j] ? f[j].toLowerCase() : f[j]!.toUpperCase();
        c = { cat: 'case-flip', input: f.join('/') };
      } else if (k < 72) c = { cat: 'boundary-field', input: boundaryField(p, base) };
      else if (k < 90) c = { cat: 'grammar', input: grammarFrame(p) };
      else if (k < 93) {
        const f = fieldsOf(base);
        const a = 1 + p.int(5);
        const b = 1 + p.int(5);
        [f[a], f[b]] = [f[b]!, f[a]!];
        c = { cat: 'field-swap', input: f.join('/') };
      } else if (k < 95) c = { cat: 'valid-control', input: base };
      else if (k < 96) c = { cat: 'huge', input: p.pick(hugeInputs) };
      else {
        const ns = p.pick(nonStrings(base));
        c = { cat: 'non-string', input: ns.input, coerce: ns.coerce };
      }

      const t0 = performance.now();
      const { reason, accepted } = checkParse(c.input);
      const feedReason = harness.feed(c.input);
      const dt = performance.now() - t0;
      maxMs = Math.max(maxMs, dt);
      const stat = (cats[c.cat] ??= { total: 0, accepted: 0 });
      stat.total++;
      if (accepted !== null) stat.accepted++;
      else {
        try {
          parseChunk(c.input);
        } catch (e) {
          const code = e instanceof QrExchangeError ? e.code : 'non-QrExchangeError';
          codes[code] = (codes[code] ?? 0) + 1;
        }
      }
      const problems = [reason, feedReason, c.coerce !== undefined && c.coerce() > 0 ? 'parser coerced a non-string' : null, dt > MAX_CASE_MS ? `case took ${dt.toFixed(1)} ms` : null].filter((r): r is string => r !== null);
      for (const problem of problems) {
        const f: Failure = { case: i, cat: c.cat, reason: problem, input: describeInput(c.input) };
        failures.push(
          typeof c.input === 'string' && reason !== null
            ? { ...f, minimized: describeInput(minimize(c.input, (s) => checkParse(s).reason !== null)) }
            : f,
        );
      }
      if (i % 1000 === 999 || harness.ref.session === null || harness.ref.done !== null) {
        const deep = harness.finishAndCheck();
        if (deep !== null) failures.push({ case: i, cat: 'deep-check', reason: deep, input: '' });
        harness.reseed();
      }
    }
    const durationMs = Math.round(performance.now() - started);
    const accepted = Object.values(cats).reduce((s, v) => s + v.accepted, 0);
    writeEvidence(FULL ? 'malformed-fuzz-results.json' : 'malformed-fuzz-results.fast.json', {
      source: 'packages/qr-exchange/src/security-qual.malformed.fuzz.test.ts',
      seed: `0x${SEED.toString(16)}`,
      tier: FULL ? 'full' : 'fast',
      cases: CASES,
      accepted,
      rejected: CASES - accepted,
      rejectionCodes: codes,
      categories: cats,
      assemblerDeepChecks: harness.checks,
      durationMs,
      maxCaseMs: Number(maxMs.toFixed(2)),
      caseBudgetMs: MAX_CASE_MS,
      node: process.version,
      failures: failures.slice(0, 50),
      failureCount: failures.length,
    });
    expect(failures.slice(0, 10)).toEqual([]);
    expect(accepted).toBeGreaterThan(CASES / 50); // the fuzz must also exercise the accept path
    expect(codes['non-QrExchangeError']).toBeUndefined();
  });
});

describe('explicit parser-ambiguity regressions', () => {
  const valid = encodeMultipart(Uint8Array.from({ length: 120 }, (_, i) => i * 7), { chunkChars: 40 });
  const [, session = '', idx = '', tot = '', , data = ''] = valid[1]!.split('/');

  it.each([
    ['trailing LF with CRC over data+LF', frame(session, idx, tot, data + '\n')],
    ['trailing CRLF with CRC over data+CRLF', frame(session, idx, tot, data + '\r\n')],
    ['trailing U+2028 with valid CRC', frame(session, idx, tot, data + ' ')],
    ['leading LF', '\n' + valid[1]!],
    ['trailing LF', valid[1]! + '\n'],
    ['leading BOM', '﻿' + valid[1]!],
    ['Arabic-Indic digit index', frame(session, '١', tot, data)],
    ['fullwidth digit index', frame(session, '１', tot, data)],
    ['zero-width joiner inside total', frame(session, idx, tot.slice(0, 1) + '‍' + tot.slice(1), data)],
    ['leading-zero index', frame(session, '0' + idx, tot, data)],
    ['exponent index', frame(session, '1e0', tot, data)],
    ['hex index', frame(session, '0x1', tot, data)],
    ['space index', frame(session, ' ' + idx, tot, data)],
    ['total 0', frame(session, '0', '0', data)],
    ['total 65', frame(session, '0', '65', data)],
    ['index equal to total', frame(session, tot, tot, data)],
    ['uppercase session', frame(session.toUpperCase(), idx, tot, data)],
    ['Cyrillic a in data', frame(session, idx, tot, data.slice(0, -1) + 'а')],
    ['padding in data', frame(session, idx, tot, data + '=')],
    ['uppercase CRC', `GPQ1/${session}/${idx}/${tot}/${refCrcHex(session, idx, tot, data).toUpperCase()}/${data}`],
    ['lowercase prefix', valid[1]!.replace('GPQ1', 'gpq1')],
    ['extra field', valid[1]! + '/AAAA'],
  ])('rejects %s with BAD_CHUNK and leaves the Assembler unchanged', (_label, text) => {
    expect(refParse(text)).toBeNull();
    expect(() => parseChunk(text)).toThrow(QrExchangeError);
    const a = new Assembler();
    a.add(valid[0]!);
    const before = snap(a);
    let code: string | undefined;
    try {
      a.add(text);
    } catch (e) {
      code = checkError(e, ['BAD_CHUNK'], text);
    }
    expect(code).toBe('BAD_CHUNK');
    expect(snap(a)).toEqual(before);
  });

  it('accepts the canonical frame and re-serializes it exactly', () => {
    for (const f of valid) expect(serialize(parseChunk(f))).toBe(f);
  });
});

function raster(m: QrMatrix, scale: number): Frame {
  const side = (m.size + 8) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < m.size; r++) {
    for (let c = 0; c < m.size; c++) {
      if (!m.dark[r * m.size + c]) continue;
      for (let y = 0; y < scale; y++) {
        for (let x = 0; x < scale; x++) {
          const o = (((r + 4) * scale + y) * side + (c + 4) * scale + x) * 4;
          data[o] = data[o + 1] = data[o + 2] = 0;
        }
      }
    }
  }
  return { data, width: side, height: side };
}

describe('no network activity at runtime', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses, assembles, generates and decodes (jsQR and image path) with every egress API poisoned', async () => {
    const calls: string[] = [];
    const poison = (name: string) =>
      function poisoned(): never {
        calls.push(name);
        throw new Error(`network API used: ${name}`);
      };
    for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'importScripts', 'RTCPeerConnection']) {
      vi.stubGlobal(name, poison(name));
    }
    vi.stubGlobal('navigator', { sendBeacon: poison('sendBeacon') });

    const payload = Uint8Array.from({ length: 900 }, (_, i) => (i * 13) & 255);
    const frames = encodeMultipart(payload, { chunkChars: 200 });
    const a = new Assembler();
    let done: AddResult | undefined;
    for (const f of frames) done = a.add(f);
    expect(done?.payload).toEqual(payload);
    const m = qrMatrix(frames[0]!);
    expect(qrSvgPath(m).length).toBeGreaterThan(0);
    const decoder = await loadJsQrDecoder();
    const pixels = raster(m, 4);
    expect(decoder.decode(pixels)).toBe(frames[0]);
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => undefined, getImageData: () => pixels }),
    };
    const text = await decodeQrImage(
      { size: 100, type: 'image/png' },
      { env: { createImageBitmap: () => Promise.resolve({ width: pixels.width, height: pixels.height, close: () => undefined }), document: { createElement: () => canvas } } },
    );
    expect(text).toBe(frames[0]);
    expect(() => parsePublicMetaQr('{"format":"ghostpay-public-meta","v":1,"metaAddress":"x"}')).toThrow();
    expect(() => parseSettingsExchange('{"format":"ghostpay-settings","v":1,"settings":{}}')).toThrow();
    expect(calls).toEqual([]);
  });
});
