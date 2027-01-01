/** Texts for a refused request and for the person who sends one (review findings WP4-V1 and WP4-V2). */
import { SettlementError, isSettlementError } from '@ghostpay/settlement-provider';
import { describe, expect, it } from 'vitest';
import * as pub from '../index.js';
import { settlementErrorView } from '../ui-model-errors.js';
import { BANNED_COPY, allStrings } from '../ui-model.testutil.js';
import * as request from './index.js';
import {
  RAILGUN_REQUEST_DISCLOSURE, RAILGUN_REQUEST_REASON_CODES, RailgunRequestError, decodeRailgunRequest, encodeRailgunRequest, isRailgunRequestError,
  matchRequestToInvoice, railgunRequestErrorView, signRailgunRequest, type RailgunRequestErrorView, type RailgunRequestReason,
  type SignedRailgunRequest,
} from './index.js';
import { ATTACKER_0ZK, ATTACKER_KEY, NOW, PAYEE_0ZK, SELLER_KEY, TOKEN, bodyFor, factsOf, realInvoice, schema } from './request.testutil.js';

const REASONS = Object.keys(RAILGUN_REQUEST_REASON_CODES) as RailgunRequestReason[];
/** The request may name another payee, or other terms than the invoice. Paying it can lose the money. */
const NEVER_PAY: readonly RailgunRequestReason[] = ['signature', 'signer-mismatch', 'invoice-mismatch', 'amount-mismatch', 'token-mismatch', 'chain-mismatch', 'invoice-unsigned', 'address-invalid'];

const signed = realInvoice();
const facts = factsOf(signed);
const good = await signRailgunRequest(bodyFor(facts), SELLER_KEY);
const goodText = encodeRailgunRequest(good);

const caught = async (run: () => unknown): Promise<unknown> => {
  try {
    await run();
  } catch (e) {
    return e;
  }
  throw new Error('was accepted');
};
const viewOf = (e: unknown, side?: 'payer' | 'seller'): RailgunRequestErrorView => {
  const v = railgunRequestErrorView(e, side);
  if (v === null) throw new Error('no view');
  return v;
};
const match = (i: Record<string, unknown>, now = NOW, r: SignedRailgunRequest = good) => () => matchRequestToInvoice(r, { ...facts, ...i }, now);

