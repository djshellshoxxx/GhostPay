/**
 * Image-input boundary qualification for decodeQrImage and the jsQR frame decoder (GP-QR-OPTICAL-FINAL, lane A).
 *
 * Everything runs against fake platform objects (createImageBitmap, canvas, BarcodeDetector, File.slice): no real
 * image, camera or browser is involved. The assertions are invariants, not message strings:
 *  - the only errors decodeQrImage may throw are the four documented QrExchangeError codes;
 *  - every bitmap the fake platform created is closed and every canvas it created is emptied, whatever the outcome;
 *  - a declared or decoded size above MAX_IMAGE_PIXELS never reaches the platform decoder / a canvas;
 *  - the canvas the wrapper asks for is bounded by maxDim; abort is honoured at every await point;
 *  - the frame decoder returns null or throws a plain Error on a malformed frame, never text, never hangs.
 *
 * Fast tier (default): 500 seeded fuzz cases. Full tier: QR_OPTICAL_FULL=1 runs 25,000 cases and writes
 * evidence/optical/boundary-results.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { setFlagsFromString } from 'node:v8';
import { afterAll, describe, expect, it } from 'vitest';
import { MAX_SCAN_TEXT_LEN } from './camera.js';
import { QrExchangeError } from './errors.js';
import { Rng, buildSourceCodes, mixSeed, rasterizeAt, toFrame } from './optical-corpus.testutil.js';
import {
  decodeQrImage, HEADER_PROBE_BYTES, imageHeaderDimensions, loadJsQrDecoder, MAX_IMAGE_BYTES, MAX_IMAGE_DIM, MAX_IMAGE_PIXELS,
  type BarcodeDetectorCtorLike, type Canvas2dLike, type DecodeImageEnv, type Frame, type ImageFileLike, type QrFrameDecoder,
} from './readers.js';

const FULL = process.env['QR_OPTICAL_FULL'] === '1';
const FUZZ_CASES = FULL ? 25_000 : 500;
const HEADER_FUZZ_CASES = FULL ? 20_000 : 1_000;
const FRAME_FUZZ_CASES = FULL ? 5_000 : 300;
const MEMORY_ITERATIONS = FULL ? 600 : 120;
const BOUNDARY_SEED = 0xb0d0_0001;
const TEST_TIMEOUT = FULL ? 3_600_000 : 120_000;
const CODES = new Set(['BAD_INPUT', 'TOO_LARGE', 'SCAN_FAILED', 'ABORTED']);

const decoder = await loadJsQrDecoder();
const source = buildSourceCodes()[0]!;
const qrFrame: Frame = toFrame(rasterizeAt(source.matrix, 4));
const frameBoundary: Record<string, string> = {};
const evidence: Record<string, unknown> = { frameBoundary };

// ---------------------------------------------------------------------------------------------------------------------
// Fake platform
// ---------------------------------------------------------------------------------------------------------------------

type AbortStep = 'header' | 'bitmap' | 'detect' | 'draw' | 'getImageData' | 'decode';
type DecoderKind = 'null' | 'text' | 'empty' | 'oversize' | 'throws' | 'real-qr' | 'real-noise';

interface EnvSpec {
  bitmap: 'ok' | 'reject' | 'throw' | 'absent';
  bitmapW: number;
  bitmapH: number;
  document: boolean;
  context: 'ok' | 'null' | 'draw-throws' | 'getimagedata-throws';
  detector: 'absent' | 'empty' | 'text' | 'oversize' | 'reject' | 'unsupported';
  decoder: DecoderKind;
  abortAt: AbortStep | null;
  preAbort: boolean;
}

interface Probe {
  bitmapCalls: number;
  bitmapsCreated: number;
  bitmapsClosed: number;
  canvases: { width: number; height: number }[];
  imageDataRequests: [number, number][];
  detectCalls: number;
  decodeCalls: number;
  abortFired: boolean;
}

const DECODER_TEXT = 'decoded-by-fake';

function makeDecoder(kind: DecoderKind, probe: Probe, trigger: (s: AbortStep) => void): QrFrameDecoder {
  return {
    decode: (frame) => {
      probe.decodeCalls++;
      trigger('decode');
      switch (kind) {
        case 'null': return null;
        case 'text': return DECODER_TEXT;
        case 'empty': return '';
        case 'oversize': return 'x'.repeat(MAX_SCAN_TEXT_LEN + 1);
        case 'throws': throw new Error('decoder failure');
        default: return decoder.decode(frame);
      }
    },
  };
}

function makeEnv(spec: EnvSpec, ac: AbortController): { env: DecodeImageEnv; probe: Probe; decoder: QrFrameDecoder } {
  const probe: Probe = { bitmapCalls: 0, bitmapsCreated: 0, bitmapsClosed: 0, canvases: [], imageDataRequests: [], detectCalls: 0, decodeCalls: 0, abortFired: false };
  const trigger = (step: AbortStep): void => {
    if (spec.abortAt === step) {
      probe.abortFired = true;
      ac.abort();
    }
  };
  const noise = new Uint8ClampedArray(64 * 64 * 4).map((_, i) => (Math.imul(i, 2654435761) >>> 24));
  const makeCanvas = (): Canvas2dLike => {
    const canvas: Canvas2dLike = {
      width: 0,
      height: 0,
      getContext: () => {
        if (spec.context === 'null') return null;
        return {
          drawImage: () => {
            trigger('draw');
            if (spec.context === 'draw-throws') throw new Error('drawImage failure');
          },
          getImageData: (_x, _y, w, h) => {
            probe.imageDataRequests.push([w, h]);
            trigger('getImageData');
            if (spec.context === 'getimagedata-throws') throw new Error('getImageData failure');
            // Real jsQR needs real pixels; only tiny frames are materialised, everything else is a size claim.
            if (spec.decoder === 'real-qr') return qrFrame;
            if (spec.decoder === 'real-noise') return { data: noise, width: 64, height: 64 };
            return { data: new Uint8ClampedArray(0), width: w, height: h };
          },
        };
      },
    };
    probe.canvases.push(canvas);
    return canvas;
  };
  const detector: BarcodeDetectorCtorLike | undefined = spec.detector === 'absent' ? undefined : class {
    static getSupportedFormats = (): Promise<readonly string[]> => Promise.resolve(spec.detector === 'unsupported' ? ['ean_13'] : ['qr_code']);
    detect(): Promise<readonly { readonly rawValue: string }[]> {
      probe.detectCalls++;
      trigger('detect');
      if (spec.detector === 'reject') return Promise.reject(new Error('detector failure'));
      if (spec.detector === 'text') return Promise.resolve([{ rawValue: 'from-platform-detector' }]);
      if (spec.detector === 'oversize') return Promise.resolve([{ rawValue: 'y'.repeat(MAX_SCAN_TEXT_LEN + 1) }]);
      return Promise.resolve([]);
    }
  };
  const env: DecodeImageEnv = {
    ...(spec.bitmap === 'absent' ? {} : {
      createImageBitmap: () => {
        probe.bitmapCalls++;
        trigger('bitmap');
        if (spec.bitmap === 'throw') throw new Error('createImageBitmap sync failure');
        if (spec.bitmap === 'reject') return Promise.reject(new Error('createImageBitmap failure'));
        probe.bitmapsCreated++;
        return Promise.resolve({ width: spec.bitmapW, height: spec.bitmapH, close: () => { probe.bitmapsClosed++; } });
      },
    }),
    ...(detector === undefined ? {} : { BarcodeDetector: detector }),
    ...(spec.document ? { document: { createElement: () => makeCanvas() } } : {}),
  };
  return { env, probe, decoder: makeDecoder(spec.decoder, probe, trigger) };
}

function defaultSpec(over: Partial<EnvSpec> = {}): EnvSpec {
  return {
    bitmap: 'ok', bitmapW: 400, bitmapH: 300, document: true, context: 'ok', detector: 'absent', decoder: 'text',
    abortAt: null, preAbort: false, ...over,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Fake files and headers
// ---------------------------------------------------------------------------------------------------------------------

type Fmt = 'png' | 'gif' | 'jpeg' | 'webp-vp8x' | 'webp-vp8l' | 'webp-vp8';
const FORMATS: readonly Fmt[] = ['png', 'gif', 'jpeg', 'webp-vp8x', 'webp-vp8l', 'webp-vp8'];
const MIME_OF: Record<Fmt, string> = { png: 'image/png', gif: 'image/gif', jpeg: 'image/jpeg', 'webp-vp8x': 'image/webp', 'webp-vp8l': 'image/webp', 'webp-vp8': 'image/webp' };
/** Largest value each format's header field can carry (width, height). */
const FIELD_MAX: Record<Fmt, number> = { png: 0xffff_ffff, gif: 0xffff, jpeg: 0xffff, 'webp-vp8x': 1 << 24, 'webp-vp8l': 1 << 14, 'webp-vp8': (1 << 14) - 1 };

