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
  /** Used only by {@link detectRuntimeAsync} (blob: worker probe and timeouts). */
  readonly Blob?: unknown;
  readonly URL?: unknown;
  readonly setTimeout?: unknown;
  readonly clearTimeout?: unknown;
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
 *
 * Synchronous capability HINT only: under a Content-Security-Policy without `'wasm-unsafe-eval'` it still reports
 * `webassembly: true` although compiling is blocked, and it cannot see a `worker-src` that blocks `blob:` workers
 * (W5). Gate proving on {@link detectRuntimeAsync}.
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
  webassembly: 'WebAssembly is unavailable or disabled (for example by a hardened browser security level, or a Content-Security-Policy without \'wasm-unsafe-eval\'); in-browser proving cannot run.',
  'web-worker': 'Web Workers are unavailable, or workers from blob: URLs are blocked (Content-Security-Policy worker-src); proving would block or stall the page.',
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

type Timer = (f: () => void, ms: number) => unknown;

/**
 * Settles with `start`'s verdict, or `false` after `ms`. `start` returns an optional cleanup that runs exactly once.
 * Never rejects.
 */
function settleWithin(g: RuntimeGlobals, ms: number, start: (done: (ok: boolean) => void) => (() => void) | void): Promise<boolean> {
  const set = (typeof g.setTimeout === 'function' ? g.setTimeout : globalThis.setTimeout) as Timer;
  const clear = (typeof g.clearTimeout === 'function' ? g.clearTimeout : globalThis.clearTimeout) as (t: unknown) => void;
  return new Promise<boolean>((resolve) => {
    let finished = false;
    let cleanup: (() => void) | void = undefined;
    let timer: unknown;
    const tidy = (): void => {
      try {
        if (typeof cleanup === 'function') cleanup();
      } catch {
        /* best effort */
      }
      cleanup = undefined;
    };
    const done = (ok: boolean): void => {
      if (finished) return;
      finished = true;
      try {
        clear(timer);
      } catch {
        /* best effort */
      }
      tidy();
      resolve(ok === true);
    };
    try {
      timer = set(() => done(false), ms);
      cleanup = start(done);
    } catch {
      done(false);
    }
    if (finished) tidy();
  });
}

/** Compiles and instantiates the empty module: CSP without 'wasm-unsafe-eval' blocks this while `validate` passes. */
function wasmInstantiates(g: RuntimeGlobals, ms: number): Promise<boolean> {
  return settleWithin(g, ms, (done) => {
    const W = g.WebAssembly as { instantiate?: unknown };
    if (typeof W !== 'object' || W === null || typeof W.instantiate !== 'function') return done(false);
    const run = W.instantiate as (b: Uint8Array) => Promise<unknown>;
    Promise.resolve()
      .then(() => run.call(W, EMPTY_WASM_MODULE.slice()))
      .then((r) => done(typeof r === 'object' && r !== null && typeof (r as { instance?: unknown }).instance === 'object' && (r as { instance?: unknown }).instance !== null), () => done(false));
  });
}

