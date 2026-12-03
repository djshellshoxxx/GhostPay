import { describe, expect, it } from 'vitest';
import { assessPaymentEligibility } from './eligibility.js';
import type { CurrentPaymentChecks, OpenedInvoiceV1 } from './types.js';

const META = `st:eth:0x${'02'.repeat(33)}${'03'.repeat(33)}`;
const DIGEST = `keccak256:${'ab'.repeat(32)}`;
const base = {
  version: 1,
  validation: 'offline-structural',
  invoiceVersion: 1,
  canonicalDigest: DIGEST,
  artifactDigest: `sha256:${'cd'.repeat(32)}`,
  chainId: '8453',
  assetId: 'native',
  recipientMetaAddress: META,
  feePolicy: 'payer_pays',
  referenceCurrency: 'USD',
  expiresAt: '1800000000000',
  expiry: 'unexpired',
  signature: 'valid',
  signerKey: '02'.repeat(33),
  signerPinned: false,
  protection: 'bearer-key',
  hasPrivateFields: false,
  privateFields: undefined,
  disclosureCodes: [],
} as const;
const fixed: OpenedInvoiceV1 = { ...base, amount: { mode: 'fixed_token', amountAtomic: '1000' } };
const quote: OpenedInvoiceV1 = {
  ...base,
  amount: { mode: 'fiat_quote', currency: 'USD', minorUnits: '100' },
};
const good: CurrentPaymentChecks = {
  nowMs: 1_799_999_999_999,
  selectedChainId: '8453',
  selectedAssetId: 'native',
  manifestVerified: true,
  expectedRecipientMetaAddress: META,
  expectedAmountAtomic: '1000',
  reviewedCanonicalDigest: DIGEST,
};

const omitAmount = (c: CurrentPaymentChecks): CurrentPaymentChecks => {
  const copy: Record<string, unknown> = { ...c };
  delete copy['expectedAmountAtomic'];
  return copy as unknown as CurrentPaymentChecks;
};

describe('assessPaymentEligibility', () => {
  it('all pass (fixed)', () => {
    const r = assessPaymentEligibility(fixed, good);
    expect(r).toEqual({ eligible: true, blockers: [] });
    expect(Object.isFrozen(r) && Object.isFrozen(r.blockers)).toBe(true);
  });
  it('all pass (quote); amount ignored', () => {
    const rest = omitAmount(good);
    expect(assessPaymentEligibility(quote, { ...rest, quoteChecked: true }).eligible).toBe(true);
    expect(
      assessPaymentEligibility(quote, { ...good, expectedAmountAtomic: '5', quoteChecked: true }).eligible,
    ).toBe(true);
  });
  it.each([
    ['expired', fixed, { nowMs: 1_800_000_000_000 }],
    ['expired', fixed, { nowMs: 1_900_000_000_000 }],
    ['chain-mismatch', fixed, { selectedChainId: '1' }],
    ['asset-mismatch', fixed, { selectedAssetId: `0x${'a'.repeat(40)}` }],
    ['manifest-unverified', fixed, { manifestVerified: false }],
    ['quote-unchecked', quote, { quoteChecked: false }],
    ['quote-unchecked', quote, { quoteChecked: undefined }],
    ['recipient-mismatch', fixed, { expectedRecipientMetaAddress: META.replace('02', '03') }],
    ['amount-mismatch', fixed, { expectedAmountAtomic: '1001' }],
    ['digest-mismatch', fixed, { reviewedCanonicalDigest: 'x' }],
  ] as const)('blocker %s alone', (blocker, opened, patch) => {
    const checks = {
      ...good,
      ...(opened === quote ? { quoteChecked: true } : {}),
      ...patch,
    } as CurrentPaymentChecks;
    expect(assessPaymentEligibility(opened, checks)).toEqual({ eligible: false, blockers: [blocker] });
  });
  it('amount absent blocks fixed_token', () => {
    const rest = omitAmount(good);
    expect(assessPaymentEligibility(fixed, rest).blockers).toEqual(['amount-mismatch']);
  });
  it('blockers appear in spec order', () => {
    const r = assessPaymentEligibility(fixed, {
      ...good,
      nowMs: 1_800_000_000_000,
      selectedChainId: '1',
      selectedAssetId: 'x',
      manifestVerified: false,
      expectedRecipientMetaAddress: 'y',
      expectedAmountAtomic: '2',
      reviewedCanonicalDigest: 'z',
    });
    expect(r.blockers).toEqual([
      'expired',
      'chain-mismatch',
      'asset-mismatch',
      'manifest-unverified',
      'recipient-mismatch',
      'amount-mismatch',
      'digest-mismatch',
    ]);
    expect(assessPaymentEligibility(quote, { ...good, manifestVerified: false }).blockers).toEqual([
      'manifest-unverified',
      'quote-unchecked',
    ]);
  });
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['string', 'x'],
    ['number', 1],
    ['nowMs string', { ...good, nowMs: '1' }],
    ['nowMs float', { ...good, nowMs: 1.5 }],
    ['nowMs negative', { ...good, nowMs: -1 }],
    ['nowMs NaN', { ...good, nowMs: NaN }],
    ['nowMs unsafe', { ...good, nowMs: 2 ** 53 }],
    ['chain number', { ...good, selectedChainId: 8453 }],
    ['asset missing', { ...good, selectedAssetId: undefined }],
    ['recipient number', { ...good, expectedRecipientMetaAddress: 1 }],
    ['digest null', { ...good, reviewedCanonicalDigest: null }],
    ['manifest string', { ...good, manifestVerified: 'true' }],
    ['quoteChecked wrong', { ...good, quoteChecked: 'yes' }],
    ['amount wrong', { ...good, expectedAmountAtomic: 1000 }],
  ])('invalid checks: %s', (_n, checks) => {
    expect(assessPaymentEligibility(fixed, checks as unknown as CurrentPaymentChecks)).toEqual({
      eligible: false,
      blockers: ['invalid-checks'],
    });
  });
  it('manifestVerified must be true boolean', () => {
    expect(assessPaymentEligibility(fixed, { ...good, manifestVerified: false }).eligible).toBe(false);
  });
});
