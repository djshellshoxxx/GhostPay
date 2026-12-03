import { performance } from 'node:perf_hooks';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { MAX_UINT256 } from '@ghostpay/chain-adapters';
import { parseAddress, parseHex, parseInt53, parseObject, parseUint } from './codec.js';
import { CHAIN_ID, DEST, FEE_TO, NOW_SEC, OWNER, USDC } from './harness.testutil.js';
import { makeKeyring, signQuote, verifyQuote } from './quoteToken.js';
import { parseQuoteRequest, parseSweepRequest } from './validate.js';
import {
  QUOTE_SECRET,
  assertNoPollution,
  assertQuoteInvariants,
  assertSweepInvariants,
  assertTypedRejection,
  encodeQuote,
  encodeSweep,
  hostileScalar,
  mutatedJson,
  validQuoteBody,
  validSweepBody,
} from './fuzz-r2.testutil.js';

/** Parser fuzz round 2: validate.ts, codec.ts and client-supplied quote tokens (fixed seeds). */

const MAX_MS = 250;

function timed<T>(fn: () => T): T {
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    expect(performance.now() - t0).toBeLessThan(MAX_MS);
  }
}

/** Runs `parse`; on success checks invariants plus encode/parse round trip; on failure checks the typed error. */
function oracle<T>(input: unknown, parse: (b: unknown) => T, check: (v: T) => void, encode: (v: T) => unknown): boolean {
  let out: T | undefined;
  let err: unknown;
  timed(() => {
    try {
      out = parse(input);
    } catch (e) {
      err = e;
    }
  });
  if (err !== undefined) assertTypedRejection(err);
  else {
    check(out as T);
    const again = parse(JSON.parse(JSON.stringify(encode(out as T))) as unknown);
    expect(again).toEqual(out);
  }
  assertNoPollution();
  return err === undefined;
}

/** Non-vacuity: a mutation property must exercise both outcomes. */
const tally = { accepted: 0, rejected: 0 };
function count(ok: boolean): void {
  if (ok) tally.accepted++;
  else tally.rejected++;
}
function expectBothOutcomes(): void {
  expect(tally.accepted).toBeGreaterThan(0);
  expect(tally.rejected).toBeGreaterThan(0);
  tally.accepted = 0;
  tally.rejected = 0;
}

function depth(v: unknown, d = 0): number {
  if (typeof v !== 'object' || v === null || d > 8) return d;
  return Math.max(d, ...Object.values(v).map((x) => depth(x, d + 1)));
}

function parseText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined; // the server answers invalid_json before the validator; feed `undefined` to the validator too
  }
}

describe('parseQuoteRequest fuzz r2', () => {
  it('accepts the valid fixture', () => {
    assertQuoteInvariants(parseQuoteRequest(validQuoteBody()));
  });

  it('mutated JSON is either a fully valid request or a typed invalid_* error', () => {
    fc.assert(
      fc.property(mutatedJson(validQuoteBody()), (text) => {
        count(oracle(parseText(text), parseQuoteRequest, assertQuoteInvariants, encodeQuote));
      }),
      { seed: 0x51a7e01, numRuns: 4000 },
    );
    expectBothOutcomes();
  });
});

describe('parseSweepRequest fuzz r2', () => {
  it('accepts the valid fixtures with and without permit', () => {
    assertSweepInvariants(parseSweepRequest(validSweepBody(true)));
    assertSweepInvariants(parseSweepRequest(validSweepBody(false)));
  });

  it('mutated JSON is either a fully valid request or a typed invalid_* error', () => {
    fc.assert(
      fc.property(fc.oneof(mutatedJson(validSweepBody(true)), mutatedJson(validSweepBody(false))), (text) => {
        count(oracle(parseText(text), parseSweepRequest, assertSweepInvariants, encodeSweep));
      }),
      { seed: 0x51a7e02, numRuns: 5000 },
    );
    expectBothOutcomes();
  });

  it('two stacked mutations still satisfy the oracle', () => {
    fc.assert(
      fc.property(
        mutatedJson(validSweepBody(true)).chain((t) => {
          const v = parseText(t);
          // only re-mutate shallow objects (the deep-nesting mutation is covered by the single-mutation property)
          return typeof v === 'object' && v !== null && depth(v) < 8 && t.length < 2000 ? mutatedJson(v) : fc.constant(t);
        }),
        (text) => {
          count(oracle(parseText(text), parseSweepRequest, assertSweepInvariants, encodeSweep));
        },
      ),
      { seed: 0x51a7e03, numRuns: 1500 },
    );
    expectBothOutcomes();
  });
});

