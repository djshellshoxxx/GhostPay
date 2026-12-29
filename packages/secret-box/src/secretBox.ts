/** Error codes thrown by this package. Messages are fixed and never contain secret material. */
export type SecretBoxErrorCode = 'DISPOSED' | 'SERIALIZE' | 'ASYNC_IN_SYNC_USE' | 'INVALID_INPUT' | 'SECRET_IN_PAYLOAD';

/** Error with a stable {@link SecretBoxErrorCode}. */
export class SecretBoxError extends Error {
  /** Machine-readable code. */
  public readonly code: SecretBoxErrorCode;

  /**
   * @param code Stable code.
   * @param message Fixed text.
   */
  public constructor(code: SecretBoxErrorCode, message: string) {
    super(message);
    this.name = 'SecretBoxError';
    this.code = code;
  }
}

/** Minimal randomness interface (Web Crypto's `crypto`). */
export type RandomSource = Pick<Crypto, 'getRandomValues'>;

interface State {
  bytes: Uint8Array | null;
  readonly label: string;
}

/** Module-private storage: the box object itself holds no own data properties. */
const STATE = new WeakMap<SecretBox, State>();
const INSPECT = Symbol.for('nodejs.util.inspect.custom');
const LABEL_RE = /^[A-Za-z0-9_.-]{1,32}$/;
/** Web Crypto `getRandomValues` limit per call. */
const MAX_RANDOM = 65_536;

/** Capture the intrinsics at load so cleanup never consults properties on a view or its buffer. */
const BYTE_VIEW = Uint8Array;
const TYPED_PROTO = Reflect.getPrototypeOf(BYTE_VIEW.prototype) as { fill: (this: Uint8Array, v: number) => Uint8Array };
const TYPED_FILL = TYPED_PROTO.fill;
const TYPED_BUFFER = Object.getOwnPropertyDescriptor(TYPED_PROTO, 'buffer');
const AB_DETACHED = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached');
const PROMISE_THEN = Object.getOwnPropertyDescriptor(Promise.prototype, 'then')!.value as typeof Promise.prototype.then;
const MAP_FOR_EACH = Object.getOwnPropertyDescriptor(Map.prototype, 'forEach')?.value as (
  this: Map<unknown, unknown>,
  callbackfn: (value: unknown, key: unknown, map: Map<unknown, unknown>) => void,
) => void;
const SET_FOR_EACH = Object.getOwnPropertyDescriptor(Set.prototype, 'forEach')?.value as (
  this: Set<unknown>,
  callbackfn: (value: unknown, value2: unknown, set: Set<unknown>) => void,
) => void;
const noop = (): void => undefined;

/** The intrinsic accepts promises from any realm without invoking a lazy thenable's own method. */
function handlePromiseRejection(value: object): void {
  try {
    void Reflect.apply(PROMISE_THEN, value, [undefined, noop]);
  } catch {
    // Non-promises fail the intrinsic brand check. Preserve the synchronous callback error.
  }
}

/** Fails closed if a synchronous callback returned a thenable (object or function) or hostile `.then` getter. */
export function rejectIfThenable(v: unknown, message: string): void {
  if ((typeof v !== 'object' && typeof v !== 'function') || v === null) return;
  let thenProp: unknown;
  try {
    thenProp = (v as { then?: unknown }).then;
  } catch {
    handlePromiseRejection(v);
    throw new SecretBoxError('INVALID_INPUT', 'callback result could not be inspected');
  }
  if (typeof thenProp === 'function') {
    handlePromiseRejection(v);
    throw new SecretBoxError('ASYNC_IN_SYNC_USE', message);
  }
}

/** Only inspect the backing buffer after fill fails. An attached buffer can also have zero bytes. */
function isDetachedView(view: Uint8Array): boolean {
  if (TYPED_BUFFER?.get === undefined) return false;
  let buffer: ArrayBufferLike;
  try {
    buffer = TYPED_BUFFER.get.call(view) as ArrayBufferLike;
    if (AB_DETACHED?.get !== undefined) return AB_DETACHED.get.call(buffer) === true;
  } catch {
    return false; // Invalid receiver or a shared buffer.
  }
  try {
    // Older engines allow a zero-length view at offset zero on any attached buffer, even after resize(0).
    new BYTE_VIEW(buffer, 0, 0);
    return false;
  } catch (error) {
    return error instanceof TypeError;
  }
}

