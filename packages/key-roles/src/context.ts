/** Snapshot and validation of an untrusted {@link OperationContext}; each property is read exactly once. */
import type { OperationContext } from './result.js';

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
    if (typeof deadlineMs !== 'number' || !Number.isSafeInteger(deadlineMs)) return undefined;
    return Object.freeze({ operationId, sessionEpoch, signal, deadlineMs });
  } catch {
    return undefined;
  }
}
