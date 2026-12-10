import { createHash } from 'node:crypto';
import { canonicalize } from '@ghostpay/invoice-schema';
import fc from 'fast-check';
import { bytesToHex, encodeFunctionData, getAddress, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { ROUTER_ABI } from '../../../abi.js';
import { digestOf } from '../asset.js';
import { toResult } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { ct1Pins } from './ct1-fixture.testutil.js';
import { protocolFixedTerms } from './fee-terms.js';
import type { PayerSettlementStatementV1 } from './model.js';
import {
  amountCommitment,
  checkCalldataBinding,
  decodePayerStatement,
  lockPayerStatement,
  payerStatementDigest,
  verifyCommitments,
  type LockPayerStatementInput,
} from './statement.js';

// Properties of the payer statement and calldata binding against the SPEC (section 3). Positives are generated valid
// lock inputs (random addresses distinct from the pins, random handles/proofs/amounts/policies/deadlines); every
// negative changes exactly one thing in an input that passed. Every fc.assert has an explicit seed.

const D = 1_000_000n;
const U64 = (1n << 64n) - 1n;
const MAX_U256 = (1n << 256n) - 1n;
const PINS = ct1Pins(0);
const CHAIN = 31337;
const amaxOf = (r: number): bigint => U64 - (U64 * BigInt(r)) / D;
const RATE = 2500;
const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};
const HEX_IN_MESSAGE = /0x[0-9a-f]/i;
const messageOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};
const hexOf = (b: Uint8Array): string => bytesToHex(b).slice(2);

// --- arbitraries -----------------------------------------------------------------------------------------------
const bytesArb = (n: number): fc.Arbitrary<Uint8Array> => fc.uint8Array({ minLength: n, maxLength: n });
const hexArb = (n: number): fc.Arbitrary<string> => bytesArb(n).map(hexOf);
const addressArb = hexArb(20).map((h) => `0x${h}`).filter((a) => !/^0x0{40}$/.test(a));
const digestArb = hexArb(32).map((h) => `sha256:${h}`);
/** The P13 core invoice digest form. */
const invoiceDigestArb = hexArb(32).map((h) => `keccak256:${h}`);
const decimalArb = fc.oneof(
  fc.bigInt({ min: 0n, max: 10n ** 12n }),
  fc.bigInt({ min: 0n, max: MAX_U256 }),
  fc.constantFrom(0n, 1n, MAX_U256),
).map((v) => v.toString(10));
const ephArb = fc.tuple(fc.constantFrom('02', '03'), hexArb(32)).map(([p, h]) => `0x${p}${h}`);
const viewTagArb = hexArb(1).map((h) => `0x${h}`);
const nonzeroWordArb = hexArb(32).filter((h) => /[1-9a-f]/.test(h)).map((h) => `0x${h}`);
/** 32-byte euint64 input handle of `chain`: byte 21 = 00, bytes 22..29 = chain id, byte 30 = 05, byte 31 = 00. */
const handleOf = (tail: string, chain: number): string => `0x${tail}00${chain.toString(16).padStart(16, '0')}0500`;
const handleArb = (chain: number): fc.Arbitrary<string> => hexArb(21).map((t) => handleOf(t, chain));

/**
 * Lock-time input proof: one handle, `sigs.length` pairwise distinct well-formed signatures (v 27/28, 0 < r < n,
 * 0 < s <= n/2), extra data 0x00. The handle is the one the statement authorizes (the lock parses the proof).
 */
const sigsArb = fc.array(fc.tuple(bytesArb(30), bytesArb(31), fc.constantFrom(27, 28)), { minLength: 1, maxLength: 16 });
function proofOf(handle: string, sigs: readonly (readonly [Uint8Array, Uint8Array, number])[]): Uint8Array {
  const out: number[] = [1, sigs.length, ...Buffer.from(handle.slice(2), 'hex')];
  sigs.forEach(([r, s, v], i) => out.push(0x01, i, ...r, 0x01, ...s, v));
  out.push(0);
  return new Uint8Array(out);
}

interface Gen {
  readonly payer: string;
  readonly stealth: string;
  readonly handleTail: string;
  readonly proof: Uint8Array;
  readonly policy: 'payer_pays' | 'seller_pays';
  readonly amount: bigint;
  readonly now: number;
  readonly deadlineOff: number;
  readonly expiresExtra: number;
  readonly buffer: string;
  readonly eph: string;
  readonly tag: string;
  readonly epoch: number;
  readonly seed: number;
  readonly digests: readonly [string, string, string, string];
  readonly recordId: string;
}