describe('WP4-V1 what a refused request says', () => {
  it('WP4-V1 all 15 reasons have their own text, and the view keeps the reason', () => {
    expect([...REASONS].sort()).toEqual([
      'address-invalid', 'amount-mismatch', 'amount-not-fixed', 'chain-mismatch', 'expired', 'invoice-mismatch', 'invoice-unsigned', 'malformed',
      'native-token', 'not-canonical', 'not-yet-valid', 'signature', 'signer-mismatch', 'token-mismatch', 'too-large',
    ]);
    for (const side of ['payer', 'seller'] as const) {
      const views = REASONS.map((reason) => viewOf(new RailgunRequestError(reason, 'fixed text'), side));
      expect(views.map((v) => v.reason)).toEqual(REASONS);
      expect(new Set(views.map((v) => v.title)).size).toBe(REASONS.length);
      expect(new Set(views.map((v) => v.summary)).size).toBe(REASONS.length);
      for (const v of views) {
        expect(Object.isFrozen(v)).toBe(true);
        expect(v.code, v.reason).toBe(RAILGUN_REQUEST_REASON_CODES[v.reason]);
        for (const s of [v.title, v.summary, v.nextAction]) expect(s.length, v.reason).toBeGreaterThan(10);
        for (const s of allStrings(v)) expect(s).not.toMatch(BANNED_COPY);
        expect(JSON.stringify(v)).not.toContain('fixed text');
      }
    }
  });

  it('WP4-V1 the payer is told not to pay, and gets a new request from the seller when the terms or the signer do not fit', () => {
    for (const reason of REASONS) {
      const v = viewOf(new RailgunRequestError(reason, 'x'));
      expect(v.nextAction, reason).toMatch(/^Do not pay/);
      // A second look at the same request only helps when the clock was wrong.
      expect(v.retryable, reason).toBe(reason === 'not-yet-valid');
      if (!NEVER_PAY.includes(reason)) continue;
      expect(v.tone, reason).toBe('danger');
      expect(v.nextAction, reason).toMatch(/ask the seller for a (new|signed)/i);
    }
    // The channel that carried a swapped address may carry the next one too.
    for (const reason of ['signature', 'signer-mismatch'] as const) expect(viewOf(new RailgunRequestError(reason, 'x')).nextAction).toMatch(/another way/);
  });

  it('WP4-V1 the seller is never told to ask the seller or not to pay', () => {
    for (const reason of REASONS) {
      const payer = viewOf(new RailgunRequestError(reason, 'x'), 'payer');
      const seller = viewOf(new RailgunRequestError(reason, 'x'), 'seller');
      expect(seller.nextAction, reason).not.toMatch(/ask the seller|do not pay/i);
      expect({ ...seller, nextAction: '' }, reason).toEqual({ ...payer, nextAction: '' });
    }
    expect(viewOf(new RailgunRequestError('signer-mismatch', 'x'), 'seller').nextAction).toMatch(/seller keys/);
    expect(viewOf(new RailgunRequestError('amount-not-fixed', 'x'), 'seller').nextAction).toMatch(/fixed amount/);
  });

  it('WP4-V1 real refusals: swapped address, other signer, other terms, expiry (T10)', async () => {
    const forged = await signRailgunRequest(bodyFor(facts, { railgunAddress: ATTACKER_0ZK }), ATTACKER_KEY);
    const cases: [RailgunRequestReason, () => unknown][] = [
      ['signature', () => decodeRailgunRequest(goodText.replace(PAYEE_0ZK, ATTACKER_0ZK))],
      ['signer-mismatch', match({}, NOW, forged)],
      ['amount-mismatch', match({ amountPolicy: { mode: 'fixed_token', tokenAmount: '5' } })],
      ['chain-mismatch', match({ chainId: 11155111 })],
      ['token-mismatch', match({ token: `0x${'11'.repeat(20)}` })],
      ['invoice-mismatch', match({ digest: `0x${'11'.repeat(32)}` })],
      ['invoice-unsigned', match({ signatureValid: false })],
      ['expired', match({}, facts.expiresAt)],
      ['not-canonical', () => decodeRailgunRequest(`${goodText}\n`)],
    ];
    for (const [reason, run] of cases) {
      const e = await caught(run);
      expect(isRailgunRequestError(e)).toBe(true);
      const v = viewOf(e);
      expect(v.reason).toBe(reason);
      expect(v.nextAction).toMatch(/^Do not pay/);
      for (const s of allStrings(v)) for (const secret of [PAYEE_0ZK, ATTACKER_0ZK, facts.digest, facts.signer, TOKEN]) expect(s).not.toContain(secret);
    }
  });

  it('WP4-V1 no text is false: two allowed networks, a valid amount and a listed token that only differ from the invoice', async () => {
    const differ = [
      match({ chainId: 11155111 }), match({ amountPolicy: { mode: 'fixed_token', tokenAmount: '5' } }), match({ token: `0x${'11'.repeat(20)}` }),
    ];
    const wrong = /not on the list|not a valid number|enter the amount|address or its details failed|allowed test network/i;
    for (const run of differ) {
      const e = await caught(run);
      expect(viewOf(e).summary).toMatch(/invoice/);
      // Also for a caller that knows only the provider codes.
      for (const v of [viewOf(e), viewOf(e, 'seller'), settlementErrorView(e)]) for (const s of allStrings(v)) expect(s).not.toMatch(wrong);
    }
  });

  it('WP4-V1 a network that is not allowed gets a text that is true for it too', async () => {
    const e = await caught(() => signRailgunRequest(bodyFor(facts, { chainId: 1 }), SELLER_KEY));
    expect(viewOf(e)).toMatchObject({ reason: 'chain-mismatch', summary: expect.stringMatching(/another network than the invoice, or a network that is not allowed here/) as string });
  });

  it('WP4-V1 settlementErrorView gives the same text for the payer', () => {
    for (const reason of REASONS) {
      const e = new RailgunRequestError(reason, 'x');
      expect(settlementErrorView(e)).toEqual({ ...viewOf(e), detail: null });
    }
    expect(settlementErrorView(Object.assign(new RailgunRequestError('expired', 'x'), { reason: 'new-reason' })).reason).toBeNull();
  });

  it('WP4-V1 any other value has no request view, so the caller falls back to settlementErrorView', () => {
    const changed = (reason: unknown): RailgunRequestError => Object.assign(new RailgunRequestError('expired', 'x'), { reason });
    const real = new RailgunRequestError('expired', 'x');
    for (const e of [
      null, undefined, 'expired', { ...real }, { reason: 'expired', code: 'INVALID_INPUT', name: 'RailgunRequestError' }, new Error('x'),
      new SettlementError('INVALID_INPUT', 'x'), changed('toString'), changed('__proto__'), changed('new-reason'), changed(undefined), changed(['expired']),
    ]) expect(railgunRequestErrorView(e)).toBeNull();
    expect(isSettlementError(changed('new-reason'))).toBe(true);
    expect(isRailgunRequestError(new SettlementError('INVALID_INPUT', 'x'))).toBe(false);
  });
});