/**
 * Attempts to zero every view, skipping null, undefined and already detached views.
 * @throws The first other fill error after all remaining entries have been attempted.
 *
 * @param buffers Buffers to clear.
 * @security Zeroing uses the `%TypedArray%.prototype.fill` intrinsic captured at module load, so a
 *   subclass or instance that overrides `fill` cannot skip the wipe (audit L-2).
 *   Best-effort: JavaScript engines may have copied the bytes (GC moves, JIT registers,
 *   strings, `structuredClone`, transferred-then-received buffers). This clears only the given views.
 */
export function wipe(...buffers: readonly (Uint8Array | null | undefined)[]): void {
  let failed = false;
  let firstError: unknown;
  for (const b of buffers) {
    if (b === null || b === undefined) continue;
    try {
      TYPED_FILL.call(b, 0);
    } catch (error) {
      if (isDetachedView(b)) continue;
      if (!failed) firstError = error;
      failed = true;
    }
  }
  if (failed) throw firstError;
}

function stateOf(box: SecretBox): State {
  const s = STATE.get(box);
  if (s === undefined) throw new SecretBoxError('INVALID_INPUT', 'not a SecretBox');
  return s;
}

function live(box: SecretBox): Uint8Array {
  const b = stateOf(box).bytes;
  if (b === null) throw new SecretBoxError('DISPOSED', 'secret has been disposed');
  return b;
}

/**
 * Holder for secret bytes (private keys, seeds, AES keys) that is **not** a `Uint8Array`.
 *
 * The bytes live in a module-private `WeakMap`, so the object has no own data: spread,
 * `Object.entries`, `Array.from`, `structuredClone`/`postMessage` and IndexedDB `put` see an empty
 * object, and `JSON.stringify` throws. `String(box)`, template literals and `util.inspect` print a
 * fixed redacted string (they do not throw, so a stray log line cannot crash a process; audit S3-08).
 * Access is only through {@link SecretBox.use} / {@link SecretBox.useAsync}, which lend a fresh copy
 * and wipe it afterwards, or {@link SecretBox.take}, which moves the bytes out and disposes the box.
 *
 * @security Guardrail, not a boundary. Code running in the same realm can still call `use` and copy
 *   the bytes; a compromised page has the key. Zeroization is best-effort (see {@link wipe}).
 *   Designed to close the specific leaks of audit S3-08 and haiku `code-tslibs` L-06
 *   (`Symbol.species`, `slice`, `subarray`, spread, `structuredClone` of `SecretBytes`).
 */
export class SecretBox {
  private constructor(bytes: Uint8Array, label: string) {
    STATE.set(this, { bytes, label });
    Object.freeze(this);
  }

  /**
   * Copies `source` into a new box.
   *
   * @param source Secret bytes (length >= 1).
   * @param opts `label` (1-32 chars `[A-Za-z0-9_.-]`, shown in redacted output; default `secret`);
   *   `wipeSource` (default `true`) zeroes `source` after copying.
   * @security With `wipeSource: false` the caller still owns a live copy and must wipe it.
   */
  public static copyOf(source: Uint8Array, opts: { readonly label?: string; readonly wipeSource?: boolean } = {}): SecretBox {
    if (!(source instanceof Uint8Array) || source.length === 0) {
      throw new SecretBoxError('INVALID_INPUT', 'source must be a non-empty Uint8Array');
    }
    if (typeof opts !== 'object' || opts === null) {
      wipe(source);
      throw new SecretBoxError('INVALID_INPUT', 'options must be an object');
    }
    let shouldWipe = true;
    try {
      shouldWipe = opts.wipeSource !== false;
      const label = SecretBox.checkLabel(opts.label);
      const copy = new Uint8Array(source.length);
      copy.set(source);
      return new SecretBox(copy, label);
    } finally {
      if (shouldWipe) wipe(source);
    }
  }

