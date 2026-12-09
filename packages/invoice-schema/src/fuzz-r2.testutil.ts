import fc from 'fast-check';
import { expect } from 'vitest';

/**
 * Shared grammar-aware mutation helpers for the round-2 parser fuzz suites (test-only).
 * Every suite uses fixed seeds so failures replay deterministically.
 */

/** Per-input time budget for parsers (ms). */
export const INPUT_BUDGET_MS = 250;

/** Hostile strings: confusables, bidi/zero-width, controls, lone surrogates, non-NFC, prototype keys. */
export const HOSTILE_STRINGS: readonly string[] = [
  '', ' ', '__proto__', 'constructor', 'prototype', 'toString', 'native', 'NATIVE', 'none', 'A256GCM', 'A256GCM-PW',
  '​', '‍', '\u202e', '\u2066', ' ', '﻿', '­', '᠎', 'a\u0000b', '\u007f', '\u0085',
  '\ud800', '\udc00x', 'é', 'Å', 'Ａ', 'а', '\u{e0041}', '\n', '\r\n', '\t', '%41', '%00',
  '0x' + 'A'.repeat(40), '0x' + 'a'.repeat(39), '0x' + 'a'.repeat(41), '0X' + 'a'.repeat(40), '0x' + 'a'.repeat(64),
  '02' + 'f'.repeat(64), '04' + '1'.repeat(64), '00' + '0'.repeat(64), '02' + '0'.repeat(64), 'f'.repeat(128),
  '0', '00', '01', '-1', '1e3', '1.0', ' 1', '1 ', '+1', '٣', '１', '9'.repeat(79), '1' + '0'.repeat(77),
  'x'.repeat(5000),
];

/** Numbers JSON cannot carry canonically, plus boundary integers. */
export const HOSTILE_NUMBERS: readonly number[] = [
  Number.NaN, Infinity, -Infinity, -0, 0, 1, -1, 1.5, 0.1, 2 ** 53, 2 ** 53 + 2, Number.MAX_SAFE_INTEGER,
  1e21, Number.MAX_VALUE, 253_402_300_800, 10_001, 2 ** 64,
];

function nest(depth: number, leaf: unknown, asArray: boolean): unknown {
  let v = leaf;
  for (let i = 0; i < depth; i++) v = asArray ? [v] : { a: v };
  return v;
}

/** Arbitrary hostile JSON-ish value (type confusion, deep nesting, prototype keys, huge sizes). */
export const hostileValue: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom<unknown>(...HOSTILE_STRINGS),
  fc.constantFrom<unknown>(...HOSTILE_NUMBERS),
  fc.constantFrom<unknown>(true, false, null, undefined, [], {}, [1], ['a'], { __proto__x: 1 }),
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.integer(),
  fc.nat({ max: 12 }).chain((d) => fc.boolean().map((arr) => nest(d, 1, arr))),
);

/**
 * JSON writer that keeps keys sorted (so canonical-form checks are reached) but writes whatever value it is
 * given: NaN, -0, 1e21, floats and negatives are emitted as their JS text; `undefined` members are omitted.
 */
export function rawJson(value: unknown, sortKeys = true): string {
  if (value === undefined) return 'null';
  if (typeof value === 'number') return Object.is(value, -0) ? '-0' : String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map((v) => rawJson(v, sortKeys)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
  if (sortKeys) keys.sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${rawJson(rec[k], sortKeys)}`).join(',')}}`;
}

/** All paths (key lists) to every member of a JSON tree, inner nodes included. */
export function allPaths(value: unknown, prefix: readonly (string | number)[] = []): (string | number)[][] {
  const out: (string | number)[][] = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      out.push([...prefix, i]);
      out.push(...allPaths(v, [...prefix, i]));
    });
  } else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      out.push([...prefix, k]);
      out.push(...allPaths(v, [...prefix, k]));
    }
  }
  return out;
}

export type TreeEdit =
  | { readonly kind: 'set'; readonly value: unknown }
  | { readonly kind: 'delete' }
  | { readonly kind: 'addSibling'; readonly key: string; readonly value: unknown };

/** Returns a deep copy of `tree` with one edit applied at `path`. */
export function editTree(tree: unknown, path: readonly (string | number)[], edit: TreeEdit): unknown {
  const copy = structuredClone(tree) as Record<string | number, unknown>;
  let parent: Record<string | number, unknown> = copy;
  for (let i = 0; i < path.length - 1; i++) parent = parent[path[i] as string] as Record<string | number, unknown>;
  const last = path[path.length - 1] as string | number;
  if (edit.kind === 'set') parent[last] = edit.value;
  else if (edit.kind === 'delete') {
    if (Array.isArray(parent)) parent.splice(last as number, 1);
    else delete parent[last];
  } else if (!Array.isArray(parent)) parent[edit.key] = edit.value;
  else parent.push(edit.value);
  return copy;
}

