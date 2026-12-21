// Focused optical boundary suite reconciled from PR #943 against #1033 reader behavior:
// - DEF-A-1 fixed: platform draw/getImageData/decoder faults map to QrExchangeError('SCAN_FAILED'), never raw errors.
// - DEF-A-2 / F-D-03 fixed: invalid maxBytes/maxDim (NaN, <=0, non-integer, above max) fail closed with BAD_INPUT.
// - DEF-A-3 fixed: loadJsQrDecoder filters empty and oversize results to null.
// - Non-finite decoded bitmap dimensions fail closed with SCAN_FAILED.
// - Header reads: #1033 arms direct RGB/RGBA PNG readback (pngFrame.ts) when the PNG header matches 8-bit
//   non-interlaced RGB/RGBA. If header.length !== size (e.g., a truncated synthetic header or a file larger than
//   HEADER_PROBE_BYTES), readPng issues a second slice(0, size) read (2 reads total). Small complete RGB/RGBA
//   PNGs reuse the single probe read and decode without createImageBitmap or canvas.
import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { MAX_SCAN_TEXT_LEN } from './camera.js';
import { QrExchangeError } from './errors.js';
import { qrMatrix } from './generate.js';
import {
  HEADER_PROBE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIM,
  MAX_IMAGE_PIXELS,
  decodeQrImage,
  imageHeaderDimensions,
  loadJsQrDecoder,
  type BarcodeDetectorCtorLike,
  type Canvas2dLike,
  type DecodeImageEnv,
  type Frame,
  type ImageFileLike,
  type QrFrameDecoder,
} from './readers.js';

const DECODER_TEXT = 'decoded-by-fake';
const QR_TEXT = 'ghostpay:optical-boundary-synthetic';
const VALID_CODES = new Set(['BAD_INPUT', 'TOO_LARGE', 'SCAN_FAILED', 'ABORTED']);

type AbortStep = 'header' | 'bitmap' | 'detect' | 'draw' | 'getImageData' | 'decode';
type DecoderKind = 'null' | 'text' | 'empty' | 'oversize' | 'throws' | 'real-qr';
type Fmt = 'png' | 'gif' | 'jpeg' | 'webp-vp8x' | 'webp-vp8l' | 'webp-vp8';

const FORMATS: readonly Fmt[] = ['png', 'gif', 'jpeg', 'webp-vp8x', 'webp-vp8l', 'webp-vp8'];
const MIME_OF: Readonly<Record<Fmt, string>> = {
  png: 'image/png',
  gif: 'image/gif',
  jpeg: 'image/jpeg',
  'webp-vp8x': 'image/webp',
  'webp-vp8l': 'image/webp',
  'webp-vp8': 'image/webp',
};
const FIELD_MAX: Readonly<Record<Fmt, number>> = {
  png: 0xffff_ffff,
  gif: 0xffff,
  jpeg: 0xffff,
  'webp-vp8x': 1 << 24,
  'webp-vp8l': 1 << 14,
  'webp-vp8': (1 << 14) - 1,
};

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

type HeaderSpec =
  | { kind: 'none' }
  | { kind: 'valid'; fmt: Fmt; w: number; h: number }
  | { kind: 'raw'; bytes: Uint8Array }
  | { kind: 'slice-rejects' }
  | { kind: 'slice-throws' };

interface CaseSpec {
  mime: unknown;
  size: unknown;
  header: HeaderSpec;
  env: EnvSpec;
  maxBytes: number | undefined;
  maxDim: number | undefined;
}

type Outcome = { k: 'text'; text: string } | { k: 'null' } | { k: 'qr'; code: string };

const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number): number[] => [n & 255, (n >>> 8) & 255];
const le24 = (n: number): number[] => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const asc = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const riff = (chunk: string, body: number[]): number[] => [
  ...asc('RIFF'),
  0,
  0,
  0,
  0,
  ...asc('WEBP'),
  ...asc(chunk),
  ...le24(body.length),
  0,
  ...body,
];

function buildHeader(fmt: Fmt, w: number, h: number, pngColorType = 6, pngInterlace = 0): Uint8Array {
  switch (fmt) {
    case 'png':
      return Uint8Array.from([
        0x89,
        ...asc('PNG\r\n\x1a\n'),
        0,
        0,
        0,
        13,
        ...asc('IHDR'),
        ...be32(w),
        ...be32(h),
        8,
        pngColorType,
        0,
        0,
        pngInterlace,
      ]);
    case 'gif':
      return Uint8Array.from([...asc('GIF89a'), ...le16(w), ...le16(h), 0, 0, 0]);
    case 'jpeg':
      return Uint8Array.from([
        0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
        0xff, 0xc0, 0, 17, 8, (h >>> 8) & 255, h & 255, (w >>> 8) & 255, w & 255,
        3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
      ]);
    case 'webp-vp8x':
      return Uint8Array.from(riff('VP8X', [0, 0, 0, 0, ...le24(w - 1), ...le24(h - 1)]));
    case 'webp-vp8l': {
      const bits = ((w - 1) | ((h - 1) << 14)) >>> 0;
      return Uint8Array.from(riff('VP8L', [0x2f, bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255]));
    }
    case 'webp-vp8':
      return Uint8Array.from(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, ...le16(w), ...le16(h)]));
  }
}