const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const le24 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const asc = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const riff = (chunk: string, body: number[]): number[] => [...asc('RIFF'), 0, 0, 0, 0, ...asc('WEBP'), ...asc(chunk), ...le24(body.length), 0, ...body];

/** Minimal valid-for-the-parser header declaring w x h in the given format (exactly as the platform would read it). */
function buildHeader(fmt: Fmt, w: number, h: number): Uint8Array {
  switch (fmt) {
    case 'png': return Uint8Array.from([0x89, ...asc('PNG\r\n\x1a\n'), 0, 0, 0, 13, ...asc('IHDR'), ...be32(w), ...be32(h), 8, 6, 0, 0, 0]);
    case 'gif': return Uint8Array.from([...asc('GIF89a'), ...le16(w), ...le16(h), 0, 0, 0]);
    case 'jpeg': return Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
      0xff, 0xc0, 0, 17, 8, (h >>> 8) & 255, h & 255, (w >>> 8) & 255, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    ]);
    case 'webp-vp8x': return Uint8Array.from(riff('VP8X', [0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]));
    case 'webp-vp8l': {
      const bits = ((w - 1) | ((h - 1) << 14)) >>> 0;
      return Uint8Array.from(riff('VP8L', [0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255]));
    }
    case 'webp-vp8': return Uint8Array.from(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)]));
  }
}

type HeaderSpec =
  | { kind: 'none' }
  | { kind: 'valid'; fmt: Fmt; w: number; h: number }
  | { kind: 'truncated'; fmt: Fmt; w: number; h: number; cut: number }
  | { kind: 'random'; len: number; seed: number }
  | { kind: 'sig-prefix'; fmt: Fmt; len: number; seed: number }
  | { kind: 'slice-rejects' }
  | { kind: 'slice-throws' };

function randomBytes(seed: number, n: number): Uint8Array {
  const r = new Rng(seed);
  return Uint8Array.from({ length: n }, () => r.int(256));
}

function headerBytes(h: HeaderSpec): Uint8Array | null {
  switch (h.kind) {
    case 'valid': return buildHeader(h.fmt, h.w, h.h);
    case 'truncated': return buildHeader(h.fmt, h.w, h.h).subarray(0, h.cut);
    case 'random': return randomBytes(h.seed, h.len);
    case 'sig-prefix': {
      const sig = buildHeader(h.fmt, 100, 100).subarray(0, 12);
      const out = new Uint8Array(Math.max(h.len, 12));
      out.set(randomBytes(h.seed, out.length));
      out.set(sig, 0);
      return out.subarray(0, h.len);
    }
    default: return null;
  }
}

function makeFile(type: unknown, size: unknown, header: HeaderSpec, onHeaderRead: () => void): ImageFileLike {
  const bytes = headerBytes(header);
  const file: Record<string, unknown> = { size, type };
  if (header.kind === 'slice-rejects') {
    file['slice'] = () => ({ arrayBuffer: () => { onHeaderRead(); return Promise.reject(new Error('read failed')); } });
  } else if (header.kind === 'slice-throws') {
    file['slice'] = () => { throw new Error('slice failed'); };
  } else if (bytes !== null) {
    file['slice'] = (start = 0, end = bytes.length) => ({
      arrayBuffer: () => {
        onHeaderRead();
        return Promise.resolve(Uint8Array.from(bytes.subarray(start, end)).buffer);
      },
    });
  }
  return file as unknown as ImageFileLike;
}

// ---------------------------------------------------------------------------------------------------------------------
// Running one case and checking universal invariants
// ---------------------------------------------------------------------------------------------------------------------

interface CaseSpec {
  mime: unknown;
  size: unknown;
  header: HeaderSpec;
  env: EnvSpec;
  maxBytes: number | undefined;
  maxDim: number | undefined;
}

type Outcome = { k: 'text'; text: string } | { k: 'null' } | { k: 'qr'; code: string } | { k: 'raw'; name: string };

async function run(c: CaseSpec): Promise<{ outcome: Outcome; probe: Probe; headerReads: number }> {
  const ac = new AbortController();
  const { env, probe, decoder: dec } = makeEnv(c.env, ac);
  let headerReads = 0;
  const file = makeFile(c.mime, c.size, c.header, () => {
    headerReads++;
    if (c.env.abortAt === 'header') { probe.abortFired = true; ac.abort(); }
  });
  if (c.env.preAbort) ac.abort();
  let outcome: Outcome;
  try {
    const text = await decodeQrImage(file, {
      env, decoder: dec, signal: ac.signal,
      ...(c.maxBytes === undefined ? {} : { maxBytes: c.maxBytes }),
      ...(c.maxDim === undefined ? {} : { maxDim: c.maxDim }),
    });
    outcome = text === null ? { k: 'null' } : { k: 'text', text };
  } catch (e) {
    outcome = e instanceof QrExchangeError ? { k: 'qr', code: e.code } : { k: 'raw', name: e instanceof Error ? e.message : typeof e };
  }
  return { outcome, probe, headerReads };
}

const mimeOk = (t: unknown): boolean => typeof t === 'string' && /^image\/[a-z0-9][a-z0-9.+-]*$/.test(t.toLowerCase()) && t.toLowerCase() !== 'image/svg+xml';
const sizeOk = (s: unknown): s is number => typeof s === 'number' && Number.isSafeInteger(s) && s > 0;

/** A raw (non-QrExchangeError) throw is only legitimate when the fake platform itself threw inside canvas/decoder steps. */
function rawAllowed(c: CaseSpec): boolean {
  return c.env.context === 'draw-throws' || c.env.context === 'getimagedata-throws' || c.env.decoder === 'throws';
}

let rawEscapes = 0;

/**
 * Options outside the documented range (maxBytes/maxDim not a positive safe integer, or above MAX_IMAGE_BYTES/MAX_IMAGE_DIM).
 * main tolerates them; PR #890 refuses them up front with BAD_INPUT before touching the file (findings F-D-03, DEF-A-2).
 * Both are fail-closed, so the oracle accepts either, but BAD_INPUT must then reach no platform decoder or canvas.
 */
function strictBadOptions(c: CaseSpec): boolean {
  const bad = (v: number | undefined, max: number): boolean => v !== undefined && (!Number.isSafeInteger(v) || v <= 0 || v > max);
  return bad(c.maxBytes, MAX_IMAGE_BYTES) || bad(c.maxDim, MAX_IMAGE_DIM);
}

function isEarlyBadOptions(c: CaseSpec, o: Outcome): boolean {
  return strictBadOptions(c) && o.k === 'qr' && o.code === 'BAD_INPUT';
}

