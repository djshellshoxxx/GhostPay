import { MAX_SCAN_TEXT_LEN } from './camera.js';
import type { FrameReader, VideoLike } from './camera.js';
import { QrExchangeError } from './errors.js';

/** Platform BarcodeDetector (Chromium, Safari 17+ on some platforms; not Firefox). */
export interface BarcodeDetectorLike {
  detect(source: unknown): Promise<readonly { readonly rawValue: string }[]>;
}
export interface BarcodeDetectorCtorLike {
  new (options: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<readonly string[]>;
}

/** RGBA pixels of one frame. */
export interface Frame {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
}
/** Pure-JS QR decoder interface; the jsQR wrapper is one implementation. */
export interface QrFrameDecoder {
  decode(frame: Frame): string | null;
}
/** Copies the current video frame into RGBA pixels (DOM canvas in production, fake in tests). */
export interface FrameGrabber {
  grab(video: VideoLike): Frame | null;
}
export interface Canvas2dLike {
  width: number;
  height: number;
  getContext(
    id: '2d',
    options: { willReadFrequently: boolean },
  ): {
    drawImage(src: never, x: number, y: number, w: number, h: number): void;
    getImageData(x: number, y: number, w: number, h: number): Frame;
    /** Only used by the opt-in readback check; a context without them is simply not verified. */
    fillStyle?: string;
    fillRect?(x: number, y: number, w: number, h: number): void;
  } | null;
}

async function createPlatformDetector(ctor: BarcodeDetectorCtorLike | undefined, signal?: AbortSignal): Promise<BarcodeDetectorLike | null> {
  if (ctor === undefined) return null;
  try {
    const getSupportedFormats = ctor.getSupportedFormats;
    if (typeof getSupportedFormats === 'function') {
      const formats = await abortableWait(() => getSupportedFormats.call(ctor), signal);
      if (!formats.includes('qr_code')) return null;
    }
    throwIfAborted(signal);
    return new ctor({ formats: ['qr_code'] });
  } catch {
    throwIfAborted(signal);
    return null;
  }
}

function firstBoundedText(found: readonly { readonly rawValue: string }[]): string | null {
  if (!Array.isArray(found)) return null;
  for (const detection of found as readonly unknown[]) {
    if (typeof detection !== 'object' || detection === null) continue;
    const rawValue = (detection as { readonly rawValue?: unknown }).rawValue;
    const text = boundedText(typeof rawValue === 'string' ? rawValue : null);
    if (text !== null) return text;
  }
  return null;
}

/** Reader backed by the platform detector, or null when it is missing or lacks qr_code. */
export async function createPlatformReader(ctor: BarcodeDetectorCtorLike | undefined): Promise<FrameReader | null> {
  const detector = await createPlatformDetector(ctor);
  if (detector === null) return null;
  return {
    async read(video) {
      return firstBoundedText(await detector.detect(video));
    },
  };
}

/** Downscaling canvas grabber; the canvas never leaves memory and is not attached to the page. */
export function createCanvasGrabber(makeCanvas: () => Canvas2dLike, maxDim = 800): FrameGrabber {
  if (typeof makeCanvas !== 'function' || !Number.isSafeInteger(maxDim) || maxDim <= 0 || maxDim > MAX_IMAGE_DIM) {
    throw new QrExchangeError('BAD_INPUT');
  }
  let canvas: Canvas2dLike | null = null;
  return {
    grab(video) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      if (!(vw > 0 && vh > 0)) return null;
      const scale = Math.min(1, maxDim / Math.max(vw, vh));
      const w = Math.max(1, Math.round(vw * scale));
      const h = Math.max(1, Math.round(vh * scale));
      canvas ??= makeCanvas();
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx === null) throw new QrExchangeError('SCAN_FAILED');
      ctx.drawImage(video as never, 0, 0, w, h);
      return ctx.getImageData(0, 0, w, h);
    },
  };
}

/** Combines a grabber and a decoder into a reader. */
export function createDecoderReader(grabber: FrameGrabber, decoder: QrFrameDecoder): FrameReader {
  return {
    read(video) {
      const frame = grabber.grab(video);
      return Promise.resolve(frame === null ? null : decoder.decode(frame));
    },
  };
}