interface ProbeWorker {
  onmessage: ((e: { readonly data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  terminate?: () => void;
}

/** Starts a worker from a blob: URL that posts `1` back (the RAILGUN prover's worker pool uses blob: workers, W5). */
function blobWorkerRuns(g: RuntimeGlobals, ms: number): Promise<boolean> {
  return settleWithin(g, ms, (done) => {
    const U = g.URL as { createObjectURL?: unknown; revokeObjectURL?: unknown } | null | undefined;
    if (typeof g.Blob !== 'function' || typeof g.Worker !== 'function' || (typeof U !== 'function' && typeof U !== 'object') || U === null || typeof U.createObjectURL !== 'function') {
      return done(false);
    }
    const BlobCtor = g.Blob as new (parts: string[], o: { type: string }) => unknown;
    const WorkerCtor = g.Worker as new (url: string) => ProbeWorker;
    const url = (U.createObjectURL as (b: unknown) => string).call(U, new BlobCtor(['postMessage(1);'], { type: 'text/javascript' }));
    let w: ProbeWorker | undefined;
    const cleanup = (): void => {
      try {
        w?.terminate?.();
      } finally {
        if (typeof U.revokeObjectURL === 'function') (U.revokeObjectURL as (u: string) => void).call(U, url);
      }
    };
    try {
      w = new WorkerCtor(url);
      w.onmessage = (e) => done(e.data === 1);
      w.onerror = () => done(false);
    } catch {
      done(false);
    }
    return cleanup;
  });
}

export interface RuntimeProbeOptions {
  /**
   * Also start a worker from a `blob:` URL and wait for its reply; `web-worker` is then true only if it ran. Detects a
   * CSP `worker-src` that blocks `blob:` (proving would otherwise stall, W5). Default false.
   */
  readonly blobWorker?: boolean;
  /** Timeout per active probe in milliseconds, 1..60000 (default 3000). A timeout reports `false`. */
  readonly timeoutMs?: number;
}

/**
 * {@link detectRuntime}, then active probes (R1, W5): `webassembly` is true only if the empty module actually compiles
 * and instantiates, and with `blobWorker` `web-worker` is true only if a blob: worker actually replies. Side effects:
 * one tiny WebAssembly instance and, when asked, one short-lived worker; nothing is fetched. Never rejects.
 * @throws SettlementError INVALID_INPUT for bad options.
 */
export async function detectRuntimeAsync(g: RuntimeGlobals = globalThis, opts: RuntimeProbeOptions = {}): Promise<RuntimeReport> {
  if (typeof opts !== 'object' || opts === null) return fail('INVALID_INPUT', 'runtime probe options must be an object');
  const ms = opts.timeoutMs ?? 3000;
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 1 || ms > 60_000) fail('INVALID_INPUT', 'timeoutMs must be 1..60000');
  if (opts.blobWorker !== undefined && typeof opts.blobWorker !== 'boolean') fail('INVALID_INPUT', 'blobWorker must be a boolean');
  const out: Record<RuntimeFeature, boolean> = { ...detectRuntime(g) };
  if (out.webassembly) out.webassembly = await wasmInstantiates(g, ms);
  if (opts.blobWorker === true && out['web-worker']) out['web-worker'] = await blobWorkerRuns(g, ms);
  return Object.freeze(out);
}

const DISABLED_WASM = Object.freeze({ validate: (): boolean => false });
const WORKING_WASM = Object.freeze({ validate: (): boolean => true, instantiate: (): Promise<unknown> => Promise.resolve({ module: {}, instance: {} }) });
const CSP_BLOCKED_WASM = Object.freeze({ validate: (): boolean => true, instantiate: (): Promise<unknown> => Promise.reject(new Error('CompileError: refused by Content-Security-Policy')) });
const STUB_IDB = Object.freeze({ open: (): undefined => undefined });
/** Simulated worker: replies `1` on the next tick, like the probe script would. */
class StubWorker implements ProbeWorker {
  public onmessage: ((e: { readonly data: unknown }) => void) | null = null;
  public onerror: ((e: unknown) => void) | null = null;
  public constructor() {
    globalThis.setTimeout(() => this.onmessage?.({ data: 1 }), 0);
  }
  public terminate(): void {
    this.onmessage = null;
  }
}
/** Simulated worker under CSP `worker-src` without `blob:`: construction is refused. */
class BlockedBlobWorker {
  public constructor() {
    throw new Error('SecurityError: refused by Content-Security-Policy worker-src');
  }
}
const SIM_URL = Object.freeze({ createObjectURL: (): string => 'blob:simulated', revokeObjectURL: (): undefined => undefined });

/**
 * Simulated global sets for tests and conformance runs. They are approximations, not measurements of a real
 * browser: Tor Browser behaviour at each security level is [UNVERIFIED] here (see README "Runtime").
 */
export const RUNTIME_PROFILES: Readonly<Record<'tor-browser-safer-like' | 'static-hosting-like' | 'strict-csp-like', RuntimeGlobals>> = Object.freeze({
  /** WebAssembly disabled, no SharedArrayBuffer, not isolated; WebCrypto and BigInt present. */
  'tor-browser-safer-like': Object.freeze({
    BigInt, crypto: globalThis.crypto, WebAssembly: DISABLED_WASM, Worker: StubWorker, Blob: globalThis.Blob, URL: SIM_URL, indexedDB: STUB_IDB, crossOriginIsolated: false,
  }),
  /** Ordinary browser on a static host without COOP/COEP: WASM and workers, no SharedArrayBuffer. */
  'static-hosting-like': Object.freeze({
    BigInt, crypto: globalThis.crypto, WebAssembly: WORKING_WASM, Worker: StubWorker, Blob: globalThis.Blob, URL: SIM_URL, indexedDB: STUB_IDB, crossOriginIsolated: false,
  }),
  /**
   * R1 (W5): a page whose CSP lacks `'wasm-unsafe-eval'` and blocks `blob:` workers. `detectRuntime` (sync) reports
   * WebAssembly and workers present; `detectRuntimeAsync` reports both false.
   */
  'strict-csp-like': Object.freeze({
    BigInt, crypto: globalThis.crypto, WebAssembly: CSP_BLOCKED_WASM, Worker: BlockedBlobWorker, Blob: globalThis.Blob, URL: SIM_URL, indexedDB: STUB_IDB, crossOriginIsolated: false,
  }),
});
