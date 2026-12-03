import { describe, expect, it } from 'vitest';
import { assessPaymentEligibility } from './eligibility.js';
import { markAuthenticOpened } from './provenance.js';
import type { CurrentPaymentChecks, OpenedInvoiceV1 } from './types.js';

/** Test-only: registers a synthetic opened result as if a provider `open` produced it. */
function authentic(o: OpenedInvoiceV1, isLive: () => boolean = () => true): OpenedInvoiceV1 {
  const frozen = Object.freeze(o);
  markAuthenticOpened(frozen, isLive);
  return frozen;
}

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
  feePolicy: 'seller_pays',
  referenceCurrency: 'USD',
  fiat: { currency: 'USD', minorUnits: '0' },
  quote: {
    source: 'seller:fixed',
    timestampMs: '1799999000000',
    expiresAtMs: '1800000000000',
    maxSlippageBps: 0,
  },
  tax: { rateBps: 0, minorUnits: '0' },
  bufferPolicy: undefined,
  expiresAt: '1800000000000',
  expiry: 'unexpired',
  signature: 'valid',
  signerKey: '02'.repeat(33),
  signerPinned: false,
  protection: 'bearer-key',
  hasPrivateFields: false,
  totalsConsistent: true,
  privateFields: undefined,
  disclosureCodes: [],
} as const;
const fixed = authentic({ ...base, amount: { mode: 'fixed_token', amountAtomic: '1000' } });
const quote = authentic({ ...base, amount: { mode: 'fiat_quote', currency: 'USD', minorUnits: '100' } });
const v2Declined = authentic({
  ...base,
  invoiceVersion: 2,
  amount: { mode: 'fixed_token', amountAtomic: '1000' },
  bufferPolicy: { accepted: false, maxWei: '0', minWei: '0', refund: 'none' },
});
const payerPays = authentic({
  ...base,
  feePolicy: 'payer_pays',
  amount: { mode: 'fixed_token', amountAtomic: '1000' },
});
const v1WithBuffer = authentic({
  ...base,
  amount: { mode: 'fixed_token', amountAtomic: '1000' },
  bufferPolicy: { accepted: true, maxWei: '10', minWei: '1', refund: 'none' },
});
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
  it.each([
    ['fiat quote', quote],
    ['v2 with a declined buffer', v2Declined],
    ['a buffer policy on any version', v1WithBuffer],
    ['payer_pays fee gross-up', payerPays],
  ])('fails closed on terms it cannot evaluate: %s', (_n, opened) => {
    expect(assessPaymentEligibility(opened, good)).toEqual({
      eligible: false,
      blockers: ['unsupported-terms'],
    });
  });
  it('reports a stale result before reading any check', () => {
    const stale = authentic({ ...base, amount: { mode: 'fixed_token', amountAtomic: '1000' } }, () => false);
    expect(assessPaymentEligibility(stale, null as never)).toEqual({
      eligible: false,
      blockers: ['stale-invoice'],
    });
  });
  it.each([
    ['a spread copy', () => ({ ...fixed })],
    ['a structured clone', () => structuredClone(fixed)],
    ['null', () => null],
    ['a string', () => 'opened'],
  ])('refuses an opened result the provider did not produce: %s', (_n, make) => {
    expect(assessPaymentEligibility(make() as OpenedInvoiceV1, good)).toEqual({
      eligible: false,
      blockers: ['unauthenticated-invoice'],
    });
  });
  it.each([
    ['expired', fixed, { nowMs: 1_800_000_000_000 }],
    ['expired', fixed, { nowMs: 1_900_000_000_000 }],
    ['chain-mismatch', fixed, { selectedChainId: '1' }],
    ['asset-mismatch', fixed, { selectedAssetId: `0x${'a'.repeat(40)}` }],
    ['manifest-unverified', fixed, { manifestVerified: false }],
    ['recipient-mismatch', fixed, { expectedRecipientMetaAddress: META.replace('02', '03') }],
    ['amount-mismatch', fixed, { expectedAmountAtomic: '1001' }],
    ['digest-mismatch', fixed, { reviewedCanonicalDigest: 'x' }],
  ] as const)('blocker %s alone', (blocker, opened, patch) => {
    const checks: CurrentPaymentChecks = { ...good, ...patch };
    expect(assessPaymentEligibility(opened, checks)).toEqual({ eligible: false, blockers: [blocker] });
  });
  it('inconsistent signed totals block, after unsupported-terms and before expired', () => {
    const bad = authentic({
      ...base,
      totalsConsistent: false,
      amount: { mode: 'fixed_token', amountAtomic: '1000' },
    });
    expect(assessPaymentEligibility(bad, good)).toEqual({ eligible: false, blockers: ['totals-mismatch'] });
    const badQuote = authentic({
      ...base,
      totalsConsistent: false,
      amount: { mode: 'fiat_quote', currency: 'USD', minorUnits: '1' },
    });
    expect(assessPaymentEligibility(badQuote, { ...good, nowMs: 1_800_000_000_000 }).blockers).toEqual([
      'unsupported-terms',
      'totals-mismatch',
      'expired',
    ]);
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
      'unsupported-terms',
      'manifest-unverified',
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
    ['nowMs in seconds', { ...good, nowMs: 1_800_000_000 }],
    ['nowMs zero', { ...good, nowMs: 0 }],
    ['nowMs past year 9999', { ...good, nowMs: 253_402_300_799_001 }],
    ['chain number', { ...good, selectedChainId: 8453 }],
    ['asset missing', { ...good, selectedAssetId: undefined }],
    ['recipient number', { ...good, expectedRecipientMetaAddress: 1 }],
    ['digest null', { ...good, reviewedCanonicalDigest: null }],
    ['manifest string', { ...good, manifestVerified: 'true' }],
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
