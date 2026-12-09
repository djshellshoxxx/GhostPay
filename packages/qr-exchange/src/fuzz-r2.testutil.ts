import { generateKeySet, type RandomSource } from '@ghostpay/core-crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { expect } from 'vitest';

/** Per-input time budget for the fuzz oracle (ms). */
export const INPUT_BUDGET_MS = 250;

export const SEED = (base: number): number => Number(process.env.FUZZ_SEED ?? base);
export const RUNS = (base: number): number => Number(process.env.FUZZ_RUNS ?? base);

/** No input may pollute the shared prototype. */
export function expectNoPollution(): void {
  expect(Object.prototype).not.toHaveProperty('polluted');
  expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
}

type ErrorClass = abstract new (...args: never[]) => Error;

/**
 * Runs `fn` once: returns `{ ok: value }` or `{ err }` when it throws an instance of `typed` whose `name` matches.
 * Any other throw (raw TypeError/RangeError/SyntaxError...) fails the test. Also checks timing and pollution.
 */
export function oracle<T>(fn: () => T, typed: ErrorClass, name: string): { ok: T } | { err: Error } {
  const start = performance.now();
  let result: { ok: T } | { err: Error };
  try {
    result = { ok: fn() };
  } catch (e) {
    if (!(e instanceof typed) || e.name !== name) throw e;
    result = { err: e };
  }
  expect(performance.now() - start).toBeLessThan(INPUT_BUDGET_MS);
  expectNoPollution();
  return result;
}

const SPECIAL_CHARS = [
  '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff', '\u202e', '\u202d', '\u2066', '\u2069', '\u00a0', '\u3000',
  '\u0430', '\u043e', '\u0435', '\uff10', '\uff41', '\u2215', '\u2044', '\ufe63', '\u2010', '\u0000', '\n', '\r', '\t', ' ',
  '\ud800', '\udc00', '\u{1f600}', 'e\u0301', '"', '\\', '{', '}', '[', ']', ',', ':', '/', '-', '_', '+', '=', '.',
];

/** A single character that is likely to break a grammar: confusables, bidi, zero-width, delimiters, lone surrogates. */
export const specialChar = fc.oneof(fc.constantFrom(...SPECIAL_CHARS), fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }));

/** Grammar-agnostic text mutation of a valid string. */
export function mutateText(valid: string): fc.Arbitrary<string> {
  const pos = fc.nat({ max: Math.max(0, valid.length) });
  return fc.oneof(
    pos.map((p) => valid.slice(0, p)),
    pos.map((p) => valid.slice(p)),
    fc.tuple(pos, specialChar).map(([p, c]) => valid.slice(0, p) + c + valid.slice(p)),
    fc.tuple(pos, specialChar).map(([p, c]) => valid.slice(0, p) + c + valid.slice(p + 1)),
    pos.map((p) => valid.slice(0, p) + valid.slice(p + 1)),
    fc.tuple(pos, pos).map(([a, b]) => valid.slice(0, Math.max(a, b)) + valid.slice(Math.min(a, b))),
    pos.map((p) => valid.slice(0, p) + valid.slice(p, p + 1).toUpperCase() + valid.slice(p + 1)),
    fc.nat({ max: 3 }).map((k) => [valid + valid, ` ${valid} `, valid.repeat(50), valid.normalize('NFKD')][k]!),
    fc.string({ unit: 'binary', maxLength: 64 }).map((s) => valid + s),
    fc.string({ unit: 'binary', maxLength: 256 }),
  );
}

/** Values for type confusion inside a JSON document (each rendered as raw JSON text, possibly invalid JSON). */
export const confusedJsonValue: fc.Arbitrary<string> = fc.oneof(
  fc.constantFrom(
    'null', 'true', 'false', '0', '-0', '1', '-1', '1.5', '1e3', '01', 'NaN', 'Infinity', '-Infinity', '9007199254740992',
    '9007199254740991', '1e400', '""', '"0"', '[]', '{}', '[null]', '{"__proto__":{"polluted":1}}',
    '{"constructor":{"prototype":{"polluted":1}}}', '{"polluted":1}', '[[[[[[[[[[[[1]]]]]]]]]]]]',
    '{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":{"a":1}}}}}}}}}', '"\\u0000"', '"\\ud800"', '"\u202e"', '"\u200b"',
    `"${'x'.repeat(5000)}"`, `[${'1,'.repeat(200)}1]`, 'undefined', "'x'", '0x10',
  ),
  fc.jsonValue({ maxDepth: 3 }).map((v) => JSON.stringify(v)),
);

