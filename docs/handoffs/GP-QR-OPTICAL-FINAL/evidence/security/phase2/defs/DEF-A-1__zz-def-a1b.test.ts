import { describe, expect, it, vi } from 'vitest';
import { decodeQrImage, QrExchangeError } from './index.js';

// Simulates the lazily loaded decoder chunk failing to load (offline PWA, stale hashed asset, CSP block).
vi.mock('./vendor/jsqr-1.4.0.mjs', () => { throw new Error('Failed to fetch dynamically imported module'); });

describe('DEF-A-1b: lazy decoder load failure', () => {
  it('surfaces as QrExchangeError SCAN_FAILED and releases the bitmap', async () => {
    const closed: number[] = [];
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: () => undefined, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }) }) };
    const env = { createImageBitmap: () => Promise.resolve({ width: 50, height: 50, close: () => { closed.push(1); } }), document: { createElement: () => canvas } };
    const err = await decodeQrImage({ type: 'image/png', size: 1000 }, { env }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(QrExchangeError);
    expect(closed).toHaveLength(1);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });
});
