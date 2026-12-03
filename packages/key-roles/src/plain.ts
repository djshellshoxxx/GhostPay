/**
 * Single-read deep copy of plain JSON-like data. Used for operation results (nothing but public data may leave the
 * provider) and for public operation inputs (what is validated is exactly what later runs).
 */

const MAX_DEPTH = 8;
const MAX_NODES = 10_000;

/** Returned by {@link plainCopy} for anything that is not plain data. */
export const NOT_PLAIN: unique symbol = Symbol('not-plain-data');

/**
 * Deep-copies and freezes strings, finite numbers, booleans, null, dense arrays and plain/null-prototype objects with
 * enumerable own data properties only. Everything else (typed arrays, SecretBox, functions, thenables, accessors,
 * symbol keys, class instances, arrays with extra properties, cycles beyond the depth/node budget) yields NOT_PLAIN.
 * Never throws: a hostile proxy also yields NOT_PLAIN.
 */
export function plainCopy(value: unknown): unknown {
  try {
    return copy(value, 0, { n: 0 });
  } catch {
    return NOT_PLAIN;
  }
}

function copy(value: unknown, depth: number, budget: { n: number }): unknown {
  if (++budget.n > MAX_NODES || depth > MAX_DEPTH) return NOT_PLAIN;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NOT_PLAIN;
  if (typeof value !== 'object') return NOT_PLAIN;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return NOT_PLAIN;
    const lengthDesc = Object.getOwnPropertyDescriptor(value, 'length') as PropertyDescriptor;
    const length = lengthDesc.value as number;
    if (Reflect.ownKeys(value).length !== length + 1) return NOT_PLAIN;
    const out: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (desc === undefined || !('value' in desc) || desc.enumerable !== true) return NOT_PLAIN;
      const item = copy(desc.value, depth + 1, budget);
      if (item === NOT_PLAIN) return NOT_PLAIN;
      out.push(item);
    }
    return Object.freeze(out);
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return NOT_PLAIN;
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return NOT_PLAIN;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined || !('value' in desc) || desc.enumerable !== true) return NOT_PLAIN;
    const item = copy(desc.value, depth + 1, budget);
    if (item === NOT_PLAIN) return NOT_PLAIN;
    Object.defineProperty(out, key, { value: item, enumerable: true, writable: false, configurable: false });
  }
  return Object.freeze(out);
}