function pngChunk(name: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(name), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), out.length - 4);
  return out;
}

function renderQrFrame(text: string, scale = 4): Frame {
  const m = qrMatrix(text, 'M');
  const q = 4;
  const side = (m.size + q * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let r = 0; r < m.size; r++) {
    for (let c = 0; c < m.size; c++) {
      if (!m.dark[r * m.size + c]) continue;
      for (let y = 0; y < scale; y++) {
        for (let x = 0; x < scale; x++) {
          const i = (((r + q) * scale + y) * side + (c + q) * scale + x) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
      }
    }
  }
  return { data, width: side, height: side };
}

function renderQrPng(text: string): Uint8Array<ArrayBuffer> {
  const m = qrMatrix(text, 'M');
  const q = 4;
  const scale = 4;
  const side = (m.size + q * 2) * scale;
  const stride = 1 + side * 3;
  const raw = new Uint8Array(stride * side).fill(255);
  for (let y = 0; y < side; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < side; x++) {
      const col = Math.floor(x / scale) - q;
      const row = Math.floor(y / scale) - q;
      if (col >= 0 && row >= 0 && col < m.size && row < m.size && m.dark[row * m.size + col]) {
        raw.fill(0, y * stride + 1 + x * 3, y * stride + 4 + x * 3);
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(side, 0);
  ihdr.writeUInt32BE(side, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Uint8Array.from(
    Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(raw)),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
}

const qrFrame = renderQrFrame(QR_TEXT);
let cachedDecoder: Promise<QrFrameDecoder> | undefined;
const getDecoder = (): Promise<QrFrameDecoder> => (cachedDecoder ??= loadJsQrDecoder());

function makeDecoder(kind: DecoderKind, realDecoder: QrFrameDecoder, probe: Probe, trigger: (s: AbortStep) => void): QrFrameDecoder {
  return {
    decode: (frame) => {
      probe.decodeCalls++;
      trigger('decode');
      switch (kind) {
        case 'null':
          return null;
        case 'text':
          return DECODER_TEXT;
        case 'empty':
          return '';
        case 'oversize':
          return 'x'.repeat(MAX_SCAN_TEXT_LEN + 1);
        case 'throws':
          throw new Error('decoder failure');
        case 'real-qr':
          return realDecoder.decode(frame);
      }
    },
  };
}

function makeEnv(
  spec: EnvSpec,
  ac: AbortController,
  realDecoder: QrFrameDecoder,
): { env: DecodeImageEnv; probe: Probe; decoder: QrFrameDecoder } {
  const probe: Probe = {
    bitmapCalls: 0,
    bitmapsCreated: 0,
    bitmapsClosed: 0,
    canvases: [],
    imageDataRequests: [],
    detectCalls: 0,
    decodeCalls: 0,
    abortFired: false,
  };
  const trigger = (step: AbortStep): void => {
    if (spec.abortAt === step) {
      probe.abortFired = true;
      ac.abort();
    }
  };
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
            if (spec.decoder === 'real-qr') return qrFrame;
            return { data: new Uint8ClampedArray(0), width: w, height: h };
          },
        };
      },
    };
    probe.canvases.push(canvas);
    return canvas;
  };
  const detector: BarcodeDetectorCtorLike | undefined =
    spec.detector === 'absent'
      ? undefined
      : class {
          static getSupportedFormats(): Promise<readonly string[]> {
            return Promise.resolve(spec.detector === 'unsupported' ? ['ean_13'] : ['qr_code']);
          }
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
    ...(spec.bitmap === 'absent'
      ? {}
      : {
          createImageBitmap: () => {
            probe.bitmapCalls++;
            trigger('bitmap');
            if (spec.bitmap === 'throw') throw new Error('createImageBitmap sync failure');
            if (spec.bitmap === 'reject') return Promise.reject(new Error('createImageBitmap failure'));
            probe.bitmapsCreated++;
            return Promise.resolve({
              width: spec.bitmapW,
              height: spec.bitmapH,
              close: () => {
                probe.bitmapsClosed++;
              },
            });
          },
        }),
    ...(detector === undefined ? {} : { BarcodeDetector: detector }),
    ...(spec.document ? { document: { createElement: () => makeCanvas() } } : {}),
  };
  return { env, probe, decoder: makeDecoder(spec.decoder, realDecoder, probe, trigger) };
}