function checkInvariants(c: CaseSpec, r: { outcome: Outcome; probe: Probe; headerReads: number }, label: string): void {
  const { outcome, probe } = r;
  if (isEarlyBadOptions(c, outcome)) {
    expect(probe.bitmapCalls, `${label}: BAD_INPUT options reached the platform decoder`).toBe(0);
    expect(probe.canvases.length, label).toBe(0);
    expect(probe.bitmapsClosed, label).toBe(probe.bitmapsCreated);
    return;
  }
  // 1. outcome class
  if (outcome.k === 'qr') expect(CODES.has(outcome.code), `${label}: undocumented code ${outcome.code}`).toBe(true);
  if (outcome.k === 'raw') {
    rawEscapes++;
    expect(rawAllowed(c), `${label}: non-QrExchangeError escaped without a platform fault (${outcome.name})`).toBe(true);
  }
  if (outcome.k === 'text') {
    expect(outcome.text.length, label).toBeGreaterThan(0);
    expect(outcome.text.length, label).toBeLessThanOrEqual(MAX_SCAN_TEXT_LEN);
  }
  // 2. resources: every bitmap closed, every canvas emptied
  expect(probe.bitmapsClosed, `${label}: bitmap leak`).toBe(probe.bitmapsCreated);
  for (const canvas of probe.canvases) expect([canvas.width, canvas.height], `${label}: canvas not emptied`).toEqual([0, 0]);
  // 3. canvas request bounded by maxDim; allocation bounded
  const dim = Math.max(1, c.maxDim ?? MAX_IMAGE_DIM);
  for (const [w, h] of probe.imageDataRequests) {
    expect(w, label).toBeGreaterThanOrEqual(1);
    expect(h, label).toBeGreaterThanOrEqual(1);
    expect(w, `${label}: canvas width ${String(w)} > ${String(dim)}`).toBeLessThanOrEqual(dim);
    expect(h, `${label}: canvas height ${String(h)} > ${String(dim)}`).toBeLessThanOrEqual(dim);
  }
  // 4. the platform decoder is only reached for acceptable metadata
  if (probe.bitmapCalls > 0) {
    expect(mimeOk(c.mime), `${label}: bitmap decoded for refused MIME`).toBe(true);
    expect(sizeOk(c.size) && c.size <= (c.maxBytes ?? MAX_IMAGE_BYTES), `${label}: bitmap decoded for refused size`).toBe(true);
    expect(c.env.preAbort, `${label}: bitmap decoded after abort`).toBe(false);
  }
  // 5. declared (valid) header above the pixel cap never reaches the platform decoder
  // (the probe reads at most `size` bytes, so a file smaller than its own header cannot be sniffed: not a real file)
  if (c.header.kind === 'valid' && c.header.w * c.header.h > MAX_IMAGE_PIXELS && sizeOk(c.size) && c.size >= (headerBytes(c.header)?.length ?? Infinity)) {
    expect(probe.bitmapCalls, `${label}: bomb header reached createImageBitmap`).toBe(0);
  }
  // 6. a decoded bitmap above the pixel cap never reaches a canvas
  if (probe.bitmapsCreated > 0 && !(c.env.bitmapW * c.env.bitmapH <= MAX_IMAGE_PIXELS)) {
    expect(probe.canvases.length, `${label}: oversized bitmap reached a canvas`).toBe(0);
    expect(probe.decodeCalls, label).toBe(0);
    if (c.env.bitmapW > 0 && c.env.bitmapH > 0 && !probe.abortFired) {
      const finite = Number.isFinite(c.env.bitmapW) && Number.isFinite(c.env.bitmapH);
      if (finite) expect(outcome, label).toEqual({ k: 'qr', code: 'TOO_LARGE' });
      else expect(['TOO_LARGE', 'SCAN_FAILED'], label).toContain((outcome as { code: string }).code);
    }
  }
  // 7. abort honoured at every await point (a decoder that aborts mid-call already finished; its result is returned)
  if (probe.abortFired && c.env.abortAt !== 'decode') {
    // an injected fault at the same step races the abort: either refusal is acceptable, a result is not
    const faulted = (c.env.abortAt === 'header' && c.header.kind === 'slice-rejects')
      || (c.env.abortAt === 'bitmap' && (c.env.bitmap === 'reject' || c.env.bitmap === 'throw'))
      || ((c.env.abortAt === 'draw' || c.env.abortAt === 'getImageData') && (c.env.context === 'draw-throws' || c.env.context === 'getimagedata-throws'));
    if (faulted) expect(outcome.k === 'qr' || outcome.k === 'raw', `${label}: abort+fault produced a result`).toBe(true);
    else expect(outcome, `${label}: abort at ${String(c.env.abortAt)} not honoured`).toEqual({ k: 'qr', code: 'ABORTED' });
  }
  if (c.env.preAbort) {
    const gate = metadataVerdict(c);
    expect(outcome.k, label).toBe('qr');
    expect(['ABORTED', gate], label).toContain((outcome as { code: string }).code);
  }
}

