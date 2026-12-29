import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { QrExchangeError } from './errors.js';
import { decodeQrImage } from './readers.js';
import type { BarcodeDetectorCtorLike, Canvas2dLike } from './readers.js';

const source = { size: 100, type: 'image/png' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function imageEnv(BarcodeDetector: BarcodeDetectorCtorLike) {
  const close = vi.fn();
  const canvas: Canvas2dLike = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage: () => undefined,
      getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
    }),
  };
  const createImageBitmap = vi.fn(() => Promise.resolve({ width: 10, height: 10, close }));
  const createElement = vi.fn(() => canvas);
  const decoder = { decode: vi.fn(() => 'software-result') };
  return { env: { createImageBitmap, BarcodeDetector, document: { createElement } }, close, createImageBitmap, createElement, decoder };
}

// Native support is checked before allocating a bitmap so the PNG path can skip the allocation.
function checkBitmap(s: ReturnType<typeof imageEnv>, phase: 'capability' | 'detect') {
  const expected = phase === 'detect' ? 1 : 0;
  expect(s.createImageBitmap).toHaveBeenCalledTimes(expected);
  expect(s.close).toHaveBeenCalledTimes(expected);
}

function observe(result: Promise<string | null>) {
  let outcome: { value: string | null } | { code: string } | undefined;
  const completed = result.then(
    (value) => { outcome = { value }; },
    (error: unknown) => { outcome = { code: error instanceof QrExchangeError ? error.code : 'OTHER' }; },
  );
  return { completed, outcome: () => outcome };
}

describe('decodeQrImage cancellation during native work', () => {
  it.each([
    ['capability', 'resolve'],
    ['capability', 'reject'],
    ['detect', 'resolve'],
    ['detect', 'reject'],
  ] as const)('releases any allocated bitmap before pending %s work can %s late', async (phase, settlement) => {
    const controller = new AbortController();
    const entered = deferred<void>();
    const formats = deferred<readonly string[]>();
    const detection = deferred<readonly { readonly rawValue: string }[]>();
    const constructed = vi.fn();
    const detect = vi.fn(() => {
      if (phase === 'detect') entered.resolve();
      return detection.promise;
    });
    const s = imageEnv(class {
      static getSupportedFormats() {
        if (phase === 'capability') { entered.resolve(); return formats.promise; }
        return Promise.resolve(['qr_code']);
      }
      constructor() { constructed(); }
      detect = detect;
    });
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const result = observe(decodeQrImage(source, { env: s.env, decoder: s.decoder, signal: controller.signal }));
    try {
      await entered.promise;
      controller.abort();
      await setImmediate();
      expect(result.outcome()).toEqual({ code: 'ABORTED' });
      checkBitmap(s, phase);
      expect(detect).toHaveBeenCalledTimes(phase === 'detect' ? 1 : 0);
      expect(s.createElement).not.toHaveBeenCalled();
      expect(s.decoder.decode).not.toHaveBeenCalled();
    } finally {
      if (phase === 'capability') {
        if (settlement === 'resolve') formats.resolve(['qr_code']);
        else formats.reject(new Error('late capability failure'));
        detection.resolve([{ rawValue: 'late-native-result' }]);
      } else if (settlement === 'resolve') detection.resolve([{ rawValue: 'late-native-result' }]);
      else detection.reject(new Error('late detection failure'));
      await result.completed;
      await setImmediate();
      process.off('unhandledRejection', unhandled);
    }
    expect(result.outcome()).toEqual({ code: 'ABORTED' });
    checkBitmap(s, phase);
    expect(constructed).toHaveBeenCalledTimes(phase === 'detect' ? 1 : 0);
    expect(detect).toHaveBeenCalledTimes(phase === 'detect' ? 1 : 0);
    expect(s.createElement).not.toHaveBeenCalled();
    expect(s.decoder.decode).not.toHaveBeenCalled();
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each(['capability', 'detect'] as const)('handles an abort raised synchronously while starting %s work', async (phase) => {
    const controller = new AbortController();
    const entered = deferred<void>();
    const pending = deferred<never>();
    const detect = vi.fn(() => {
      controller.abort();
      entered.resolve();
      return pending.promise;
    });
    const s = imageEnv(class {
      static getSupportedFormats() {
        if (phase === 'capability') {
          controller.abort();
          entered.resolve();
          return pending.promise;
        }
        return Promise.resolve(['qr_code']);
      }
      detect = detect;
    });
    const result = observe(decodeQrImage(source, { env: s.env, decoder: s.decoder, signal: controller.signal }));
    try {
      await entered.promise;
      await setImmediate();
      expect(result.outcome()).toEqual({ code: 'ABORTED' });
      checkBitmap(s, phase);
      expect(s.createElement).not.toHaveBeenCalled();
      expect(s.decoder.decode).not.toHaveBeenCalled();
    } finally {
      pending.reject(new Error('late reentrant failure'));
      await result.completed;
      await setImmediate();
    }
    expect(detect).toHaveBeenCalledTimes(phase === 'detect' ? 1 : 0);
    checkBitmap(s, phase);
    expect(s.createElement).not.toHaveBeenCalled();
    expect(s.decoder.decode).not.toHaveBeenCalled();
  });

  it('does not allocate a bitmap when detector construction aborts', async () => {
    const controller = new AbortController();
    const detect = vi.fn(() => Promise.resolve([{ rawValue: 'cancelled-result' }]));
    const s = imageEnv(class {
      constructor() { controller.abort(); }
      detect = detect;
    });
    const result = observe(decodeQrImage(source, { env: s.env, decoder: s.decoder, signal: controller.signal }));
    await result.completed;
    expect(result.outcome()).toEqual({ code: 'ABORTED' });
    expect(detect).not.toHaveBeenCalled();
    expect(s.createImageBitmap).not.toHaveBeenCalled();
    expect(s.close).not.toHaveBeenCalled();
    expect(s.createElement).not.toHaveBeenCalled();
    expect(s.decoder.decode).not.toHaveBeenCalled();
  });

  it('does not allocate an image or probe native support for an already aborted upload', async () => {
    const controller = new AbortController();
    controller.abort();
    const getSupportedFormats = vi.fn(() => Promise.resolve(['qr_code']));
    const s = imageEnv(class {
      static getSupportedFormats = getSupportedFormats;
      detect() { return Promise.resolve([]); }
    });
    const result = observe(decodeQrImage(source, { env: s.env, decoder: s.decoder, signal: controller.signal }));
    await result.completed;
    expect(result.outcome()).toEqual({ code: 'ABORTED' });
    expect(s.createImageBitmap).not.toHaveBeenCalled();
    expect(getSupportedFormats).not.toHaveBeenCalled();
    expect(s.close).not.toHaveBeenCalled();
    expect(s.createElement).not.toHaveBeenCalled();
  });

  it('does not return decoded text when bitmap cleanup aborts the upload', async () => {
    const controller = new AbortController();
    const s = imageEnv(class {
      detect() { return Promise.resolve([{ rawValue: 'cancelled-result' }]); }
    });
    s.close.mockImplementation(() => { controller.abort(); });
    const result = observe(decodeQrImage(source, { env: s.env, decoder: s.decoder, signal: controller.signal }));
    await result.completed;
    expect(result.outcome()).toEqual({ code: 'ABORTED' });
    expect(s.close).toHaveBeenCalledOnce();
    expect(s.createElement).not.toHaveBeenCalled();
    expect(s.decoder.decode).not.toHaveBeenCalled();
  });
});
