import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { decodeQrImage, HEADER_PROBE_BYTES } from './readers.js';
import { screenshotPngFrame } from './pngFrame.js';
import { qrMatrix } from './generate.js';

function chunk(name: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(name), data]);
  const result = Buffer.alloc(body.length + 8);
  result.writeUInt32BE(data.length);
  body.copy(result, 4);
  result.writeUInt32BE(crc32(body), result.length - 4);
  return result;
}
function png(width: number, height: number, scanlines: Uint8Array, channels = 3): Uint8Array<ArrayBuffer> {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = 8; header[9] = channels === 4 ? 6 : 2;
  const compressed = deflateSync(scanlines);
  return Uint8Array.from(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', compressed.subarray(0, 2)), chunk('IDAT', compressed.subarray(2)), chunk('IEND', Buffer.alloc(0))]));
}

function qrScreenshot(text: string) {
  const matrix = qrMatrix(text);
  const side = (matrix.size + 8) * 4;
  const stride = 1 + side * 3;
  const pixels = new Uint8Array(stride * side).fill(255);
  for (let y = 0; y < side; y++) {
    pixels[y * stride] = 0;
    for (let x = 0; x < side; x++) {
      const col = (x >> 2) - 4, row = (y >> 2) - 4;
      if (col < 0 || row < 0 || col >= matrix.size || row >= matrix.size || !matrix.dark[row * matrix.size + col]) continue;
      pixels.fill(0, y * stride + 1 + x * 3, y * stride + 4 + x * 3);
    }
  }
  return { side, bytes: png(side, side, pixels) };
}

describe('selected PNG screenshot readback', () => {
  it.each(['small', 'large'])('opens a %s QR screenshot without a canvas, bitmap decoder or barcode detector', async (size) => {
    const text = 'ghostpay:synthetic-tor-qr';
    const { side, bytes } = qrScreenshot(text);
    // A real PNG ancillary chunk puts the image data beyond the bounded header probe.
    const parts = size === 'small' ? [bytes] : [
      bytes.subarray(0, 33), Uint8Array.from(chunk('gpAY', new Uint8Array(HEADER_PROBE_BYTES))), bytes.subarray(33),
    ];
    const file = new Blob(parts, { type: 'image/png' });
    const reads = vi.spyOn(file, 'slice');
    const createImageBitmap = vi.fn(() => Promise.reject(new Error('native image unavailable')));
    await expect(decodeQrImage(file, { env: { createImageBitmap }, maxDim: side / 2 })).resolves.toBe(text);
    expect(createImageBitmap).not.toHaveBeenCalled();
    expect(reads.mock.calls).toEqual(size === 'small' ? [[0, file.size]] : [[0, HEADER_PROBE_BYTES], [0, file.size]]);
  });

  it.each(['unsupported', 'no-bitmap', 'bitmap-error', 'no-result', 'detect-error', 'success'])(
    'keeps PNG screenshots readable without a canvas when the platform detector reports %s', async (mode) => {
      const text = 'ghostpay:portable-request';
      const { bytes, side } = qrScreenshot(text);
      const file = new Blob([bytes], { type: 'image/png' });
      const close = vi.fn();
      const createImageBitmap = vi.fn(() => {
        if (mode === 'bitmap-error') return Promise.reject(new Error('unavailable'));
        return Promise.resolve({ width: side, height: side, close });
      });
      class BarcodeDetector {
        static getSupportedFormats() { return Promise.resolve(mode === 'unsupported' ? ['ean_13'] : ['qr_code']); }
        detect() {
          if (mode === 'detect-error') return Promise.reject(new Error('unavailable'));
          return Promise.resolve(mode === 'success' ? [{ rawValue: 'native' }] : []);
        }
      }
      const env = { BarcodeDetector, ...(mode === 'no-bitmap' ? {} : { createImageBitmap }) };
      await expect(decodeQrImage(file, { env })).resolves.toBe(mode === 'success' ? 'native' : text);
      expect(createImageBitmap).toHaveBeenCalledTimes(['unsupported', 'no-bitmap'].includes(mode) ? 0 : 1);
      expect(close).toHaveBeenCalledTimes(['no-result', 'detect-error', 'success'].includes(mode) ? 1 : 0);
    },
  );

  it('honours cancellation while checking QR support before opening the image', async () => {
    const { bytes } = qrScreenshot('ghostpay:cancelled-request');
    const controller = new AbortController();
    const createImageBitmap = vi.fn(() => Promise.reject(new Error('unexpected bitmap read')));
    class BarcodeDetector {
      static getSupportedFormats() { controller.abort(); return Promise.resolve([]); }
      detect() { return Promise.resolve([]); }
    }
    await expect(decodeQrImage(new Blob([bytes], { type: 'image/png' }), {
      env: { BarcodeDetector, createImageBitmap }, signal: controller.signal,
    })).rejects.toMatchObject({ code: 'ABORTED' });
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2, 3, 4])('reconstructs PNG filter %i and composites transparency onto white', async (filter) => {
    // Identical RGBA pixels; the first row has no upper neighbour.
    const bytes = [0, 64, 128, 128];
    const delta = bytes.map(n => filter === 1 || filter === 4 ? 0 : filter === 3 ? n - (n >>> 1) : n);
    const frame = await screenshotPngFrame(png(2, 1, Uint8Array.from([filter, ...bytes, ...delta]), 4), 2, 1, 2, 1);
    expect(Array.from(frame!.data)).toEqual([127, 159, 191, 255, 127, 159, 191, 255]);
  });

  it('rejects corrupt chunks, surplus or missing scanlines, invalid filters and interrupted reads', async () => {
    const rgb = Uint8Array.of(0, 1, 2, 3);
    const good = png(1, 1, rgb);
    const bad = good.slice(); bad[bad.length - 1]! ^= 1;
    for (const data of [bad, good.slice(0, -3), png(1, 1, new Uint8Array(40)), png(1, 1, rgb.slice(0, 2)),
      png(1, 1, Uint8Array.of(5, 1, 2, 3))]) {
      await expect(screenshotPngFrame(data, 1, 1, 1, 1)).resolves.toBeUndefined();
    }
    await expect(screenshotPngFrame(good, 1, 1, 1, 1, AbortSignal.abort())).resolves.toBeUndefined();
  });

  it('returns undefined on DecompressionStream trailing-junk errors and lets decodeQrImage fall back to native canvas', async () => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(2, 0);
    header.writeUInt32BE(2, 4);
    header[8] = 8;
    header[9] = 2;
    const validZlib = deflateSync(new Uint8Array(2 * (1 + 2 * 3)));
    const withTrailingJunk = Buffer.concat([validZlib, Buffer.from([0x00, 0x00, 0x00, 0x00])]);
    const paddedPng = Uint8Array.from(
      Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', withTrailingJunk), chunk('IEND', Buffer.alloc(0))]),
    );

    await expect(screenshotPngFrame(paddedPng, 2, 2, 2, 2)).resolves.toBeUndefined();

    const close = vi.fn();
    const createImageBitmap = vi.fn(() => Promise.resolve({ width: 2, height: 2, close }));
    const env = {
      createImageBitmap,
      document: {
        createElement: () => ({
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage: () => undefined,
            getImageData: (_x: number, _y: number, w: number, h: number) => ({
              data: new Uint8ClampedArray(w * h * 4),
              width: w,
              height: h,
            }),
          }),
        }),
      },
    };
    const decoder = { decode: vi.fn(() => 'ghostpay:canvas-fallback-ok') };
    await expect(decodeQrImage(new Blob([paddedPng], { type: 'image/png' }), { env, decoder })).resolves.toBe('ghostpay:canvas-fallback-ok');
    expect(createImageBitmap).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('refuses extreme PNG height (> 65_536) before decompressing to prevent tall-image main-thread DoS', async () => {
    const tallHeight = 65_537;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1, 0);
    header.writeUInt32BE(tallHeight, 4);
    header[8] = 8;
    header[9] = 6;
    const compressed = deflateSync(new Uint8Array(tallHeight * 5));
    const tallPng = Uint8Array.from(
      Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]),
    );
    await expect(screenshotPngFrame(tallPng, 1, tallHeight, 1, 64)).resolves.toBeUndefined();
  });

  it('rejects zero, negative, non-integer, and oversized dimensions on input and output', async () => {
    const valid = png(1, 1, Uint8Array.of(0, 10, 20, 30));
    const invalidDims = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 65_537];
    for (const bad of invalidDims) {
      await expect(screenshotPngFrame(valid, bad, 1, 1, 1)).resolves.toBeUndefined();
      await expect(screenshotPngFrame(valid, 1, bad, 1, 1)).resolves.toBeUndefined();
      await expect(screenshotPngFrame(valid, 1, 1, bad, 1)).resolves.toBeUndefined();
      await expect(screenshotPngFrame(valid, 1, 1, 1, bad)).resolves.toBeUndefined();
    }
    const frame = await screenshotPngFrame(valid, 1, 1, 1, 1);
    expect(frame?.width).toBe(1);
    expect(frame?.height).toBe(1);
    expect(Array.from(frame?.data ?? [])).toEqual([10, 20, 30, 255]);
  });

  it('refuses PNGs whose raw scanlines exceed 64 MiB before opening DecompressionStream', async () => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(610, 0);
    header.writeUInt32BE(65_536, 4);
    header[8] = 8;
    header[9] = 6;
    const oversizedPng = Uint8Array.from(
      Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(new Uint8Array(1))),
        chunk('IEND', Buffer.alloc(0)),
      ]),
    );
    const decompressor = vi.fn();
    vi.stubGlobal('DecompressionStream', decompressor);
    try {
      await expect(screenshotPngFrame(oversizedPng, 610, 65_536, 16, 64)).resolves.toBeUndefined();
      expect(decompressor).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('accepts contiguous IDAT chunks with surrounding ancillary chunks and rejects non-contiguous IDAT chunks', async () => {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1, 0);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = 2;
    const compressed = deflateSync(Uint8Array.of(0, 12, 34, 56));
    const sig = Buffer.from('89504e470d0a1a0a', 'hex');
    const ihdr = chunk('IHDR', header);
    const ancillary = chunk('gpAY', new Uint8Array(4));
    const iend = chunk('IEND', Buffer.alloc(0));

    const contiguous = Uint8Array.from(
      Buffer.concat([
        sig,
        ihdr,
        ancillary,
        chunk('IDAT', compressed.subarray(0, 2)),
        chunk('IDAT', Buffer.alloc(0)),
        chunk('IDAT', compressed.subarray(2)),
        ancillary,
        iend,
      ]),
    );
    const frame = await screenshotPngFrame(contiguous, 1, 1, 1, 1);
    expect(frame?.width).toBe(1);
    expect(frame?.height).toBe(1);
    expect(Array.from(frame?.data ?? [])).toEqual([12, 34, 56, 255]);

    const splitByAncillary = Uint8Array.from(
      Buffer.concat([
        sig,
        ihdr,
        chunk('IDAT', compressed.subarray(0, 2)),
        ancillary,
        chunk('IDAT', compressed.subarray(2)),
        iend,
      ]),
    );
    await expect(screenshotPngFrame(splitByAncillary, 1, 1, 1, 1)).resolves.toBeUndefined();

    const emptyThenSplit = Uint8Array.from(
      Buffer.concat([
        sig,
        ihdr,
        chunk('IDAT', Buffer.alloc(0)),
        ancillary,
        chunk('IDAT', compressed),
        iend,
      ]),
    );
    await expect(screenshotPngFrame(emptyThenSplit, 1, 1, 1, 1)).resolves.toBeUndefined();

    const trailingEmptyIdat = Uint8Array.from(
      Buffer.concat([
        sig,
        ihdr,
        chunk('IDAT', compressed),
        ancillary,
        chunk('IDAT', Buffer.alloc(0)),
        iend,
      ]),
    );
    await expect(screenshotPngFrame(trailingEmptyIdat, 1, 1, 1, 1)).resolves.toBeUndefined();
  });
});