/** Locally corrected jsQR 1.4.0 (Apache-2.0, pure computation); vendor provenance is checked in tests. */
export async function loadJsQrDecoder(): Promise<QrFrameDecoder> {
  const mod = await import('./vendor/jsqr-1.4.0.mjs');
  const jsQR = mod.default;
  return {
    decode(frame) {
      const r = jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
      return boundedText(r?.data);
    },
  };
}

interface DefaultEnv {
  readonly BarcodeDetector?: BarcodeDetectorCtorLike;
  readonly document?: { createElement(tag: 'canvas'): unknown };
}

async function createSoftwareReader(doc: DefaultEnv['document']): Promise<FrameReader> {
  if (doc === undefined) throw new QrExchangeError('SCAN_FAILED');
  return createDecoderReader(createCanvasGrabber(() => doc.createElement('canvas') as Canvas2dLike), await loadJsQrDecoder());
}

/** Keep native detection on ordinary empty frames. Switch this scan to jsQR if native detection throws. */
export async function createDefaultReader(env: DefaultEnv = globalThis): Promise<FrameReader> {
  const platform = await createPlatformReader(env.BarcodeDetector);
  if (platform === null) return createSoftwareReader(env.document);
  let fallback: Promise<FrameReader> | undefined;
  return {
    async read(video) {
      if (fallback === undefined) {
        try {
          return await platform.read(video);
        } catch {
          fallback ??= createSoftwareReader(env.document);
        }
      }
      return (await fallback).read(video);
    },
  };
}

/** Largest image file accepted by decodeQrImage (checked before anything is decoded). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** Longest side, in pixels, an image is downscaled to before QR decoding. */
export const MAX_IMAGE_DIM = 1600;
/** Decoded bitmaps above this many pixels are refused (a small compressed file can expand enormously). */
export const MAX_IMAGE_PIXELS = 40_000_000;

/**
 * A File or Blob: `size` and `type` are read here, and (when `slice` exists) at most HEADER_PROBE_BYTES of the
 * header to learn the declared dimensions before the platform image decoder sees the bytes.
 */
