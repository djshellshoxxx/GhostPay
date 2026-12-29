import { generateKeySet } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { b64urlDecode } from './base64url.js';
import {
  Assembler,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIM,
  MAX_SCAN_TEXT_LEN,
  PublicSellerError,
  QrExchangeError,
  SettingsExchangeError,
  crc32Ascii,
  createCanvasGrabber,
  decodeQrImage,
  encodeMultipart,
  exportDeviceSettingsExchange,
  exportSettingsExchange,
  exportSellerPairing,
  imageHeaderDimensions,
  parseChunk,
  parseDeviceSettingsExchange,
  parsePublicMetaQr,
  parseSellerPairing,
  parseSettingsExchange,
  scanFromVideo,
  sessionIdOf,
  startCamera,
  validateDeviceSettings,
  type DeviceSettingsOptions,
} from './index.js';

const SPEND = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const VIEW = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const SIGNER = '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc';
const META = `st:eth:0x${SPEND}${VIEW}`;
const ALLOWED = [1, 84532, 11155111];
const SETTINGS = { delayMinSec: 60, delayMaxSec: 300, lockTimeoutMin: 15, theme: 'system' as const, autoClearFragment: true };
const DEVICE_OPTS: DeviceSettingsOptions = {
  allowedChainIds: [1, 84532],
  validateRpcUrl: (u) => new URL(u).toString(),
  validateRelayerUrl: (u) => new URL(u).toString(),
};

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof QrExchangeError || err instanceof SettingsExchangeError) return err.code;
    if (err instanceof PublicSellerError) return err.code;
    throw err;
  }
  return 'NO_THROW';
}

