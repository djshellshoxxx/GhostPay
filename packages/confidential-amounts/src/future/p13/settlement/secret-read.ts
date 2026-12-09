/**
 * Intrinsic reads of {@link SecretAmount} for the settlement layer. Callers, SDK adapters and decryption results are
 * untrusted: a subclass, a prototype-only fake or a Proxy can override `reveal` or `disposed`. The methods captured
 * here at module load run the class's own private-field brand check, so anything that is not a genuine instance is
 * refused and overrides are never called.
 */
import { check, type P13Code } from '../errors.js';
import { SecretAmount } from '../secret.js';

type Method = (...args: unknown[]) => unknown;
const own = (key: string): PropertyDescriptor => Object.getOwnPropertyDescriptor(SecretAmount.prototype, key) ?? {};
const REVEAL = Reflect.get(own('reveal'), 'value') as Method;
const DISPOSED = Reflect.get(own('disposed'), 'get') as Method | undefined;
const apply = Reflect.apply;

/** True only for a genuine `SecretAmount` instance that is not disposed (brand-checked; overrides ignored). */
export function isLiveSecret(value: unknown): value is SecretAmount {
  if (typeof value !== 'object' || value === null || typeof DISPOSED !== 'function') return false;
  try {
    return apply(DISPOSED, value, []) === false;
  } catch {
    return false;
  }
}

/**
 * Reveals a genuine, live `SecretAmount` through the class's own `reveal`.
 *
 * @throws {P13Error} `code` when `value` is not a genuine live instance; `P13_SECRET_DISPOSED` if it is disposed.
 */
export function revealSecret<T>(value: unknown, fn: (amount: bigint) => T, code: P13Code): T {
  check(isLiveSecret(value), code, 'expected a live secret amount');
  return apply(REVEAL, value, [fn]) as T;
}