export interface ImageFileLike {
  readonly size: number;
  readonly type: string;
  slice?(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

/** Bytes read to find declared dimensions (JPEG SOF can follow up to ~64 KiB of EXIF/ICC segments). */
export const HEADER_PROBE_BYTES = 256 * 1024;

/**
 * Declared width/height from a PNG, GIF, JPEG or WebP header; `undefined` for other formats (they fall back to the
 * post-decode pixel check); `null` for a recognised format whose header is truncated or declares a zero size.
 */
export function imageHeaderDimensions(b: Uint8Array): { readonly width: number; readonly height: number } | null | undefined {
  if (!(b instanceof Uint8Array)) return null;
  const at = (i: number): number => b[i] ?? -1;
  const be16 = (i: number): number => (at(i) << 8) | at(i + 1);
  const le16 = (i: number): number => at(i) | (at(i + 1) << 8);
  const le24 = (i: number): number => at(i) | (at(i + 1) << 8) | (at(i + 2) << 16);
  const be32 = (i: number): number => ((at(i) << 24) >>> 0) + (at(i + 1) << 16) + (at(i + 2) << 8) + at(i + 3);
  const ascii = (i: number, text: string): boolean => [...text].every((c, k) => at(i + k) === c.charCodeAt(0));
  const dims = (width: number, height: number, need: number) =>
    b.length < need || !(width > 0 && height > 0) ? null : { width, height };
  if (at(0) === 0x89 && ascii(1, 'PNG\r\n\x1a\n') && ascii(12, 'IHDR')) return dims(be32(16), be32(20), 24);
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return dims(le16(6), le16(8), 10);
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) {
    if (ascii(12, 'VP8X')) return dims(le24(24) + 1, le24(27) + 1, 30);
    if (ascii(12, 'VP8L')) {
      if (b.length < 25 || at(20) !== 0x2f) return null;
      const bits = (at(21) | (at(22) << 8) | (at(23) << 16) | (at(24) << 24)) >>> 0;
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (ascii(12, 'VP8 ')) return at(23) === 0x9d && at(24) === 0x01 && at(25) === 0x2a ? dims(le16(26) & 0x3fff, le16(28) & 0x3fff, 30) : null;
    return undefined;
  }
  if (at(0) === 0xff && at(1) === 0xd8) {
    let i = 2;
    while (i + 3 < b.length) {
      if (at(i) !== 0xff) return null;
      const marker = at(i + 1);
      if (marker === 0xff) { i += 1; continue; } // fill byte
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
      const length = be16(i + 2);
      if (length < 2) return null;
      // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size: P, Y (height), X (width).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return length < 7 ? null : dims(be16(i + 7), be16(i + 5), i + 9);
      }
      if (marker === 0xda || marker === 0xd9) return null; // scan data before any frame header
      i += 2 + length;
    }
    return null;
  }
  return undefined;
}

export interface ImageBitmapLike {
  readonly width: number;
  readonly height: number;
  close(): void;
}
export interface DecodeImageEnv {
  readonly createImageBitmap?: (source: never) => Promise<ImageBitmapLike>;
  readonly BarcodeDetector?: BarcodeDetectorCtorLike;
  readonly document?: { createElement(tag: 'canvas'): unknown };
}
export interface DecodeImageOptions {
  readonly signal?: AbortSignal | undefined;
  /** Default MAX_IMAGE_BYTES; may only be lowered in practice by callers with tighter budgets. */
  readonly maxBytes?: number;
  /** Default MAX_IMAGE_DIM. */
  readonly maxDim?: number;
  /**
   * When true and no QR was found by reading canvas pixels, draw a known pattern on a small canvas and read it back. If
   * the pixel read throws or the pattern comes back changed (some browser privacy protections do this), reject with
   * READBACK_UNRELIABLE instead of reporting that the image holds no QR. Default false: behaviour is unchanged.
   */
  readonly verifyReadback?: boolean;
  /** Injected for tests; defaults to globalThis. */
  readonly env?: DecodeImageEnv;
  /** Injected for tests; defaults to the lazily loaded jsQR decoder. */
  readonly decoder?: QrFrameDecoder;
}

// Raster types only: SVG is refused (it is a document, not pixels, and QR screenshots are never SVG).
const IMAGE_MIME_RE = /^image\/[a-z0-9][a-z0-9.+-]*$/;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new QrExchangeError('ABORTED');
}

/** Native detection cannot be interrupted. Stop waiting on abort, observing any late rejection. */
function abortableWait<T>(start: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  throwIfAborted(signal);
  if (signal === undefined) return start();
  let onAbort: () => void;
  return new Promise<T>((resolve, reject) => {
    onAbort = () => { reject(new QrExchangeError('ABORTED')); };
    signal.addEventListener('abort', onAbort, { once: true });
    // Install the listener before calling a detector that might abort synchronously.
    void start().then(resolve, reject);
  }).finally(() => signal.removeEventListener('abort', onAbort));
}

function boundedText(text: string | null | undefined): string | null {
  return typeof text === 'string' && text.length > 0 && text.length <= MAX_SCAN_TEXT_LEN ? text : null;
}

const READBACK_SIDE = 8;

/**
 * False only when the canvas demonstrably does not return what was drawn. Eight solid rows are drawn on a fresh canvas and
 * read back exactly; a context that cannot draw, or a check that throws (for example a canvas memory failure), is not
 * verifiable and is treated as faithful (no behaviour change, no claim about the browser). A blocked read of the user's
 * own image has already been reported before this runs, so a throw here is a failure of the check, not evidence.
 */
