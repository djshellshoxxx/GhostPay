/** RT-Q07: property and fuzz tests for the request codec and the match (fast-check, fixed seeds so failures replay). */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RailgunRequestError, decodeRailgunRequest, encodeRailgunRequest, matchRequestToInvoice, railgunRequestDigest, signRailgunRequest, type InvoiceFacts,
  type SignedRailgunRequest,
} from './index.js';
import { AMOUNT, ATTACKER_0ZK, ATTACKER_KEY, NOW, PAYEE_0ZK, SELLER_KEY, bodyFor, factsOf, forChain, realInvoice } from './request.testutil.js';

const facts = factsOf(realInvoice());
const good = await signRailgunRequest(bodyFor(facts), SELLER_KEY);
const goodText = encodeRailgunRequest(good);

/** `refused` for a RailgunRequestError; any other error is a defect and is thrown on. */
async function outcome(run: () => unknown): Promise<'accepted' | 'refused'> {
  try {
    await run();
    return 'accepted';
  } catch (e) {
    if (e instanceof RailgunRequestError) return 'refused';
    throw e;
  }
}

const hex = (bytes: number): fc.Arbitrary<string> => fc.uint8Array({ minLength: bytes, maxLength: bytes }).map((b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(''));
const terms = fc
  .record({
    invoiceDigest: hex(32).map((h) => `0x${h}` as const),
    chainId: fc.constantFrom(31337, 11155111, 84532),
    token: hex(20).filter((h) => !/^0+$/.test(h)).map((h) => `0x${h}` as const),
    amount: fc.bigInt({ min: 1n, max: 2n ** 120n - 1n }).map(String),
    payee: fc.boolean(),
    bound: fc.boolean(),
    issuedAt: fc.integer({ min: 0, max: 253_402_300_798 }),
    life: fc.integer({ min: 1, max: 10_000_000 }),
  })
  .map(({ payee, bound, life, ...t }) => {
    const address = payee ? PAYEE_0ZK : ATTACKER_0ZK;
    return { ...t, railgunAddress: bound ? forChain(address, t.chainId) : address, expiresAt: Math.min(t.issuedAt + life, 253_402_300_799) };
  });

describe('RT-Q07 fuzz', () => {
  it('RT-Q07 300 random valid requests round-trip, match their own terms and have one text', async () => {
    await fc.assert(
      fc.asyncProperty(terms, fc.constantFrom(SELLER_KEY, ATTACKER_KEY), async (t, key) => {
        const signed = await signRailgunRequest(t, key);
        const text = encodeRailgunRequest(signed);
        expect(text).toBe(JSON.stringify(signed));
        const decoded = await decodeRailgunRequest(text);
        expect(decoded).toEqual({ v: 1, ...t, signer: signed.signer, signature: signed.signature });
        const own: InvoiceFacts = {
          digest: t.invoiceDigest, signatureValid: true, signer: signed.signer, chainId: t.chainId, token: t.token,
          amountPolicy: { mode: 'fixed_token', tokenAmount: t.amount }, expiresAt: t.expiresAt,
        };
        expect(matchRequestToInvoice(decoded, own, t.issuedAt)).toEqual({ recipient: t.railgunAddress, token: t.token, amount: BigInt(t.amount), expiresAt: t.expiresAt });
      }),
      { seed: 1230_01, numRuns: 300 },
    );
  });

  it('RT-Q07 4,000 one-character edits of a valid text are all refused', async () => {
    const at = fc.nat({ max: goodText.length - 1 });
    // Half of the replacements come from the characters the text itself uses, so many edits stay well-formed.
    const char = fc.oneof(fc.constantFrom(...new Set(goodText)), fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }));
    const edit = fc.oneof(
      fc.record({ at, char }).map(({ at: i, char: c }) => goodText.slice(0, i) + c + goodText.slice(i + 1)),
      fc.record({ at, char }).map(({ at: i, char: c }) => goodText.slice(0, i) + c + goodText.slice(i)),
      at.map((i) => goodText.slice(0, i) + goodText.slice(i + 1)),
    );
    await fc.assert(
      fc.asyncProperty(edit.filter((t) => t !== goodText), async (text) => {
        expect(await outcome(() => decodeRailgunRequest(text))).toBe('refused');
      }),
      { seed: 1230_02, numRuns: 4000 },
    );
  });

  it('RT-Q07 4,000 random texts and JSON values are refused with a RailgunRequestError', async () => {
    const field = fc.constantFrom(...Object.keys(good));
    const text = fc.oneof(
      fc.string({ unit: 'binary', maxLength: 3000 }),
      fc.json(),
      fc.record({ field, value: fc.jsonValue() }).filter(({ field: k, value }) => JSON.stringify(value) !== JSON.stringify(good[k as keyof SignedRailgunRequest])).map(({ field: k, value }) => JSON.stringify({ ...good, [k]: value })),
      fc.dictionary(fc.oneof(field, fc.string()), fc.jsonValue()).map((o) => JSON.stringify(o)),
    );
    await fc.assert(
      fc.asyncProperty(text, async (t) => {
        expect(await outcome(() => decodeRailgunRequest(t))).toBe('refused');
      }),
      { seed: 1230_03, numRuns: 4000 },
    );
  });

  it('RT-Q07 2,000 random objects with getters are refused by every entry point and no getter runs', async () => {
    let runs = 0;
    const key = fc.constantFrom(...Object.keys(good), ...Object.keys(facts), 'extra', '__proto__', 'toJSON');
    const shape = fc.record({ base: fc.constantFrom({}, good, facts, bodyFor(facts)), getters: fc.uniqueArray(key, { minLength: 1, maxLength: 4 }), value: fc.anything() });
    await fc.assert(
      fc.asyncProperty(shape, async ({ base, getters, value }) => {
        const o: Record<string, unknown> = { ...base };
        for (const k of getters) Object.defineProperty(o, k, { enumerable: true, configurable: true, get: () => (runs++, value) });
        const wrong = o as never;
        expect(await outcome(() => encodeRailgunRequest(wrong))).toBe('refused');
        expect(await outcome(() => railgunRequestDigest(wrong))).toBe('refused');
        expect(await outcome(() => signRailgunRequest(wrong, SELLER_KEY))).toBe('refused');
        expect(await outcome(() => decodeRailgunRequest(wrong))).toBe('refused');
        expect(await outcome(() => matchRequestToInvoice(wrong, facts, NOW))).toBe('refused');
        // An extra field on the facts is ignored, so only a getter on a field that is read must be refused.
        if (getters.some((k) => Object.hasOwn(facts, k))) expect(await outcome(() => matchRequestToInvoice(good, wrong, NOW))).toBe('refused');
        else await outcome(() => matchRequestToInvoice(good, wrong, NOW));
      }),
      { seed: 1230_04, numRuns: 2000 },
    );
    expect(runs).toBe(0);
  });

  it('RT-Q07 3,000 random facts and clocks never throw another error and never change the payment', async () => {
    const field = fc.constantFrom(...Object.keys(facts));
    const run = { accepted: 0 };
    await fc.assert(
      fc.asyncProperty(field, fc.anything({ withBigInt: true, withNullPrototype: true, withSparseArray: true }), fc.oneof(fc.constant(NOW), fc.anything()), async (k, value, now) => {
        let match: unknown = null;
        await outcome(() => {
          match = matchRequestToInvoice(good, { ...facts, [k]: value }, now as number);
        });
        if (match === null) return;
        run.accepted++;
        expect(match).toEqual({ recipient: PAYEE_0ZK, token: facts.token, amount: BigInt(AMOUNT), expiresAt: facts.expiresAt });
      }),
      { seed: 1230_05, numRuns: 3000 },
    );
    expect(run.accepted).toBeLessThan(300);
  });
});