const amountArb = (policy: 'payer_pays' | 'seller_pays'): fc.Arbitrary<bigint> => {
  const hi = policy === 'payer_pays' ? amaxOf(RATE) : U64;
  return fc
    .oneof(fc.bigInt({ min: 1n, max: 4001n }), fc.bigInt({ min: 1n, max: hi }), fc.integer({ min: 0, max: 2000 }).map((k) => hi - BigInt(k)))
    .filter((a) => a >= 1n && a <= hi);
};

const genArb: fc.Arbitrary<Gen> = fc
  .tuple(fc.constantFrom<'payer_pays' | 'seller_pays'>('payer_pays', 'seller_pays'))
  .chain(([policy]) =>
    fc.record({
      payer: addressArb,
      stealth: addressArb,
      handleTail: hexArb(21),
      sigs: sigsArb,
      policy: fc.constant(policy),
      amount: amountArb(policy),
      now: fc.integer({ min: 1000, max: 2_000_000_000 }),
      deadlineOff: fc.integer({ min: 1, max: 1_000_000 }),
      expiresExtra: fc.integer({ min: 1, max: 1000 }),
      buffer: decimalArb,
      eph: ephArb,
      tag: viewTagArb,
      epoch: fc.integer({ min: 0, max: 1_000_000 }),
      seed: fc.integer({ min: 1, max: 0x7fffffff }),
      digests: fc.tuple(digestArb, digestArb, digestArb, digestArb),
      recordId: hexArb(16),
    }),
  )
  .map(({ sigs, ...g }) => ({ ...g, proof: proofOf(handleOf(g.handleTail, CHAIN), sigs) }))
  .filter((g) => g.payer !== g.stealth && ![PINS.router, PINS.token, PINS.announcer, PINS.feeRecipient].some((a) => a === g.payer || a === g.stealth));

const feeTermsOf = (g: Gen): ReturnType<typeof protocolFixedTerms> => protocolFixedTerms(g.policy);

function inputOf(g: Gen, over: Partial<LockPayerStatementInput> = {}): LockPayerStatementInput {
  const deadline = BigInt(g.now + g.deadlineOff);
  return {
    invoiceDigest: g.digests[0].replace('sha256:', 'keccak256:'),
    invoiceExpiresAt: g.now + g.deadlineOff + g.expiresExtra,
    feePolicy: g.policy,
    assetDigest: g.digests[1],
    planDigest: g.digests[2],
    disclosureDigest: g.digests[3],
    recordId: g.recordId,
    pins: PINS,
    payer: g.payer,
    stealth: g.stealth,
    amountHandle: handleOf(g.handleTail, CHAIN),
    inputProof: g.proof,
    amount: SecretAmount.from(g.amount),
    feeTerms: feeTermsOf(g),
    deadline,
    maxBufferWei: BigInt(g.buffer),
    ephemeralPubKey: g.eph,
    viewTag: g.tag,
    sessionEpoch: g.epoch,
    nowSec: g.now,
    rng: seededBytes(g.seed),
    ...over,
  };
}
const lockOf = (g: Gen, over: Partial<LockPayerStatementInput> = {}): ReturnType<typeof lockPayerStatement> => lockPayerStatement(inputOf(g, over));
const jsonOf = (s: PayerSettlementStatementV1): Record<string, unknown> => JSON.parse(canonicalize(s)) as Record<string, unknown>;