/** Independent reference implementations for the codec primitives (differential oracle). */
const ref = {
  uint(v: unknown, min: bigint, max: bigint): bigint | null {
    if (typeof v !== 'string' || v.length === 0) return null;
    for (const ch of v) if (ch < '0' || ch > '9') return null;
    if (v.length > 1 && v.startsWith('0')) return null;
    const n = BigInt(v);
    return n >= min && n <= max ? n : null;
  },
  int53(v: unknown, min: number, max: number): number | null {
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.trunc(v) !== v || Math.abs(v) > 2 ** 53 - 1) return null;
    return v >= min && v <= max ? v : null;
  },
  hex(v: unknown, bytes: number): string | null {
    if (typeof v !== 'string' || v.length !== 2 + 2 * bytes || !v.startsWith('0x') || bytes === 0) return null;
    for (const ch of v.slice(2)) if (!'0123456789abcdefABCDEF'.includes(ch)) return null;
    return v.toLowerCase();
  },
  address(v: unknown): string | null {
    if (typeof v !== 'string' || v.length !== 42 || !v.startsWith('0x')) return null;
    const body = v.slice(2);
    for (const ch of body) if (!'0123456789abcdefABCDEF'.includes(ch)) return null;
    if (/^0+$/.test(body)) return null;
    // viem strict semantics: all-lowercase is unchecksummed; anything else (even all-uppercase) must be EIP-55 exact.
    const sum = getAddress(`0x${body.toLowerCase()}`);
    if (body !== body.toLowerCase() && sum !== v) return null;
    return sum;
  },
};

function codecRun<T>(fn: () => T): { ok: true; v: T } | { ok: false } {
  try {
    return { ok: true, v: timed(fn) };
  } catch (e) {
    assertTypedRejection(e);
    return { ok: false };
  }
}

const addrLike = fc.oneof(
  fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => `0x${Buffer.from(b).toString('hex')}`),
  fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => getAddress(`0x${Buffer.from(b).toString('hex')}`)),
  fc.uint8Array({ minLength: 20, maxLength: 20 }).map((b) => `0x${Buffer.from(b).toString('hex').toUpperCase()}`),
  fc.tuple(fc.uint8Array({ minLength: 20, maxLength: 20 }), fc.nat({ max: 39 })).map(([b, i]) => {
    const s = getAddress(`0x${Buffer.from(b).toString('hex')}`);
    const c = s[2 + i] as string;
    return s.slice(0, 2 + i) + (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) + s.slice(3 + i);
  }),
  fc.constantFrom(USDC, OWNER, DEST, FEE_TO, `0x${'0'.repeat(40)}`, `0X${'1'.repeat(40)}`, ` ${USDC}`, `${USDC}\n`),
  hostileScalar,
);

