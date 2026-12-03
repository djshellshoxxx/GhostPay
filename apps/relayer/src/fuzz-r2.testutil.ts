import fc from 'fast-check';
import { expect } from 'vitest';
import { getAddress } from 'viem';
import { MAX_UINT256 } from '@ghostpay/chain-adapters';
import { CHAIN_ID, DEST, FEE_TO, NOW_SEC, OWNER, USDC } from './harness.testutil.js';
import { signQuote } from './quoteToken.js';
import { MAX_CHAIN_ID, type QuoteRequest, type SweepRequest } from './validate.js';
import { RelayerError } from './errors.js';

/** Parser fuzz round 2 helpers: valid fixtures, grammar-aware mutations and the shared oracle. */

export const QUOTE_SECRET = new Uint8Array(32).fill(9);

export function validQuoteBody(): Record<string, unknown> {
  return { chainId: CHAIN_ID, token: USDC, owner: OWNER, destination: DEST, amount: '100000000' };
}

export function validSweepBody(withPermit = true): Record<string, unknown> {
  const quoteToken = signQuote(QUOTE_SECRET, {
    chainId: CHAIN_ID, token: USDC, owner: OWNER, destination: DEST, amount: 100000000n, fee: 1234n, feeTo: FEE_TO,
    expiresAt: NOW_SEC + 120,
  });
  return {
    chainId: CHAIN_ID,
    sweep: {
      token: USDC, owner: OWNER, destination: DEST, feeTo: FEE_TO, amount: '100000000', fee: '1234',
      deadline: String(NOW_SEC + 600), nonce: '5',
    },
    sweepSig: `0x${'ab'.repeat(64)}1b`,
    ...(withPermit
      ? { permit: { value: '100000000', deadline: String(NOW_SEC + 600), v: 27, r: `0x${'12'.repeat(32)}`, s: `0x${'34'.repeat(32)}` } }
      : {}),
    quoteToken,
  };
}

/** Hostile scalar replacements (type confusion, non-canonical numbers, unicode tricks, huge values). */
export const hostileScalar: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom<unknown>(
    null, true, false, 0, -0, 1, -1, 27, 28, 26, 29, 1.5, NaN, Infinity, -Infinity, 2 ** 53, 2 ** 53 - 1, -(2 ** 53), 1e308,
    '', '0', '00', '01', '-1', '+1', ' 1', '1 ', '1e3', '0x10', '1_000', '1.0', '\u0661\u0662\u0663', '\uff11\uff12\uff13', '1\u200b', '\u202e1',
    MAX_UINT256.toString(), (MAX_UINT256 + 1n).toString(), '9'.repeat(78), '9'.repeat(79), '1'.repeat(5000),
    `0x${'0'.repeat(40)}`, `0X${'1'.repeat(40)}`, `0x${'g'.repeat(40)}`, `0x${'1'.repeat(39)}`, `0x${'1'.repeat(41)}`,
    `0x${'Ab'.repeat(20)}`, `0x${'ab'.repeat(65)}`, `0x${'ab'.repeat(32)}`, `0x${'AB'.repeat(32)}`, `0x${'\u0430b'.repeat(32)}`,
    [], {}, [1], { a: 1 }, { polluted: 1 }, Object.create(null) as unknown,
  ),
  fc.string({ maxLength: 90 }),
  fc.string({ unit: 'binary', maxLength: 90 }),
  fc.bigInt({ min: -(2n ** 260n), max: 2n ** 260n }).map(String),
  fc.integer(),
  fc.double(),
  fc.anything({ maxDepth: 2 }),
);

function mutateString(s: string, rng: fc.Arbitrary<number>): fc.Arbitrary<string> {
  return fc.oneof(
    rng.map((i) => s.slice(0, i % (s.length + 1))),
    rng.map((i) => s.slice(i % (s.length + 1))),
    fc.tuple(rng, fc.constantFrom('\u200b', '\u202e', '\ufeff', ' ', '0', 'a', 'A', 'F', 'g', '\u0430', '\uff10', '\n', '\0')).map(
      ([i, c]) => { const k = i % (s.length + 1); return s.slice(0, k) + c + s.slice(k); },
    ),
    rng.map((i) => {
      const k = i % Math.max(1, s.length);
      const ch = s[k] ?? '';
      const flip = ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase();
      return s.slice(0, k) + flip + s.slice(k + 1);
    }),
    fc.constant(s.toUpperCase()),
    fc.constant(s.toLowerCase()),
    fc.constant(`${s}${s}`),
    fc.constant(`0${s}`),
  );
}