function readbackIsFaithful(doc: NonNullable<DecodeImageEnv['document']>): boolean {
  let canvas: Canvas2dLike | null = null;
  try {
    canvas = doc.createElement('canvas') as Canvas2dLike;
    canvas.width = READBACK_SIDE;
    canvas.height = READBACK_SIDE;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx === null || typeof ctx.fillRect !== 'function') return true;
    const expected = new Uint8ClampedArray(READBACK_SIDE * READBACK_SIDE * 4);
    for (let row = 0; row < READBACK_SIDE; row++) {
      const rgb = [(row * 32 + 11) & 255, (255 - row * 29) & 255, (row * 53 + 5) & 255];
      ctx.fillStyle = `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      ctx.fillRect(0, row, READBACK_SIDE, 1);
      for (let col = 0; col < READBACK_SIDE; col++) {
        expected.set([...rgb, 255], (row * READBACK_SIDE + col) * 4);
      }
    }
    const { data } = ctx.getImageData(0, 0, READBACK_SIDE, READBACK_SIDE);
    return data.length === expected.length && expected.every((v, i) => data[i] === v);
  } catch {
    return true;
  } finally {
    if (canvas !== null) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

/**
 * Reads one QR code from an image file entirely on this device. Prefer the platform detector when available.
 * Before reading canvas pixels, try RGB(A) PNG screenshots directly from the selected bytes. Other formats
 * use a downscaled canvas + jsQR (createImageBitmap, no object URL, nothing uploaded).
 * Limits are enforced before decoding (MIME, MAX_IMAGE_BYTES, and MAX_IMAGE_PIXELS from a PNG/GIF/JPEG/WebP header)
 * and after (MAX_IMAGE_PIXELS on the decoded bitmap for every format, downscale to maxDim).
 * Resolves the text, or null when no QR was found. Throws BAD_INPUT (not a raster image), TOO_LARGE, SCAN_FAILED
 * (image could not be decoded) or ABORTED. The bitmap is closed and the canvas emptied in every case; image data
 * and decoded text are never logged.
 */
export async function decodeQrImage(source: ImageFileLike, options: DecodeImageOptions = {}): Promise<string | null> {
  if (typeof options !== 'object' || options === null) throw new QrExchangeError('BAD_INPUT');
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_IMAGE_BYTES) {
    throw new QrExchangeError('BAD_INPUT');
  }
  const maxDim = options.maxDim ?? MAX_IMAGE_DIM;
  if (!Number.isSafeInteger(maxDim) || maxDim <= 0 || maxDim > MAX_IMAGE_DIM) {
    throw new QrExchangeError('BAD_INPUT');
  }
  const { signal } = options;
  const rawType = typeof source === 'object' && source !== null ? source.type : undefined;
  const type = typeof rawType === 'string' ? rawType.toLowerCase() : '';
  if (!IMAGE_MIME_RE.test(type) || type === 'image/svg+xml') throw new QrExchangeError('BAD_INPUT');
  const size = source.size;
  if (!Number.isSafeInteger(size) || size <= 0) throw new QrExchangeError('BAD_INPUT');
  if (size > maxBytes) throw new QrExchangeError('TOO_LARGE');
  throwIfAborted(signal);
  const env: DecodeImageEnv = options.env ?? globalThis;
  if (typeof env !== 'object' || env === null) throw new QrExchangeError('SCAN_FAILED');
  // undefined means this PNG encoding needs the browser. null means a frame decoded but held no readable QR.
  let readPng: (() => Promise<string | null | undefined>) | undefined;
  let slice: ImageFileLike['slice'];
  try {
    slice = source.slice?.bind(source);
  } catch {
    throw new QrExchangeError('SCAN_FAILED');
  }
  // Refuse a declared decompression bomb before the platform decoder allocates it (formats it can read).
  if (typeof slice === 'function') {
    let header: Uint8Array<ArrayBuffer>;
    try {
      header = new Uint8Array(await slice(0, Math.min(size, HEADER_PROBE_BYTES)).arrayBuffer());
    } catch {
      throw new QrExchangeError('SCAN_FAILED');
    }
    if (header.length > HEADER_PROBE_BYTES) throw new QrExchangeError('SCAN_FAILED');
    throwIfAborted(signal);
    const declared = imageHeaderDimensions(header);
    if (declared === null) throw new QrExchangeError('SCAN_FAILED');
    if (declared !== undefined && declared.width * declared.height > MAX_IMAGE_PIXELS) throw new QrExchangeError('TOO_LARGE');
    if (type === 'image/png' && declared && header[24] === 8 && (header[25] === 2 || header[25] === 6) &&
        header[28] === 0) {
      const { width, height } = declared;
      const scale = Math.min(1, maxDim / Math.max(width, height));
      readPng = async () => {
        try {
          const bytes = header.length === size ? header : new Uint8Array(await slice(0, size).arrayBuffer());
          throwIfAborted(signal);
          if (bytes.length !== size) return undefined;
          const { screenshotPngFrame } = await import('./pngFrame.js');
          const frame = await screenshotPngFrame(bytes, width, height,
            Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)), signal);
          throwIfAborted(signal);
          if (!frame) return undefined;
          const decoder = options.decoder ?? await loadJsQrDecoder();
          throwIfAborted(signal);
          return boundedText(decoder.decode(frame));
        } catch (err) {
          if (err instanceof QrExchangeError) throw err;
          return undefined;
        }
      };
    }
  }
  let bitmap: ImageBitmapLike | undefined;
  let canvas: Canvas2dLike | null = null;
  try {
    const detector = typeof env.createImageBitmap === 'function' ? await createPlatformDetector(env.BarcodeDetector, signal) : null;
    throwIfAborted(signal);
    // Exposing BarcodeDetector doesn't guarantee QR support. Avoid the bitmap allocation if we can.
    if (detector === null && readPng) {
      const text = await readPng();
      if (text !== undefined) return text;
      readPng = undefined;
    }
    if (typeof env.createImageBitmap !== 'function') throw new QrExchangeError('SCAN_FAILED');
    try {
      bitmap = await env.createImageBitmap(source as never);
    } catch {
      throwIfAborted(signal);
      const text = await readPng?.();
      if (text !== undefined) return text;
      throw new QrExchangeError('SCAN_FAILED');
    }
    throwIfAborted(signal);
    const { width, height } = bitmap;
    if (!Number.isFinite(width) || !Number.isFinite(height) || !(width > 0 && height > 0)) {
      throw new QrExchangeError('SCAN_FAILED');
    }
    if (width * height > MAX_IMAGE_PIXELS) throw new QrExchangeError('TOO_LARGE');
    if (detector !== null) {
      let found: readonly { readonly rawValue: string }[] = [];
      try {
        const raw = await abortableWait(() => detector.detect(bitmap), signal);
        found = Array.isArray(raw) ? raw : [];
      } catch {
        /* fall back to jsQR below */
      }
      throwIfAborted(signal);
      const nativeText = firstBoundedText(found);
      if (found.length > 0) return nativeText;
      const text = await readPng?.();
      if (text !== undefined) return text;
    }
    const doc = env.document;
    if (doc === undefined) throw new QrExchangeError('SCAN_FAILED');
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    canvas = doc.createElement('canvas') as Canvas2dLike;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx === null) throw new QrExchangeError('SCAN_FAILED');
    ctx.drawImage(bitmap as never, 0, 0, w, h);
    let frame: Frame;
    try {
      frame = ctx.getImageData(0, 0, w, h);
    } catch (error) {
      if (options.verifyReadback === true) throw new QrExchangeError('READBACK_UNRELIABLE');
      throw error;
    }
    const decoder = options.decoder ?? (await loadJsQrDecoder());
    throwIfAborted(signal);
    let text: string | null;
    try {
      text = boundedText(decoder.decode(frame));
    } catch {
      throw new QrExchangeError('SCAN_FAILED');
    }
    if (text === null && options.verifyReadback === true && !readbackIsFaithful(doc)) throw new QrExchangeError('READBACK_UNRELIABLE');
    return text;
  } catch (error) {
    if (error instanceof QrExchangeError) throw error;
    throwIfAborted(signal);
    throw new QrExchangeError('SCAN_FAILED');
  } finally {
    // Keep the synchronous decoder's completed result. Cancellation raised by cleanup itself
    // must still prevent returning a stale result to the caller.
    const abortedBeforeCleanup = signal?.aborted;
    try {
      if (canvas !== null) {
        canvas.width = 0;
        canvas.height = 0;
      }
    } catch {
      // Still close the bitmap if a discarded canvas cannot be resized.
    }
    try {
      bitmap?.close();
    } catch {
      /* already released */
    }
    if (!abortedBeforeCleanup) throwIfAborted(signal);
  }
}