describe('codec primitives fuzz r2 (differential against reference)', () => {
  it('parseUint matches the reference for every bound', () => {
    fc.assert(
      fc.property(
        fc.oneof(hostileScalar, fc.bigInt({ min: 0n, max: MAX_UINT256 + 10n }).map(String)),
        fc.constantFrom(0n, 1n, 10n),
        fc.constantFrom(MAX_UINT256, 10n ** 18n, 100n),
        (v, min, max) => {
          const got = codecRun(() => parseUint(v, 'f', min, max));
          const want = ref.uint(v, min, max);
          if (want === null) expect(got.ok).toBe(false);
          else expect(got).toEqual({ ok: true, v: want });
        },
      ),
      { seed: 0x51a7e04, numRuns: 5000 },
    );
  });

  it('parseInt53 matches the reference', () => {
    fc.assert(
      fc.property(
        fc.oneof(hostileScalar, fc.double(), fc.integer({ min: -100, max: 100 }), fc.constantFrom(2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2)),
        fc.constantFrom<[number, number]>([1, 2 ** 53 - 1], [27, 28], [0, 0]),
        (v, [min, max]) => {
          const got = codecRun(() => parseInt53(v, 'f', min, max));
          const want = ref.int53(v, min, max);
          if (want === null) expect(got.ok).toBe(false);
          else expect(got.ok && Object.is(got.v, v)).toBe(true);
        },
      ),
      { seed: 0x51a7e05, numRuns: 5000 },
    );
  });

  it('parseHex matches the reference', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          hostileScalar,
          fc.uint8Array({ maxLength: 70 }).map((b) => `0x${Buffer.from(b).toString('hex')}`),
          fc.uint8Array({ maxLength: 70 }).map((b) => `0x${Buffer.from(b).toString('hex').toUpperCase()}`),
          fc.string({ unit: fc.constantFrom(...'0123456789abcdefABCDEFxX \u200bg'), maxLength: 140 }).map((s) => `0x${s}`),
        ),
        fc.constantFrom(32, 65, 1),
        (v, bytes) => {
          const got = codecRun(() => parseHex(v, 'f', bytes));
          const want = ref.hex(v, bytes);
          if (want === null) expect(got.ok).toBe(false);
          else expect(got).toEqual({ ok: true, v: want });
        },
      ),
      { seed: 0x51a7e06, numRuns: 5000 },
    );
  });

  it('parseAddress matches the reference (EIP-55 enforced on mixed case, zero address refused)', () => {
    fc.assert(
      fc.property(addrLike, (v) => {
        const got = codecRun(() => parseAddress(v, 'f'));
        const want = ref.address(v);
        if (want === null) expect(got.ok).toBe(false);
        else expect(got).toEqual({ ok: true, v: want });
      }),
      { seed: 0x51a7e07, numRuns: 5000 },
    );
  });

  it('parseObject accepts only plain objects with exactly the allowed keys', () => {
    const req = ['a', 'b'];
    const opt = ['c'];
    const keyArb = fc.constantFrom('a', 'b', 'c', 'd', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '');
    fc.assert(
      fc.property(
        fc.oneof(
          fc.dictionary(keyArb, hostileScalar, { maxKeys: 5 }).map((d) => JSON.stringify(d)),
          fc.array(fc.tuple(keyArb, fc.oneof(fc.integer(), fc.constant(null))), { maxLength: 6 }).map(
            (kvs) => `{${kvs.map(([k, v]) => `${JSON.stringify(k)}:${String(v)}`).join(',')}}`,
          ),
          fc.json({ maxDepth: 2 }),
        ),
        (text) => {
          const v = JSON.parse(text) as unknown;
          const got = codecRun(() => parseObject(v, 'request', req, opt));
          const isPlain = typeof v === 'object' && v !== null && !Array.isArray(v);
          const keys = isPlain ? Object.keys(v) : [];
          const want =
            isPlain &&
            keys.every((k) => req.includes(k) || opt.includes(k)) &&
            req.every((k) => Object.hasOwn(v, k) && (v as Record<string, unknown>)[k] !== undefined);
          expect(got.ok).toBe(want);
          if (got.ok) {
            for (const k of Object.keys(got.v)) expect([...req, ...opt]).toContain(k);
          }
          assertNoPollution();
        },
      ),
      { seed: 0x51a7e08, numRuns: 4000 },
    );
  });

  it('parseObject refuses non-plain prototypes and inherited required keys', () => {
    class C { public a = 1; public b = 2; }
    for (const v of [new C(), Object.create({ a: 1, b: 2 }) as unknown, new Map([['a', 1]]), [1, 2], 'ab', 1, null, undefined]) {
      expect(codecRun(() => parseObject(v, 'request', ['a', 'b'])).ok).toBe(false);
    }
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1, b: 2 });
    expect(codecRun(() => parseObject(nullProto, 'request', ['a', 'b'])).ok).toBe(true);
  });
});

