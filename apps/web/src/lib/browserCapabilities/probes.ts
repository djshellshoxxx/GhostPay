import type { CapabilityGlobals, CapabilityId, CapabilityResult, ReasonCode } from './types';

/**
 * One probe per capability. Rules every probe follows:
 * - Globals are read defensively: a throwing getter (Firefox with site data blocked) or a null value is a result, never an exception.
 * - A result carries a closed reason code. Error names classify the reason; error messages and values are never read into it.
 * - APIs that prompt the user or change user-visible state (camera, clipboard read and write, Worker construction,
 *   storage.estimate) are checked for presence only. Probe data written to storage is random-named, non-secret and removed.
 * - Nothing here touches the network, the user agent, or any identifying browser property.
 */
export interface ProbeContext {
  readonly g: CapabilityGlobals;
  readonly timeoutMs: number;
}

type Read = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: ReasonCode };
type Probe = (context: ProbeContext) => CapabilityResult | Promise<CapabilityResult>;

const PROBE_VALUE = 'ghostpay-capability-probe';
const PROBE_PREFIX = '__ghostpay_capprobe_';
const IDB_STORE = 'probe';
const IDB_RECORD = 'probe';
const SHA256_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
/** NIST/McGrew-Viega AES-GCM test case 2: all-zero 128-bit key, 96-bit IV and plaintext block (public test vector, not a secret). */
const AES_GCM_KAT = '0388dace60b6a392f328c2b971b2fe78ab6e47d42cec13bdf53a67b21257bddf';
const EMPTY_WASM_MODULE = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const CANVAS_SIDE = 16;
const TIMED_OUT = Symbol('timed-out');

const done = (id: CapabilityId, status: CapabilityResult['status'], reason: ReasonCode): CapabilityResult => ({ id, status, reason });
const unavailable = (id: CapabilityId, reason: ReasonCode): CapabilityResult => done(id, 'unavailable', reason);
const isObjectLike = (value: unknown): value is Record<string, unknown> => (typeof value === 'object' && value !== null) || typeof value === 'function';

function errorName(error: unknown): string {
  try {
    if (isObjectLike(error)) {
      const name = error['name'];
      if (typeof name === 'string') return name;
    }
  } catch { /* A hostile error object has no usable name. */ }
  return '';
}

/** Classifies by the DOMException name only. Messages can carry origin or path details and are never read. */
function classify(error: unknown): ReasonCode {
  switch (errorName(error)) {
    case 'SecurityError':
    case 'NotAllowedError':
      return 'access-denied';
    case 'QuotaExceededError':
    case 'NS_ERROR_DOM_QUOTA_REACHED':
      return 'quota-exceeded';
    default:
      return 'threw';
  }
}

function read(target: unknown, key: string): Read {
  if (!isObjectLike(target)) return { ok: true, value: undefined };
  try {
    return { ok: true, value: target[key] };
  } catch (error) {
    return { ok: false, reason: classify(error) };
  }
}

/** Reads a chain of properties; an unreadable link reports its own reason, an absent link yields undefined. */
function readPath(root: unknown, ...keys: readonly string[]): Read {
  let current: unknown = root;
  for (const key of keys) {
    const step = read(current, key);
    if (!step.ok) return step;
    current = step.value;
  }
  return { ok: true, value: current };
}

/** Reason for a missing API: an insecure page explains why secure-context-only APIs are absent. */
function missing(g: CapabilityGlobals): ReasonCode {
  const secure = read(g, 'isSecureContext');
  return secure.ok && secure.value === false ? 'insecure-context' : 'absent';
}

function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => { timer = setTimeout(() => { resolve(TIMED_OUT); }, ms); });
  return Promise.race([work, deadline]).finally(() => { clearTimeout(timer); });
}