/** Contract oracle for the metadata gates (mirrors the documented behaviour, independent of the wrapper's code). */
function metadataVerdict(c: CaseSpec): string | null {
  if (!mimeOk(c.mime)) return 'BAD_INPUT';
  if (!sizeOk(c.size)) return 'BAD_INPUT';
  if (c.size > (c.maxBytes ?? MAX_IMAGE_BYTES)) return 'TOO_LARGE';
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Targeted boundary matrix
// ---------------------------------------------------------------------------------------------------------------------

const baseCase = (over: Partial<CaseSpec> = {}, env: Partial<EnvSpec> = {}): CaseSpec => ({
  mime: 'image/png', size: 1000, header: { kind: 'none' }, env: defaultSpec(env), maxBytes: undefined, maxDim: undefined, ...over,
});

async function expectCode(c: CaseSpec, code: string, label: string): Promise<void> {
  const r = await run(c);
  checkInvariants(c, r, label);
  expect(r.outcome, label).toEqual({ k: 'qr', code });
}

describe('decodeQrImage boundary: bytes, MIME and sizes (refused before any decoding)', () => {
  it('rejects oversize and invalid byte sizes without touching the platform decoder', async () => {
    const cases: readonly (readonly [unknown, string | null])[] = [
      [MAX_IMAGE_BYTES, null], [MAX_IMAGE_BYTES + 1, 'TOO_LARGE'], [Number.MAX_SAFE_INTEGER, 'TOO_LARGE'], [2 ** 53, 'BAD_INPUT'],
      [0, 'BAD_INPUT'], [-1, 'BAD_INPUT'], [Number.NaN, 'BAD_INPUT'], [Infinity, 'BAD_INPUT'], [-Infinity, 'BAD_INPUT'],
      [1.5, 'BAD_INPUT'], ['1000', 'BAD_INPUT'], [null, 'BAD_INPUT'], [undefined, 'BAD_INPUT'], [1n, 'BAD_INPUT'], [{}, 'BAD_INPUT'],
    ];
    for (const [size, code] of cases) {
      const c = baseCase({ size });
      if (code === null) {
        const r = await run(c);
        checkInvariants(c, r, `size ${String(size)}`);
        expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
      } else {
        await expectCode(c, code, `size ${typeof size === 'bigint' ? 'bigint' : String(size)}`);
        expect((await run(c)).probe.bitmapCalls).toBe(0);
      }
    }
    await expectCode(baseCase({ size: 2048, maxBytes: 1024 }), 'TOO_LARGE', 'maxBytes option');
  }, TEST_TIMEOUT);

  it('refuses non-raster and malformed MIME types (SVG, documents, empty, non-string) before decoding', async () => {
    const refused: readonly unknown[] = [
      'image/svg+xml', 'IMAGE/SVG+XML', 'Image/Svg+Xml', 'image/svg+xml;charset=utf-8', 'image/svg+xml ', ' image/png', 'image/png ',
      'text/plain', 'text/html', 'application/pdf', 'application/octet-stream', 'application/json', 'video/mp4', 'image/', 'image', '',
      'image/ png', 'image/\u0000png', 'image/png\n', 'image/--', 123, null, undefined, {}, ['image/png'],
    ];
    for (const mime of refused) {
      const label = `mime ${typeof mime === 'string' ? JSON.stringify(mime) : typeof mime}`;
      const c = baseCase({ mime });
      const r = await run(c);
      checkInvariants(c, r, label);
      expect(r.outcome, label).toEqual({ k: 'qr', code: 'BAD_INPUT' });
      expect(r.probe.bitmapCalls, label).toBe(0);
    }
    for (const mime of ['image/png', 'IMAGE/JPEG', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/bmp', 'image/tiff']) {
      const c = baseCase({ mime });
      const r = await run(c);
      checkInvariants(c, r, mime);
      expect(r.outcome, mime).toEqual({ k: 'text', text: DECODER_TEXT });
    }
    // A non-object source cannot be a file.
    for (const bad of [undefined, null, 5, 'image/png', true]) {
      await expect(decodeQrImage(bad as never, { env: makeEnv(defaultSpec(), new AbortController()).env })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    }
  }, TEST_TIMEOUT);

  it('a SVG-typed file whose bytes look like a PNG is still refused by MIME (type is checked first)', async () => {
    await expectCode(baseCase({ mime: 'image/svg+xml', header: { kind: 'valid', fmt: 'png', w: 10, h: 10 } }), 'BAD_INPUT', 'svg+png header');
  });
});

describe('decodeQrImage boundary: decoded bitmap dimensions', () => {
  const OK = 'ok';
  const table: readonly (readonly [number, number, string])[] = [
    [1, 1, OK], [400, 300, OK], [1600, 1600, OK], [4096, 4096, OK], [6324, 6324, OK], [6325, 6325, 'TOO_LARGE'],
    [40_000_000, 1, OK], [1, 40_000_000, OK], [40_000_001, 1, 'TOO_LARGE'], [8000, 5000, OK], [8001, 5000, 'TOO_LARGE'],
    [0, 10, 'SCAN_FAILED'], [10, 0, 'SCAN_FAILED'], [0, 0, 'SCAN_FAILED'], [-1, 10, 'SCAN_FAILED'], [10, -1, 'SCAN_FAILED'],
    [-5, -5, 'SCAN_FAILED'], [Number.NaN, 10, 'SCAN_FAILED'], [10, Number.NaN, 'SCAN_FAILED'], [Number.NaN, Number.NaN, 'SCAN_FAILED'],
    [Infinity, 10, 'REFUSED'], [10, Infinity, 'REFUSED'], [Infinity, Infinity, 'REFUSED'], [-Infinity, 10, 'SCAN_FAILED'],
    [Infinity, 0, 'SCAN_FAILED'], [2 ** 31, 2, 'TOO_LARGE'], [2 ** 32, 2 ** 32, 'TOO_LARGE'], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 'TOO_LARGE'],
    [1e300, 1e300, 'TOO_LARGE'], [0.5, 0.5, OK], [1e-9, 1e-9, OK], [1599.5, 3.3, OK],
  ];
  it.each(table)('bitmap %s x %s -> %s', async (w, h, expected) => {
    const c = baseCase({}, { bitmapW: w, bitmapH: h });
    const r = await run(c);
    checkInvariants(c, r, `${String(w)}x${String(h)}`);
    if (expected === OK) {
      expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
      expect(r.probe.canvases.length).toBe(1);
    } else {
      // REFUSED: non-finite dimensions are TOO_LARGE on main and SCAN_FAILED under PR #890; both fail closed.
      if (expected === 'REFUSED') expect(['TOO_LARGE', 'SCAN_FAILED']).toContain((r.outcome as { code: string }).code);
      else expect(r.outcome).toEqual({ k: 'qr', code: expected });
      expect(r.outcome.k).toBe('qr');
      expect(r.probe.canvases.length).toBe(0);
      expect(r.probe.decodeCalls).toBe(0);
    }
    expect(r.probe.bitmapsClosed).toBe(r.probe.bitmapsCreated);
  });

  it('pixel cap is exactly MAX_IMAGE_PIXELS and bitmaps are always closed', async () => {
    expect(MAX_IMAGE_PIXELS).toBe(40_000_000);
    const at = baseCase({}, { bitmapW: 8000, bitmapH: 5000 });
    expect((await run(at)).outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    await expectCode(baseCase({}, { bitmapW: 8000, bitmapH: 5001 }), 'TOO_LARGE', 'cap+8000');
  });

  it('every accepted size produces a canvas no larger than maxDim on each side', async () => {
    for (const maxDim of [undefined, 1, 8, 64, 800, 1600, 4096]) {
      for (const [w, h] of [[1, 1], [1, 9999], [9999, 1], [3000, 2000], [7, 5], [1600, 1600], [40_000_000, 1]] as const) {
        const c = baseCase({ maxDim }, { bitmapW: w, bitmapH: h });
        const r = await run(c);
        checkInvariants(c, r, `${String(w)}x${String(h)} maxDim ${String(maxDim)}`);
        if (isEarlyBadOptions(c, r.outcome)) continue; // maxDim above MAX_IMAGE_DIM: refused up front under #890
        expect(r.outcome.k).toBe('text');
      }
    }
  });
});

describe('decodeQrImage boundary: header dimensions (decompression bombs, lying and truncated headers)', () => {
  const bombSizes: readonly (readonly [number, number])[] = [[8001, 5000], [16_000, 16_000], [6325, 6325], [65_535, 65_535], [16_384, 16_384]];
  it.each(FORMATS)('%s: a header declaring more than the pixel cap is refused before createImageBitmap', async (fmt) => {
    const max = FIELD_MAX[fmt];
    for (const [w0, h0] of bombSizes) {
      const w = Math.min(w0, max), h = Math.min(h0, max);
      const header: HeaderSpec = { kind: 'valid', fmt, w, h };
      const c = baseCase({ mime: MIME_OF[fmt], header });
      const r = await run(c);
      checkInvariants(c, r, `${fmt} ${String(w)}x${String(h)}`);
      if (w * h > MAX_IMAGE_PIXELS) {
        expect(r.outcome, `${fmt} ${String(w)}x${String(h)}`).toEqual({ k: 'qr', code: 'TOO_LARGE' });
        expect(r.probe.bitmapCalls).toBe(0);
      }
    }
    // PNG 32-bit fields: 2^32-1 x 2^32-1 and a single extremely wide row
    if (fmt === 'png') {
      for (const [w, h] of [[0xffff_ffff, 0xffff_ffff], [0xffff_ffff, 1], [1, 0xffff_ffff], [0x8000_0000, 2]] as const) {
        const c = baseCase({ mime: 'image/png', header: { kind: 'valid', fmt, w, h } });
        const r = await run(c);
        checkInvariants(c, r, `png ${String(w)}x${String(h)}`);
        expect(r.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
        expect(r.probe.bitmapCalls).toBe(0);
      }
    }
  }, TEST_TIMEOUT);

  it.each(FORMATS)('%s: an acceptable declared size is forwarded to the platform decoder; zero-size header is refused', async (fmt) => {
    const ok = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w: 400, h: 300 } });
    const rOk = await run(ok);
    checkInvariants(ok, rOk, fmt);
    expect(rOk.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    expect(rOk.probe.bitmapCalls).toBe(1);
    expect(rOk.headerReads).toBe(1);
    if (fmt === 'webp-vp8x' || fmt === 'webp-vp8l') return; // these encode size - 1, a zero size is unrepresentable
    for (const [w, h] of [[0, 300], [400, 0], [0, 0]] as const) {
      const c = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w, h } });
      const r = await run(c);
      checkInvariants(c, r, `${fmt} ${String(w)}x${String(h)}`);
      expect(r.outcome.k, `${fmt} ${String(w)}x${String(h)}`).toBe('qr');
      expect(r.probe.bitmapCalls).toBe(0);
    }
  });

  it('header lies small: a 100x100 header over a 9000x9000 decoded bitmap is still refused after decoding, and closed', async () => {
    for (const fmt of FORMATS) {
      const c = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w: 100, h: 100 } }, { bitmapW: 9000, bitmapH: 9000 });
      const r = await run(c);
      checkInvariants(c, r, fmt);
      expect(r.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
      expect(r.probe.bitmapCalls).toBe(1);
      expect(r.probe.bitmapsClosed).toBe(1);
      expect(r.probe.canvases.length).toBe(0);
    }
  });

  it('header lies large: a 20000x20000 header over a tiny real bitmap is refused WITHOUT decoding (conservative)', async () => {
    for (const fmt of FORMATS) {
      const c = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w: Math.min(20_000, FIELD_MAX[fmt]), h: Math.min(20_000, FIELD_MAX[fmt]) } }, { bitmapW: 10, bitmapH: 10 });
      const r = await run(c);
      checkInvariants(c, r, fmt);
      expect(r.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
      expect(r.probe.bitmapCalls).toBe(0);
    }
  });

  it('wrong MIME for the bytes: sniffing follows the bytes, not the declared type', async () => {
    const c = baseCase({ mime: 'image/jpeg', header: { kind: 'valid', fmt: 'png', w: 16_000, h: 16_000 } });
    const r = await run(c);
    checkInvariants(c, r, 'png bytes as jpeg');
    expect(r.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
    expect(r.probe.bitmapCalls).toBe(0);
  });

  it('every truncation of every header format: parser never throws, pipeline outcome stays inside the contract', async () => {
    let checked = 0;
    for (const fmt of FORMATS) {
      const full = buildHeader(fmt, 400, 300);
      for (let cut = 0; cut <= full.length; cut++) {
        const dims = imageHeaderDimensions(full.subarray(0, cut));
        expect(dims === undefined || dims === null || (Number.isInteger(dims.width) && Number.isInteger(dims.height) && dims.width > 0 && dims.height > 0), `${fmt}/${String(cut)}`).toBe(true);
        const c = baseCase({ mime: MIME_OF[fmt], header: { kind: 'truncated', fmt, w: 400, h: 300, cut } });
        const r = await run(c);
        checkInvariants(c, r, `${fmt} cut ${String(cut)}`);
        // a recognised-but-truncated header is refused rather than guessed; unrecognised prefixes fall through
        if (cut === full.length) expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
        else expect(['text', 'qr']).toContain(r.outcome.k);
        checked++;
      }
    }
    evidence['truncationCases'] = checked;
  });

  it('header read failures map to documented codes and release resources', async () => {
    for (const header of [{ kind: 'slice-rejects' }, { kind: 'slice-throws' }] as const) {
      const c = baseCase({ header });
      const r = await run(c);
      checkInvariants(c, r, header.kind);
      expect(r.outcome, header.kind).toEqual({ k: 'qr', code: 'SCAN_FAILED' });
      expect(r.probe.bitmapCalls).toBe(0);
    }
  });

  it('a header probe is bounded: at most HEADER_PROBE_BYTES are requested and an all-0xFF header is scanned quickly', () => {
    const adversarial = new Uint8Array(HEADER_PROBE_BYTES).fill(0xff);
    adversarial[0] = 0xff; adversarial[1] = 0xd8;
    const t0 = performance.now();
    expect(imageHeaderDimensions(adversarial)).toBeNull();
    const zeroLen = new Uint8Array(HEADER_PROBE_BYTES);
    zeroLen[0] = 0xff; zeroLen[1] = 0xd8;
    for (let i = 2; i + 3 < zeroLen.length; i += 4) { zeroLen[i] = 0xff; zeroLen[i + 1] = 0xe1; zeroLen[i + 2] = 0; zeroLen[i + 3] = 2; }
    expect(imageHeaderDimensions(zeroLen)).toBeNull();
    const ms = performance.now() - t0;
    evidence['adversarialJpegHeaderScanMs'] = Math.round(ms * 10) / 10;
    expect(ms).toBeLessThan(1000);
    let requested = -1;
    const file = { size: 5_000_000, type: 'image/png', slice: (s: number, e: number) => { requested = e - s; return { arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) }; } };
    return decodeQrImage(file, { env: makeEnv(defaultSpec(), new AbortController()).env }).catch(() => undefined).then(() => {
      expect(requested).toBe(HEADER_PROBE_BYTES);
    });
  });
});

