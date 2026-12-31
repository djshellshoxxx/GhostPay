import { JsonParseError } from './errors.js';

/** JSON value domain accepted by the strict parser (numbers are safe non-negative integers only). */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

const MAX_DEPTH = 8;
const MAX_CANONICAL_DEPTH = 64;
const INT_RE = /^(?:0|[1-9][0-9]{0,15})$/;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const LONE_SURROGATE_RE = /\p{Cs}/u;

class Parser {
  private i = 0;
  public constructor(private readonly s: string) {}

  public parseDocument(): JsonValue {
    this.ws();
    const v = this.value(0);
    this.ws();
    if (this.i !== this.s.length) throw new JsonParseError();
    return v;
  }

  private ws(): void {
    for (;;) {
      const c = this.s.charCodeAt(this.i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.i++;
      else return;
    }
  }

  private value(depth: number): JsonValue {
    if (depth >= MAX_DEPTH) throw new JsonParseError();
    const ch = this.s[this.i];
    if (ch === '{') return this.object(depth);
    if (ch === '[') return this.array(depth);
    if (ch === '"') return this.string();
    if (ch === 't') return this.literal('true', true);
    if (ch === 'f') return this.literal('false', false);
    if (ch === 'n') return this.literal('null', null);
    return this.number();
  }

  private literal(word: string, v: boolean | null): boolean | null {
    if (!this.s.startsWith(word, this.i)) throw new JsonParseError();
    this.i += word.length;
    return v;
  }

  private number(): number {
    const start = this.i;
    while (this.i < this.s.length && /[-+.0-9eE]/.test(this.s[this.i] as string)) this.i++;
    const tok = this.s.slice(start, this.i);
    // Integers only: no sign, fraction, exponent, leading zeros, or values above 2^53-1.
    if (!INT_RE.test(tok)) throw new JsonParseError();
    const n = Number(tok);
    if (!Number.isSafeInteger(n)) throw new JsonParseError();
    return n;
  }

  private string(): string {
    this.i++; // opening quote
    let out = '';
    for (;;) {
      if (this.i >= this.s.length) throw new JsonParseError();
      const c = this.s.charCodeAt(this.i);
      if (c === 0x22) {
        this.i++;
        return out;
      }
      if (c < 0x20) throw new JsonParseError();
      if (c !== 0x5c) {
        out += this.s[this.i];
        this.i++;
        continue;
      }
      const e = this.s[this.i + 1];
      this.i += 2;
      switch (e) {
        case '"':
          out += '"';
          break;
        case '\\':
          out += '\\';
          break;
        case '/':
          out += '/';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case 'u': {
          const hex = this.s.slice(this.i, this.i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new JsonParseError();
          const unit = parseInt(hex, 16);
          this.i += 4;
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (!this.s.startsWith('\\u', this.i)) throw new JsonParseError();
            const lowHex = this.s.slice(this.i + 2, this.i + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(lowHex)) throw new JsonParseError();
            const low = parseInt(lowHex, 16);
            if (low < 0xdc00 || low > 0xdfff) throw new JsonParseError();
            this.i += 6;
            out += String.fromCharCode(unit, low);
          } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            throw new JsonParseError();
          } else {
            out += String.fromCharCode(unit);
          }
          break;
        }
        default:
          throw new JsonParseError();
      }
    }
  }

  private array(depth: number): JsonValue[] {
    this.i++;
    const out: JsonValue[] = [];
    this.ws();
    if (this.s[this.i] === ']') {
      this.i++;
      return out;
    }
    for (;;) {
      this.ws();
      out.push(this.value(depth + 1));
      this.ws();
      const c = this.s[this.i++];
      if (c === ']') return out;
      if (c !== ',') throw new JsonParseError();
    }
  }

  private object(depth: number): { [key: string]: JsonValue } {
    this.i++;
    const out: { [key: string]: JsonValue } = Object.create(null) as { [key: string]: JsonValue };
    this.ws();
    if (this.s[this.i] === '}') {
      this.i++;
      return out;
    }
    for (;;) {
      this.ws();
      if (this.s[this.i] !== '"') throw new JsonParseError();
      const key = this.string();
      if (FORBIDDEN_KEYS.has(key) || key in out) throw new JsonParseError();
      this.ws();
      if (this.s[this.i++] !== ':') throw new JsonParseError();
      this.ws();
      out[key] = this.value(depth + 1);
      this.ws();
      const c = this.s[this.i++];
      if (c === '}') return out;
      if (c !== ',') throw new JsonParseError();
    }
  }
}