type Path = readonly string[];

function paths(v: unknown, prefix: Path = []): Path[] {
  if (typeof v !== 'object' || v === null) return [prefix];
  const out: Path[] = [prefix];
  for (const k of Object.keys(v)) out.push(...paths((v as Record<string, unknown>)[k], [...prefix, k]));
  return out;
}

function getAt(v: unknown, p: Path): unknown {
  let cur = v;
  for (const k of p) cur = (cur as Record<string, unknown>)[k];
  return cur;
}

function setAt(root: unknown, p: Path, fn: (parent: Record<string, unknown>, key: string) => void): unknown {
  const copy = structuredClone(root);
  if (p.length === 0) return copy;
  const parent = getAt(copy, p.slice(0, -1)) as Record<string, unknown>;
  fn(parent, p[p.length - 1] as string);
  return copy;
}

/**
 * One structured mutation of `base`, returned as JSON TEXT so that duplicate keys, `__proto__` keys and deep
 * nesting reach JSON.parse exactly as a hostile client would send them.
 */
export function mutatedJson(base: unknown): fc.Arbitrary<string> {
  const all = paths(base);
  const leafOrNode = fc.constantFrom(...all);
  const rng = fc.nat({ max: 10_000 });
  const op: fc.Arbitrary<string> = fc.oneof(
    // replace a value with a hostile scalar
    fc.tuple(leafOrNode, hostileScalar).map(([p, v]) =>
      p.length === 0 ? JSON.stringify(v) ?? 'null' : JSON.stringify(setAt(base, p, (o, k) => { o[k] = v; }))),
    // mutate a string leaf
    leafOrNode.chain((p) => {
      const cur = getAt(base, p);
      if (typeof cur !== 'string' || p.length === 0) return fc.constant(JSON.stringify(base));
      return mutateString(cur, rng).map((s) => JSON.stringify(setAt(base, p, (o, k) => { o[k] = s; })));
    }),
    // delete a key
    leafOrNode.map((p) => JSON.stringify(setAt(base, p, (o, k) => { delete o[k]; }))),
    // extra key at any object level, including prototype names
    fc.tuple(leafOrNode, fc.constantFrom('__proto__', 'constructor', 'prototype', 'toString', 'extra', 'chainId', 'Amount', 'amount\u200b'), hostileScalar).map(
      ([p, key, v]) => {
        const target = getAt(base, p);
        const text = JSON.stringify(base);
        if (typeof target !== 'object' || target === null) return text;
        // splice raw text: add the key to the object at `p`
        const obj = JSON.stringify(target);
        const extra = `${JSON.stringify(key)}:${JSON.stringify(v) ?? 'null'}`;
        const replaced = obj === '{}' ? `{${extra}}` : `{${extra},${obj.slice(1)}`;
        return p.length === 0 ? replaced : text.replace(obj, replaced);
      },
    ),
    // duplicate key (last wins in JSON.parse): duplicate an existing key with a hostile value, either order
    fc.tuple(all.length > 1 ? fc.constantFrom(...all.slice(1)) : fc.constant(['x'] as Path), hostileScalar, fc.boolean()).map(([p, v, before]) => {
      if (all.length <= 1) return JSON.stringify(base);
      const text = JSON.stringify(base);
      const parentObj = JSON.stringify(getAt(base, p.slice(0, -1)));
      const dup = `${JSON.stringify(p[p.length - 1])}:${JSON.stringify(v) ?? 'null'}`;
      const replaced = before ? `{${dup},${parentObj.slice(1)}` : `${parentObj.slice(0, -1)},${dup}}`;
      return p.length === 1 ? replaced : text.replace(parentObj, replaced);
    }),
    // wrap a node in deep nesting
    fc.tuple(leafOrNode, fc.integer({ min: 1, max: 3000 }), fc.boolean()).map(([p, depth, arr]) => {
      const nest = (inner: string): string => (arr ? '['.repeat(depth) + inner + ']'.repeat(depth) : '{"a":'.repeat(depth) + inner + '}'.repeat(depth));
      const node = JSON.stringify(getAt(base, p));
      if (p.length === 0) return nest(node);
      return JSON.stringify(setAt(base, p, (o, k) => { o[k] = '\u0000MARK'; })).replace('"\\u0000MARK"', nest(node));
    }),
    // truncation of the JSON text and arbitrary text
    fc.tuple(rng).map(([i]) => { const t = JSON.stringify(base); return t.slice(0, i % (t.length + 1)); }),
    fc.string({ maxLength: 200 }),
    fc.json({ maxDepth: 3 }),
  );
  return op;
}

