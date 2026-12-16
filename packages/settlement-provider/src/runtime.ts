import { fail } from './errors.js';
import { denseArray } from './input.js';

export const RUNTIME_FEATURES = Object.freeze([
  'bigint', 'crypto-random', 'crypto-subtle', 'webassembly', 'web-worker', 'shared-array-buffer', 'cross-origin-isolated', 'indexeddb',
] as const);
export type RuntimeFeature = (typeof RUNTIME_FEATURES)[number];
export type RuntimeReport = Readonly<Record<RuntimeFeature, boolean>>;

/** The globals detection reads. Inject a plain object in tests; production passes nothing (uses `globalThis`). */
export interface RuntimeGlobals {
  readonly BigInt?: unknown;
  readonly crypto?: unknown;
  readonly WebAssembly?: unknown;
  readonly Worker?: unknown;
  readonly SharedArrayBuffer?: unknown;
  readonly crossOriginIsolated?: unknown;
  readonly indexedDB?: unknown;
}

/** Smallest valid module: magic `\0asm` + version 1. */
const EMPTY_WASM_MODULE = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const fn = (o: unknown, k: string): boolean => typeof o === 'object' && o !== null && typeof (o as Record<string, unknown>)[k] === 'function';

const PROBES: Readonly<Record<RuntimeFeature, (g: RuntimeGlobals) => boolean>> = {
  bigint: (g) => typeof g.BigInt === 'function',
  'crypto-random': (g) => fn(g.crypto, 'getRandomValues'),
  'crypto-subtle': (g) => typeof g.crypto === 'object' && g.crypto !== null && fn((g.crypto as { subtle?: unknown }).subtle, 'digest'),
  webassembly: (g) => fn(g.WebAssembly, 'validate') && (g.WebAssembly as { validate(b: Uint8Array): unknown }).validate(EMPTY_WASM_MODULE) === true,
  'web-worker': (g) => typeof g.Worker === 'function',
  'shared-array-buffer': (g) => typeof g.SharedArrayBuffer === 'function',
  'cross-origin-isolated': (g) => g.crossOriginIsolated === true,
  indexeddb: (g) => fn(g.indexedDB, 'open'),
};

/**
 * Feature detection without side effects beyond `WebAssembly.validate` of an empty module. Every probe that throws
 * (hostile or locked-down getters) reports `false`.
 */
export function detectRuntime(g: RuntimeGlobals = globalThis): RuntimeReport {
  const out = {} as Record<RuntimeFeature, boolean>;
  for (const f of RUNTIME_FEATURES) {
    try {
      out[f] = PROBES[f](g);
    } catch {
      out[f] = false;
    }
  }
  return Object.freeze(out);
}

const WHY: Readonly<Record<RuntimeFeature, string>> = {
  bigint: 'BigInt is unavailable; exact base-unit amounts cannot be computed.',
  'crypto-random': 'crypto.getRandomValues is unavailable; there is no secure randomness.',
  'crypto-subtle': 'WebCrypto SubtleCrypto is unavailable (it needs a secure context); intent digests cannot be computed.',
  webassembly: 'WebAssembly is unavailable or disabled (for example by a hardened browser security level); in-browser proving cannot run.',
  'web-worker': 'Web Workers are unavailable; proving would block the page.',
  'shared-array-buffer': 'SharedArrayBuffer is unavailable; multi-threaded proving is not possible.',
  'cross-origin-isolated': 'The page is not cross-origin isolated (static hosting without COOP/COEP headers).',
  indexeddb: 'IndexedDB is unavailable or blocked; the intent journal cannot persist across reloads.',
};

function check(required: readonly RuntimeFeature[], report: RuntimeReport): RuntimeFeature[] {
  if (denseArray(required, 'required runtime features').some((f) => !RUNTIME_FEATURES.includes(f as RuntimeFeature))) fail('INVALID_INPUT', 'unknown runtime feature');
  if (typeof report !== 'object' || report === null || RUNTIME_FEATURES.some((f) => typeof report[f] !== 'boolean')) fail('INVALID_INPUT', 'malformed runtime report');
  return required.filter((f) => !report[f]);
}

/** @returns One plain-language explanation per missing required feature. */
export function explainMissing(required: readonly RuntimeFeature[], report: RuntimeReport): readonly string[] {
  return check(required, report).map((f) => WHY[f]);
}

/**
 * @throws SettlementError RUNTIME_UNSUPPORTED naming each missing feature and why it matters; INVALID_INPUT.
 */
export function assertRuntime(required: readonly RuntimeFeature[], report: RuntimeReport): void {
  const missing = check(required, report);
  if (missing.length > 0) fail('RUNTIME_UNSUPPORTED', `runtime lacks ${missing.join(', ')}: ${missing.map((f) => WHY[f]).join(' ')}`);
}

const DISABLED_WASM = Object.freeze({ validate: (): boolean => false });
const STUB_IDB = Object.freeze({ open: (): undefined => undefined });
const STUB_WORKER = function Worker(): void {};

/**
 * Simulated global sets for tests and conformance runs. They are approximations, not measurements of a real
 * browser: Tor Browser behaviour at each security level is [UNVERIFIED] here (see README "Runtime").
 */
export const RUNTIME_PROFILES: Readonly<Record<'tor-browser-safer-like' | 'static-hosting-like', RuntimeGlobals>> = Object.freeze({
  /** WebAssembly disabled, no SharedArrayBuffer, not isolated; WebCrypto and BigInt present. */
  'tor-browser-safer-like': Object.freeze({ BigInt, crypto: globalThis.crypto, WebAssembly: DISABLED_WASM, Worker: STUB_WORKER, indexedDB: STUB_IDB, crossOriginIsolated: false }),
  /** Ordinary browser on a static host without COOP/COEP: WASM and workers, no SharedArrayBuffer. */
  'static-hosting-like': Object.freeze({
    BigInt, crypto: globalThis.crypto, WebAssembly: Object.freeze({ validate: (): boolean => true }), Worker: STUB_WORKER, indexedDB: STUB_IDB, crossOriginIsolated: false,
  }),
});