/**
 * Strict JSON parser for untrusted invoice data.
 *
 * @remarks Differs from `JSON.parse`: rejects duplicate keys, the keys
 * `__proto__`/`constructor`/`prototype`, lone UTF-16 surrogates (raw or
 * escaped), any number that is not a non-negative integer <= 2^53-1 (so no
 * floats, exponents, NaN, Infinity, negatives, `-0`, leading zeros or huge
 * values), and nesting deeper than 8. Objects have a null prototype. Trailing
 * content is rejected.
 *
 * @param text Decoded JSON text.
 * @returns Parsed value.
 * @throws {JsonParseError} On any violation. The message never includes input.
 * @security Never log `text`.
 * @testVector json-strict
 */
export function parseStrictJson(text: string): JsonValue {
  if (typeof text !== 'string' || LONE_SURROGATE_RE.test(text)) throw new JsonParseError();
  return new Parser(text).parseDocument();
}

/** Visited values, containers included. Bounds shared-reference blowups; a settlement registry of 8,192 entries is 73,732. */
const MAX_CANONICAL_NODES = 100_000;

function canonicalizeNode(value: unknown, ancestors: Set<object>, depth: number, budget: { nodes: number }): string {
  if (depth > MAX_CANONICAL_DEPTH || ++budget.nodes > MAX_CANONICAL_NODES) throw new JsonParseError();
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new JsonParseError();
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null) return 'null';
  if (typeof value !== 'object') throw new JsonParseError();
  if (ancestors.has(value)) throw new JsonParseError();

  let isArr: boolean;
  try {
    isArr = Array.isArray(value);
  } catch {
    throw new JsonParseError();
  }

  if (isArr) {
    let descriptors: Record<string, PropertyDescriptor>;
    try {
      // Capture data properties before recursion; input accessors, map overrides and Proxy
      // get/has traps must not change which array elements are represented in signed JSON.
      descriptors = Object.getOwnPropertyDescriptors(value);
    } catch {
      throw new JsonParseError();
    }
    const length: unknown = Object.hasOwn(descriptors, 'length')
      ? (descriptors['length'] as PropertyDescriptor).value
      : undefined;
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      Reflect.ownKeys(descriptors).length !== length + 1
    ) {
      throw new JsonParseError();
    }
    const values: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const key = String(index);
      if (!Object.hasOwn(descriptors, key)) throw new JsonParseError();
      const descriptor = descriptors[key] as PropertyDescriptor;
      if (!Object.hasOwn(descriptor, 'value')) throw new JsonParseError();
      const item: unknown = descriptor.value;
      values.push(item);
    }
    ancestors.add(value);
    try {
      return `[${values.map((item) => canonicalizeNode(item, ancestors, depth + 1, budget)).join(',')}]`;
    } finally {
      ancestors.delete(value);
    }
  }

  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new JsonParseError();
  }
  if (proto !== null && proto !== Object.prototype) throw new JsonParseError();
  let descriptors: Record<PropertyKey, PropertyDescriptor>;
  try {
    // Capture enumerable own data properties before recursion so getters, hidden/symbol
    // keys, Proxy traps and sibling mutations cannot alter canonical signed JSON.
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    throw new JsonParseError();
  }
  const ownKeys = Reflect.ownKeys(descriptors);
  const entries: Array<readonly [string, unknown]> = [];
  for (const key of ownKeys) {
    if (typeof key !== 'string') throw new JsonParseError();
    const descriptor = (descriptors as Record<string, PropertyDescriptor>)[key] as PropertyDescriptor;
    if (descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) {
      throw new JsonParseError();
    }
    entries.push([key, descriptor.value]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : 1));
  ancestors.add(value);
  try {
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeNode(v, ancestors, depth + 1, budget)}`).join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Deterministic canonical JSON: sorted keys, no whitespace, integers only.
 *
 * @remarks Keys sorted by UTF-16 code unit order (all schema keys are ASCII).
 * Arrays must be dense data arrays with no extra own keys or accessor elements.
 * Strings use `JSON.stringify` escaping; callers must have validated them as
 * well-formed NFC. Numbers must be non-negative safe integers; floats, NaN,
 * negatives, `undefined`, functions, bigint and non-plain objects throw.
 *
 * @param value Value to serialize.
 * @returns Canonical JSON text.
 * @throws {JsonParseError} On unsupported values, nesting deeper than 64, or more than 100,000 visited nodes.
 * @security Output contains whatever the input contains.
 * @testVector json-canonical
 */
export function canonicalize(value: unknown): string {
  return canonicalizeNode(value, new Set<object>(), 0, { nodes: 0 });
}
