/** Snapshot and validation of an untrusted {@link OperationContext}; each property is read exactly once. */
import type { OperationContext } from './result.js';

/**
 * The built-in `aborted` getter. Calling it on anything but a genuine AbortSignal throws (internal-slot brand check),
 * and it cannot be overridden by an own or subclass property, so no caller code runs when the provider reads it.
 */
const ABORTED = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted') as {
  readonly get: (this: AbortSignal) => boolean;
};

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
    if (!(signal instanceof AbortSignal)) return undefined;
    isAborted(signal); // brand check: throws for Object.create(AbortSignal.prototype) and other fakes
    if (typeof deadlineMs !== 'number' || !Number.isSafeInteger(deadlineMs)) return undefined;
    return Object.freeze({ operationId, sessionEpoch, signal, deadlineMs });
  } catch {
    return undefined;
  }
}
