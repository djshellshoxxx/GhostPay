import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { JsonParseError } from './errors.js';
import { canonicalize, parseStrictJson } from './json.js';
import { assertNoPollution, textMutation, within } from './fuzz-r2.testutil.js';

/** Mirrors the strict parser's domain: depth (a value at depth >= 8 fails), safe non-negative integers, no forbidden keys. */
function inDomain(v: unknown, depth = 0): boolean {
  if (depth >= 8) return false;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
  if (typeof v !== 'object' || v === null) return true;
  if (Array.isArray(v)) return v.every((x) => inDomain(x, depth + 1));
  return Object.entries(v).every(
    ([k, x]) => !['__proto__', 'constructor', 'prototype'].includes(k) && inDomain(x, depth + 1),
  );
}

const ws = fc.constantFrom('', ' ', '\n', '\t', '\r\n  ');

/** JSON.stringify with random inter-token whitespace (valid JSON, not canonical). */
function spaced(v: unknown, pad: () => string): string {
  if (Array.isArray(v)) return `[${pad()}${v.map((x) => spaced(x, pad)).join(`${pad()},${pad()}`)}${pad()}]`;
  if (typeof v === 'object' && v !== null) {
    return `{${pad()}${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}${pad()}:${pad()}${spaced(x, pad)}`).join(`,${pad()}`)}${pad()}}`;
  }
  return JSON.stringify(v);
}

describe('parseStrictJson fuzz round 2', () => {
  it('differential vs JSON.parse: accepts exactly the in-domain documents, with equal values', () => {
    fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 10 }), fc.array(ws, { minLength: 1, maxLength: 8 }), (v, pads) => {
        let i = 0;
        const text = spaced(v, () => pads[i++ % pads.length] as string);
        const expected = JSON.parse(text) as unknown;
        const out = within(() => parseStrictJson(text), [JsonParseError]);
        expect(out.ok).toBe(inDomain(expected));
        if (out.ok) {
          expect(JSON.stringify(out.value)).toBe(JSON.stringify(expected));
          // Canonical form is a fixed point of parse.
          const c = canonicalize(out.value);
          expect(canonicalize(parseStrictJson(c))).toBe(c);
        }
      }),
      { seed: 0x150a, numRuns: 600 },
    );
  });

  it('text mutations of a canonical document: anything accepted is valid JSON with the same meaning', () => {
    const doc = canonicalize({ a: [1, 2, { b: 'xé' }], c: true, d: null, e: 'str', f: 9007199254740991 });
    fc.assert(
      fc.property(textMutation, (mutate) => {
        const text = mutate(doc);
        const out = within(() => parseStrictJson(text), [JsonParseError]);
        if (out.ok) {
          expect(JSON.stringify(out.value)).toBe(JSON.stringify(JSON.parse(text)));
          expect(inDomain(out.value)).toBe(true);
        }
      }),
      { seed: 0x150b, numRuns: 600 },
    );
    assertNoPollution();
  });

  it('forbidden keys (also via escapes), duplicates (also via escapes), numbers and nesting boundaries', () => {
    const rejected = [
      '{"\\u005f\\u005fproto\\u005f\\u005f":1}', '{"constructo\\u0072":{}}', '{"prototype":1}', '{"a":1,"\\u0061":2}',
      '{"a":{"b":1,"b":1}}', '-0', '-1', '1.0', '1e0', '01', '9007199254740992', '1'.repeat(20), 'NaN', 'Infinity',
      '"\\x41"', '"\\u12"', '"\\', '"\u0001"', '[1,]', '{,}', '{"a" 1}', 'tru', 'nul', '[' .repeat(8) + ']'.repeat(8) + ' x',
      '[[[[[[[[1]]]]]]]]', '﻿{}', '{}\u0000', ' {}', '{"a":1}}',
    ];
    for (const t of rejected) expect(within(() => parseStrictJson(t), [JsonParseError]).ok).toBe(false);
    for (const t of ['[[[[[[[[]]]]]]]]', '[[[[[[[1]]]]]]]', '"\\ud800"', '{"__proto_":1}', '9007199254740991', ' \t\r\n0 ']) {
      expect(within(() => parseStrictJson(t), [JsonParseError]).ok).toBe(true);
    }
    // Objects have a null prototype, so a parsed "toString" key is inert data.
    const o = parseStrictJson('{"toString":1,"hasOwnProperty":2}') as Record<string, unknown>;
    expect(Object.getPrototypeOf(o)).toBeNull();
    assertNoPollution();
  });

  it('large inputs stay within the time budget', () => {
    for (const t of ['1'.repeat(100_000), `"${'a'.repeat(200_000)}"`, `[${'1,'.repeat(50_000)}1]`, `"${'\\u0041'.repeat(30_000)}"`, ' '.repeat(200_000)]) {
      within(() => parseStrictJson(t), [JsonParseError]);
    }
  });

  it('arbitrary strings fail closed with JsonParseError only', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 200 }), (s) => {
        const out = within(() => parseStrictJson(s), [JsonParseError]);
        if (out.ok) expect(inDomain(JSON.parse(s))).toBe(true);
      }),
      { seed: 0x150c, numRuns: 500 },
    );
  });
});
