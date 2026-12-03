/**
 * P04 handle registry: the only way to mint a `SecretHandle`.
 *
 * Purpose: an in-memory capability registry. A handle carries no data; the registry resolves it by object identity
 * against a private map. Cloned, deserialized, forged, foreign, disposed or wrong-kind handles resolve to nothing.
 * Dormant, default off. Licence: UNLICENSED (GhostPay).
 */
import type { SecretHandle } from './types.js';

export type HandleKind = 'artifact' | 'signing-key' | 'passphrase' | 'grant' | 'private-fields';

export interface HandleRegistry {
  /** Returns `undefined` when the live count already equals `maxLive`. */
  issue<T>(kind: HandleKind, value: T, onDispose?: (value: T) => void): SecretHandle | undefined;
  /** Returns `undefined` for non-objects, forged, cloned, foreign, disposed or wrong-kind handles. */
  resolve<T>(handle: unknown, kind: HandleKind): T | undefined;
  /** `true` once per live handle; runs `onDispose` exactly once. Later calls return `false`. */
  dispose(handle: unknown): boolean;
  /** Disposes every live entry the predicate accepts; returns the count. */
  disposeWhere(predicate: (kind: HandleKind, value: unknown) => boolean): number;
  /** `true` when some live entry satisfies the predicate. Read-only. */
  some(predicate: (kind: HandleKind, value: unknown) => boolean): boolean;
  /** Disposes every live entry; returns the count. */
  disposeAll(): number;
  readonly size: number;
}

interface Entry {
  readonly kind: HandleKind;
  readonly value: unknown;
  readonly onDispose: ((value: never) => void) | undefined;
}

const NOT_SERIALIZABLE = 'SecretHandle is not serializable';
const INSPECT = Symbol.for('nodejs.util.inspect.custom');

function refuse(): never {
  throw new TypeError(NOT_SERIALIZABLE);
}

function mintHandle(): SecretHandle {
  const h = Object.create(null) as object;
  Object.defineProperty(h, 'toJSON', {
    value: refuse,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(h, Symbol.toPrimitive, {
    value: refuse,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  Object.defineProperty(h, INSPECT, {
    value: (): string => 'SecretHandle {}',
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return Object.freeze(h) as SecretHandle;
}

/**
 * Creates a registry bounded to `maxLive` simultaneously live handles.
 *
 * @param maxLive Safe integer >= 1 (trusted configuration).
 * @throws {RangeError} When `maxLive` is not a safe integer >= 1.
 * @security Lookup is by object identity only; handles are never compared structurally. No logging, no network.
 */
export function createHandleRegistry(maxLive: number): HandleRegistry {
  if (!Number.isSafeInteger(maxLive) || maxLive < 1)
    throw new RangeError('maxLive must be a safe integer >= 1');
  const entries = new Map<object, Entry>();

  const lookup = (handle: unknown): Entry | undefined =>
    typeof handle === 'object' && handle !== null ? entries.get(handle) : undefined;

  const remove = (handle: object, entry: Entry): void => {
    entries.delete(handle);
    try {
      entry.onDispose?.(entry.value as never);
    } catch {
      // Callbacks are internal zeroization; a failing one must not keep the secret registered or leak details.
    }
  };

  return {
    issue<T>(kind: HandleKind, value: T, onDispose?: (value: T) => void): SecretHandle | undefined {
      if (entries.size >= maxLive) return undefined;
      const handle = mintHandle();
      entries.set(handle, { kind, value, onDispose });
      return handle;
    },
    resolve<T>(handle: unknown, kind: HandleKind): T | undefined {
      const entry = lookup(handle);
      return entry !== undefined && entry.kind === kind ? (entry.value as T) : undefined;
    },
    dispose(handle: unknown): boolean {
      const entry = lookup(handle);
      if (entry === undefined) return false;
      remove(handle as object, entry);
      return true;
    },
    disposeWhere(predicate: (kind: HandleKind, value: unknown) => boolean): number {
      let n = 0;
      for (const [h, e] of [...entries]) {
        // A predicate may dispose other entries re-entrantly; skip anything no longer live.
        if (entries.get(h) !== e) continue;
        // Re-check after the predicate too: it may have disposed this very entry.
        if (predicate(e.kind, e.value) && entries.get(h) === e) {
          remove(h, e);
          n++;
        }
      }
      return n;
    },
    some(predicate: (kind: HandleKind, value: unknown) => boolean): boolean {
      for (const e of entries.values()) if (predicate(e.kind, e.value)) return true;
      return false;
    },
    disposeAll(): number {
      let n = 0;
      for (const [h, e] of [...entries]) {
        if (entries.get(h) !== e) continue;
        remove(h, e);
        n++;
      }
      return n;
    },
    get size(): number {
      return entries.size;
    },
  };
}