/** Re-serialises a quote request in the wire format. */
export function encodeQuote(q: QuoteRequest): Record<string, unknown> {
  return { chainId: q.chainId, token: q.token, owner: q.owner, destination: q.destination, amount: q.amount.toString() };
}

/** Re-serialises a sweep request in the wire format. */
export function encodeSweep(r: SweepRequest): Record<string, unknown> {
  const s = r.sweep;
  return {
    chainId: r.chainId,
    sweep: {
      token: s.token, owner: s.owner, destination: s.destination, feeTo: s.feeTo, amount: s.amount.toString(),
      fee: s.fee.toString(), deadline: s.deadline.toString(), nonce: s.nonce.toString(),
    },
    sweepSig: r.sweepSig,
    ...(r.permit === undefined ? {} : {
      permit: { value: r.permit.value.toString(), deadline: r.permit.deadline.toString(), v: r.permit.v, r: r.permit.r, s: r.permit.s },
    }),
    quoteToken: r.quoteToken,
  };
}

function checkAddress(a: string): void {
  expect(a).toMatch(/^0x[0-9a-fA-F]{40}$/);
  expect(getAddress(a)).toBe(a);
  expect(a.toLowerCase()).not.toBe(`0x${'0'.repeat(40)}`);
}

function checkUint(n: bigint, min = 0n): void {
  expect(typeof n).toBe('bigint');
  expect(n >= min && n <= MAX_UINT256).toBe(true);
}

function checkChainId(c: number): void {
  expect(Number.isSafeInteger(c) && c >= 1 && c <= MAX_CHAIN_ID && !Object.is(c, -0)).toBe(true);
}

/** Every field of an accepted quote request lies inside its declared domain. */
export function assertQuoteInvariants(q: QuoteRequest): void {
  expect(Object.keys(q).sort()).toEqual(['amount', 'chainId', 'destination', 'owner', 'token']);
  checkChainId(q.chainId);
  for (const a of [q.token, q.owner, q.destination]) checkAddress(a);
  checkUint(q.amount, 1n);
}

/** Every field of an accepted sweep request lies inside its declared domain. */
export function assertSweepInvariants(r: SweepRequest): void {
  checkChainId(r.chainId);
  const s = r.sweep;
  for (const a of [s.token, s.owner, s.destination, s.feeTo]) checkAddress(a);
  checkUint(s.amount, 1n);
  checkUint(s.fee);
  checkUint(s.deadline, 1n);
  checkUint(s.nonce);
  expect(r.sweepSig).toMatch(/^0x[0-9a-f]{130}$/);
  expect(r.quoteToken).toMatch(/^v2\.[0-9a-f]{8}\.(?:0|[1-9][0-9]{0,11})\.(?:0|[1-9][0-9]{0,77})\.[0-9a-f]{64}$/);
  if (r.permit !== undefined) {
    checkUint(r.permit.value);
    checkUint(r.permit.deadline);
    expect([27, 28]).toContain(r.permit.v);
    expect(r.permit.r).toMatch(/^0x[0-9a-f]{64}$/);
    expect(r.permit.s).toMatch(/^0x[0-9a-f]{64}$/);
  }
}

/** A rejection must be the typed 400 `invalid_<field>` error, never a raw runtime error. */
export function assertTypedRejection(e: unknown): void {
  expect(e).toBeInstanceOf(RelayerError);
  const r = e as RelayerError;
  expect(r.name).toBe('RelayerError');
  expect(r.status).toBe(400);
  expect(r.code).toMatch(/^invalid_[A-Za-z]+$/);
}

/** No mutation may pollute Object.prototype. */
export function assertNoPollution(): void {
  expect(Object.prototype).not.toHaveProperty('polluted');
  expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain('chainId');
}