  /**
   * Fills a new box from `rng` (Web Crypto by default).
   *
   * @param length 1..65536 bytes.
   * @param opts `label`, `rng` (test seam).
   * @security Uses `crypto.getRandomValues`; never `Math.random` (ADR-0004). Does not do rejection
   *   sampling: callers needing a scalar in [1, n-1] must use core-crypto's `randomScalar`.
   */
  public static random(length: number, opts: { readonly label?: string; readonly rng?: RandomSource } = {}): SecretBox {
    if (!Number.isInteger(length) || length < 1 || length > MAX_RANDOM) {
      throw new SecretBoxError('INVALID_INPUT', 'length must be an integer in 1..65536');
    }
    if (typeof opts !== 'object' || opts === null) {
      throw new SecretBoxError('INVALID_INPUT', 'options must be an object');
    }
    const label = SecretBox.checkLabel(opts.label);
    const rng: RandomSource | undefined = opts.rng ?? globalThis.crypto;
    const getRandomValues = rng?.getRandomValues;
    if (typeof getRandomValues !== 'function') throw new SecretBoxError('INVALID_INPUT', 'no secure random source available');
    const bytes = new Uint8Array(length);
    Reflect.apply(getRandomValues, rng, [bytes]);
    return new SecretBox(bytes, label);
  }

  /** @returns Whether `value` is a live or disposed {@link SecretBox}. */
  public static isSecretBox(value: unknown): value is SecretBox {
    return typeof value === 'object' && value !== null && STATE.has(value as SecretBox);
  }

  private static checkLabel(label: string | undefined): string {
    const l = label ?? 'secret';
    if (!LABEL_RE.test(l)) throw new SecretBoxError('INVALID_INPUT', 'label must match [A-Za-z0-9_.-]{1,32}');
    return l;
  }

  /** Byte length (0 once disposed). */
  public get length(): number {
    return stateOf(this).bytes?.length ?? 0;
  }

  /** True after {@link dispose} or {@link take}. */
  public get disposed(): boolean {
    return stateOf(this).bytes === null;
  }

  /** The non-secret label. */
  public get label(): string {
    return stateOf(this).label;
  }

  /**
   * Lends a fresh copy of the bytes to a synchronous callback and wipes the copy afterwards (also
   * when `fn` throws).
   *
   * @param fn Must not return a promise: the copy would be wiped before the awaited code ran.
   * @returns The value of `fn`.
   * @throws SecretBoxError ASYNC_IN_SYNC_USE if `fn` returns a thenable. Already-running promises
   *   cannot be cancelled, but their rejections are handled. Lazy thenables are never started.
   *   INVALID_INPUT if the callback result's `then` getter throws.
   *   DISPOSED if disposed.
   * @security Do not keep a reference to the lent view; it is zero after return.
   */
  public use<T>(fn: (bytes: Uint8Array) => T): T {
    if (typeof fn !== 'function') throw new SecretBoxError('INVALID_INPUT', 'use() needs a callback function');
    const copy = live(this).slice();
    try {
      const r = fn(copy);
      rejectIfThenable(r, 'use() callback returned a promise; use useAsync()');
      return r;
    } finally {
      wipe(copy);
    }
  }

  /**
   * Like {@link use} for async callbacks; the copy is wiped when the returned promise settles.
   *
   * @param fn Async callback.
   * @returns The awaited value of `fn`.
   */
  public async useAsync<T>(fn: (bytes: Uint8Array) => Promise<T>): Promise<T> {
    if (typeof fn !== 'function') throw new SecretBoxError('INVALID_INPUT', 'useAsync() needs a callback function');
    const copy = live(this).slice();
    try {
      return await fn(copy);
    } finally {
      wipe(copy);
    }
  }

  /**
   * Moves the bytes out: returns the internal buffer and disposes the box without wiping it.
   * Intended for a one-way hand-off such as `worker.postMessage(b, [b.buffer])`, which detaches the
   * sender's copy.
   *
   * @returns The secret bytes; the caller now owns them and must wipe them.
   */
  public take(): Uint8Array {
    const b = live(this);
    stateOf(this).bytes = null;
    return b;
  }

  /**
   * Constant-time-style comparison (runtime independent of where bytes differ; length mismatch
   * returns false after a full pass).
   *
   * @param other Box or bytes.
   * @security JavaScript gives no constant-time guarantee; this avoids early exit only.
   */
  public equals(other: SecretBox | Uint8Array): boolean {
    const a = live(this);
    const b = other instanceof Uint8Array ? other : live(other);
    const n = Math.max(a.length, b.length);
    let diff = a.length ^ b.length;
    for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
    return diff === 0;
  }

