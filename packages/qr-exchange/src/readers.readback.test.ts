import { describe, expect, it, vi } from 'vitest';
import { QrExchangeError } from './errors.js';
import { decodeQrImage } from './readers.js';
import type { Canvas2dLike, Frame } from './readers.js';

/**
 * Tor Browser can answer canvas pixel reads with blank or altered data. The default decode is unchanged; with
 * verifyReadback a "no QR found" result is checked against a known drawing so the caller can say what really happened.
 * jsdom, Node and these fakes are not Tor Browser evidence.
 */
type Mode = 'faithful' | 'randomized' | 'blank' | 'throws' | 'no-draw-api'
  // The first canvas (the user's image) reads fine; the failure is inside the readback check itself (the second canvas).
  | 'check-read-throws' | 'check-context-throws' | 'check-create-throws';

function surface(mode: Mode, created: { width: number; height: number }[]): Canvas2dLike {
  let pixels = new Uint8ClampedArray(0);
  const isCheckCanvas = created.length === 1;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => {
      if (mode === 'check-context-throws' && isCheckCanvas) throw new Error('out of memory');
      const context: Record<string, unknown> = {
        drawImage: () => undefined,
        getImageData: (_x: number, _y: number, w: number, h: number): Frame => {
          if (mode === 'check-read-throws' && isCheckCanvas) throw new Error('out of memory');
          if (mode === 'throws') throw Object.assign(new Error('canvas readback blocked'), { name: 'SecurityError' });
          const data = new Uint8ClampedArray(w * h * 4);
          if (pixels.length === data.length) data.set(pixels);
          if (mode === 'blank') data.fill(255);
          if (mode === 'randomized') for (let i = 0; i < data.length; i += 3) data[i] = (data[i] as number) ^ 1;
          return { data, width: w, height: h };
        },
      };
      if (mode !== 'no-draw-api') {
        context['fillStyle'] = '#000000';
        context['fillRect'] = (x: number, y: number, w: number, h: number): void => {
          if (pixels.length !== canvas.width * canvas.height * 4) pixels = new Uint8ClampedArray(canvas.width * canvas.height * 4);
          const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(context['fillStyle'] as string);
          if (hex === null) throw new Error('unsupported fill');
          for (let j = y; j < y + h; j += 1) for (let i = x; i < x + w; i += 1) {
            const at = (j * canvas.width + i) * 4;
            pixels[at] = parseInt(hex[1] as string, 16); pixels[at + 1] = parseInt(hex[2] as string, 16); pixels[at + 2] = parseInt(hex[3] as string, 16); pixels[at + 3] = 255;
          }
        };
      }
      return context as never;
    },
  };
  created.push(canvas);
  return canvas;
}

function setup(mode: Mode) {
  const created: { width: number; height: number }[] = [];
  const close = vi.fn();
  const env = {
    createImageBitmap: () => Promise.resolve({ width: 64, height: 64, close }),
    document: {
      createElement: () => {
        if (mode === 'check-create-throws' && created.length === 1) throw new Error('out of memory');
        return surface(mode, created);
      },
    },
  };
  return { env, created, close };
}
const image = { size: 1000, type: 'image/jpeg' };
const noQr = { decode: () => null };
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { return e instanceof QrExchangeError ? e.code : 'OTHER'; }
  return 'NONE';
};

describe('decodeQrImage readback verification (opt in)', () => {
  it('says nothing is wrong when the canvas reads back what was drawn and no QR is present', async () => {
    const s = setup('faithful');
    expect(await decodeQrImage(image, { env: s.env, decoder: noQr, verifyReadback: true })).toBeNull();
  });

  it.each(['randomized', 'blank'] as const)('reports READBACK_UNRELIABLE when readback is %s and no QR was found', async (mode) => {
    const s = setup(mode);
    expect(await codeOf(decodeQrImage(image, { env: s.env, decoder: noQr, verifyReadback: true }))).toBe('READBACK_UNRELIABLE');
  });

  it('reports READBACK_UNRELIABLE when the first pixel read throws, and keeps the raw failure when not opted in', async () => {
    const opted = setup('throws');
    expect(await codeOf(decodeQrImage(image, { env: opted.env, decoder: noQr, verifyReadback: true }))).toBe('READBACK_UNRELIABLE');
    const plain = setup('throws');
    expect(await codeOf(decodeQrImage(image, { env: plain.env, decoder: noQr }))).toBe('SCAN_FAILED');
  });

  it('still returns a QR that was found, even from an altered canvas', async () => {
    const s = setup('randomized');
    expect(await decodeQrImage(image, { env: s.env, decoder: { decode: () => 'FOUND' }, verifyReadback: true })).toBe('FOUND');
  });

  it('is unchanged when not opted in: no QR is null whatever the canvas does', async () => {
    for (const mode of ['faithful', 'randomized', 'blank'] as const) {
      const s = setup(mode);
      expect(await decodeQrImage(image, { env: s.env, decoder: noQr })).toBeNull();
      expect(s.created).toHaveLength(1);
    }
  });

  it('cannot verify a canvas without a drawing API, so it keeps reporting no QR instead of guessing', async () => {
    const s = setup('no-draw-api');
    expect(await decodeQrImage(image, { env: s.env, decoder: noQr, verifyReadback: true })).toBeNull();
  });

  it.each(['check-read-throws', 'check-context-throws', 'check-create-throws'] as const)(
    'treats a failure inside the readback check (%s) as not verifiable, so it never claims the browser altered pixels',
    async (mode) => {
      const s = setup(mode);
      expect(await decodeQrImage(image, { env: s.env, decoder: noQr, verifyReadback: true })).toBeNull();
      for (const canvas of s.created) expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect(s.close).toHaveBeenCalledOnce();
    },
  );

  it('empties every canvas it made and releases the bitmap, on each outcome', async () => {
    for (const mode of ['faithful', 'randomized'] as const) {
      const s = setup(mode);
      await decodeQrImage(image, { env: s.env, decoder: noQr, verifyReadback: true }).catch(() => undefined);
      expect(s.created.length).toBe(2);
      for (const canvas of s.created) expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect(s.close).toHaveBeenCalledOnce();
    }
  });

  it('does not run the check for a decoder failure (that stays SCAN_FAILED)', async () => {
    const s = setup('randomized');
    const decoder = { decode: () => { throw new Error('x'); } };
    expect(await codeOf(decodeQrImage(image, { env: s.env, decoder, verifyReadback: true }))).toBe('SCAN_FAILED');
    expect(s.created).toHaveLength(1);
  });

  it('uses a fixed message that carries no pixel or image data', () => {
    expect(new QrExchangeError('READBACK_UNRELIABLE').message).toBe('qr-exchange: pixel readback is altered or blocked');
  });
});