type Entry = readonly [key: string, raw: string];
const render = (entries: readonly Entry[], ws: string): string =>
  `{${entries.map(([k, v]) => `${ws}${JSON.stringify(k)}${ws}:${ws}${v}`).join(',')}${ws}}`;

/**
 * Structural JSON-object mutations of a valid flat document: replace / drop / add / duplicate / reorder keys,
 * type-confused values, prototype keys, whitespace and deep nesting. `fixup` may recompute derived fields
 * (for example a checksum) on the mutated entries so that deeper validation is reached.
 */
export function mutateJsonObject(valid: Record<string, unknown>, fixup?: (entries: Entry[]) => Entry[]): fc.Arbitrary<string> {
  const base: Entry[] = Object.entries(valid).map(([k, v]) => [k, JSON.stringify(v)]);
  const keyIdx = fc.nat({ max: base.length - 1 });
  const extraKey = fc.oneof(
    fc.constantFrom('__proto__', 'constructor', 'prototype', 'polluted', 'extra', 'secret', 'privateKey', '', ' ', 'v\u200b'),
    fc.constantFrom(...base.map(([k]) => k)).map((k) => k.toUpperCase()),
    fc.string({ maxLength: 8 }),
  );
  const op: fc.Arbitrary<(e: Entry[]) => Entry[]> = fc.oneof(
    fc.tuple(keyIdx, confusedJsonValue).map(([i, raw]) => (e: Entry[]) => e.map((x, j): Entry => (j === i ? [x[0], raw] : x))),
    keyIdx.map((i) => (e: Entry[]) => e.filter((_, j) => j !== i)),
    fc.tuple(extraKey, confusedJsonValue).map(([k, raw]) => (e: Entry[]) => [...e, [k, raw] as Entry]),
    keyIdx.map((i) => (e: Entry[]) => (e[i] === undefined ? e : [...e, e[i]])),
    fc.tuple(keyIdx, confusedJsonValue).map(([i, raw]) => (e: Entry[]) => (e[i] === undefined ? e : [...e, [e[i][0], raw] as Entry])),
    fc.tuple(keyIdx, extraKey).map(([i, k]) => (e: Entry[]) => e.map((x, j): Entry => (j === i ? [k, x[1]] : x))),
    fc.nat().map((n) => (e: Entry[]) => [...e.slice(n % (e.length || 1)), ...e.slice(0, n % (e.length || 1))]),
  );
  return fc
    .tuple(fc.array(op, { minLength: 1, maxLength: 3 }), fc.boolean(), fc.constantFrom('', ' ', '\n', '\t'), fc.nat({ max: 4 }))
    .map(([ops, fix, ws, wrap]) => {
      let e = ops.reduce((acc, f) => f(acc), base);
      if (fix && fixup !== undefined) e = fixup(e);
      const text = render(e, ws);
      return wrap === 0 ? `[${text}]` : wrap === 1 ? `{"x":${text}}` : text;
    });
}

/** Deterministic sha256-counter RNG (test only), so key fixtures and therefore fuzz inputs are reproducible. */
function seededRng(seed: string): RandomSource {
  let counter = 0;
  return {
    getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array === null) return array;
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let off = 0; off < view.length; ) {
        const block = sha256(utf8ToBytes(`${seed}:${String(counter++)}`));
        const n = Math.min(block.length, view.length - off);
        view.set(block.subarray(0, n), off);
        off += n;
      }
      return array;
    },
  };
}

/** Deterministic public key pairs (lowercase compressed hex): [spend, view]. */
export const KEY_PAIRS: readonly (readonly [string, string])[] = Array.from({ length: 6 }, (_, i) => {
  const k = generateKeySet(seededRng(`qr-exchange-fuzz-r2-${String(i)}`));
  return [bytesToHex(k.spendingPublicKey), bytesToHex(k.viewingPublicKey)] as const;
});
