/** Snapshot and validation of an untrusted {@link OperationContext}; each property is read exactly once. */
import type { OperationContext } from './result.js';

/**
 * The built-in `aborted` getter. Calling it on anything but a genuine AbortSignal throws (internal-slot brand check),
 * and it cannot be overridden by an own or subclass property, so no caller code runs when the provider reads it.
 */
const ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted') as {
  readonly get: (this: AbortSignal) => boolean;
};

/**
 * Proxy detection where the engine's own brand check does not reject proxies. Browser engines check an internal slot,
 * so `ABORTED.get` throws for a Proxy (Chromium: browser qualification). Node's getter reads a symbol property, which a
 * Proxy forwards to its traps, so on Node the signal is also checked with `util.types.isProxy`, which runs no traps.
 * `undefined` where neither `process.getBuiltinModule` nor `node:util` exists (browsers).
 */
const isProxy: ((value: unknown) => boolean) | undefined = (() => {
  try {
    const host = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const util = host?.getBuiltinModule?.('node:util') as { types?: { isProxy?: unknown } } | undefined;
    const check = util?.types?.isProxy;
    return typeof check === 'function' ? (check as (value: unknown) => boolean) : undefined;
  } catch {
    return undefined;
  }
})();

/** True when a genuine signal is aborted. Throws for a non-genuine signal (callers validated it in the snapshot). */
export function isAborted(signal: AbortSignal): boolean {
  return Reflect.apply(ABORTED.get, signal, []) === true;
}

export function snapshotContext(value: unknown): OperationContext | undefined {
  try {
    if (typeof value !== 'object' || value === null) return undefined;
    const c = value as Record<string, unknown>;
    const operationId = c.operationId;
    const sessionEpoch = c.sessionEpoch;
    const signal = c.signal;
    const deadlineMs = c.deadlineMs;
    if (typeof operationId !== 'string' || operationId.length < 1 || operationId.length > 128) return undefined;
    if (typeof sessionEpoch !== 'number' || !Number.isSafeInteger(sessionEpoch) || sessionEpoch < 0) return undefined;
    // Proxy check first: it runs no traps, whereas `instanceof` and the getter would run a Proxy's traps on Node.
    if (isProxy?.(signal) === true) return undefined;
    if (!(signal instanceof AbortSignal)) return undefined;
    isAborted(signal); // brand check: throws for Object.create(AbortSignal.prototype) and other fakes
    if (typeof deadlineMs !== 'number' || !Number.isSafeInteger(deadlineMs)) return undefined;
    return Object.freeze({ operationId, sessionEpoch, signal, deadlineMs });
  } catch {
    return undefined;
  }
}
