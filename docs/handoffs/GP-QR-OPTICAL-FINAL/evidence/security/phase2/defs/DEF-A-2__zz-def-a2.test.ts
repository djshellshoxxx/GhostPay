import { describe, expect, it } from 'vitest';
import { decodeQrImage, MAX_IMAGE_BYTES } from './index.js';
import type { Canvas2dLike } from './index.js';

function env() {
  const requested: [number, number][] = [];
  const canvas: Canvas2dLike = {
    width: 0, height: 0,
    getContext: () => ({ drawImage: () => undefined, getImageData: (_x, _y, w, h) => { requested.push([w, h]); return { data: new Uint8ClampedArray(0), width: w, height: h }; } }),
  };
  let bitmapCalls = 0;
  return {
    requested,
    bitmapCalls: () => bitmapCalls,
    env: { createImageBitmap: () => { bitmapCalls++; return Promise.resolve({ width: 3000, height: 2000, close: () => undefined }); }, document: { createElement: () => canvas } },
  };
}

describe('DEF-A-2: a NaN numeric option silently disables the limit it configures', () => {
  it('maxBytes NaN must not disable the byte cap', async () => {
    const maxBytes = Number.NaN;
    const e = env();
    const result = await decodeQrImage({ type: 'image/png', size: MAX_IMAGE_BYTES * 50 }, { env: e.env, decoder: { decode: () => 'x' }, maxBytes }).then(() => 'resolved', (err: unknown) => (err as { code?: string }).code);
    expect(result).toBe('TOO_LARGE');
    expect(e.bitmapCalls()).toBe(0);
  });
  it('maxDim NaN must still produce a finite, positive canvas request', async () => {
    const maxDim = Number.NaN;
    const e = env();
    await decodeQrImage({ type: 'image/png', size: 1000 }, { env: e.env, decoder: { decode: () => 'x' }, maxDim }).catch(() => undefined);
    for (const [w, h] of e.requested) {
      expect(Number.isFinite(w) && Number.isFinite(h) && w >= 1 && h >= 1).toBe(true);
    }
    expect(e.requested.length).toBe(1);
  });
});
