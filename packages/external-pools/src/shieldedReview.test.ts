import { describe, expect, it, vi } from 'vitest';
import { reviewShieldedPayment, type ShieldedConsent, type VerifiedShieldedRequest } from './index.js';

const invoiceDigest = '0x' + 'ab'.repeat(32);
const termsDigest = 'sha256:' + 'cd'.repeat(32);
const manifestDigest = 'sha256:' + 'ef'.repeat(32);
const token = '0x' + '42'.repeat(20);
const consent: ShieldedConsent = {
  acknowledged: true, privacyMode: 'shielded-zk', chainId: 31337, protocolId: 'mock-pool',
  invoiceDigest, termsDigest, manifestDigest, token,
  amount: 1_000_000n, liability: 'sender', ratePpm: 100, input: 1_000_120n,
  recipient: 1_000_000n, fee: 100n, change: 20n,
};

// Synthetic verifier output. Only the injected verifier authenticates the envelope.
function fixture() {
  return {
    signedInvoice: {
      schema: 'ghostpay.confidential-invoice/v1', termsDigest,
      invoice: {
        token, chainId: 31337, expiresAt: 123, feePolicy: 'payer_pays',
        amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000' },
      },
    },
    terms: {
      chainId: 31337, invoiceDigest, privacyMode: 'shielded-zk',
      asset: { protocolId: 'mock-pool', manifestDigest },
    },
  } satisfies VerifiedShieldedRequest;
}

describe('local shielded payment review', () => {
  it('only reviews the exact consent snapshot and never enables settlement or retry', () => {
    const verify = vi.fn(fixture);
    const request = { opaque: true };
    const plan = { ...consent };
    const result = reviewShieldedPayment(request, verify, plan, 122);
    expect(verify).toHaveBeenCalledExactlyOnceWith(request);
    plan.ratePpm = 200;
    expect(result).toEqual({ status: 'review-only', canSettle: false, canRetry: false, ratePpm: 100, fee: 100n });
    expect(Object.isFrozen(result)).toBe(true);
  });
});

describe('refusal before any settlement', () => {
  it('requires explicit shielded consent before calling the verifier', () => {
    const verify = vi.fn(fixture);
    for (const invalid of [null, {}, { ...consent, acknowledged: 1 }, { ...consent, privacyMode: 'standard' },
      { ...consent, publicFallback: true }, Object.create(consent)]) {
      expect(() => reviewShieldedPayment({}, verify, invalid as ShieldedConsent, 100))
        .toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
    }
    expect(verify).not.toHaveBeenCalled();
  });

  it('does not execute consent getters or expose verifier diagnostics', () => {
    const get = vi.fn(() => true);
    const plan = Object.defineProperty({ ...consent }, 'acknowledged', { get });
    expect(() => reviewShieldedPayment({}, fixture, plan, 100)).toThrow(expect.objectContaining({ code: 'ACK_REQUIRED' }));
    expect(get).not.toHaveBeenCalled();
    const verify = () => { throw new Error('private detail'); };
    expect(() => reviewShieldedPayment({}, verify, consent, 100))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT', message: 'invalid shielded request' }));
  });

  it('locks the accounting snapshot before verification', () => {
    const plan = { ...consent };
    const result = reviewShieldedPayment({}, () => {
      Object.assign(plan, { ratePpm: 200, fee: 200n, input: 1_000_220n });
      return fixture();
    }, plan, 122);
    expect(result.ratePpm).toBe(100);
    expect(result.fee).toBe(100n);
  });

  it('rejects malformed or stale times, including the exact invoice expiry', () => {
    for (const now of [-1, 0.1, 123, Infinity, NaN]) {
      expect(() => reviewShieldedPayment({}, fixture, consent, now)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
  });

  it('supports exact recipient liability without silently changing the signed policy', () => {
    const plan = { ...consent, liability: 'recipient' as const, recipient: 999_900n, input: 1_000_020n };
    expect(() => reviewShieldedPayment({}, fixture, plan, 122)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const request = fixture();
    request.signedInvoice.invoice.feePolicy = 'seller_pays';
    expect(reviewShieldedPayment({}, () => request, plan, 122).canSettle).toBe(false);
  });

  it('refuses mismatched bindings even if accounting would balance', () => {
    for (const change of [
      { chainId: 1 }, { chainId: 11155111 }, { protocolId: 'railgun' },
      { invoiceDigest: '0x' + 'cd'.repeat(32) }, { manifestDigest: termsDigest }, { termsDigest: manifestDigest },
      { token: '0x' + '43'.repeat(20) }, { amount: 2_000_000n, input: 2_000_220n, recipient: 2_000_000n, fee: 200n },
    ]) {
      expect(() => reviewShieldedPayment({}, fixture, { ...consent, ...change } as ShieldedConsent, 122)).toThrow();
    }
  });

  it('refuses unsupported or incomplete verifier output', () => {
    const { signedInvoice, terms } = fixture();
    const { invoice } = signedInvoice;
    const inputs = [
      null, {}, { signedInvoice }, { terms }, { signedInvoice: { ...signedInvoice, schema: undefined }, terms },
      ...[{ asset: null }, { privacyMode: 'standard' }, { chainId: 1 },
        { asset: { ...terms.asset, protocolId: 'railgun' } }].map(patch => ({ terms: { ...terms, ...patch }, signedInvoice })),
      ...[{ chainId: 1 }, { expiresAt: NaN }, { amountPolicy: { mode: 'fiat_quote' } }, { feePolicy: 'unknown' },
        { amountPolicy: { mode: 'fixed_token', tokenAmount: '01000000' } }, { bufferPolicy: { accepted: true } }]
        .map(patch => ({ terms, signedInvoice: { ...signedInvoice, invoice: { ...invoice, ...patch } } })),
    ];
    for (const value of inputs) {
      expect(() => reviewShieldedPayment({}, () => value as VerifiedShieldedRequest, consent, 122))
        .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
  });
});
