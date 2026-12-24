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
});