const hex = (buffer: ArrayBuffer): string => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** Random, non-secret probe name. Without cryptographic randomness a named probe could collide with another tab's. */
function randomProbeName(g: CapabilityGlobals): string | undefined {
  const crypto = read(g, 'crypto');
  if (!crypto.ok || !isObjectLike(crypto.value)) return undefined;
  const source = crypto.value;
  try {
    if (typeof source['randomUUID'] === 'function') return `${PROBE_PREFIX}${(source['randomUUID'] as () => string)().replaceAll('-', '')}`;
  } catch { /* randomUUID needs a secure context; try getRandomValues. */ }
  try {
    if (typeof source['getRandomValues'] === 'function') {
      const bytes = (source['getRandomValues'] as (a: Uint8Array) => Uint8Array)(new Uint8Array(16));
      return `${PROBE_PREFIX}${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    }
  } catch { /* No randomness: the named probes report no-randomness. */ }
  return undefined;
}

const secureContext: Probe = ({ g }) => {
  const secure = read(g, 'isSecureContext');
  if (!secure.ok) return unavailable('secureContext', secure.reason);
  if (secure.value === true) return done('secureContext', 'available', 'ok');
  return unavailable('secureContext', secure.value === false ? 'insecure-context' : 'absent');
};

async function aesGcmWorks(subtle: Record<string, unknown>, ms: number): Promise<boolean> {
  try {
    const importKey = subtle['importKey'];
    const encrypt = subtle['encrypt'];
    if (typeof importKey !== 'function' || typeof encrypt !== 'function') return false;
    const keyWork = (importKey as (...a: unknown[]) => Promise<unknown>).call(subtle, 'raw', new Uint8Array(16), { name: 'AES-GCM' }, false, ['encrypt']);
    const key = await withDeadline(keyWork, ms);
    if (key === TIMED_OUT) return false;
    const out = await withDeadline((encrypt as (...a: unknown[]) => Promise<ArrayBuffer>).call(subtle, { name: 'AES-GCM', iv: new Uint8Array(12) }, key, new Uint8Array(16)), ms);
    return out !== TIMED_OUT && hex(out) === AES_GCM_KAT;
  } catch {
    return false;
  }
}

const webCrypto: Probe = async ({ g, timeoutMs }) => {
  const subtle = readPath(g, 'crypto', 'subtle');
  if (!subtle.ok) return unavailable('webCrypto', subtle.reason);
  if (!isObjectLike(subtle.value) || typeof subtle.value['digest'] !== 'function') return unavailable('webCrypto', missing(g));
  const api = subtle.value;
  let digest: ArrayBuffer | typeof TIMED_OUT;
  try {
    digest = await withDeadline((api['digest'] as (...a: unknown[]) => Promise<ArrayBuffer>).call(api, 'SHA-256', new Uint8Array([97, 98, 99])), timeoutMs);
  } catch (error) {
    return unavailable('webCrypto', classify(error));
  }
  if (digest === TIMED_OUT) return unavailable('webCrypto', 'timeout');
  if (hex(digest) !== SHA256_ABC) return unavailable('webCrypto', 'mismatch');
  return (await aesGcmWorks(api, timeoutMs)) ? done('webCrypto', 'available', 'ok') : done('webCrypto', 'degraded', 'partial');
};

function storageProbe(id: 'localStorage' | 'sessionStorage'): Probe {
  return ({ g }) => {
    const found = read(g, id);
    if (!found.ok) return unavailable(id, found.reason);
    const storage = found.value;
    if (!isObjectLike(storage) || typeof storage['setItem'] !== 'function' || typeof storage['getItem'] !== 'function' || typeof storage['removeItem'] !== 'function') {
      return unavailable(id, 'absent');
    }
    const key = randomProbeName(g);
    if (key === undefined) return unavailable(id, 'no-randomness');
    const set = storage['setItem'] as (k: string, v: string) => void;
    const get = storage['getItem'] as (k: string) => string | null;
    const remove = storage['removeItem'] as (k: string) => void;
    try {
      set.call(storage, key, PROBE_VALUE);
    } catch (error) {
      try { remove.call(storage, key); } catch { /* No sensitive value was stored. */ }
      return unavailable(id, classify(error));
    }
    let equal = false;
    try { equal = get.call(storage, key) === PROBE_VALUE; } catch { /* A failed read is not evidence of usable storage. */ }
    let cleaned = true;
    try {
      remove.call(storage, key);
      if (get.call(storage, key) !== null) cleaned = false;
    } catch {
      cleaned = false;
    }
    if (!equal) return unavailable(id, 'mismatch');
    return cleaned ? done(id, 'available', 'ok') : done(id, 'degraded', 'cleanup-failed');
  };
}

function settled(request: unknown): Promise<boolean> {
  return new Promise((resolve) => {
    if (!isObjectLike(request)) { resolve(false); return; }
    request['onsuccess'] = () => { resolve(true); };
    request['onerror'] = () => { resolve(false); };
  });
}

function roundTrip(db: Record<string, unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const tx = (db['transaction'] as (s: string, m: string) => Record<string, unknown>).call(db, IDB_STORE, 'readwrite');
      const store = (tx['objectStore'] as (s: string) => Record<string, unknown>).call(tx, IDB_STORE);
      (store['put'] as (v: unknown, k: string) => unknown).call(store, PROBE_VALUE, IDB_RECORD);
      const readRequest = (store['get'] as (k: string) => Record<string, unknown>).call(store, IDB_RECORD);
      let value: unknown;
      readRequest['onsuccess'] = () => { value = readRequest['result']; };
      tx['oncomplete'] = () => { resolve(value === PROBE_VALUE); };
      tx['onerror'] = () => { resolve(false); };
      tx['onabort'] = () => { resolve(false); };
    } catch {
      resolve(false);
    }
  });
}

const indexedDb: Probe = async ({ g, timeoutMs }) => {
  const found = read(g, 'indexedDB');
  if (!found.ok) return unavailable('indexedDb', found.reason);
  const factory = found.value;
  // Without deleteDatabase a probe could not remove its own database, so it is not attempted.
  if (!isObjectLike(factory) || typeof factory['open'] !== 'function' || typeof factory['deleteDatabase'] !== 'function') return unavailable('indexedDb', 'absent');
  const name = randomProbeName(g);
  if (name === undefined) return unavailable('indexedDb', 'no-randomness');
  let request: Record<string, unknown>;
  try {
    request = (factory['open'] as (n: string, v: number) => Record<string, unknown>).call(factory, name, 1);
  } catch (error) {
    // A synchronous refusal (SecurityError when site data is blocked) creates nothing.
    return unavailable('indexedDb', classify(error));
  }
  let abandoned = false;
  let openDb: Record<string, unknown> | undefined;
  const opened = new Promise<Record<string, unknown> | undefined>((resolve) => {
    try {
      request['onupgradeneeded'] = () => {
        try { ((request['result'] as Record<string, unknown>)['createObjectStore'] as (s: string) => unknown).call(request['result'], IDB_STORE); } catch { /* The round trip then fails. */ }
      };
      request['onsuccess'] = () => {
        // An open connection that arrives after the deadline is closed at once so the pending delete can proceed.
        if (abandoned) { try { ((request['result'] as Record<string, unknown>)['close'] as () => void).call(request['result']); } catch { /* Nothing else to release. */ } return; }
        resolve(request['result'] as Record<string, unknown>);
      };
      request['onerror'] = () => { resolve(undefined); };
    } catch {
      resolve(undefined);
    }
  });
  const attempt = async (): Promise<CapabilityResult> => {
    const db = await opened;
    if (db === undefined) return unavailable('indexedDb', 'threw');
    openDb = db;
    return (await roundTrip(db)) ? done('indexedDb', 'available', 'ok') : unavailable('indexedDb', 'mismatch');
  };
  const outcome = await withDeadline(attempt(), timeoutMs);
  abandoned = true;
  const status = outcome === TIMED_OUT ? unavailable('indexedDb', 'timeout') : outcome;
  try { (openDb?.['close'] as (() => void) | undefined)?.call(openDb); } catch { /* Deletion below reports whether cleanup worked. */ }
  let removed: boolean;
  try {
    const deletion = await withDeadline(settled((factory['deleteDatabase'] as (n: string) => unknown).call(factory, name)), timeoutMs);
    removed = deletion === true;
  } catch {
    removed = false;
  }
  // A refused or failed open leaves nothing to delete; a working probe that cannot be removed is degraded, not hidden.
  if (status.status !== 'available') return status;
  return removed ? status : done('indexedDb', 'degraded', 'cleanup-failed');
};

const presence = (id: CapabilityId, find: (g: CapabilityGlobals) => Read, isPresent: (value: unknown) => boolean): Probe => ({ g }) => {
  const found = find(g);
  if (!found.ok) return unavailable(id, found.reason);
  return isPresent(found.value) ? done(id, 'available', 'presence-only') : unavailable(id, missing(g));
};
const isFunction = (value: unknown): boolean => typeof value === 'function';

/** Presence of a clipboard method, downgraded to unavailable only when the permission is already known to be denied. */
function clipboardProbe(id: 'clipboardWrite' | 'clipboardRead', method: 'writeText' | 'readText', permission: 'clipboard-write' | 'clipboard-read'): Probe {
  return async ({ g, timeoutMs }) => {
    const found = readPath(g, 'navigator', 'clipboard', method);
    if (!found.ok) return unavailable(id, found.reason);
    if (typeof found.value !== 'function') return unavailable(id, missing(g));
    // permissions.query never prompts. Engines that do not know the permission name (Firefox) reject: that is "unknown", not "denied".
    try {
      const permissions = readPath(g, 'navigator', 'permissions');
      if (permissions.ok && isObjectLike(permissions.value) && typeof permissions.value['query'] === 'function') {
        const state = await withDeadline((permissions.value['query'] as (d: { name: string }) => Promise<{ state?: unknown }>).call(permissions.value, { name: permission }), timeoutMs);
        if (state !== TIMED_OUT && isObjectLike(state) && state['state'] === 'denied') return unavailable(id, 'access-denied');
      }
    } catch { /* Unsupported permission name or hostile permissions object: keep presence-only. */ }
    return done(id, 'available', 'presence-only');
  };
}

const blobDownload: Probe = ({ g }) => {
  const blob = read(g, 'Blob');
  const url = read(g, 'URL');
  if (!blob.ok) return unavailable('blobDownload', blob.reason);
  if (!url.ok) return unavailable('blobDownload', url.reason);
  if (typeof blob.value !== 'function' || !isObjectLike(url.value) || typeof url.value['createObjectURL'] !== 'function') return unavailable('blobDownload', 'absent');
  const urls = url.value;
  let created: unknown;
  try {
    created = (urls['createObjectURL'] as (b: unknown) => unknown).call(urls, new (blob.value as new (parts: string[]) => unknown)([PROBE_VALUE]));
  } catch (error) {
    return unavailable('blobDownload', classify(error));
  }
  if (typeof created !== 'string' || !created.startsWith('blob:')) return unavailable('blobDownload', 'mismatch');
  let revoked = false;
  try {
    (urls['revokeObjectURL'] as (u: string) => void).call(urls, created);
    revoked = true;
  } catch { /* Reported as cleanup-failed below. */ }
  if (!revoked) return done('blobDownload', 'degraded', 'cleanup-failed');
  // The app saves files through a download link; a link element without `download` cannot name or save the file.
  const document = read(g, 'document');
  let link: unknown;
  try {
    if (document.ok && isObjectLike(document.value) && typeof document.value['createElement'] === 'function') {
      link = (document.value['createElement'] as (t: string) => unknown).call(document.value, 'a');
    }
  } catch { /* No link element: partial. */ }
  return isObjectLike(link) && 'download' in link ? done('blobDownload', 'available', 'ok') : done('blobDownload', 'degraded', 'partial');
};

const webAssembly: Probe = ({ g }) => {
  const wasm = read(g, 'WebAssembly');
  if (!wasm.ok) return unavailable('webAssembly', wasm.reason);
  if (!isObjectLike(wasm.value) || typeof wasm.value['validate'] !== 'function') return unavailable('webAssembly', 'absent');
  try {
    return (wasm.value['validate'] as (b: Uint8Array) => unknown).call(wasm.value, new Uint8Array(EMPTY_WASM_MODULE)) === true
      ? done('webAssembly', 'available', 'ok')
      : done('webAssembly', 'degraded', 'mismatch');
  } catch {
    return done('webAssembly', 'degraded', 'threw');
  }
};

/**
 * Readback fidelity of a 2D canvas. Interactive: Tor Browser can answer canvas data extraction with blank or altered pixels and
 * may ask the person for permission, so this only runs when the caller explicitly includes it, at a moment the person caused.
 */
const canvasReadback: Probe = ({ g }) => {
  const found = read(g, 'document');
  if (!found.ok) return unavailable('canvasReadback', found.reason);
  const document = found.value;
  if (!isObjectLike(document) || typeof document['createElement'] !== 'function') return unavailable('canvasReadback', 'absent');
  let canvas: Record<string, unknown> | undefined;
  try {
    canvas = (document['createElement'] as (t: string) => Record<string, unknown>).call(document, 'canvas');
    if (!isObjectLike(canvas)) return unavailable('canvasReadback', 'absent');
    canvas['width'] = CANVAS_SIDE;
    canvas['height'] = CANVAS_SIDE;
    const context = typeof canvas['getContext'] === 'function' ? (canvas['getContext'] as (k: string, o: object) => Record<string, unknown> | null).call(canvas, '2d', { willReadFrequently: true }) : null;
    if (!isObjectLike(context)) return unavailable('canvasReadback', 'absent');
    const expected = new Uint8ClampedArray(CANVAS_SIDE * CANVAS_SIDE * 4);
    for (let row = 0; row < CANVAS_SIDE; row += 1) {
      const color = [(row * 16 + 7) & 255, (255 - row * 13) & 255, (row * 29 + 3) & 255] as const;
      context['fillStyle'] = `#${color.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
      (context['fillRect'] as (x: number, y: number, w: number, h: number) => void).call(context, 0, row, CANVAS_SIDE, 1);
      for (let column = 0; column < CANVAS_SIDE; column += 1) {
        const at = (row * CANVAS_SIDE + column) * 4;
        expected[at] = color[0];
        expected[at + 1] = color[1];
        expected[at + 2] = color[2];
        expected[at + 3] = 255;
      }
    }
    const image = (context['getImageData'] as (x: number, y: number, w: number, h: number) => { data?: ArrayLike<number> }).call(context, 0, 0, CANVAS_SIDE, CANVAS_SIDE);
    const data = image.data;
    if (data === undefined || data.length !== expected.length) return done('canvasReadback', 'degraded', 'readback-altered');
    let same = true;
    let uniform = true;
    for (let i = 0; i < expected.length; i += 1) {
      if (data[i] !== expected[i]) same = false;
      if (data[i] !== data[i % 4]) uniform = false;
    }
    if (same) return done('canvasReadback', 'available', 'ok');
    return done('canvasReadback', 'degraded', uniform ? 'readback-blank' : 'readback-altered');
  } catch (error) {
    return unavailable('canvasReadback', classify(error));
  } finally {
    try {
      if (canvas !== undefined && isObjectLike(canvas)) { canvas['width'] = 0; canvas['height'] = 0; }
    } catch { /* Nothing else to release. */ }
  }
};

export const PROBES: Readonly<Record<CapabilityId, Probe>> = {
  secureContext,
  webCrypto,
  indexedDb,
  localStorage: storageProbe('localStorage'),
  sessionStorage: storageProbe('sessionStorage'),
  storageEstimate: presence('storageEstimate', (g) => readPath(g, 'navigator', 'storage', 'estimate'), isFunction),
  worker: presence('worker', (g) => read(g, 'Worker'), isFunction),
  blobDownload,
  clipboardWrite: clipboardProbe('clipboardWrite', 'writeText', 'clipboard-write'),
  clipboardRead: clipboardProbe('clipboardRead', 'readText', 'clipboard-read'),
  canvasReadback,
  camera: presence('camera', (g) => readPath(g, 'navigator', 'mediaDevices', 'getUserMedia'), isFunction),
  webAssembly,
};