function defaultSpec(over: Partial<EnvSpec> = {}): EnvSpec {
  return {
    bitmap: 'ok',
    bitmapW: 400,
    bitmapH: 300,
    document: true,
    context: 'ok',
    detector: 'absent',
    decoder: 'text',
    abortAt: null,
    preAbort: false,
    ...over,
  };
}

function baseCase(over: Partial<CaseSpec> = {}, envOver: Partial<EnvSpec> = {}): CaseSpec {
  return {
    mime: 'image/png',
    size: 1000,
    header: { kind: 'none' },
    env: defaultSpec(envOver),
    maxBytes: undefined,
    maxDim: undefined,
    ...over,
  };
}

function makeFile(type: unknown, size: unknown, header: HeaderSpec, onSlice: (start: number, end: number) => void): ImageFileLike {
  const file: Record<string, unknown> = { size, type };
  if (header.kind === 'slice-rejects') {
    file['slice'] = (start = 0, end = 0) => ({
      arrayBuffer: () => {
        onSlice(start, end);
        return Promise.reject(new Error('read failed'));
      },
    });
  } else if (header.kind === 'slice-throws') {
    file['slice'] = (start = 0, end = 0) => {
      onSlice(start, end);
      throw new Error('slice failed');
    };
  } else if (header.kind === 'valid' || header.kind === 'raw') {
    const bytes = header.kind === 'valid' ? buildHeader(header.fmt, header.w, header.h) : header.bytes;
    file['slice'] = (start = 0, end = bytes.length) => ({
      arrayBuffer: () => {
        onSlice(start, end);
        return Promise.resolve(Uint8Array.from(bytes.subarray(start, end)).buffer);
      },
    });
  }
  return file as unknown as ImageFileLike;
}

async function run(c: CaseSpec): Promise<{ outcome: Outcome; probe: Probe; headerReads: number; slices: [number, number][] }> {
  const realDecoder = await getDecoder();
  const ac = new AbortController();
  const { env, probe, decoder } = makeEnv(c.env, ac, realDecoder);
  let headerReads = 0;
  const slices: [number, number][] = [];
  const file = makeFile(c.mime, c.size, c.header, (start, end) => {
    headerReads++;
    slices.push([start, end]);
    if (c.env.abortAt === 'header') {
      probe.abortFired = true;
      ac.abort();
    }
  });
  if (c.env.preAbort) ac.abort();
  let outcome: Outcome;
  try {
    const text = await decodeQrImage(file, {
      env,
      decoder,
      signal: ac.signal,
      ...(c.maxBytes === undefined ? {} : { maxBytes: c.maxBytes }),
      ...(c.maxDim === undefined ? {} : { maxDim: c.maxDim }),
    });
    outcome = text === null ? { k: 'null' } : { k: 'text', text };
  } catch (e) {
    if (!(e instanceof QrExchangeError)) throw e;
    outcome = { k: 'qr', code: e.code };
  }
  return { outcome, probe, headerReads, slices };
}

function assertInvariants(c: CaseSpec, r: { outcome: Outcome; probe: Probe }, label: string): void {
  if (r.outcome.k === 'qr') expect(VALID_CODES.has(r.outcome.code), `${label}: undocumented code`).toBe(true);
  if (r.outcome.k === 'text') {
    expect(r.outcome.text.length, label).toBeGreaterThan(0);
    expect(r.outcome.text.length, label).toBeLessThanOrEqual(MAX_SCAN_TEXT_LEN);
  }
  expect(r.probe.bitmapsClosed, `${label}: bitmap leak`).toBe(r.probe.bitmapsCreated);
  for (const canvas of r.probe.canvases) expect([canvas.width, canvas.height], `${label}: canvas not emptied`).toEqual([0, 0]);
  const dim = c.maxDim ?? MAX_IMAGE_DIM;
  for (const [w, h] of r.probe.imageDataRequests) {
    expect(w, label).toBeGreaterThanOrEqual(1);
    expect(h, label).toBeGreaterThanOrEqual(1);
    expect(w, `${label}: canvas width`).toBeLessThanOrEqual(dim);
    expect(h, `${label}: canvas height`).toBeLessThanOrEqual(dim);
  }
}