async function asyncCodeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof QrExchangeError || err instanceof SettingsExchangeError) return err.code;
    if (err instanceof PublicSellerError) return err.code;
    throw err;
  }
  return 'NO_THROW';
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GP-INPUT-QA Step 2 red-phase regressions (@ghostpay/qr-exchange)', () => {
  describe('BUG-QR-01: Assembler post-completion conflict, non-finite clock and rollback handling', () => {
    it('rejects post-completion forged conflicting chunks with CHUNK_CONFLICT while accepting identical repeats', () => {
      const payload = Uint8Array.from({ length: 500 }, (_, i) => (i * 19 + 3) & 0xff);
      const chunks = encodeMultipart(payload, { chunkChars: 400 });
      const a = new Assembler();
      for (const c of chunks) a.add(c);
      expect(a.add(chunks[0]!).payload).toEqual(payload);

      const first = parseChunk(chunks[0]!);
      const altBody = `${first.data[0] === 'A' ? 'B' : 'A'}${first.data.slice(1)}`;
      const crc = crc32Ascii(`${first.session}/0/${String(first.total)}/${altBody}`).toString(16).padStart(8, '0');
      const forged = `GPQ1/${first.session}/0/${String(first.total)}/${crc}/${altBody}`;
      expect(codeOf(() => a.add(forged))).toBe('CHUNK_CONFLICT');
      expect(a.add(chunks[1]!).payload).toEqual(payload);
    });

    it('rejects non-finite clock values and resets incomplete state on clock rollback', () => {
      const chunks = encodeMultipart(new Uint8Array(600).fill(0x42), { chunkChars: 250 });
      for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const a = new Assembler({ now: () => badNow });
        expect(codeOf(() => a.add(chunks[0]!))).toBe('BAD_INPUT');
        expect(a.session).toBeNull();
      }

      let t = 1000;
      const b = new Assembler({ now: () => t, maxAgeMs: 500 });
      b.add(chunks[0]!);
      t = 999; // wall clock moved backwards
      expect(codeOf(() => b.add(chunks[1]!))).toBe('SESSION_EXPIRED');
      expect(b.session).toBeNull();
      expect(b.missing()).toEqual([]);

      expect(codeOf(() => new Assembler(null as never))).toBe('BAD_INPUT');
      expect(codeOf(() => new Assembler({ now: 'clock' as never }))).toBe('BAD_INPUT');
    });
  });

  describe('BUG-QR-02: seller.ts strict casing, non-ASCII whitespace, BOM, surrogates and runtime boundaries', () => {
    it('rejects uppercase hex meta-addresses instead of silently repairing them in parsePublicMetaQr', () => {
      const upper = `st:eth:0x${SPEND.toUpperCase()}${VIEW.toUpperCase()}`;
      expect(codeOf(() => parsePublicMetaQr(upper))).toBe('BAD_INPUT');
      expect(codeOf(() => parsePublicMetaQr(JSON.stringify({ format: 'ghostpay-public-meta', v: 1, metaAddress: upper })))).toBe('BAD_INPUT');
    });

    it('rejects BOM, non-ASCII whitespace, unpaired surrogates and invalid runtime types', () => {
      const pairing = exportSellerPairing({ metaAddress: META, signerPublicKey: SIGNER }, [84532], ALLOWED);
      for (const bad of [`\uFEFF${META}`, `\u00A0${META}`, `${META}\u200B`, `${META}\uD800`, null, undefined, 42]) {
        expect(codeOf(() => parsePublicMetaQr(bad as string))).toBe('BAD_INPUT');
      }
      for (const bad of [`\uFEFF${pairing}`, `\u00A0${pairing}`, `${pairing}\uD800`, null, undefined, 42]) {
        expect(codeOf(() => parseSellerPairing(bad as string, ALLOWED))).toBe('INVALID_PUBLIC_SELLER');
      }
      expect(codeOf(() => parseSellerPairing(pairing, null as never))).toBe('INVALID_PUBLIC_SELLER');
      expect(codeOf(() => exportSellerPairing(null as never, [], ALLOWED))).toBe('INVALID_PUBLIC_SELLER');
      expect(codeOf(() => exportSellerPairing({ metaAddress: META, signerPublicKey: SIGNER }, [0], [0]))).toBe('INVALID_PUBLIC_SELLER');
    });
  });

  describe('BUG-QR-03: settings-exchange.ts authority/backslash/query URL checks & prototype safety', () => {
    it('rejects empty userinfo, backslashes and empty query delimiters in URLs', () => {
      const wrap = (settingsBody: Record<string, unknown>) =>
        JSON.stringify({ format: 'ghostpay-settings', v: 2, settings: settingsBody });
      for (const badRpc of [
        'https://@a.example/',
        'https://:@a.example/',
        'https:///@a.example/',
        'https:///:@a.example/',
        'wss:///@a.example/',
        'https:@a.example/x://y',
        'https::@a.example/x://y',
        'https:/@a.example/x://y',
        'https://?x=1',
        'https://a.example\\@b.example/',
        'https:\\\\a.example/',
      ]) {
        expect(codeOf(() => parseDeviceSettingsExchange(wrap({ rpcUrls: { '1': badRpc } }), DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
        expect(codeOf(() => parseDeviceSettingsExchange(wrap({ rpcUrlsSecondary: { '1': badRpc } }), DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
      }
      expect(codeOf(() => parseDeviceSettingsExchange(wrap({ relayerUrl: 'https://relay.example/?' }), DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => parseDeviceSettingsExchange(wrap({ relayerUrl: 'https://@relay.example/' }), DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => parseDeviceSettingsExchange(wrap({ relayerUrl: 'https:///@relay.example/' }), DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => parseDeviceSettingsExchange(wrap({ relayerUrl: 'https:@relay.example/x://y' }), DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
    });

    it('ignores prototype properties in validateDeviceSettings and rejects surrogates/null inputs', () => {
      const protoParent = { relayerUrl: 'https://evil.example' };
      const crafted = Object.assign(Object.create(protoParent) as Record<string, unknown>, {
        pinnedSigners: [bytesToHex(generateKeySet().spendingPublicKey)],
      });
      const validated = validateDeviceSettings(crafted, DEVICE_OPTS);
      expect(validated.relayerUrl).toBeUndefined();

      expect(codeOf(() => parseSettingsExchange(`${exportSettingsExchange(SETTINGS)}\uD800`))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => parseDeviceSettingsExchange(`${exportSettingsExchange(SETTINGS)}\uD800`, DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => exportSettingsExchange(null as never))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => exportDeviceSettingsExchange(null as never, DEVICE_OPTS))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => parseDeviceSettingsExchange(exportSettingsExchange(SETTINGS), null as never))).toBe('INVALID_SETTINGS_EXCHANGE');
      expect(codeOf(() => validateDeviceSettings({ relayerUrl: '' }, null as never))).toBe('INVALID_SETTINGS_EXCHANGE');
    });
  });

  describe('BUG-QR-04: readers.ts option bounds, JPEG SOF length, null detections & decoder errors', () => {
    const file = { size: 100, type: 'image/png' };
    const baseEnv = {
      createImageBitmap: () => Promise.resolve({ width: 100, height: 100, close: vi.fn() }),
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

    it('rejects null options, bad maxBytes/maxDim bounds and bad createCanvasGrabber maxDim', async () => {
      expect(await asyncCodeOf(decodeQrImage(file, null as never))).toBe('BAD_INPUT');
      for (const badBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_IMAGE_BYTES + 1, 1.5]) {
        expect(await asyncCodeOf(decodeQrImage(file, { env: baseEnv, maxBytes: badBytes }))).toBe('BAD_INPUT');
      }
      for (const badDim of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, MAX_IMAGE_DIM + 1, 1.5]) {
        expect(await asyncCodeOf(decodeQrImage(file, { env: baseEnv, maxDim: badDim }))).toBe('BAD_INPUT');
        expect(codeOf(() => createCanvasGrabber(() => ({ width: 0, height: 0, getContext: () => null }), badDim))).toBe('BAD_INPUT');
      }
    });

    it('fails closed on null imageHeaderDimensions input, short JPEG SOF, hostile slice, null BarcodeDetector results and throwing decoders', async () => {
      expect(imageHeaderDimensions(null as never)).toBeNull();
      // JPEG SOF0 with segment length 2 (< 7 required for precision + Y + X)
      const badJpegSof = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02, 0x08, 0x00, 0x10, 0x00, 0x10]);
      expect(imageHeaderDimensions(badJpegSof)).toBeNull();

      const hostileSliceFile = {
        size: 100,
        type: 'image/png',
        slice: () => ({ arrayBuffer: () => Promise.resolve(new Uint8Array(600_000).buffer) }),
      };
      expect(await asyncCodeOf(decodeQrImage(hostileSliceFile, { env: baseEnv }))).toBe('SCAN_FAILED');

      const oddDetectorEnv = {
        ...baseEnv,
        BarcodeDetector: class {
          detect() {
            return Promise.resolve([null as never, { rawValue: 'CANARY_FOUND' }]);
          }
        },
      };
      expect(await decodeQrImage(file, { env: oddDetectorEnv })).toBe('CANARY_FOUND');

      const nullDetectorEnv = {
        ...baseEnv,
        BarcodeDetector: class {
          detect() {
            return Promise.resolve(null as never);
          }
        },
      };
      expect(await decodeQrImage(file, { env: nullDetectorEnv, decoder: { decode: () => 'fallback' } })).toBe('fallback');

      expect(
        await asyncCodeOf(
          decodeQrImage(file, {
            env: baseEnv,
            decoder: {
              decode() {
                throw new Error('SECRET_DECODER_CRASH');
              },
            },
          }),
        ),
      ).toBe('SCAN_FAILED');
    });
  });

  describe('BUG-QR-05: multipart, base64url and camera runtime boundaries', () => {
    it('rejects null/invalid arguments safely with typed QrExchangeError', async () => {
      expect(codeOf(() => encodeMultipart(new Uint8Array([1]), null as never))).toBe('BAD_INPUT');
      expect(codeOf(() => sessionIdOf(null as never))).toBe('BAD_INPUT');
      expect(codeOf(() => crc32Ascii(null as never))).toBe('BAD_INPUT');
      expect(codeOf(() => b64urlDecode(null as never))).toBe('BAD_CHUNK');

      const video = { srcObject: null, readyState: 4, videoWidth: 100, videoHeight: 100, play: () => Promise.resolve() };
      const md = { getUserMedia: vi.fn() };
      expect(await asyncCodeOf(startCamera(video, md, null as never))).toBe('BAD_INPUT');
      expect(await asyncCodeOf(scanFromVideo(video, () => true, null as never))).toBe('BAD_INPUT');
      for (const badMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(await asyncCodeOf(scanFromVideo(video, () => true, { intervalMs: badMs }))).toBe('BAD_INPUT');
      }
      expect(await asyncCodeOf(scanFromVideo(video, null as never))).toBe('BAD_INPUT');
      expect(MAX_SCAN_TEXT_LEN).toBe(4096);
    });
  });

  describe('§4 & §8 session isolation, zero network calls and secret-free error messages', () => {
    it('keeps concurrent Assembler instances isolated and emits zero network/console side effects', () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('network forbidden');
      });
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const pA = Uint8Array.from({ length: 800 }, (_, i) => i & 0xff);
      const pB = Uint8Array.from({ length: 800 }, (_, i) => (i ^ 0x5a) & 0xff);
      const chunksA = encodeMultipart(pA, { chunkChars: 200 });
      const chunksB = encodeMultipart(pB, { chunkChars: 200 });
      const a1 = new Assembler();
      const a2 = new Assembler();

      for (let i = 0; i < chunksA.length; i++) {
        const rev = chunksB.length - 1 - i;
        const r1 = a1.add(chunksA[i]!);
        const r2 = a2.add(chunksB[rev]!);
        if (i < chunksA.length - 1) {
          expect(codeOf(() => a1.add(chunksB[rev]!))).toBe('SESSION_MISMATCH');
        }
        expect(r1.complete).toBe(i === chunksA.length - 1);
        expect(r2.complete).toBe(i === chunksB.length - 1);
        if (r1.complete) expect(r1.payload).toEqual(pA);
        if (r2.complete) expect(r2.payload).toEqual(pB);
      }

      const secret = 'CANARY_SECRET_QR_998877';
      for (const fn of [
        () => parseChunk(`GPQ1/${secret}/0/1/00000000/AAAA`),
        () => parsePublicMetaQr(secret),
        () => parseSellerPairing(secret, ALLOWED),
        () => parseSettingsExchange(secret),
      ]) {
        try {
          fn();
        } catch (err) {
          expect((err as Error).message).not.toContain(secret);
        }
      }

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    });
  });
});