describe('quote token verification fuzz r2 (client-supplied tokens)', () => {
  const binding = { chainId: CHAIN_ID, token: USDC, owner: OWNER, destination: DEST, amount: 100000000n, feeTo: FEE_TO };
  const claims = { ...binding, fee: 1234n, expiresAt: NOW_SEC + 120 };
  const keyring = makeKeyring(QUOTE_SECRET, new Uint8Array(32).fill(7));
  const good = signQuote(keyring.primary, claims);
  const goodPrev = signQuote(keyring.previous as never, claims);

  it('the genuine tokens verify', () => {
    expect(verifyQuote(keyring, good, binding)).toEqual({ fee: 1234n, expiresAt: NOW_SEC + 120 });
    expect(verifyQuote(keyring, goodPrev, binding)).toEqual({ fee: 1234n, expiresAt: NOW_SEC + 120 });
  });

  it('only the exact issued token string verifies; every mutation is null and nothing throws', () => {
    const tokenArb = fc.oneof(
      fc.constantFrom(good, goodPrev).chain((t) =>
        fc.oneof(
          fc.nat({ max: t.length }).map((i) => t.slice(0, i)),
          fc.tuple(fc.nat({ max: t.length - 1 }), fc.constantFrom(...'0123456789abcdefABCDEF.v\u200b ')).map(
            ([i, c]) => t.slice(0, i) + c + t.slice(i + 1),
          ),
          fc.tuple(fc.nat({ max: t.length }), fc.constantFrom('0', '.', 'a', '\u0000', '\ufeff')).map(([i, c]) => t.slice(0, i) + c + t.slice(i)),
          fc.constant(t.toUpperCase()),
          fc.constant(t.replace(/\.(\d+)\./, '.0$1.')),
          fc.constant(t.replace(/\.1234\./, `.${(1234n + 2n ** 256n).toString()}.`)),
          fc.constant(`${t}\n`),
          fc.constant(t.replace(/^v2/, 'v1')),
        ),
      ),
      fc.tuple(
        fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 8, maxLength: 8 }),
        fc.bigInt({ min: 0n, max: 10n ** 12n - 1n }),
        fc.bigInt({ min: 0n, max: 10n ** 78n - 1n }),
        fc.string({ unit: fc.constantFrom(...'0123456789abcdef'), minLength: 64, maxLength: 64 }),
      ).map(([k, e, f, m]) => `v2.${k}.${e.toString()}.${f.toString()}.${m}`),
      fc.string({ maxLength: 200 }),
      fc.constant(`v2.${good.split('.')[1] as string}.${String(NOW_SEC + 120)}.1234.${'0'.repeat(64)}`),
    );
    fc.assert(
      fc.property(tokenArb, (t) => {
        const r = timed(() => verifyQuote(keyring, t, binding));
        if (r !== null) {
          expect([good, goodPrev]).toContain(t);
          expect(r).toEqual({ fee: 1234n, expiresAt: NOW_SEC + 120 });
        }
      }),
      { seed: 0x51a7e09, numRuns: 5000 },
    );
  });

  it('a genuine token never verifies against a different binding', () => {
    const bindingArb = fc.record({
      chainId: fc.oneof(fc.constant(CHAIN_ID), fc.integer({ min: 1, max: 2 ** 31 })),
      token: fc.constantFrom(USDC, DEST, OWNER),
      owner: fc.constantFrom(OWNER, DEST, USDC),
      destination: fc.constantFrom(DEST, OWNER, FEE_TO),
      amount: fc.oneof(fc.constant(100000000n), fc.bigInt({ min: 1n, max: MAX_UINT256 })),
      feeTo: fc.constantFrom(FEE_TO, DEST),
    });
    fc.assert(
      fc.property(fc.constantFrom(good, goodPrev), bindingArb, (t, b) => {
        const same =
          b.chainId === binding.chainId && b.token === binding.token && b.owner === binding.owner &&
          b.destination === binding.destination && b.amount === binding.amount && b.feeTo === binding.feeTo;
        const r = timed(() => verifyQuote(keyring, t, b));
        expect(r !== null).toBe(same);
      }),
      { seed: 0x51a7e0a, numRuns: 2000 },
    );
  });
});