describe('decodeQrImage boundary: strict options, MIME and file size', () => {
  it('rejects null options and out-of-range maxBytes/maxDim with BAD_INPUT before touching the file or platform', async () => {
    const realDecoder = await getDecoder();
    const { env, probe } = makeEnv(defaultSpec(), new AbortController(), realDecoder);
    let slices = 0;
    const file: ImageFileLike = {
      type: 'image/png',
      size: 1000,
      slice: () => {
        slices++;
        return { arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
      },
    };
    await expect(decodeQrImage(file, null as never)).rejects.toMatchObject({ code: 'BAD_INPUT' });
    for (const badBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, MAX_IMAGE_BYTES + 1, MAX_IMAGE_BYTES * 2]) {
      const r = await run(baseCase({ maxBytes: badBytes, header: { kind: 'valid', fmt: 'png', w: 100, h: 100 } }));
      expect(r.outcome, `maxBytes=${String(badBytes)}`).toEqual({ k: 'qr', code: 'BAD_INPUT' });
      expect(r.headerReads).toBe(0);
      expect(r.probe.bitmapCalls).toBe(0);
    }
    for (const badDim of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, MAX_IMAGE_DIM + 1, 4096]) {
      const r = await run(baseCase({ maxDim: badDim, header: { kind: 'valid', fmt: 'png', w: 100, h: 100 } }));
      expect(r.outcome, `maxDim=${String(badDim)}`).toEqual({ k: 'qr', code: 'BAD_INPUT' });
      expect(r.headerReads).toBe(0);
      expect(r.probe.bitmapCalls).toBe(0);
    }
    await expect(decodeQrImage(file, { env, maxBytes: MAX_IMAGE_BYTES * 50 })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    expect(slices).toBe(0);
    expect(probe.bitmapCalls).toBe(0);
  });

  it('enforces file size bounds and maxBytes before header reads or bitmap decoding', async () => {
    const cases: readonly (readonly [unknown, string])[] = [
      [1, 'ok'],
      [MAX_IMAGE_BYTES, 'ok'],
      [MAX_IMAGE_BYTES + 1, 'TOO_LARGE'],
      [0, 'BAD_INPUT'],
      [-1, 'BAD_INPUT'],
      [1.5, 'BAD_INPUT'],
      [Number.NaN, 'BAD_INPUT'],
      [Infinity, 'BAD_INPUT'],
      [Number.MAX_SAFE_INTEGER + 1, 'BAD_INPUT'],
      [undefined, 'BAD_INPUT'],
      [null, 'BAD_INPUT'],
      ['1000', 'BAD_INPUT'],
      [10n, 'BAD_INPUT'],
    ];
    for (const [size, expected] of cases) {
      const c = baseCase({ size });
      const r = await run(c);
      const sizeLabel = typeof size === 'number' || typeof size === 'string' ? String(size) : typeof size;
      assertInvariants(c, r, `size=${sizeLabel}`);
      if (expected === 'ok') expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
      else {
        expect(r.outcome).toEqual({ k: 'qr', code: expected });
        expect(r.probe.bitmapCalls).toBe(0);
      }
    }
    const capped = await run(baseCase({ size: 2048, maxBytes: 1024 }));
    expect(capped.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
    expect(capped.probe.bitmapCalls).toBe(0);
  });

  it('refuses SVG and malformed MIME types before decoding, and accepts valid raster MIME types', async () => {
    const refused: readonly unknown[] = [
      'image/svg+xml', 'IMAGE/SVG+XML', 'image/svg+xml;charset=utf-8', 'image/svg+xml ', ' image/png', 'image/png ',
      'text/plain', 'text/html', 'application/pdf', 'application/octet-stream', 'video/mp4', 'image/', 'image', '',
      'image/ png', 'image/\u0000png', 'image/png\n', 'image/--', 123, null, undefined, {}, ['image/png'],
    ];
    for (const mime of refused) {
      const c = baseCase({ mime });
      const r = await run(c);
      assertInvariants(c, r, `mime=${typeof mime === 'string' ? JSON.stringify(mime) : typeof mime}`);
      expect(r.outcome).toEqual({ k: 'qr', code: 'BAD_INPUT' });
      expect(r.probe.bitmapCalls).toBe(0);
    }
    for (const mime of ['image/png', 'IMAGE/JPEG', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/x-icon', 'image/bmp', 'image/tiff']) {
      const c = baseCase({ mime });
      const r = await run(c);
      assertInvariants(c, r, mime);
      expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    }
    const svgPng = await run(baseCase({ mime: 'image/svg+xml', header: { kind: 'valid', fmt: 'png', w: 10, h: 10 } }));
    expect(svgPng.outcome).toEqual({ k: 'qr', code: 'BAD_INPUT' });
    expect(svgPng.headerReads).toBe(0);
    expect(svgPng.probe.bitmapCalls).toBe(0);
    const realDecoder = await getDecoder();
    const { env } = makeEnv(defaultSpec(), new AbortController(), realDecoder);
    for (const bad of [undefined, null, 5, 'image/png', true]) {
      await expect(decodeQrImage(bad as never, { env })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    }
  });
});

describe('decodeQrImage boundary: decoded bitmap dimensions', () => {
  const table: readonly (readonly [number, number, string])[] = [
    [1, 1, 'ok'], [400, 300, 'ok'], [1600, 1600, 'ok'], [4096, 4096, 'ok'], [6324, 6324, 'ok'],
    [40_000_000, 1, 'ok'], [1, 40_000_000, 'ok'], [8000, 5000, 'ok'], [0.5, 0.5, 'ok'], [1599.5, 3.3, 'ok'],
    [6325, 6325, 'TOO_LARGE'], [40_000_001, 1, 'TOO_LARGE'], [8001, 5000, 'TOO_LARGE'], [8000, 5001, 'TOO_LARGE'],
    [2 ** 31, 2, 'TOO_LARGE'], [2 ** 32, 2 ** 32, 'TOO_LARGE'], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 'TOO_LARGE'],
    [1e300, 1e300, 'TOO_LARGE'],
    [0, 10, 'SCAN_FAILED'], [10, 0, 'SCAN_FAILED'], [0, 0, 'SCAN_FAILED'], [-1, 10, 'SCAN_FAILED'], [10, -1, 'SCAN_FAILED'],
    [Number.NaN, 10, 'SCAN_FAILED'], [10, Number.NaN, 'SCAN_FAILED'], [Number.NaN, Number.NaN, 'SCAN_FAILED'],
    [Infinity, 10, 'SCAN_FAILED'], [10, Infinity, 'SCAN_FAILED'], [Infinity, Infinity, 'SCAN_FAILED'],
    [-Infinity, 10, 'SCAN_FAILED'], [Infinity, 0, 'SCAN_FAILED'],
  ];

  it.each(table)('bitmap %s x %s -> %s', async (w, h, expected) => {
    const c = baseCase({}, { bitmapW: w, bitmapH: h });
    const r = await run(c);
    assertInvariants(c, r, `${String(w)}x${String(h)}`);
    if (expected === 'ok') {
      expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
      expect(r.probe.canvases.length).toBe(1);
    } else {
      expect(r.outcome).toEqual({ k: 'qr', code: expected });
      expect(r.probe.canvases.length).toBe(0);
      expect(r.probe.decodeCalls).toBe(0);
    }
  });

  it('bounds canvas sides by every valid maxDim', async () => {
    expect(MAX_IMAGE_PIXELS).toBe(40_000_000);
    for (const maxDim of [undefined, 1, 8, 64, 800, MAX_IMAGE_DIM]) {
      for (const [w, h] of [[1, 1], [1, 9999], [9999, 1], [3000, 2000], [7, 5], [1600, 1600], [40_000_000, 1]] as const) {
        const c = baseCase({ maxDim }, { bitmapW: w, bitmapH: h });
        const r = await run(c);
        assertInvariants(c, r, `${String(w)}x${String(h)} maxDim=${String(maxDim)}`);
        expect(r.outcome.k).toBe('text');
      }
    }
  });
});

describe('decodeQrImage boundary: headers and #1033 PNG readback contract', () => {
  const bombSizes: readonly (readonly [number, number])[] = [
    [8001, 5000],
    [16_000, 16_000],
    [6325, 6325],
    [65_535, 65_535],
    [16_384, 16_384],
  ];

  it.each(FORMATS)('%s: declared decompression bombs are refused before createImageBitmap', async (fmt) => {
    const max = FIELD_MAX[fmt];
    for (const [w0, h0] of bombSizes) {
      const w = Math.min(w0, max);
      const h = Math.min(h0, max);
      if (w * h <= MAX_IMAGE_PIXELS) continue;
      const c = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w, h } });
      const r = await run(c);
      assertInvariants(c, r, `${fmt} ${String(w)}x${String(h)}`);
      expect(r.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
      expect(r.headerReads).toBe(1);
      expect(r.probe.bitmapCalls).toBe(0);
    }
    if (fmt === 'png') {
      for (const [w, h] of [[0xffff_ffff, 0xffff_ffff], [0xffff_ffff, 1], [1, 0xffff_ffff], [0x8000_0000, 2]] as const) {
        const c = baseCase({ mime: 'image/png', header: { kind: 'valid', fmt, w, h } });
        const r = await run(c);
        assertInvariants(c, r, `png ${String(w)}x${String(h)}`);
        expect(r.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
        expect(r.headerReads).toBe(1);
        expect(r.probe.bitmapCalls).toBe(0);
      }
    }
  });

  it.each(FORMATS)('%s: acceptable short header reconciles #1033 read count (PNG reads twice before fallback)', async (fmt) => {
    const c = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w: 400, h: 300 } });
    const r = await run(c);
    assertInvariants(c, r, fmt);
    expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    expect(r.probe.bitmapCalls).toBe(1);
    // Synthetic 29-byte RGBA PNG header has header.length !== size (1000), so #1033's readPng issues a second slice(0, size)
    // before bytes.length !== size yields undefined and falls back to createImageBitmap -> canvas.
    expect(r.headerReads).toBe(fmt === 'png' ? 2 : 1);
    if (fmt === 'webp-vp8x' || fmt === 'webp-vp8l') return;
    for (const [w, h] of [[0, 300], [400, 0], [0, 0]] as const) {
      const zero = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w, h } });
      const rz = await run(zero);
      assertInvariants(zero, rz, `${fmt} ${String(w)}x${String(h)}`);
      expect(rz.outcome).toEqual({ k: 'qr', code: 'SCAN_FAILED' });
      expect(rz.headerReads).toBe(1);
      expect(rz.probe.bitmapCalls).toBe(0);
    }
  });

  it('does not arm readPng for non-RGB/RGBA or interlaced PNG headers (single header read)', async () => {
    for (const [label, bytes] of [
      ['indexed colorType=3', buildHeader('png', 400, 300, 3, 0)],
      ['interlaced Adam7', buildHeader('png', 400, 300, 6, 1)],
    ] as const) {
      const c = baseCase({ mime: 'image/png', size: bytes.length, header: { kind: 'raw', bytes } });
      const r = await run(c);
      assertInvariants(c, r, label);
      expect(r.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
      expect(r.headerReads).toBe(1);
      expect(r.probe.bitmapCalls).toBe(1);
    }
  });

  it('decodes small (1 read) and large (2 reads) RGB PNG screenshots via pngFrame.ts without createImageBitmap or canvas', async () => {
    const smallBytes = renderQrPng(QR_TEXT);
    expect(smallBytes.length).toBeLessThanOrEqual(HEADER_PROBE_BYTES);
    const smallCase = baseCase(
      { mime: 'image/png', size: smallBytes.length, header: { kind: 'raw', bytes: smallBytes } },
      { bitmap: 'absent', document: false, decoder: 'real-qr' },
    );
    const rSmall = await run(smallCase);
    assertInvariants(smallCase, rSmall, 'small direct PNG');
    expect(rSmall.outcome).toEqual({ k: 'text', text: QR_TEXT });
    expect(rSmall.slices).toEqual([[0, smallBytes.length]]);
    expect(rSmall.probe.bitmapCalls).toBe(0);
    expect(rSmall.probe.canvases.length).toBe(0);

    const largeBytes = Uint8Array.from(
      Buffer.concat([
        smallBytes.subarray(0, 33),
        pngChunk('gpAY', new Uint8Array(HEADER_PROBE_BYTES)),
        smallBytes.subarray(33),
      ]),
    );
    expect(largeBytes.length).toBeGreaterThan(HEADER_PROBE_BYTES);
    const largeCase = baseCase(
      { mime: 'image/png', size: largeBytes.length, header: { kind: 'raw', bytes: largeBytes } },
      { bitmap: 'absent', document: false, decoder: 'real-qr' },
    );
    const rLarge = await run(largeCase);
    assertInvariants(largeCase, rLarge, 'large direct PNG');
    expect(rLarge.outcome).toEqual({ k: 'text', text: QR_TEXT });
    expect(rLarge.slices).toEqual([[0, HEADER_PROBE_BYTES], [0, largeBytes.length]]);
    expect(rLarge.probe.bitmapCalls).toBe(0);
    expect(rLarge.probe.canvases.length).toBe(0);
  });

  it('rejects a lying small header over an oversized decoded bitmap and closes the bitmap', async () => {
    for (const fmt of FORMATS) {
      const c = baseCase({ mime: MIME_OF[fmt], header: { kind: 'valid', fmt, w: 100, h: 100 } }, { bitmapW: 9000, bitmapH: 9000 });
      const r = await run(c);
      assertInvariants(c, r, fmt);
      expect(r.outcome).toEqual({ k: 'qr', code: 'TOO_LARGE' });
      expect(r.probe.bitmapCalls).toBe(1);
      expect(r.probe.bitmapsClosed).toBe(1);
      expect(r.probe.canvases.length).toBe(0);
    }
  });

  it('handles header read faults, oversized probe returns, truncated headers and adversarial JPEG scans', async () => {
    for (const header of [{ kind: 'slice-rejects' }, { kind: 'slice-throws' }] as const) {
      const r = await run(baseCase({ header }));
      expect(r.outcome, header.kind).toEqual({ k: 'qr', code: 'SCAN_FAILED' });
      expect(r.probe.bitmapCalls).toBe(0);
    }

    const realDecoder = await getDecoder();
    const { env: overEnv, probe: overProbe } = makeEnv(defaultSpec(), new AbortController(), realDecoder);
    const hostileSlice: ImageFileLike = {
      size: 1000,
      type: 'image/png',
      slice: () => ({ arrayBuffer: () => Promise.resolve(new Uint8Array(HEADER_PROBE_BYTES + 1).buffer) }),
    };
    await expect(decodeQrImage(hostileSlice, { env: overEnv })).rejects.toMatchObject({ code: 'SCAN_FAILED' });
    expect(overProbe.bitmapCalls).toBe(0);

    for (const fmt of FORMATS) {
      const full = buildHeader(fmt, 400, 300);
      expect(imageHeaderDimensions(full), fmt).toEqual({ width: 400, height: 300 });
      const cut = fmt === 'png' ? 20 : fmt === 'gif' ? 8 : fmt === 'jpeg' ? 24 : 22;
      expect(imageHeaderDimensions(full.subarray(0, cut)), `${fmt} truncated`).toBeNull();
    }

    const allFf = new Uint8Array(HEADER_PROBE_BYTES).fill(0xff);
    allFf[0] = 0xff;
    allFf[1] = 0xd8;
    const t0 = performance.now();
    expect(imageHeaderDimensions(allFf)).toBeNull();
    const minSegments = new Uint8Array(HEADER_PROBE_BYTES);
    minSegments[0] = 0xff;
    minSegments[1] = 0xd8;
    for (let i = 2; i + 3 < minSegments.length; i += 4) {
      minSegments[i] = 0xff;
      minSegments[i + 1] = 0xe1;
      minSegments[i + 2] = 0;
      minSegments[i + 3] = 2;
    }
    expect(imageHeaderDimensions(minSegments)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(1000);

    let requested = -1;
    const { env } = makeEnv(defaultSpec(), new AbortController(), realDecoder);
    const file: ImageFileLike = {
      size: 5_000_000,
      type: 'image/png',
      slice: (s = 0, e = 0) => {
        requested = e - s;
        return { arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) };
      },
    };
    await expect(decodeQrImage(file, { env })).rejects.toMatchObject({ code: 'SCAN_FAILED' });
    expect(requested).toBe(HEADER_PROBE_BYTES);
  });
});