describe('decodeQrImage boundary: cancellation', () => {
  it('abort before the call, and at every await point, yields ABORTED with all resources released', async () => {
    const steps: readonly AbortStep[] = ['header', 'bitmap', 'detect', 'draw', 'getImageData'];
    await expectCode(baseCase({}, { preAbort: true }), 'ABORTED', 'pre');
    expect((await run(baseCase({}, { preAbort: true }))).probe.bitmapCalls).toBe(0);
    const results: Record<string, string> = {};
    for (const step of steps) {
      const env: Partial<EnvSpec> = { abortAt: step, detector: step === 'detect' ? 'empty' : 'absent' };
      const header: HeaderSpec = step === 'header' ? { kind: 'valid', fmt: 'png', w: 100, h: 100 } : { kind: 'none' };
      const c = baseCase({ header }, env);
      const r = await run(c);
      checkInvariants(c, r, step);
      expect(r.probe.abortFired, step).toBe(true);
      expect(r.outcome, step).toEqual({ k: 'qr', code: 'ABORTED' });
      if (step !== 'header') expect(r.probe.decodeCalls, `${step}: decoder ran after abort`).toBe(0);
      results[step] = 'ABORTED';
    }
    // abort fired inside the (synchronous) decoder: the finished result is returned, nothing leaks
    const late = baseCase({}, { abortAt: 'decode' });
    const rl = await run(late);
    checkInvariants(late, rl, 'decode');
    expect(rl.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    results['decode'] = 'result returned (decoder is synchronous; no later await)';
    evidence['cancellation'] = results;
  });

  it('racing a real AbortController against the decode at random microtask offsets never leaks or escapes', async () => {
    const rng = new Rng(mixSeed(BOUNDARY_SEED, 7));
    const total = FULL ? 2000 : 200;
    let aborted = 0, finished = 0;
    for (let i = 0; i < total; i++) {
      const spec = defaultSpec({ detector: rng.chance(0.5) ? 'empty' : 'absent' });
      const ac = new AbortController();
      const { env, probe, decoder: dec } = makeEnv(spec, ac);
      const file = makeFile('image/png', 1000, rng.chance(0.5) ? { kind: 'valid', fmt: 'png', w: 400, h: 300 } : { kind: 'none' }, () => undefined);
      const ticks = rng.int(12);
      const p = decodeQrImage(file, { env, decoder: dec, signal: ac.signal }).then((t) => ({ t }), (e: unknown) => ({ e }));
      for (let k = 0; k < ticks; k++) await Promise.resolve();
      ac.abort();
      const r = await p;
      if ('e' in r) {
        expect(r.e).toBeInstanceOf(QrExchangeError);
        expect((r.e as QrExchangeError).code).toBe('ABORTED');
        aborted++;
      } else {
        expect(r.t).toBe(DECODER_TEXT);
        finished++;
      }
      expect(probe.bitmapsClosed).toBe(probe.bitmapsCreated);
      for (const canvas of probe.canvases) expect([canvas.width, canvas.height]).toEqual([0, 0]);
    }
    evidence['abortRace'] = { total, aborted, finishedBeforeAbort: finished };
    expect(aborted + finished).toBe(total);
  }, TEST_TIMEOUT);
});

describe('decodeQrImage boundary: platform faults are contained and resources are released', () => {
  it('platform decode rejection, sync throw, missing APIs, null canvas context map to SCAN_FAILED', async () => {
    await expectCode(baseCase({}, { bitmap: 'reject' }), 'SCAN_FAILED', 'reject');
    await expectCode(baseCase({}, { bitmap: 'throw' }), 'SCAN_FAILED', 'sync throw');
    await expectCode(baseCase({}, { bitmap: 'absent' }), 'SCAN_FAILED', 'no createImageBitmap');
    await expectCode(baseCase({}, { document: false }), 'SCAN_FAILED', 'no document');
    await expectCode(baseCase({}, { context: 'null' }), 'SCAN_FAILED', 'no 2d context');
  });

  it('canvas or decoder faults still release the bitmap and the canvas (documented codes only where the wrapper maps them)', async () => {
    const seen: Record<string, string> = {};
    for (const [label, env] of [
      ['drawImage throws', { context: 'draw-throws' }],
      ['getImageData throws', { context: 'getimagedata-throws' }],
      ['decoder throws', { decoder: 'throws' }],
    ] as const) {
      const c = baseCase({}, env);
      const r = await run(c);
      checkInvariants(c, r, label);
      expect(r.outcome.k, label).toMatch(/^(qr|raw)$/);
      seen[label] = r.outcome.k === 'qr' ? `QrExchangeError ${r.outcome.code}` : 'raw Error escapes (DEF-A-1)';
    }
    evidence['platformFaultOutcomes'] = seen;
  });

  it('platform detector results are bounded: oversize and empty text are never returned, detector faults fall back to jsQR', async () => {
    const t = (over: Partial<EnvSpec>) => run(baseCase({}, over));
    expect((await t({ detector: 'text' })).outcome).toEqual({ k: 'text', text: 'from-platform-detector' });
    expect((await t({ detector: 'oversize' })).outcome).toEqual({ k: 'null' });
    expect((await t({ detector: 'reject', decoder: 'text' })).outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    expect((await t({ detector: 'unsupported', decoder: 'text' })).outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    expect((await t({ decoder: 'empty' })).outcome).toEqual({ k: 'null' });
    expect((await t({ decoder: 'oversize' })).outcome).toEqual({ k: 'null' });
    expect((await t({ decoder: 'real-qr' })).outcome).toEqual({ k: 'text', text: source.text });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Frame-level decoder boundary
// ---------------------------------------------------------------------------------------------------------------------

describe('jsQR frame decoder boundary', () => {
  const grey = (n: number, v: number): Uint8ClampedArray => { const d = new Uint8ClampedArray(n).fill(v); for (let i = 3; i < n; i += 4) d[i] = 255; return d; };
  const frames: readonly (readonly [string, Frame])[] = [
    ['1x1', { data: grey(4, 255), width: 1, height: 1 }],
    ['0x0, empty buffer', { data: new Uint8ClampedArray(0), width: 0, height: 0 }],
    ['0 width', { data: new Uint8ClampedArray(0), width: 0, height: 5 }],
    ['0 height', { data: new Uint8ClampedArray(0), width: 5, height: 0 }],
    ['width*height != data.length (short)', { data: grey(100, 255), width: 10, height: 10 }],
    ['width*height != data.length (long)', { data: grey(4000, 255), width: 10, height: 10 }],
    ['huge dims, tiny buffer', { data: grey(4, 255), width: 100_000, height: 100_000 }],
    ['absurd dims 1e9, tiny buffer', { data: grey(4, 255), width: 1e9, height: 1e9 }],
    ['2^31 x 2^31, tiny buffer', { data: grey(4, 255), width: 2 ** 31, height: 2 ** 31 }],
    ['NaN width', { data: grey(16, 255), width: Number.NaN, height: 2 }],
    ['NaN height', { data: grey(16, 255), width: 2, height: Number.NaN }],
    ['Infinity width', { data: grey(16, 255), width: Infinity, height: 2 }],
    ['negative both (product matches)', { data: grey(16, 255), width: -2, height: -2 }],
    ['negative one', { data: grey(16, 255), width: 2, height: -2 }],
    ['fractional (product matches)', { data: grey(20, 255), width: 2.5, height: 2 }],
    ['fractional < 1', { data: grey(1, 255), width: 0.5, height: 0.5 }],
    ['all black 64x64', { data: grey(64 * 64 * 4, 0), width: 64, height: 64 }],
    ['all white 64x64', { data: grey(64 * 64 * 4, 255), width: 64, height: 64 }],
    ['all transparent 64x64', { data: new Uint8ClampedArray(64 * 64 * 4), width: 64, height: 64 }],
    ['1 x 4096 strip', { data: grey(4096 * 4, 255), width: 1, height: 4096 }],
    ['4096 x 1 strip', { data: grey(4096 * 4, 0), width: 4096, height: 1 }],
    ['checkerboard 63x63', { data: (() => { const d = grey(63 * 63 * 4, 0); for (let i = 0; i < 63 * 63; i++) if ((i + Math.floor(i / 63)) % 2) d.fill(255, i * 4, i * 4 + 3); return d; })(), width: 63, height: 63 }],
    ['data is a plain array', { data: [1, 2, 3, 4] as unknown as Uint8ClampedArray, width: 1, height: 1 }],
    ['data is missing', { data: undefined as unknown as Uint8ClampedArray, width: 4, height: 4 }],
  ];

  it.each(frames)('%s: null or a plain Error, never text, bounded time', (label, frame) => {
    const t0 = performance.now();
    let text: string | null = null;
    let threw: string | null = null;
    try {
      text = decoder.decode(frame);
    } catch (e) {
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(QrExchangeError);
      threw = e instanceof Error ? e.name : 'non-error';
    }
    expect(text, label).toBeNull();
    expect(performance.now() - t0, label).toBeLessThan(2000);
    frameBoundary[label] = threw === null ? 'null' : `throws ${threw}`;
  });

  it('a large blank frame is rejected in bounded time and memory (2000 x 2000 white)', () => {
    const t0 = performance.now();
    const frame: Frame = { data: grey(2000 * 2000 * 4, 255), width: 2000, height: 2000 };
    expect(decoder.decode(frame)).toBeNull();
    evidence['blank2000x2000Ms'] = Math.round(performance.now() - t0);
    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  it('seeded random malformed frames: null or Error only, never text', () => {
    const rng = new Rng(mixSeed(BOUNDARY_SEED, 11));
    const dimPool = [0, 1, 2, 3, 7, 8, 21, 29, 63, 64, 65, 100, -1, -8, 0.5, 2.5, Number.NaN, Infinity, 1e6, 2 ** 31];
    let nulls = 0, errors = 0, texts = 0;
    for (let i = 0; i < FRAME_FUZZ_CASES; i++) {
      const w = rng.chance(0.7) ? rng.int(80) : rng.pick(dimPool);
      const h = rng.chance(0.7) ? rng.int(80) : rng.pick(dimPool);
      const exact = Number.isFinite(w) && Number.isFinite(h) && w >= 0 && h >= 0 && Math.abs(w * h) < 20_000;
      const len = exact && rng.chance(0.8) ? Math.floor(w * h * 4) : rng.int(5000);
      const data = new Uint8ClampedArray(len);
      const mode = rng.int(4);
      for (let k = 0; k < len; k++) data[k] = mode === 0 ? rng.int(256) : mode === 1 ? 255 : mode === 2 ? (k >> 2) % 2 * 255 : (Math.floor(k / 32) % 2) * 255;
      try {
        const out = decoder.decode({ data, width: w, height: h });
        if (out === null) nulls++; else texts++;
      } catch (e) {
        expect(e).toBeInstanceOf(Error);
        errors++;
      }
    }
    evidence['frameFuzz'] = { cases: FRAME_FUZZ_CASES, nulls, errors, texts };
    expect(texts).toBe(0);
  });

  it('valid QR frame decodes; the same pixels with a wrong width/height stride never decode to different text', () => {
    expect(decoder.decode(qrFrame)).toBe(source.text);
    for (const dw of [-3, -1, 1, 2, 7]) {
      const w = qrFrame.width + dw;
      const out = (() => { try { return decoder.decode({ data: qrFrame.data, width: w, height: qrFrame.height }); } catch { return null; } })();
      expect(out === null || out === source.text).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Seeded header-parser fuzz
// ---------------------------------------------------------------------------------------------------------------------

describe('imageHeaderDimensions seeded fuzz', () => {
  it('round-trips declared dimensions for every format and survives mutation and random bytes', () => {
    const rng = new Rng(mixSeed(BOUNDARY_SEED, 21));
    const interesting = [1, 2, 7, 16, 100, 400, 640, 1599, 1600, 1601, 4096, 6324, 6325, 8000, 16_000, 16_383, 16_384, 32_767, 65_535, 65_536, 1 << 24, 2 ** 31, 2 ** 32 - 1];
    let roundTrips = 0, mutated = 0, random = 0, nulls = 0, undef = 0, dims = 0;
    const t0 = performance.now();
    for (let i = 0; i < HEADER_FUZZ_CASES; i++) {
      const fmt = rng.pick(FORMATS);
      const max = FIELD_MAX[fmt];
      const pick = (): number => Math.max(1, Math.min(max, rng.chance(0.6) ? rng.pick(interesting) : 1 + rng.int(Math.min(max, 100_000))));
      const w = pick(), h = pick();
      const full = buildHeader(fmt, w, h);
      const got = imageHeaderDimensions(full);
      expect(got, `${fmt} ${String(w)}x${String(h)}`).toEqual({ width: w, height: h });
      roundTrips++;
      // mutate 1..4 bytes, maybe truncate, maybe append junk
      const m = Uint8Array.from(full);
      for (let k = rng.int(4) + 1; k > 0; k--) m[rng.int(m.length)] = rng.int(256);
      const trunc = rng.chance(0.3) ? m.subarray(0, rng.int(m.length + 1)) : m;
      for (const input of [trunc, randomBytes(rng.int(1 << 30), rng.int(80)), (() => { const b = randomBytes(rng.int(1 << 30), 40 + rng.int(40)); b.set(full.subarray(0, 4), 0); return b; })()]) {
        const out = imageHeaderDimensions(input);
        if (out === null) nulls++;
        else if (out === undefined) undef++;
        else {
          dims++;
          expect(Number.isInteger(out.width) && Number.isInteger(out.height) && out.width > 0 && out.height > 0 && out.width <= 2 ** 32 && out.height <= 2 ** 32).toBe(true);
        }
      }
      mutated++; random += 2;
    }
    const ms = Math.round(performance.now() - t0);
    evidence['headerFuzz'] = { seed: `0x${mixSeed(BOUNDARY_SEED, 21).toString(16)}`, roundTrips, mutated, random, nulls, undefined: undef, dims, ms };
    expect(roundTrips).toBe(HEADER_FUZZ_CASES);
  }, TEST_TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------------
// Seeded end-to-end fuzz
// ---------------------------------------------------------------------------------------------------------------------

const MIME_POOL: readonly unknown[] = [
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'IMAGE/PNG', 'image/heic', 'image/bmp', 'image/x-icon',
  'image/svg+xml', 'IMAGE/SVG+XML', 'image/svg+xml;x', 'text/plain', '', 'image/', 'application/pdf', null, undefined, 7, 'image/ png',
];
const SIZE_POOL: readonly unknown[] = [
  1, 2, 100, 1000, 65_536, MAX_IMAGE_BYTES - 1, MAX_IMAGE_BYTES, MAX_IMAGE_BYTES + 1, 2 ** 31, Number.MAX_SAFE_INTEGER, 2 ** 53,
  0, -1, Number.NaN, Infinity, -Infinity, 1.5, '1000', null, undefined, {},
];
const DIM_POOL: readonly number[] = [
  1, 1, 2, 16, 100, 400, 640, 1599, 1600, 1601, 4096, 6324, 6325, 8000, 8001, 16_000, 40_000_000, 40_000_001, 2 ** 31, 2 ** 32, 1e9,
  Number.MAX_SAFE_INTEGER, 1e300, Infinity, 0, -1, Number.NaN, -Infinity, 0.5, 1e-9,
];
const DECODERS: readonly DecoderKind[] = ['null', 'text', 'text', 'text', 'empty', 'oversize', 'throws', 'real-qr', 'real-noise'];
const DETECTORS: readonly EnvSpec['detector'][] = ['absent', 'absent', 'absent', 'empty', 'text', 'oversize', 'reject', 'unsupported'];
const ABORT_STEPS: readonly AbortStep[] = ['header', 'bitmap', 'detect', 'draw', 'getImageData', 'decode'];
const MAXDIMS: readonly (number | undefined)[] = [undefined, undefined, undefined, 1, 8, 64, 1600, 4096];

function genCase(rng: Rng): CaseSpec {
  const mime = rng.chance(0.75) ? rng.pick(MIME_POOL.slice(0, 9)) : rng.pick(MIME_POOL);
  const size = rng.chance(0.7) ? rng.pick([1000, 1000, 65_536, 5_000_000, MAX_IMAGE_BYTES]) : rng.pick(SIZE_POOL);
  const fmt = rng.pick(FORMATS);
  const max = FIELD_MAX[fmt];
  const dimFor = (): number => Math.max(rng.chance(0.1) ? 0 : 1, Math.min(max, rng.chance(0.7) ? rng.pick(DIM_POOL.filter((d) => Number.isInteger(d) && d >= 0)) : 1 + rng.int(2000)));
  const headerRoll = rng.float();
  const header: HeaderSpec = headerRoll < 0.4 ? { kind: 'none' }
    : headerRoll < 0.75 ? { kind: 'valid', fmt, w: dimFor(), h: dimFor() }
    : headerRoll < 0.85 ? { kind: 'truncated', fmt, w: dimFor(), h: dimFor(), cut: rng.int(48) }
    : headerRoll < 0.92 ? { kind: 'random', len: rng.int(100), seed: rng.int(1 << 30) }
    : headerRoll < 0.97 ? { kind: 'sig-prefix', fmt, len: 12 + rng.int(60), seed: rng.int(1 << 30) }
    : rng.chance(0.5) ? { kind: 'slice-rejects' } : { kind: 'slice-throws' };
  const abortRoll = rng.float();
  const env: EnvSpec = {
    bitmap: rng.chance(0.85) ? 'ok' : rng.pick(['reject', 'throw', 'absent'] as const),
    bitmapW: rng.chance(0.55) ? 1 + rng.int(4000) : rng.pick(DIM_POOL),
    bitmapH: rng.chance(0.55) ? 1 + rng.int(4000) : rng.pick(DIM_POOL),
    document: rng.chance(0.93),
    context: rng.chance(0.9) ? 'ok' : rng.pick(['null', 'draw-throws', 'getimagedata-throws'] as const),
    detector: rng.pick(DETECTORS),
    decoder: rng.pick(DECODERS),
    abortAt: abortRoll < 0.12 ? rng.pick(ABORT_STEPS) : null,
    preAbort: abortRoll >= 0.12 && abortRoll < 0.15,
  };
  return { mime, size, header, env, maxBytes: rng.chance(0.1) ? rng.pick([1, 1024, 65_536, MAX_IMAGE_BYTES * 2]) : undefined, maxDim: rng.pick(MAXDIMS) };
}

describe(`decodeQrImage seeded end-to-end fuzz (${FULL ? '25,000' : '500'} cases)`, () => {
  it('every case ends in text | null | a documented QrExchangeError, with resources released and sizes bounded', async () => {
    const rng = new Rng(BOUNDARY_SEED);
    const stats = { cases: 0, text: 0, null: 0, byCode: {} as Record<string, number>, raw: 0, bitmapCalls: 0, canvases: 0, metadataRefusals: 0, headerBombRefusals: 0, aborts: 0, maxCanvasPixels: 0, maxCanvasSide: 0 };
    const heap0 = process.memoryUsage();
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    for (let i = 0; i < FUZZ_CASES; i++) {
      const c = genCase(rng);
      const label = `case ${String(i)} (seed 0x${BOUNDARY_SEED.toString(16)})`;
      const r = await run(c);
      checkInvariants(c, r, label);
      stats.cases++;
      stats.bitmapCalls += r.probe.bitmapCalls;
      stats.canvases += r.probe.canvases.length;
      for (const [w, h] of r.probe.imageDataRequests) {
        stats.maxCanvasPixels = Math.max(stats.maxCanvasPixels, w * h);
        stats.maxCanvasSide = Math.max(stats.maxCanvasSide, w, h);
      }
      const o = r.outcome;
      if (isEarlyBadOptions(c, o)) { stats.byCode['BAD_INPUT'] = (stats.byCode['BAD_INPUT'] ?? 0) + 1; continue; }
      if (o.k === 'text') stats.text++;
      else if (o.k === 'null') stats.null++;
      else if (o.k === 'raw') stats.raw++;
      else {
        stats.byCode[o.code] = (stats.byCode[o.code] ?? 0) + 1;
        if (o.code === 'ABORTED') stats.aborts++;
      }
      // metadata gates are exact (these codes are pinned by readers.test.ts)
      const verdict = metadataVerdict(c);
      if (verdict !== null) {
        stats.metadataRefusals++;
        if (c.env.preAbort) expect(['ABORTED', verdict], `${label}: metadata verdict`).toContain((o as { code: string }).code);
        else expect(o, `${label}: metadata verdict`).toEqual({ k: 'qr', code: verdict });
        expect(r.probe.bitmapCalls, label).toBe(0);
      }
      if (verdict === null && !c.env.preAbort && c.env.abortAt === null && c.header.kind === 'valid' && c.header.w * c.header.h > MAX_IMAGE_PIXELS && c.env.bitmap !== 'absent' && sizeOk(c.size) && c.size >= (headerBytes(c.header)?.length ?? Infinity)) {
        stats.headerBombRefusals++;
        // TOO_LARGE on main; PR #890 may report BAD_INPUT for some hostile headers. Either way refused, never decoded.
        expect(['TOO_LARGE', 'BAD_INPUT'], `${label}: bomb header`).toContain((o as { code: string }).code);
        expect(o.k, `${label}: bomb header`).toBe('qr');
      }
      // a clean accepted case yields exactly what the decoder/detector produced
      if (verdict === null && c.env.abortAt === null && !c.env.preAbort && c.header.kind === 'none' && c.env.bitmap === 'ok' && c.env.document && c.env.context === 'ok'
        && c.env.bitmapW > 0 && c.env.bitmapH > 0 && c.env.bitmapW * c.env.bitmapH <= MAX_IMAGE_PIXELS && c.env.detector === 'absent' && c.env.decoder === 'text') {
        expect(o, label).toEqual({ k: 'text', text: DECODER_TEXT });
      }
    }
    const ms = Math.round(performance.now() - t0);
    const cpu = process.cpuUsage(cpu0);
    const mem = process.memoryUsage();
    evidence['fuzz'] = {
      seed: `0x${BOUNDARY_SEED.toString(16)}`, tier: FULL ? 'full' : 'fast', ...stats, rawEscapesTotal: rawEscapes,
      durationMs: ms, cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000),
      heapUsedDeltaMb: Math.round((mem.heapUsed - heap0.heapUsed) / 1e5) / 10, rssMb: Math.round(mem.rss / 1e5) / 10,
    };
    expect(stats.cases).toBe(FUZZ_CASES);
    expect(stats.maxCanvasPixels).toBeLessThanOrEqual(4096 * 4096);
    expect(stats.metadataRefusals).toBeGreaterThan(0);
    expect(stats.text).toBeGreaterThan(0);
    expect(stats.aborts).toBeGreaterThan(0);
  }, TEST_TIMEOUT);
});

// ---------------------------------------------------------------------------------------------------------------------
// Repeated decode: memory trend
// ---------------------------------------------------------------------------------------------------------------------

describe('repeated decodeQrImage: no resource or memory growth trend', () => {
  it(`${String(MEMORY_ITERATIONS)} real decodes of a 452px QR through the fake platform leave bitmaps closed, canvases empty and heap flat`, async () => {
    let gc: (() => void) | undefined;
    try {
      setFlagsFromString('--expose-gc');
      gc = runInNewContext('gc') as () => void;
    } catch { gc = undefined; }
    const snapshot = () => {
      gc?.(); gc?.();
      const m = process.memoryUsage();
      return { heapUsedMb: Math.round(m.heapUsed / 1e5) / 10, arrayBuffersMb: Math.round(m.arrayBuffers / 1e5) / 10, rssMb: Math.round(m.rss / 1e5) / 10 };
    };
    const c = baseCase({}, { decoder: 'real-qr', detector: 'absent' });
    let created = 0, closed = 0, openCanvases = 0, wrong = 0;
    const samples: ReturnType<typeof snapshot>[] = [];
    const warm = Math.min(20, Math.floor(MEMORY_ITERATIONS / 4));
    for (let i = 0; i < MEMORY_ITERATIONS; i++) {
      const r = await run(c);
      created += r.probe.bitmapsCreated;
      closed += r.probe.bitmapsClosed;
      openCanvases += r.probe.canvases.filter((k) => k.width !== 0 || k.height !== 0).length;
      if (!(r.outcome.k === 'text' && r.outcome.text === source.text)) wrong++;
      if (i === warm - 1 || i === Math.floor(MEMORY_ITERATIONS / 2) - 1 || i === MEMORY_ITERATIONS - 1) samples.push(snapshot());
    }
    expect(wrong).toBe(0);
    expect(created).toBe(MEMORY_ITERATIONS);
    expect(closed).toBe(created);
    expect(openCanvases).toBe(0);
    const first = samples[0]!, last = samples[samples.length - 1]!;
    const growthMb = Math.round((last.heapUsedMb + last.arrayBuffersMb - first.heapUsedMb - first.arrayBuffersMb) * 10) / 10;
    evidence['memoryTrend'] = { iterations: MEMORY_ITERATIONS, gcAvailable: gc !== undefined, warmupIterations: warm, samples, heapPlusArrayBuffersGrowthMb: growthMb, bitmapsCreated: created, bitmapsClosed: closed };
    // 24 MB is far above allocator noise for a flat loop and far below a per-iteration frame leak (452x452x4 = 0.8 MB each).
    if (gc !== undefined) expect(growthMb).toBeLessThan(24);
  }, TEST_TIMEOUT);
});

afterAll(() => {
  if (!FULL) return;
  const outDir = process.env['QR_OPTICAL_EVIDENCE_DIR'] ?? fileURLToPath(new URL('../../../docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/optical/', import.meta.url));
  mkdirSync(outDir, { recursive: true });
  const json = {
    schema: 'gp-qr-optical-boundary/1',
    note: 'decodeQrImage and jsQR frame boundary against fake platform objects. Not a browser or device test.',
    generatedAt: new Date().toISOString(),
    tier: 'full',
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    baseSeed: `0x${BOUNDARY_SEED.toString(16)}`,
    limits: { MAX_IMAGE_BYTES, MAX_IMAGE_DIM, MAX_IMAGE_PIXELS, HEADER_PROBE_BYTES, MAX_SCAN_TEXT_LEN },
    fuzzCases: FUZZ_CASES,
    headerFuzzCases: HEADER_FUZZ_CASES,
    frameFuzzCases: FRAME_FUZZ_CASES,
    ...evidence,
  };
  writeFileSync(join(outDir, 'boundary-results.json'), `${JSON.stringify(json, null, 2)}\n`);
});
