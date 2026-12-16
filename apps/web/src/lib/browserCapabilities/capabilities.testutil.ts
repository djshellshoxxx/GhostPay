import { vi } from 'vitest';
import { memoryIndexedDb } from '../../test/memoryIndexedDb';

/** DOMException-like value with only a name; probes must classify by name and never surface a message. */
export function domError(name: string, message = 'SYNTHETIC-MESSAGE-MUST-NOT-LEAK'): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

export interface FakeStorage extends Pick<Storage, 'setItem' | 'getItem' | 'removeItem'> {
  readonly entries: Map<string, string>;
}
export function fakeStorage(overrides: Partial<Pick<Storage, 'setItem' | 'getItem' | 'removeItem'>> = {}): FakeStorage {
  const entries = new Map<string, string>();
  return {
    entries,
    setItem: (key, value) => { entries.set(key, String(value)); },
    getItem: (key) => entries.get(key) ?? null,
    removeItem: (key) => { entries.delete(key); },
    ...overrides,
  };
}

export type CanvasMode = 'faithful' | 'blank' | 'randomized' | 'no-context' | 'read-throws' | 'create-throws';

interface Ctx2d {
  fillStyle: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray; width: number; height: number };
}

/** Minimal 2D surface: solid `#rrggbb` fills, exact readback unless a protection mode alters it. */
export function fakeDocument(mode: CanvasMode = 'faithful'): { createElement: (tag: string) => unknown; readonly created: string[] } {
  const created: string[] = [];
  return {
    created,
    createElement(tag: string): unknown {
      created.push(tag);
      if (tag === 'a') return { download: '' };
      if (mode === 'create-throws') throw domError('SecurityError');
      let width = 0;
      let height = 0;
      let pixels = new Uint8ClampedArray(0);
      const context: Ctx2d = {
        fillStyle: '#000000',
        fillRect(x, y, w, h) {
          if (pixels.length !== width * height * 4) pixels = new Uint8ClampedArray(width * height * 4);
          const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(context.fillStyle);
          if (match === null) throw new Error('unsupported fill');
          for (let j = y; j < y + h; j += 1) for (let i = x; i < x + w; i += 1) {
            const at = (j * width + i) * 4;
            pixels[at] = parseInt(match[1] as string, 16);
            pixels[at + 1] = parseInt(match[2] as string, 16);
            pixels[at + 2] = parseInt(match[3] as string, 16);
            pixels[at + 3] = 255;
          }
        },
        getImageData(_x, _y, w, h) {
          if (mode === 'read-throws') throw domError('SecurityError');
          const out = new Uint8ClampedArray(w * h * 4);
          if (pixels.length === out.length) out.set(pixels);
          if (mode === 'blank') out.fill(255);
          if (mode === 'randomized') for (let i = 0; i < out.length; i += 5) out[i] = (out[i] as number) ^ 1;
          return { data: out, width: w, height: h };
        },
      };
      return {
        set width(value: number) { width = value; },
        get width() { return width; },
        set height(value: number) { height = value; },
        get height() { return height; },
        getContext: () => (mode === 'no-context' ? null : context),
      };
    },
  };
}

export interface HealthyOptions {
  readonly canvas?: CanvasMode;
}

/** A fully capable browser. Every spy marks an API a passive probe must not call. */
export function healthyGlobals(options: HealthyOptions = {}): Record<string, unknown> & {
  readonly spies: { readonly writeText: ReturnType<typeof vi.fn>; readonly readText: ReturnType<typeof vi.fn>; readonly getUserMedia: ReturnType<typeof vi.fn>; readonly estimate: ReturnType<typeof vi.fn>; readonly worker: ReturnType<typeof vi.fn> };
  readonly document: ReturnType<typeof fakeDocument>;
} {
  const writeText = vi.fn();
  const readText = vi.fn();
  const getUserMedia = vi.fn();
  const estimate = vi.fn();
  const worker = vi.fn();
  const objectUrls = new Set<string>();
  let counter = 0;
  return {
    isSecureContext: true,
    crypto: globalThis.crypto,
    indexedDB: memoryIndexedDb(),
    localStorage: fakeStorage(),
    sessionStorage: fakeStorage(),
    navigator: {
      clipboard: { writeText, readText },
      mediaDevices: { getUserMedia },
      storage: { estimate },
    },
    Worker: worker,
    Blob: globalThis.Blob,
    URL: {
      createObjectURL: (): string => { counter += 1; const url = `blob:fake/${counter}`; objectUrls.add(url); return url; },
      revokeObjectURL: (url: string): void => { objectUrls.delete(url); },
    },
    document: fakeDocument(options.canvas ?? 'faithful'),
    WebAssembly: globalThis.WebAssembly,
    spies: { writeText, readText, getUserMedia, estimate, worker },
  };
}

/** An object whose named properties throw the given error name when read, like Firefox with site data blocked. */
export function withThrowingGetter<T extends object>(target: T, key: string, errorName: string): T {
  Object.defineProperty(target, key, { configurable: true, enumerable: true, get() { throw domError(errorName); } });
  return target;
}