describe('decodeQrImage boundary: cancellation, platform faults and detector handling', () => {
  it('honours abort before the call and at every await point with resources released', async () => {
    const pre = await run(baseCase({}, { preAbort: true }));
    expect(pre.outcome).toEqual({ k: 'qr', code: 'ABORTED' });
    expect(pre.probe.bitmapCalls).toBe(0);

    for (const step of ['header', 'bitmap', 'detect', 'draw', 'getImageData'] as const) {
      const c = baseCase(
        { header: step === 'header' ? { kind: 'valid', fmt: 'png', w: 100, h: 100 } : { kind: 'none' } },
        { abortAt: step, detector: step === 'detect' ? 'empty' : 'absent' },
      );
      const r = await run(c);
      assertInvariants(c, r, step);
      expect(r.probe.abortFired, step).toBe(true);
      expect(r.outcome, step).toEqual({ k: 'qr', code: 'ABORTED' });
      expect(r.probe.decodeCalls, step).toBe(0);
      if (step === 'header') {
        expect(r.headerReads).toBe(1);
        expect(r.probe.bitmapCalls).toBe(0);
      }
    }

    const late = baseCase({}, { abortAt: 'decode' });
    const rl = await run(late);
    assertInvariants(late, rl, 'decode');
    expect(rl.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
  });

  it('maps platform, canvas and decoder faults to SCAN_FAILED (DEF-A-1 fixed) and releases resources', async () => {
    for (const [label, env] of [
      ['bitmap reject', { bitmap: 'reject' }],
      ['bitmap throw', { bitmap: 'throw' }],
      ['bitmap absent', { bitmap: 'absent' }],
      ['document absent', { document: false }],
      ['context null', { context: 'null' }],
      ['drawImage throws', { context: 'draw-throws' }],
      ['getImageData throws', { context: 'getimagedata-throws' }],
      ['decoder throws', { decoder: 'throws' }],
    ] as const) {
      const c = baseCase({}, env);
      const r = await run(c);
      assertInvariants(c, r, label);
      expect(r.outcome, label).toEqual({ k: 'qr', code: 'SCAN_FAILED' });
    }
  });

  it('bounds detector and decoder results and falls back to readPng/canvas when detector yields nothing', async () => {
    expect((await run(baseCase({}, { detector: 'text' }))).outcome).toEqual({ k: 'text', text: 'from-platform-detector' });
    const overDet = await run(baseCase({}, { detector: 'oversize', decoder: 'text' }));
    expect(overDet.outcome).toEqual({ k: 'null' });
    expect(overDet.probe.decodeCalls).toBe(0);
    expect((await run(baseCase({}, { detector: 'reject', decoder: 'text' }))).outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    expect((await run(baseCase({}, { detector: 'unsupported', decoder: 'text' }))).outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    expect((await run(baseCase({}, { decoder: 'empty' }))).outcome).toEqual({ k: 'null' });
    expect((await run(baseCase({}, { decoder: 'oversize' }))).outcome).toEqual({ k: 'null' });
    expect((await run(baseCase({}, { decoder: 'real-qr' }))).outcome).toEqual({ k: 'text', text: QR_TEXT });

    const pngFallback = await run(
      baseCase({ header: { kind: 'valid', fmt: 'png', w: 400, h: 300 } }, { detector: 'empty', decoder: 'text' }),
    );
    expect(pngFallback.outcome).toEqual({ k: 'text', text: DECODER_TEXT });
    expect(pngFallback.headerReads).toBe(2);
    expect(pngFallback.probe.detectCalls).toBe(1);
  });
});

describe('jsQR frame decoder boundary (DEF-A-3 fixed)', () => {
  const grey = (n: number, v: number): Uint8ClampedArray => {
    const d = new Uint8ClampedArray(n).fill(v);
    for (let i = 3; i < n; i += 4) d[i] = 255;
    return d;
  };
  const frames: readonly (readonly [string, Frame])[] = [
    ['1x1', { data: grey(4, 255), width: 1, height: 1 }],
    ['0x0 empty', { data: new Uint8ClampedArray(0), width: 0, height: 0 }],
    ['0 width', { data: new Uint8ClampedArray(0), width: 0, height: 5 }],
    ['0 height', { data: new Uint8ClampedArray(0), width: 5, height: 0 }],
    ['short buffer', { data: grey(100, 255), width: 10, height: 10 }],
    ['long buffer', { data: grey(4000, 255), width: 10, height: 10 }],
    ['huge dims tiny buffer', { data: grey(4, 255), width: 100_000, height: 100_000 }],
    ['NaN width', { data: grey(16, 255), width: Number.NaN, height: 2 }],
    ['NaN height', { data: grey(16, 255), width: 2, height: Number.NaN }],
    ['Infinity width', { data: grey(16, 255), width: Infinity, height: 2 }],
    ['negative both', { data: grey(16, 255), width: -2, height: -2 }],
    ['negative one', { data: grey(16, 255), width: 2, height: -2 }],
    ['fractional product match', { data: grey(20, 255), width: 2.5, height: 2 }],
    ['fractional < 1', { data: grey(1, 255), width: 0.5, height: 0.5 }],
    ['all black 64x64', { data: grey(64 * 64 * 4, 0), width: 64, height: 64 }],
    ['all white 64x64', { data: grey(64 * 64 * 4, 255), width: 64, height: 64 }],
    ['all transparent 64x64', { data: new Uint8ClampedArray(64 * 64 * 4), width: 64, height: 64 }],
    ['1x4096 strip', { data: grey(4096 * 4, 255), width: 1, height: 4096 }],
    ['4096x1 strip', { data: grey(4096 * 4, 0), width: 4096, height: 1 }],
    ['plain array', { data: [1, 2, 3, 4] as unknown as Uint8ClampedArray, width: 1, height: 1 }],
    ['missing data', { data: undefined as unknown as Uint8ClampedArray, width: 4, height: 4 }],
  ];

  it.each(frames)('%s: returns null or plain Error, never text', async (label, frame) => {
    const decoder = await getDecoder();
    let text: string | null = null;
    try {
      text = decoder.decode(frame);
    } catch (e) {
      expect(e, label).toBeInstanceOf(Error);
      expect(e, label).not.toBeInstanceOf(QrExchangeError);
    }
    expect(text, label).toBeNull();
  });

  it('decodes a valid QR frame and never yields different text under wrong strides', async () => {
    const decoder = await getDecoder();
    expect(decoder.decode(qrFrame)).toBe(QR_TEXT);
    for (const dw of [-3, -1, 1, 2, 7]) {
      let out: string | null = null;
      try {
        out = decoder.decode({ data: qrFrame.data, width: qrFrame.width + dw, height: qrFrame.height });
      } catch {
        out = null;
      }
      expect(out === null || out === QR_TEXT).toBe(true);
    }
  });
});
