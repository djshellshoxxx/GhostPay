import { ReceiptError } from './errors.js';

const MAX_DEPTH = 16;
const MAX_NODES = 10_000;

/**
 * Canonical JSON (JCS-like): keys sorted by UTF-16 code units, no whitespace,
 * only null/boolean/string/safe-integer/array/plain-object. Floats, undefined,
 * bigint, functions, symbols, non-plain objects and cycles/deep nesting/DAG blowups are rejected.
 * @security Deterministic bytes are required so the digest is reproducible by any verifier.
 */
export function canonicalJson(value: unknown): string {
  return encode(value, 0, new Set<object>(), { nodes: 0 });
}

function encode(v: unknown, depth: number, ancestors: Set<object>, budget: { nodes: number }): string {
  if (depth > MAX_DEPTH || ++budget.nodes > MAX_NODES) {
    throw new ReceiptError('NOT_CANONICALIZABLE', '', depth > MAX_DEPTH ? 'nesting too deep' : 'value too large');
  }
  if (v === null) return 'null';
  switch (typeof v) {
    case 'boolean':
      return v ? 'true' : 'false';
    case 'string':
      return JSON.stringify(v);
    case 'number':
      if (!Number.isSafeInteger(v))
        throw new ReceiptError('NOT_CANONICALIZABLE', '', 'only safe integers allowed');
      return String(v);
    case 'object': {
      if (ancestors.has(v)) throw new ReceiptError('NOT_CANONICALIZABLE', '', 'circular value');
      let ownKeys: (string | symbol)[];
      let proto: unknown;
      try {
        proto = Object.getPrototypeOf(v);
        ownKeys = Reflect.ownKeys(v);
      } catch {
        throw new ReceiptError('NOT_CANONICALIZABLE', '', 'non-plain object');
      }
      if (Array.isArray(v)) {
        const len = v.length;
        if (ownKeys.length !== len + 1) {
          throw new ReceiptError('NOT_CANONICALIZABLE', '', 'unsupported value type');
        }
        const items: unknown[] = [];
        for (let i = 0; i < len; i++) {
          let desc: PropertyDescriptor | undefined;
          try {
            desc = Object.getOwnPropertyDescriptor(v, String(i));
          } catch {
            throw new ReceiptError('NOT_CANONICALIZABLE', '', 'non-plain object');
          }
          if (desc === undefined || !desc.enumerable || !Object.hasOwn(desc, 'value')) {
            throw new ReceiptError('NOT_CANONICALIZABLE', '', 'unsupported value type');
          }
          items.push(desc.value);
        }
        ancestors.add(v);
        try {
          return '[' + items.map((item) => encode(item, depth + 1, ancestors, budget)).join(',') + ']';
        } finally {
          ancestors.delete(v);
        }
      }
      if (proto !== Object.prototype && proto !== null) {
        throw new ReceiptError('NOT_CANONICALIZABLE', '', 'non-plain object');
      }
      const entries: [string, unknown][] = [];
      for (const key of ownKeys) {
        if (typeof key !== 'string') {
          throw new ReceiptError('NOT_CANONICALIZABLE', '', 'unsupported value type');
        }
        let desc: PropertyDescriptor | undefined;
        try {
          desc = Object.getOwnPropertyDescriptor(v, key);
        } catch {
          throw new ReceiptError('NOT_CANONICALIZABLE', '', 'non-plain object');
        }
        if (desc === undefined || !desc.enumerable || !Object.hasOwn(desc, 'value')) {
          throw new ReceiptError('NOT_CANONICALIZABLE', '', 'unsupported value type');
        }
        entries.push([key, desc.value]);
      }
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      ancestors.add(v);
      try {
        return '{' + entries.map(([k, val]) => JSON.stringify(k) + ':' + encode(val, depth + 1, ancestors, budget)).join(',') + '}';
      } finally {
        ancestors.delete(v);
      }
    }
    default:
      throw new ReceiptError('NOT_CANONICALIZABLE', '', 'unsupported value type');
  }
}
