import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  FRAGMENT_PREFIX,
  MAX_PAYMENT_REQUEST_FILE_BYTES,
  PaymentRequestFileError,
  encodeFragment,
  parsePaymentRequestFile,
  serializePaymentRequestFile,
} from './index.js';
import { sampleSigned, seededRng } from './fixtures.testutil.js';
import { allPaths, assertNoPollution, editTree, rawJson, textMutation, treeEdit, within } from './fuzz-r2.testutil.js';

let FILES: string[] = [];

beforeAll(async () => {
  const plain = await encodeFragment(sampleSigned());
  const enc = await encodeFragment(sampleSigned({}, 'e'), { encrypt: true, rng: seededRng('e') });
  FILES = [serializePaymentRequestFile(plain), serializePaymentRequestFile(enc)];
});

/** Oracle: accepted output is exactly what the serializer would wrap, and re-parses identically. */
function check(text: string): void {
  const out = within(() => parsePaymentRequestFile(text), [PaymentRequestFileError]);
  if (!out.ok) return;
  const again = serializePaymentRequestFile(out.value.fragment);
  expect(parsePaymentRequestFile(again)).toEqual(out.value);
  expect(Object.keys(out.value).sort()).toEqual(['format', 'fragment', 'version']);
  expect(out.value.fragment.startsWith(FRAGMENT_PREFIX)).toBe(true);
}

describe('parsePaymentRequestFile fuzz round 2', () => {
  it('tree mutations of valid files (type confusion, extra/missing keys, hostile fragment strings)', () => {
    const trees = FILES.map((f) => JSON.parse(f) as unknown);
    const paths = trees.map((t) => allPaths(t));
    fc.assert(
      fc.property(fc.nat(1), fc.nat(), treeEdit, fc.boolean(), (which, pi, edit, sorted) => {
        const ps = paths[which] as (string | number)[][];
        check(rawJson(editTree(trees[which], ps[pi % ps.length] as (string | number)[], edit), sorted));
      }),
      { seed: 0x9f01, numRuns: 500 },
    );
    assertNoPollution();
  });

  it('text mutations, fragment-string mutations and formatting whitespace', () => {
    const fragMuts: readonly ((f: string) => string)[] = [
      (f) => f.replace('#gpi=v1.', '#gpi=v2.'), (f) => f.replace('#', ''), (f) => `${f}=`, (f) => `${f} `,
      (f) => f.replace('#gpi=v1.', '#gpi=v1.'), (f) => `${f}.x`, (f) => f.slice(0, -1), (f) => f.replace(/-/g, '+'),
      (f) => encodeURIComponent(f), (f) => `https://pay.example/#${f.slice(1)}`, (f) => f.replace(/A/, 'Α'),
      (f) => f + 'A'.repeat(21_846), () => '#gpi=v1.',
    ];
    fc.assert(
      fc.property(fc.nat(1), textMutation, fc.constantFrom(...fragMuts), (which, mutate, fragMut) => {
        const file = FILES[which] as string;
        check(mutate(file));
        const obj = JSON.parse(file) as { fragment: string };
        check(JSON.stringify({ ...obj, fragment: fragMut(obj.fragment) }));
        check(JSON.stringify(obj, null, 2));
      }),
      { seed: 0x9f02, numRuns: 500 },
    );
    assertNoPollution();
  });

  it('size limits count UTF-8 bytes and arbitrary input fails closed', () => {
    const file = FILES[0] as string;
    const pad = MAX_PAYMENT_REQUEST_FILE_BYTES - file.length;
    expect(within(() => parsePaymentRequestFile(' '.repeat(pad) + file), [PaymentRequestFileError]).ok).toBe(true);
    const over = within(() => parsePaymentRequestFile(' '.repeat(pad + 1) + file), [PaymentRequestFileError]);
    expect(!over.ok && (over.error as PaymentRequestFileError).reason).toBe('size');
    // Fewer UTF-16 units than the limit, but more bytes: still a size error.
    const multi = within(() => parsePaymentRequestFile(`"${'é'.repeat(MAX_PAYMENT_REQUEST_FILE_BYTES / 2)}"`), [PaymentRequestFileError]);
    expect(!multi.ok && (multi.error as PaymentRequestFileError).reason).toBe('size');
    expect(within(() => parsePaymentRequestFile('x'.repeat(10_000_000)), [PaymentRequestFileError]).ok).toBe(false);
    const nonStrings: unknown[] = [null, undefined, 1, {}, [], Buffer.from(file)];
    for (const v of nonStrings) {
      expect(within(() => parsePaymentRequestFile(v as string), [PaymentRequestFileError]).ok).toBe(false);
    }
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 300 }), (s) => {
        expect(within(() => parsePaymentRequestFile(s), [PaymentRequestFileError]).ok).toBe(false);
      }),
      { seed: 0x9f03, numRuns: 300 },
    );
  });
});