export const treeEdit: fc.Arbitrary<TreeEdit> = fc.oneof(
  { weight: 6, arbitrary: hostileValue.map((value) => ({ kind: 'set' as const, value })) },
  { weight: 2, arbitrary: fc.constant({ kind: 'delete' as const }) },
  {
    weight: 2,
    arbitrary: fc
      .tuple(fc.constantFrom('x', 'memo', 'lineItems', 'v', 'alg', 'sig', 'k', 'zz', 'constructor'), hostileValue)
      .map(([key, value]) => ({ kind: 'addSibling' as const, key, value })),
  },
);

/**
 * Replaces only the first occurrence of `find`. The fuzz mutations below deliberately edit one spot (the opening brace, one
 * quote) of an otherwise valid document; an explicit helper states that intent where a bare `String#replace` reads as an
 * incomplete escape (CodeQL js/incomplete-sanitization).
 */
export function replaceFirst(s: string, find: string, by: string): string {
  const at = s.indexOf(find);
  return at < 0 ? s : s.slice(0, at) + by + s.slice(at + find.length);
}

/** Text-level JSON mutations that keep most of the document intact. */
export const textMutation: fc.Arbitrary<(s: string) => string> = fc.oneof(
  fc.nat().map((n) => (s: string) => s.slice(0, n % (s.length + 1))),
  fc.constantFrom(
    (s: string) => replaceFirst(s, '{', '{"__proto__":{"polluted":true},'),
    (s: string) => replaceFirst(s, '{', '{"constructor":{"prototype":{"polluted":true}},'),
    (s: string) => replaceFirst(s, '{', '{"\\u005f_proto__":{"polluted":true},'),
    (s: string) => s.replace(/^\{"([^"]+)":([^,]+),/, '{"$1":$2,"$1":$2,'),
    (s: string) => s.replace(/,"/, ' ,"'),
    (s: string) => `${s}\n`,
    (s: string) => ` ${s}`,
    (s: string) => s.replace(/"([a-z])/, (_m, c: string) => `"\\u00${c.charCodeAt(0).toString(16)}`),
    (s: string) => s.replace(/:(\d+)/, ':$1.0'),
    (s: string) => s.replace(/:(\d+)/, ':-$1'),
    (s: string) => s.replace(/:(\d+)/, ':0$1'),
    (s: string) => s.replace(/:(\d+)/, ':$1e0'),
    (s: string) => replaceFirst(s, '"', '“'),
    (s: string) => '['.repeat(9) + s + ']'.repeat(9),
    (s: string) => `${s}${s}`,
    (s: string) => s.replace(/}$/, ',}'),
    (s: string) => s.replace(/"([^"]*)"/, '"$1\u202e"'),
    (s: string) => s.replace(/"([^"]*)"/, '"$1\\ud800"'),
  ),
  fc.tuple(fc.nat(), fc.string({ unit: 'binary', minLength: 1, maxLength: 6 })).map(
    ([n, ins]) =>
      (s: string) => {
        const at = n % (s.length + 1);
        return s.slice(0, at) + ins + s.slice(at);
      },
  ),
  fc.tuple(fc.nat(), fc.nat({ max: 20 })).map(([n, del]) => (s: string) => {
    const at = n % (s.length + 1);
    return s.slice(0, at) + s.slice(at + del + 1);
  }),
);

/** Runs `fn`, asserting the time budget and that only `typed` classes escape. Returns the value or the error. */
export function within<T>(
  fn: () => T,
  typed: readonly (abstract new (...args: never[]) => Error)[],
): { ok: true; value: T } | { ok: false; error: Error } {
  const start = performance.now();
  try {
    const value = fn();
    expect(performance.now() - start).toBeLessThan(INPUT_BUDGET_MS);
    return { ok: true, value };
  } catch (error) {
    expect(performance.now() - start).toBeLessThan(INPUT_BUDGET_MS);
    assertTyped(error, typed);
    return { ok: false, error: error as Error };
  }
}

export async function withinAsync<T>(
  fn: () => Promise<T>,
  typed: readonly (abstract new (...args: never[]) => Error)[],
  budget = INPUT_BUDGET_MS,
): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  const start = performance.now();
  try {
    const value = await fn();
    expect(performance.now() - start).toBeLessThan(budget);
    return { ok: true, value };
  } catch (error) {
    expect(performance.now() - start).toBeLessThan(budget);
    assertTyped(error, typed);
    return { ok: false, error: error as Error };
  }
}

function assertTyped(error: unknown, typed: readonly (abstract new (...args: never[]) => Error)[]): void {
  if (!typed.some((cls) => error instanceof cls)) {
    const name = error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error);
    throw new Error(`untyped error escaped: ${name}`);
  }
}

export function assertNoPollution(): void {
  expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  expect(Object.prototype).not.toHaveProperty('polluted');
}
