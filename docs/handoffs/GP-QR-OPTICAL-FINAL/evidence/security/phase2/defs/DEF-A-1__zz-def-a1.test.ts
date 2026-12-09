import { describe, expect, it } from 'vitest';
import { decodeQrImage, QrExchangeError } from './index.js';
import type { Canvas2dLike, DecodeImageEnv } from './index.js';

const fault = (where: 'drawImage' | 'getImageData' | 'decoder') => {
  const closed: number[] = [];
  const canvas: Canvas2dLike = {
    width: 0, height: 0,
    getContext: () => ({
      drawImage: () => { if (where === 'drawImage') throw new DOMException('detached bitmap', 'InvalidStateError'); },
      getImageData: (_x, _y, w, h) => {
        if (where === 'getImageData') throw new RangeError('Array buffer allocation failed');
        return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
      },
    }),
  };
  const env: DecodeImageEnv = {
    createImageBitmap: () => Promise.resolve({ width: 100, height: 100, close: () => { closed.push(1); } }),
    document: { createElement: () => canvas },
  };
  const decoder = { decode: () => { if (where === 'decoder') throw new Error('internal decoder failure'); return null; } };
  return { env, decoder, closed, canvas };
};

describe('DEF-A-1: decodeQrImage documents BAD_INPUT | TOO_LARGE | SCAN_FAILED | ABORTED only', () => {
  it.each(['drawImage', 'getImageData', 'decoder'] as const)('%s fault surfaces as QrExchangeError', async (where) => {
    const f = fault(where);
    const err = await decodeQrImage({ type: 'image/png', size: 1000 }, { env: f.env, decoder: f.decoder }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(QrExchangeError);
    expect(f.closed).toHaveLength(1);
    expect([f.canvas.width, f.canvas.height]).toEqual([0, 0]);
  });
});
