import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SchemaError } from './errors.js';
import { canonicalize } from './json.js';
import { validateInvoice, validatePrivatePart, type Invoice } from './schema.js';
import { sampleInvoice } from './fixtures.testutil.js';
import { allPaths, assertNoPollution, editTree, treeEdit, within } from './fuzz-r2.testutil.js';

const V1: Invoice = sampleInvoice();
const V2: Invoice = sampleInvoice(
  { bufferPolicy: { accepted: true, maxWei: '1000', minWei: '1', refund: 'none' } },
  'v2',
);
const ARRAY_PROTO: object = Array.prototype;
const PRIV = { lineItems: V1.lineItems, memo: V1.memo };

function assertValid(input: unknown, out: Invoice): void {
  // A fresh, idempotent, canonicalisable copy that preserves every accepted field.
  expect(out).not.toBe(input);
  expect(validateInvoice(out)).toEqual(out);
  expect(canonicalize(out)).toBe(canonicalize(JSON.parse(JSON.stringify(input)) as unknown));
}

describe('schema fuzz round 2 (validateInvoice / validatePrivatePart)', () => {
  it('validateInvoice: single-field type confusion on v1 and v2 invoices', () => {
    const trees = [V1, V2];
    const paths = trees.map((t) => allPaths(t));
    fc.assert(
      fc.property(fc.nat(1), fc.nat(), treeEdit, (which, pi, edit) => {
        const ps = paths[which] as (string | number)[][];
        const mutated = editTree(trees[which], ps[pi % ps.length] as (string | number)[], edit);
        const out = within(() => validateInvoice(mutated), [SchemaError]);
        if (out.ok) assertValid(mutated, out.value);
      }),
      { seed: 0x5c01, numRuns: 1200 },
    );
    assertNoPollution();
  });

  it('validateInvoice: two simultaneous edits (cross-field rules: v/bufferPolicy, quote order, token/buffer)', () => {
    const paths = allPaths(V2);
    fc.assert(
      fc.property(fc.nat(), treeEdit, fc.nat(), treeEdit, (a, ea, b, eb) => {
        let m = editTree(V2, paths[a % paths.length] as (string | number)[], ea);
        const pb = paths[b % paths.length] as (string | number)[];
        try {
          m = editTree(m, pb, eb);
        } catch {
          return; // path vanished after the first edit
        }
        const out = within(() => validateInvoice(m), [SchemaError]);
        if (out.ok) assertValid(m, out.value);
      }),
      { seed: 0x5c02, numRuns: 800 },
    );
  });

  it('validateInvoice: non-plain containers (holes, class instances, symbols, accessors, Proxies)', () => {
    const sparse = [...V1.lineItems];
    sparse.length = 3;
    let n = 0;
    const flip = { ...V1 } as Record<string, unknown>;
    Object.defineProperty(flip, 'memo', { enumerable: true, get: () => (n++ === 0 ? 'ok' : '\u202e') });
    const hostile: unknown[] = [
      { ...V1, lineItems: sparse },
      { ...V1, fiat: new (class { currency = 'USD'; minorUnits = '1'; })() },
      { ...V1, [Symbol('x')]: 1 },
      Object.assign(Object.create({ v: 1 }) as object, { ...V1, v: undefined }),
      new Proxy({ ...V1 }, { ownKeys: () => ['v'] }),
      new Proxy({ ...V1 }, { getPrototypeOf: (): object => ARRAY_PROTO }),
      { ...V1, lineItems: Object.assign([...V1.lineItems], { extra: 1 }) },
      { ...V1, lineItems: new Array(51).fill(V1.lineItems[0]) },
      { ...V1, memo: 'a'.repeat(1001) },
      { ...V1, memo: '\u{1f600}'.repeat(501) },
      flip,
      Object.freeze({ ...V1 }),
    ];
    for (const h of hostile) {
      const out = within(() => validateInvoice(h), [SchemaError]);
      if (out.ok) {
        expect(validateInvoice(out.value)).toEqual(out.value);
      }
    }
  });

  it('validatePrivatePart: mutations of the private part', () => {
    const paths = allPaths(PRIV);
    fc.assert(
      fc.property(fc.nat(), treeEdit, (pi, edit) => {
        const mutated = editTree(PRIV, paths[pi % paths.length] as (string | number)[], edit);
        const out = within(() => validatePrivatePart(mutated), [SchemaError]);
        if (out.ok) {
          expect(validatePrivatePart(out.value)).toEqual(out.value);
          expect(canonicalize(out.value)).toBe(canonicalize(JSON.parse(JSON.stringify(mutated)) as unknown));
        }
      }),
      { seed: 0x5c03, numRuns: 600 },
    );
    for (const v of [null, [], 'x', 1, { lineItems: [] , memo: undefined }, { memo: 'x' }, { lineItems: [], extra: 1 }]) {
      within(() => validatePrivatePart(v), [SchemaError]);
    }
  });
});