describe('statement properties: round trip and digest', () => {
  const SEED = 130301;
  it(`decode(JSON(canonicalize(statement))) deep-equals the statement with the same digest (seed ${SEED})`, () => {
    fc.assert(
      fc.property(genArb, (g) => {
        const { statement, digest, amounts } = lockOf(g);
        const back = decodePayerStatement(jsonOf(statement));
        expect(back).toEqual(statement);
        expect(payerStatementDigest(back)).toBe(digest);
        expect(digestOf(back)).toBe(digest);
        expect(Object.isFrozen(back)).toBe(true);
        expect(() => verifyCommitments(statement, amounts)).not.toThrow();
        // pins and fee bearer come from the reviewed inputs, not from the caller's free text
        expect(statement).toMatchObject({ router: PINS.router, token: PINS.token, announcer: PINS.announcer, feeRecipient: PINS.feeRecipient, chainId: CHAIN });
        expect(statement.value).toBe(statement.maxBufferWei);
        expect(statement.feeTerms.responsibility).toBe(g.policy === 'payer_pays' ? 'sender' : 'recipient');
        // the same inputs and the same rng seed lock the same statement
        expect(lockOf(g).digest).toBe(digest);
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  // Mutations to another VALID-format value. `paths` are set together (value and maxBufferWei must move together).
  type Mut = { name: string; paths: readonly (readonly string[])[]; make: (orig: Record<string, unknown>) => fc.Arbitrary<readonly unknown[]> };
  const get = (o: Record<string, unknown>, p: readonly string[]): unknown => p.reduce<unknown>((acc, k) => (acc as Record<string, unknown>)[k], o);
  const differs = <T>(arb: fc.Arbitrary<T>, orig: T): fc.Arbitrary<T> => arb.filter((v) => v !== orig);
  const single = (name: string, path: readonly string[], mk: (orig: unknown) => fc.Arbitrary<unknown>): Mut => ({
    name,
    paths: [path],
    make: (o) => mk(get(o, path)).map((v) => [v]),
  });
  const MUTS: readonly Mut[] = [
    ...(['assetDigest', 'planDigest', 'disclosureDigest', 'pinsDigest', 'inputProofDigest'] as const).map((k) =>
      single(k, [k], (orig) => differs(digestArb, orig as string)),
    ),
    single('invoiceDigest', ['invoiceDigest'], (orig) => differs(invoiceDigestArb, orig as string)),
    ...(['gross', 'net', 'fee'] as const).map((k) => single(`commitments.${k}`, ['commitments', k], (orig) => differs(digestArb, orig as string))),
    single('recordId', ['recordId'], (orig) => differs(hexArb(16), orig as string)),
    ...(['router', 'token', 'announcer', 'feeRecipient', 'payer', 'stealth'] as const).map((k) => single(k, [k], (orig) => differs(addressArb, orig as string))),
    single('amountHandle', ['amountHandle'], (orig) => differs(handleArb(CHAIN), orig as string)),
    single('deadline', ['deadline'], (orig) => differs(decimalArb, orig as string)),
    {
      name: 'maxBufferWei+value',
      paths: [['maxBufferWei'], ['value']],
      make: (o) => differs(decimalArb, o['maxBufferWei'] as string).map((v) => [v, v]),
    },
    single('ephemeralPubKey', ['ephemeralPubKey'], (orig) => differs(ephArb, orig as string)),
    single('viewTag', ['viewTag'], (orig) => differs(viewTagArb, orig as string)),
    single('intentNonce', ['intentNonce'], (orig) => differs(nonzeroWordArb, orig as string)),
    single('sessionEpoch', ['sessionEpoch'], (orig) => differs(fc.integer({ min: 0, max: 2 ** 31 }), orig as number)),
    single('lockedAt', ['lockedAt'], (orig) => differs(fc.integer({ min: 0, max: 2 ** 31 }), orig as number)),
    single('feeTerms.responsibility', ['feeTerms', 'responsibility'], (orig) => fc.constant(orig === 'sender' ? 'recipient' : 'sender')),
    single('feeTerms.ratePpm', ['feeTerms', 'ratePpm'], (orig) => differs(fc.integer({ min: 900, max: 3199 }), orig as number)),
    single('feeTerms.rateSource', ['feeTerms', 'rateSource'], (orig) => fc.constant(orig === 'sampled' ? 'protocol-fixed' : 'sampled')),
    {
      name: 'chainId+handle',
      paths: [['chainId'], ['amountHandle']],
      make: () => hexArb(21).map((t) => [11155111, handleOf(t, 11155111)]),
    },
  ];
  const setPath = (o: Record<string, unknown>, p: readonly string[], v: unknown): void => {
    let cur = o;
    for (const k of p.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
    cur[p[p.length - 1] as string] = v;
  };

  const SEED2 = 130302;
  it(`any single field changed to another valid-format value changes the digest (or is refused by a cross-field rule) (seed ${SEED2})`, () => {
    const accepted = new Map<string, number>();
    fc.assert(
      fc.property(genArb, fc.constantFrom(...MUTS), (g, mut) => {
        const { statement, digest } = lockOf(g);
        const orig = jsonOf(statement);
        expect(codeOf(() => decodePayerStatement(orig))).toBe('ok');
        const values = fc.sample(mut.make(orig), { numRuns: 1, seed: g.seed });
        const vals = values[0] as readonly unknown[];
        const changed = structuredClone(orig);
        mut.paths.forEach((p, i) => setPath(changed, p, vals[i]));
        expect(JSON.stringify(changed) === JSON.stringify(orig)).toBe(false);
        const r = toResult(() => decodePayerStatement(changed));
        if (r.ok) {
          expect(payerStatementDigest(r.value), mut.name).not.toBe(digest);
          expect(digestOf(changed)).not.toBe(digest);
          accepted.set(mut.name, (accepted.get(mut.name) ?? 0) + 1);
        } else {
          expect(['P13_RECORD_INVALID', 'P13_FEE_UNSUPPORTED']).toContain(r.code);
        }
      }),
      { seed: SEED2, numRuns: 1500 },
    );
    // Decisive: every mutation was actually accepted in some run, so "refused" cannot be hiding a vacuous test. The two
    // fee-terms mutations that leave the terms the router enforces (rate 2500, protocol-fixed) can never be accepted:
    // they are refused with P13_FEE_UNSUPPORTED (R1-SEC-08), which the loop above already asserts.
    const NEVER_ACCEPTED = new Set(['feeTerms.ratePpm', 'feeTerms.rateSource']);
    for (const m of MUTS.filter((x) => !NEVER_ACCEPTED.has(x.name))) expect(accepted.get(m.name) ?? 0, `${m.name} was never accepted`).toBeGreaterThan(0);
    for (const name of NEVER_ACCEPTED) expect(accepted.get(name) ?? 0, `${name} must stay refused`).toBe(0);
  });

  // Invalid-format values per field category.
  const hasAny = (o: unknown, ...res: readonly RegExp[]): boolean => typeof o === 'string' && res.some((re) => re.test(o));
  const CATS: Record<string, { paths: readonly (readonly (readonly string[])[])[]; ok: (v: unknown) => boolean; bad: readonly unknown[] }> = {
    address: {
      paths: [[['router']], [['token']], [['announcer']], [['feeRecipient']], [['payer']], [['stealth']]],
      ok: (v) => hasAny(v, /^0x[0-9a-f]{40}$/) && v !== `0x${'0'.repeat(40)}`,
      bad: [`0x${'0'.repeat(40)}`, `0x${'AB'.repeat(20)}`, `0x${'ab'.repeat(19)}`, `0x${'ab'.repeat(21)}`, 'ab'.repeat(20), '', ` 0x${'ab'.repeat(20)}`, 7, null],
    },
    digest: {
      paths: [[['assetDigest']], [['planDigest']], [['disclosureDigest']], [['invoiceDigest']], [['pinsDigest']], [['inputProofDigest']], [['commitments', 'gross']], [['commitments', 'net']], [['commitments', 'fee']]],
      ok: (v) => hasAny(v, /^sha256:[0-9a-f]{64}$/),
      bad: [`sha256:${'A'.repeat(64)}`, `sha256:${'a'.repeat(63)}`, `sha256:${'a'.repeat(65)}`, 'a'.repeat(64), `sha1:${'a'.repeat(64)}`, `0x${'a'.repeat(64)}`, '', 1, null],
    },
    decimal: {
      paths: [[['deadline']], [['maxBufferWei'], ['value']]],
      ok: (v) => hasAny(v, /^(?:0|[1-9][0-9]*)$/) && BigInt(v as string) <= MAX_U256,
      bad: ['01', '-1', '+1', '1.5', '', ' 1', '1 ', '1e3', '0x10', (MAX_U256 + 1n).toString(10), '9'.repeat(79), 5, 1n, null],
    },
    ephemeral: {
      paths: [[['ephemeralPubKey']]],
      ok: (v) => hasAny(v, /^0x0[23][0-9a-f]{64}$/),
      bad: [`0x04${'ab'.repeat(32)}`, `0x00${'ab'.repeat(32)}`, `0x02${'ab'.repeat(31)}`, `0x02${'ab'.repeat(33)}`, `0x02${'AB'.repeat(32)}`, `02${'ab'.repeat(32)}`, '', 2, null],
    },
    viewTag: {
      paths: [[['viewTag']]],
      ok: (v) => hasAny(v, /^0x[0-9a-f]{2}$/),
      bad: ['0x1', '0x123', '0xAB', '0xzz', 'ab', '', 1, null],
    },
    word: {
      paths: [[['intentNonce']]],
      ok: (v) => hasAny(v, /^0x[0-9a-f]{64}$/) && BigInt(v as string) !== 0n,
      bad: [`0x${'0'.repeat(64)}`, `0x${'a'.repeat(63)}`, `0x${'A'.repeat(64)}`, `0x${'a'.repeat(65)}`, '', 1, null],
    },
    recordId: {
      paths: [[['recordId']]],
      ok: (v) => hasAny(v, /^[0-9a-f]{32}$/),
      bad: ['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), `0x${'a'.repeat(32)}`, '', 1, null],
    },
    int: {
      paths: [[['sessionEpoch']], [['lockedAt']]],
      ok: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
      bad: [-1, 1.5, 2 ** 53, Number.NaN, Infinity, '1', null, 1n, true],
    },
    handle: {
      paths: [[['amountHandle']]],
      ok: () => false, // all values used below are invalid: bad structure or malformed
      bad: [
        handleOf('ab'.repeat(21), 1), // wrong chain bytes
        `0x${'ab'.repeat(21)}01${CHAIN.toString(16).padStart(16, '0')}0500`, // index byte != 00
        `0x${'ab'.repeat(21)}00${CHAIN.toString(16).padStart(16, '0')}0400`, // type byte != 05
        `0x${'ab'.repeat(21)}00${CHAIN.toString(16).padStart(16, '0')}0501`, // trailing byte != 00
        `0x${'ab'.repeat(21)}00${(CHAIN + 1).toString(16).padStart(16, '0')}0500`,
        handleOf('AB'.repeat(21), CHAIN),
        `0x${'ab'.repeat(31)}`,
        '',
        5,
        null,
      ],
    },
    feeTerms: {
      paths: [[['feeTerms', 'basis']], [['feeTerms', 'rounding']], [['feeTerms', 'collection']], [['feeTerms', 'schema']], [['feeTerms', 'responsibility']]],
      ok: () => false,
      bad: ['ceil', 'gross', 'invoice', 'transparent', '', 'both', null, 1],
    },
    top: {
      paths: [[['schema']], [['protocolId']], [['protocolVersion']], [['chainId']]],
      ok: () => false,
      bad: ['ghostpay.p13.settlement-statement/v2', 'ctm-cleartext', 2, 0, 1, 1.5, '31337', null, 4294967296],
    },
  };

  const SEED3 = 130303;
  it(`any single field changed to an invalid-format value is refused with a fixed message (seed ${SEED3})`, () => {
    const cats = Object.values(CATS);
    fc.assert(
      fc.property(genArb, fc.nat(cats.length - 1), fc.nat(1000), fc.nat(1000), fc.option(fc.anything(), { nil: undefined }), (g, ci, pi, vi, anything) => {
        const cat = cats[ci] as (typeof cats)[number];
        const target = cat.paths[pi % cat.paths.length] as readonly (readonly string[])[];
        const { statement } = lockOf(g);
        const orig = jsonOf(statement);
        expect(codeOf(() => decodePayerStatement(orig))).toBe('ok'); // decisive control
        const v: unknown = anything !== undefined && !cat.ok(anything) && vi % 3 === 0 ? anything : cat.bad[vi % cat.bad.length];
        const changed = structuredClone(orig);
        // a target is one or more paths set together (buffer and value move together so only the format is under test)
        for (const p of target) {
          let cur: Record<string, unknown> = changed;
          for (const k of p.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
          cur[p[p.length - 1] as string] = v;
        }
        const show = (x: unknown): string => JSON.stringify(x, (_k, y: unknown) => (typeof y === 'bigint' ? `${y}n` : y === undefined ? 'undef' : y));
        fc.pre(show(changed) !== show(orig));
        const r = toResult(() => decodePayerStatement(changed));
        expect(r.ok).toBe(false);
        if (!r.ok) expect(['P13_RECORD_INVALID', 'P13_FEE_UNSUPPORTED']).toContain(r.code);
        const msg = messageOf(() => decodePayerStatement(changed));
        expect(msg).not.toMatch(HEX_IN_MESSAGE);
        if (typeof v === 'string' && v.length >= 4) expect(msg.includes(v)).toBe(false);
      }),
      { seed: SEED3, numRuns: 2500 },
    );
  });

  const SEED4 = 130304;
  it(`a key added or removed, or a cross-field rule broken, is refused (seed ${SEED4})`, () => {
    fc.assert(
      fc.property(genArb, fc.string({ minLength: 1, maxLength: 10 }), fc.anything(), fc.nat(1000), (g, k, v, pick) => {
        const { statement } = lockOf(g);
        const orig = jsonOf(statement);
        expect(codeOf(() => decodePayerStatement(orig))).toBe('ok');
        fc.pre(!(k in orig) && k !== '__proto__');
        expect(codeOf(() => decodePayerStatement({ ...orig, [k]: v }))).toBe('P13_RECORD_INVALID');
        const keys = Object.keys(orig);
        const drop = keys[pick % keys.length] as string;
        expect(codeOf(() => decodePayerStatement(Object.fromEntries(Object.entries(orig).filter(([key]) => key !== drop))))).toBe('P13_RECORD_INVALID');
        // cross-field rules, each one change from a passing statement
        const collide = [statement.router, statement.token, statement.feeRecipient, statement.stealth][pick % 4] as string;
        expect(codeOf(() => decodePayerStatement({ ...orig, payer: collide }))).toBe('P13_RECORD_INVALID');
        expect(codeOf(() => decodePayerStatement({ ...orig, stealth: statement.payer }))).toBe('P13_RECORD_INVALID');
        expect(codeOf(() => decodePayerStatement({ ...orig, announcer: statement.router }))).toBe('P13_RECORD_INVALID');
        expect(codeOf(() => decodePayerStatement({ ...orig, value: (BigInt(statement.value) + 1n).toString(10) }))).toBe('P13_RECORD_INVALID');
        expect(codeOf(() => decodePayerStatement({ ...orig, feeTerms: { ...statement.feeTerms, schema: 'x' } }))).toBe('P13_RECORD_INVALID');
      }),
      { seed: SEED4, numRuns: 300 },
    );
  });
});

describe('statement properties: commitments hide, and bind, the amounts', () => {
  const labelArb = fc.constantFrom<'gross' | 'net' | 'fee'>('gross', 'net', 'fee');
  const valueArb = fc.oneof(fc.bigInt({ min: 0n, max: 5000n }), fc.bigInt({ min: 0n, max: U64 }));
  const zeroOk = { min: 0n, max: U64 };

  const SEED = 130311;
  it(`same amount with different blindings differs; identical inputs are identical; value and label are bound (seed ${SEED})`, () => {
    fc.assert(
      fc.property(labelArb, valueArb, bytesArb(32), bytesArb(32), (label, v, b1, b2) => {
        fc.pre(hexOf(b1) !== hexOf(b2));
        const amount = SecretAmount.from(v, zeroOk);
        const keep = new Uint8Array(b1);
        const c1 = amountCommitment(label, amount, b1);
        expect(c1).toMatch(/^sha256:[0-9a-f]{64}$/);
        expect(b1).toEqual(keep); // caller buffer untouched
        expect(amountCommitment(label, SecretAmount.from(v, zeroOk), new Uint8Array(b1))).toBe(c1);
        expect(amountCommitment(label, amount, b2)).not.toBe(c1);
        // one change at a time from the passing commitment
        expect(amountCommitment(label === 'gross' ? 'net' : 'gross', amount, b1)).not.toBe(c1);
        expect(amountCommitment(label, SecretAmount.from(v === U64 ? v - 1n : v + 1n, zeroOk), b1)).not.toBe(c1);
        // no unkeyed amount hash: the commitment is not sha256 of the plain amount in any common encoding
        const be = Buffer.alloc(8);
        be.writeBigUInt64BE(v);
        for (const plain of [be, Buffer.from(v.toString(10)), Buffer.from(`${label}${v}`)]) {
          expect(c1).not.toBe(`sha256:${createHash('sha256').update(plain).digest('hex')}`);
        }
      }),
      { seed: SEED, numRuns: 500 },
    );
  });

  const SEED2 = 130312;
  it(`locking again with a different rng changes every commitment and the digest, with the same amounts (seed ${SEED2})`, () => {
    fc.assert(
      fc.property(genArb, fc.integer({ min: 1, max: 0x7fffffff }), (g, other) => {
        fc.pre(other !== g.seed);
        const a = lockOf(g);
        const b = lockOf(g, { rng: seededBytes(other) });
        const reveal = (s: SecretAmount): bigint => s.reveal((x) => x);
        expect(reveal(b.amounts.gross)).toBe(reveal(a.amounts.gross));
        expect(reveal(b.amounts.fee)).toBe(reveal(a.amounts.fee));
        expect(b.statement.commitments.gross).not.toBe(a.statement.commitments.gross);
        expect(b.statement.commitments.net).not.toBe(a.statement.commitments.net);
        expect(b.statement.commitments.fee).not.toBe(a.statement.commitments.fee);
        expect(b.statement.intentNonce).not.toBe(a.statement.intentNonce);
        expect(b.digest).not.toBe(a.digest);
        // gross == net + fee, and the three commitments of one statement are pairwise distinct
        expect(reveal(a.amounts.gross)).toBe(reveal(a.amounts.net) + reveal(a.amounts.fee));
        expect(new Set(Object.values(a.statement.commitments)).size).toBe(3);
        // openings from the other lock do not open this statement
        expect(codeOf(() => verifyCommitments(a.statement, { ...a.amounts, openings: b.amounts.openings }))).toBe('P13_RECORD_CONFLICT');
        expect(codeOf(() => verifyCommitments(a.statement, a.amounts))).toBe('ok');
      }),
      { seed: SEED2, numRuns: 150 },
    );
  });
});

describe('statement properties: checkCalldataBinding', () => {
  interface Bound {
    readonly statement: PayerSettlementStatementV1;
    readonly proof: Uint8Array;
    readonly tx: Record<string, unknown>;
    readonly input: string;
  }
  function boundOf(g: Gen, type: number, hash: string, checksum: boolean): Bound {
    const { statement } = lockOf(g);
    const input = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'payConfidential',
      args: [
        statement.token as Address,
        statement.stealth as Address,
        statement.amountHandle as Hex,
        bytesToHex(g.proof),
        BigInt(statement.deadline),
        BigInt(statement.maxBufferWei),
        statement.ephemeralPubKey as Hex,
        statement.viewTag as Hex,
      ],
    });
    const tx = {
      hash,
      from: checksum ? getAddress(statement.payer) : statement.payer,
      to: checksum ? getAddress(statement.router) : statement.router,
      input,
      value: statement.value,
      chainId: statement.chainId,
      type,
    };
    return { statement, proof: new Uint8Array(g.proof), tx, input };
  }
  const bindArb = fc.tuple(genArb, fc.constantFrom(0, 1, 2), nonzeroWordArb, fc.boolean());
  const run = (b: Bound, over: Record<string, unknown> = {}, proof: Uint8Array = b.proof): string => codeOf(() => checkCalldataBinding(b.statement, { ...b.tx, ...over }, proof));
  const msg = (b: Bound, over: Record<string, unknown> = {}, proof: Uint8Array = b.proof): string =>
    messageOf(() => checkCalldataBinding(b.statement, { ...b.tx, ...over }, proof));

  const SEED = 130321;
  it(`the canonical encoding of the statement args passes for every tx type 0/1/2 and any address case (seed ${SEED})`, () => {
    fc.assert(
      fc.property(bindArb, ([g, type, hash, checksum]) => {
        const b = boundOf(g, type, hash, checksum);
        expect(run(b)).toBe('ok');
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  const SEED2 = 130322;
  it(`a random single-byte change of tx.input is refused (token bytes: pin mismatch), excluding no-ops (seed ${SEED2})`, () => {
    fc.assert(
      fc.property(bindArb, fc.nat(), fc.integer({ min: 1, max: 255 }), ([g, type, hash, checksum], posSeed, delta) => {
        const b = boundOf(g, type, hash, checksum);
        expect(run(b)).toBe('ok'); // decisive control
        const bytes = (b.input.length - 2) / 2;
        const pos = posSeed % bytes;
        const old = Number.parseInt(b.input.slice(2 + 2 * pos, 4 + 2 * pos), 16);
        const neu = (old + delta) & 0xff;
        fc.pre(neu !== old);
        const changed = `0x${b.input.slice(2, 2 + 2 * pos)}${neu.toString(16).padStart(2, '0')}${b.input.slice(4 + 2 * pos)}`;
        expect(changed).not.toBe(b.input);
        const expected = pos >= 4 + 12 && pos < 4 + 32 ? 'P13_MANIFEST_MISMATCH' : 'P13_RECORD_INVALID';
        expect(run(b, { input: changed })).toBe(expected);
        expect(msg(b, { input: changed })).not.toMatch(HEX_IN_MESSAGE);
      }),
      { seed: SEED2, numRuns: 1500 },
    );
  });

  const SEED3 = 130323;
  it(`inserting, deleting, truncating or appending bytes in tx.input is refused (seed ${SEED3})`, () => {
    fc.assert(
      fc.property(bindArb, fc.nat(), fc.uint8Array({ minLength: 1, maxLength: 40 }), ([g, type, hash, checksum], posSeed, extra) => {
        const b = boundOf(g, type, hash, checksum);
        expect(run(b)).toBe('ok');
        const body = b.input.slice(2);
        const n = body.length / 2;
        const at = (posSeed % (n + 1)) * 2;
        const variants = [
          `0x${body.slice(0, at)}${hexOf(extra)}${body.slice(at)}`, // insert
          `0x${body}${hexOf(extra)}`, // append
          `0x${body.slice(0, Math.max(0, (n - 1 - (posSeed % n)) * 2))}`, // truncate to a shorter prefix
          `0x${body.slice(0, (posSeed % n) * 2)}${body.slice((posSeed % n) * 2 + 2)}`, // delete one byte
        ];
        for (const v of variants) {
          expect(v).not.toBe(b.input);
          expect(run(b, { input: v })).toMatch(/^P13_(RECORD_INVALID|MANIFEST_MISMATCH)$/);
          expect(msg(b, { input: v })).not.toMatch(HEX_IN_MESSAGE);
        }
        // appended data and non-hex are never an ABI-valid superset
        expect(run(b, { input: `${b.input}00` })).toBe('P13_RECORD_INVALID');
        expect(run(b, { input: '0x' })).toBe('P13_RECORD_INVALID');
      }),
      { seed: SEED3, numRuns: 300 },
    );
  });

  const SEED4 = 130324;
  it(`value, chainId, to, from, proof bytes and tx type each refused after one change (seed ${SEED4})`, () => {
    fc.assert(
      fc.property(
        bindArb,
        decimalArb,
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        addressArb,
        fc.constantFrom(3, 4, 5, 255),
        fc.nat(),
        ([g, type, hash, checksum], value, chain, other, badType, posSeed) => {
          const b = boundOf(g, type, hash, checksum);
          expect(run(b)).toBe('ok'); // decisive control
          fc.pre(value !== b.statement.value);
          expect(run(b, { value })).toBe('P13_RECORD_INVALID');
          fc.pre(chain !== CHAIN);
          expect(run(b, { chainId: chain })).toBe('P13_MANIFEST_MISMATCH');
          fc.pre(other !== b.statement.router && other !== b.statement.payer);
          expect(run(b, { to: other })).toBe('P13_MANIFEST_MISMATCH');
          expect(run(b, { to: null })).toBe('P13_MANIFEST_MISMATCH');
          expect(run(b, { from: other })).toBe('P13_RECORD_INVALID');
          expect(run(b, { type: badType })).toBe('P13_RECORD_INVALID');
          const flipped = new Uint8Array(b.proof);
          const at = posSeed % flipped.length;
          flipped[at] = (flipped[at] as number) ^ 0x01;
          expect(run(b, {}, flipped)).toBe('P13_RECORD_INVALID');
          expect(run(b, {}, new Uint8Array([...b.proof, 0]))).toBe('P13_RECORD_INVALID');
          for (const over of [{ value }, { chainId: chain }, { to: other }, { from: other }, { type: badType }]) {
            expect(msg(b, over)).not.toMatch(HEX_IN_MESSAGE);
          }
          expect(msg(b, {}, flipped)).not.toMatch(HEX_IN_MESSAGE);
        },
      ),
      { seed: SEED4, numRuns: 400 },
    );
  });

  const SEED5 = 130325;
  it(`a different token in calldata is a pin mismatch; a different stealth, handle, deadline, buffer, key or tag is a bad record (seed ${SEED5})`, () => {
    fc.assert(
      fc.property(bindArb, addressArb, addressArb, handleArb(CHAIN), decimalArb, decimalArb, ephArb, viewTagArb, ([g, type, hash, checksum], t2, s2, h2, d2, m2, e2, v2) => {
        const b = boundOf(g, type, hash, checksum);
        expect(run(b)).toBe('ok');
        const s = b.statement;
        const enc = (o: Partial<{ token: string; stealth: string; handle: string; deadline: string; buffer: string; eph: string; tag: string }>): string =>
          encodeFunctionData({
            abi: ROUTER_ABI,
            functionName: 'payConfidential',
            args: [
              (o.token ?? s.token) as Address,
              (o.stealth ?? s.stealth) as Address,
              (o.handle ?? s.amountHandle) as Hex,
              bytesToHex(b.proof),
              BigInt(o.deadline ?? s.deadline),
              BigInt(o.buffer ?? s.maxBufferWei),
              (o.eph ?? s.ephemeralPubKey) as Hex,
              (o.tag ?? s.viewTag) as Hex,
            ],
          });
        const pairs: ReadonlyArray<readonly [string, string, string]> = [
          ['token', t2 !== s.token ? enc({ token: t2 }) : b.input, 'P13_MANIFEST_MISMATCH'],
          ['stealth', s2 !== s.stealth ? enc({ stealth: s2 }) : b.input, 'P13_RECORD_INVALID'],
          ['handle', h2 !== s.amountHandle ? enc({ handle: h2 }) : b.input, 'P13_RECORD_INVALID'],
          ['deadline', d2 !== s.deadline ? enc({ deadline: d2 }) : b.input, 'P13_RECORD_INVALID'],
          ['buffer', m2 !== s.maxBufferWei ? enc({ buffer: m2 }) : b.input, 'P13_RECORD_INVALID'],
          ['eph', e2 !== s.ephemeralPubKey ? enc({ eph: e2 }) : b.input, 'P13_RECORD_INVALID'],
          ['tag', v2 !== s.viewTag ? enc({ tag: v2 }) : b.input, 'P13_RECORD_INVALID'],
        ];
        for (const [name, input, code] of pairs) {
          if (input === b.input) continue; // no-op
          expect(run(b, { input }), name).toBe(code);
          expect(msg(b, { input }), name).not.toMatch(HEX_IN_MESSAGE);
        }
      }),
      { seed: SEED5, numRuns: 200 },
    );
  });
});