  /** Wipes and releases the bytes. Idempotent. */
  public dispose(): void {
    const s = stateOf(this);
    wipe(s.bytes);
    s.bytes = null;
  }

  /** @throws SecretBoxError SERIALIZE always: secrets are never JSON. */
  public toJSON(): never {
    throw new SecretBoxError('SERIALIZE', 'a SecretBox must not be serialized');
  }

  /** @returns A fixed redacted string. */
  public toString(): string {
    return `[SecretBox ${this.label} redacted]`;
  }

  /** @returns The redacted string for every hint (no numeric coercion of secrets). */
  public [Symbol.toPrimitive](): string {
    return this.toString();
  }

  /** Node `util.inspect` / `console.log` hook. */
  public [INSPECT](): string {
    return this.toString();
  }
}

const MAX_DEPTH = 16;
const MAX_NODES = 10_000;
const INDEX_KEY = /^\d+$/;

/**
 * Throws if `payload` contains a {@link SecretBox} anywhere in its own structure: every own property
 * key (string, symbol, enumerable or not) of arrays, plain objects, class instances, errors and
 * typed arrays, plus `Map` keys/values and `Set` members. Call before `postMessage`, IndexedDB
 * writes, `fetch` bodies or logging structured data.
 *
 * @param payload Value about to leave the current context.
 * @throws SecretBoxError only: SECRET_IN_PAYLOAD when a box is found; INVALID_INPUT (fail closed)
 *   when the structure is too deep (> 16) or large (> 10 000 nodes), contains an own accessor
 *   property (never invoked, so no side effects), a `WeakMap`/`WeakSet` (not enumerable), or a
 *   `Proxy`/exotic object whose reflection throws.
 * @security A box would be cloned as `{}` (not leaked), so this check turns a silent data-loss bug
 *   into a loud one. It cannot see closures, class `#private` fields, prototype-chain state, or raw
 *   bytes obtained through `use()`/`take()`: those are indistinguishable from other bytes.
 */
export function assertNoSecretBox(payload: unknown): void {
  const seen = new Set<object>();
  let containerEntries = 0;
  const tooComplex = (): SecretBoxError => new SecretBoxError('INVALID_INPUT', 'payload too deep or too large to check');
  const walk = (v: unknown, depth: number): void => {
    if (typeof v !== 'object' || v === null) return;
    if (SecretBox.isSecretBox(v)) throw new SecretBoxError('SECRET_IN_PAYLOAD', 'payload contains a SecretBox');
    if (seen.has(v)) return;
    if (depth > MAX_DEPTH || seen.size >= MAX_NODES) throw tooComplex();
    seen.add(v);
    if (v instanceof WeakMap || v instanceof WeakSet) {
      throw new SecretBoxError('INVALID_INPUT', 'WeakMap/WeakSet contents cannot be inspected');
    }
    if (v instanceof ArrayBuffer) return;
    const view = ArrayBuffer.isView(v);
    let accessor = false;
    for (const key of Reflect.ownKeys(v)) {
      if (view && typeof key === 'string' && INDEX_KEY.test(key)) continue;
      const d = Reflect.getOwnPropertyDescriptor(v, key);
      if (d === undefined) continue;
      if (!('value' in d)) { accessor = true; continue; }
      walk(d.value, depth + 1);
    }
    if (accessor) throw new SecretBoxError('INVALID_INPUT', 'accessor property cannot be inspected safely');
    if (v instanceof Map) {
      Reflect.apply(MAP_FOR_EACH, v, [(val: unknown, key: unknown): void => {
        if (++containerEntries > MAX_NODES) throw tooComplex();
        walk(key, depth + 1);
        walk(val, depth + 1);
      }]);
    } else if (v instanceof Set) {
      Reflect.apply(SET_FOR_EACH, v, [(m: unknown): void => {
        if (++containerEntries > MAX_NODES) throw tooComplex();
        walk(m, depth + 1);
      }]);
    }
  };
  try {
    walk(payload, 0);
  } catch (e) {
    if (e instanceof SecretBoxError) throw e;
    throw new SecretBoxError('INVALID_INPUT', 'payload could not be inspected');
  }
}
