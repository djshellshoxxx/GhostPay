/**
 * Intrinsic reads of {@link SecretAmount} for the settlement layer. Callers, SDK adapters and decryption results are
 * untrusted: a subclass, a prototype-only fake or a Proxy can override `reveal` or `disposed`. The methods captured
 * here at module load run the class's own private-field brand check, so anything that is not a genuine instance is
 * refused and overrides are never called.
 */
import { check, type P13Code } from '../errors.js';
import { SecretAmount } from '../secret.js';

type Method = (...args: unknown[]) => unknown;
// Captured once at module load. A missing descriptor throws here (fail fast), so no fallback path exists.
const REVEAL = Reflect.get(Object.getOwnPropertyDescriptor(SecretAmount.prototype, 'reveal') as object, 'value') as Method;
const DISPOSED = Reflect.get(Object.getOwnPropertyDescriptor(SecretAmount.prototype, 'disposed') as object, 'get') as Method;
check(typeof REVEAL === 'function' && typeof DISPOSED === 'function', 'P13_INTERNAL', 'secret amount intrinsics missing');
const apply = Reflect.apply;

/** Reads the private `disposed` slot through the class getter; `undefined` for anything that is not a genuine instance. */
function disposedSlot(value: unknown): boolean | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    // The class getter always returns a boolean for a genuine instance and throws (brand check) for anything else.
    return apply(DISPOSED, value, []) as boolean;
  } catch {
    return undefined;
  }
}

/** True for a genuine `SecretAmount` instance, disposed or not (brand-checked; overrides ignored). */
export function isSecretInstance(value: unknown): value is SecretAmount {
  return disposedSlot(value) !== undefined;
}

/** True only for a genuine `SecretAmount` instance that is not disposed (brand-checked; overrides ignored). */
export function isLiveSecret(value: unknown): value is SecretAmount {
  return disposedSlot(value) === false;
}

/**
 * Reveals a genuine `SecretAmount` through the class's own `reveal`.
 *
 * @throws {P13Error} `code` when `value` is not a genuine instance; `P13_SECRET_DISPOSED` when it is disposed.
 */
export function revealSecret<T>(value: unknown, fn: (amount: bigint) => T, code: P13Code): T {
  check(isSecretInstance(value), code, 'expected a secret amount');
  return apply(REVEAL, value, [fn]) as T;
}