describe('WP4-V2 the request text is readable by anyone who sees it', () => {
  /** What the disclosure must name for each field of the text. A new field does not compile without an entry. */
  const NAMED: Readonly<Record<keyof SignedRailgunRequest, RegExp | null>> = {
    v: null, signature: null, invoiceDigest: /digest/, chainId: /network/, token: /token/, amount: /exact amount/, railgunAddress: /0zk address/,
    issuedAt: /made/, expiresAt: /expires/, signer: /key that signed/,
  };

  it('WP4-V2 a passphrase on the invoice link hides the terms, the request text shows them', async () => {
    const fragment = await schema.encodeFragment(signed, { passphrase: 'correct horse battery staple', scryptN: 32768 });
    expect(fragment.startsWith('#gpi=v1.')).toBe(true);
    const clear = Buffer.from(fragment.slice('#gpi=v1.'.length), 'base64url').toString('utf8');
    // In clear the link has only the chain id, the signer and the key derivation parameters.
    expect(JSON.parse(clear)).toMatchObject({ alg: 'A256GCM-PW', chainId: facts.chainId, signer: facts.signer });
    expect(Object.keys(JSON.parse(clear) as object).sort()).toEqual(['alg', 'chainId', 'enc', 'kdf', 'signer']);
    const shown = [good.amount, good.token, good.railgunAddress, good.invoiceDigest.slice(2)];
    for (const value of shown) {
      expect(fragment + clear).not.toContain(value);
      expect(goodText).toContain(value);
    }
    expect(goodText).toContain(facts.signer);
  });

  it('WP4-V2 the disclosure says that the text is not encrypted and names every field it shows', () => {
    const { summary, details } = RAILGUN_REQUEST_DISCLOSURE;
    expect(summary).toMatch(/not encrypted/);
    const all = [summary, ...details].join(' ');
    for (const [field, re] of Object.entries(NAMED)) if (re !== null) expect(all, field).toMatch(re);
    expect(Object.keys(NAMED).sort()).toEqual(Object.keys(good).sort());
    expect(all).toMatch(/passphrase on the invoice link does not protect/);
    for (const s of allStrings(RAILGUN_REQUEST_DISCLOSURE)) expect(s).not.toMatch(BANNED_COPY);
    expect(Object.isFrozen(RAILGUN_REQUEST_DISCLOSURE)).toBe(true);
  });
});

describe('WP4-EXPORT', () => {
  it('WP4-EXPORT no public name of the request module means something else in the package entry', () => {
    // `export *` drops a name that two modules export, without an error at run time. Holds before and after the export line.
    const entry = pub as Record<string, unknown>;
    for (const [name, value] of Object.entries(request)) if (Object.hasOwn(entry, name)) expect(entry[name], name).toBe(value);
    expect(Object.keys(request).sort()).toEqual([
      'MAX_RAILGUN_REQUEST_BYTES', 'MAX_REQUEST_CLOCK_SKEW_SECONDS', 'RAILGUN_REQUEST_DISCLOSURE', 'RAILGUN_REQUEST_DOMAIN', 'RAILGUN_REQUEST_REASON_CODES',
      'RailgunRequestError', 'decodeRailgunRequest', 'encodeRailgunRequest', 'isRailgunRequestError', 'isVerifiedRailgunRequest', 'matchRequestToInvoice',
      'railgunRequestDigest', 'railgunRequestErrorView', 'signRailgunRequest',
    ]);
  });
});
