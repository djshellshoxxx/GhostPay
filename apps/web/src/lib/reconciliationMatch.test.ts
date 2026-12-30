import { bytesToHex } from '@noble/hashes/utils.js';
import { grossForNet, routerNet } from '@ghostpay/chain-adapters';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord } from './reconciliationLedger';
import {
  proposeInvoiceMatch,
  registrationFromInvoice,
  validateRegisteredInvoice,
  type RegisteredInvoice,
} from './reconciliationMatch';
import { NOW, USDC, testInvoice } from './reconciliationMatch.testutil';

const sellerKeyId = 'a'.repeat(64);
function rec(n: number, overrides: Partial<ReconciliationRecord> = {}): ReconciliationRecord {
  const tx = `0x${n.toString(16).padStart(64, '0')}`;
  const base = {
    version: 1 as const,
    sellerKeyId,
    chainId: 84532,
    transactionHash: tx,
    blockHash: `0x${'c'.repeat(64)}`,
    blockNumber: '100',
    blockTimestamp: String(NOW + 60),
    stealthAddress: `0x${'d'.repeat(40)}`,
    logIndex: 0,
    asset: 'native',
    amountMinorUnits: routerNet(1_000_000n).toString(),
    viewTagMatched: true,
    recordedAt: (NOW + 60) * 1000,
    evidenceStatus: 'verified-at-scan' as const,
    evidenceSource: 'verified-router-scan' as const,
    ...overrides,
  };
  return { ...base, id: `${sellerKeyId}:${base.chainId}:${tx}:${base.stealthAddress}:${base.blockHash}:${base.logIndex}` };
}

describe('invoice registration', () => {
  it('validates the same exact schema under every key-order rotation without locale-dependent wire changes', () => {
    const good = registrationFromInvoice(testInvoice(), 5);
    const entries = Object.entries(good);
    for (let start = 0; start < entries.length; start++) {
      const reordered = Object.fromEntries([...entries.slice(start), ...entries.slice(0, start)]);
      expect(validateRegisteredInvoice(reordered)).toEqual(good);
      expect(JSON.stringify(validateRegisteredInvoice(reordered))).toBe(JSON.stringify(reordered));
    }
    const rest = Object.fromEntries(Object.entries(good).filter(([name]) => name !== 'asset'));
    expect(() => validateRegisteredInvoice({ ...rest, Asset: 'native' })).toThrow(/Invalid registered invoice/);
    expect(() => validateRegisteredInvoice({ ...rest, '\u00e1sset': 'native' })).toThrow(/Invalid registered invoice/);
  });

  it('keeps only matching fields and computes the exact router net for both fee policies', () => {
    const invoice = testInvoice();
    const reg = registrationFromInvoice(invoice, 5);
    expect(reg).toEqual({
      version: 1,
      invoiceDigest: `0x${bytesToHex(invoiceDigest(invoice))}`,
      nonce: invoice.nonce,
      chainId: 84532,
      asset: 'native',
      expectedNetMinorUnits: routerNet(1_000_000n).toString(),
      createdAt: NOW,
      expiresAt: NOW + 3600,
      registeredAt: 5,
    });
    expect(JSON.stringify(reg)).not.toMatch(/consulting|memo|st:eth/);
    const payer = registrationFromInvoice(testInvoice({ feePolicy: 'payer_pays', token: USDC }), 5);
    expect(payer.expectedNetMinorUnits).toBe(routerNet(grossForNet(1_000_000n)).toString());
    expect(payer.asset).toBe(USDC);
  });

  it('refuses fiat-quoted invoices whose paid amount is not known in advance', () => {
    expect(() => registrationFromInvoice(testInvoice({ amountPolicy: { mode: 'fiat_quote' }, fiat: { currency: 'USD', minorUnits: '100' } }))).toThrow(/fixed token amount/);
  });

  it('revalidates the full invoice rather than trusting its TypeScript type or matching fields', () => {
    const invoice = testInvoice();
    expect(() => registrationFromInvoice({ ...invoice, signer: 'invalid' })).toThrow();
    expect(() => registrationFromInvoice({ ...invoice, metaAddress: 'st:eth:invalid' })).toThrow();
    expect(() => registrationFromInvoice({ ...invoice, expiresAt: 0 })).toThrow();
  });

  it('validates stored registrations strictly', () => {
    const good = registrationFromInvoice(testInvoice(), 5);
    expect(validateRegisteredInvoice(good)).toEqual(good);
    const bad: unknown[] = [
      null,
      [],
      Object.create(null) as unknown,
      { ...good, extra: 1 },
      { ...good, version: 2 },
      { ...good, invoiceDigest: '0xAB' },
      { ...good, nonce: 'zz' },
      { ...good, chainId: 0 },
      { ...good, asset: 'USDC' },
      { ...good, expectedNetMinorUnits: '0' },
      { ...good, expectedNetMinorUnits: (1n << 256n).toString() },
      { ...good, createdAt: 0 },
      { ...good, expiresAt: good.createdAt },
      { ...good, registeredAt: 0 },
    ];
    for (const value of bad) expect(() => validateRegisteredInvoice(value)).toThrow();
  });
});

describe('local invoice matching', () => {
  const invoice = registrationFromInvoice(testInvoice(), 1);
  const other = registrationFromInvoice(testInvoice(), 1);

  it('proposes a unique pairing as exact', () => {
    expect(proposeInvoiceMatch(rec(1), [invoice], [rec(1)])).toEqual({ kind: 'exact', invoice });
  });

  it('returns none for mismatched chain, asset, amount, early block time or no invoices', () => {
    expect(proposeInvoiceMatch(rec(1), [], []).kind).toBe('none');
    expect(proposeInvoiceMatch(rec(1, { chainId: 1 }), [invoice], []).kind).toBe('none');
    expect(proposeInvoiceMatch(rec(1, { asset: USDC }), [invoice], []).kind).toBe('none');
    expect(proposeInvoiceMatch(rec(1, { amountMinorUnits: '1000000' }), [invoice], []).kind).toBe('none');
    expect(proposeInvoiceMatch(rec(1, { blockTimestamp: String(NOW - 301) }), [invoice], []).kind).toBe('none');
    expect(proposeInvoiceMatch(rec(1, { blockTimestamp: String(NOW - 300) }), [invoice], []).kind).toBe('exact');
  });

  it('never proposes for invalidated, annotated or imported observations', () => {
    expect(proposeInvoiceMatch(rec(1, { evidenceStatus: 'invalidated-after-reorg' }), [invoice], []).kind).toBe('none');
    expect(proposeInvoiceMatch(rec(1, { invoiceDigest: other.invoiceDigest }), [invoice], []).kind).toBe('none');
    expect(proposeInvoiceMatch({ ...rec(1), provenance: 'imported-history' }, [invoice], []).kind).toBe('none');
    expect(proposeInvoiceMatch({ ...rec(1), provenance: 'live-scan' }, [invoice], []).kind).toBe('exact');
  });

  it('marks two candidate invoices as ambiguous', () => {
    expect(proposeInvoiceMatch(rec(1), [invoice, other], [])).toEqual({ kind: 'ambiguous', candidates: [invoice, other], reason: 'multiple-invoices' });
  });

  it('marks two candidate payments for one invoice as ambiguous', () => {
    expect(proposeInvoiceMatch(rec(1), [invoice], [rec(1), rec(2)])).toMatchObject({ kind: 'ambiguous', reason: 'multiple-payments' });
    // Invalidated, annotated or imported competitors do not create ambiguity.
    const ctx = [rec(2, { evidenceStatus: 'invalidated-after-reorg' }), { ...rec(3), provenance: 'imported-history' as const }];
    expect(proposeInvoiceMatch(rec(1), [invoice], ctx).kind).toBe('exact');
  });

  it('does not offer an invoice already linked to a current verified observation', () => {
    expect(proposeInvoiceMatch(rec(1), [invoice], [rec(2, { invoiceDigest: invoice.invoiceDigest })]).kind).toBe('none');
    // After a reorg invalidates the linked observation, the invoice is open again.
    const invalidated = rec(2, { invoiceDigest: invoice.invoiceDigest, evidenceStatus: 'invalidated-after-reorg' });
    expect(proposeInvoiceMatch(rec(1), [invoice], [invalidated]).kind).toBe('exact');
  });

  it('provisionally reserves an invoice for an imported historical annotation', () => {
    const linked = rec(2, { invoiceDigest: invoice.invoiceDigest });
    expect(proposeInvoiceMatch(rec(1), [invoice], [{ ...linked, provenance: 'imported-history' }]))
      .toEqual({ kind: 'ambiguous', candidates: [invoice], reason: 'restored-link' });
    expect(proposeInvoiceMatch(rec(1), [invoice], [{ ...linked, provenance: 'live-scan' }]))
      .toEqual({ kind: 'none' });
  });

  it('historical annotations can only withhold a live proposal across bounded random contexts', () => {
    fc.assert(fc.property(
      fc.array(fc.constantFrom('verified', 'precaution', 'confirmed'), { minLength: 1, maxLength: 30 }),
      fc.boolean(),
      fc.boolean(),
      (states, hasLiveClaim, hasCompetitor) => {
        const history = states.map((state, index) => ({
          ...rec(index + 10, {
            invoiceDigest: invoice.invoiceDigest,
            evidenceStatus: state === 'verified' ? 'verified-at-scan' : 'invalidated-after-reorg',
          }),
          provenance: 'imported-history' as const,
        }));
        // Only a confirmed replacement is listed; a precautionary invalidation is not.
        const released = new Set(history.filter((_, index) => states[index] === 'confirmed').map((r) => r.id));
        const live = [
          ...(hasLiveClaim ? [rec(2, { invoiceDigest: invoice.invoiceDigest })] : []),
          ...(hasCompetitor ? [rec(3)] : []),
        ];
        // Confirmed invalid history has no effect. Other history holds the invoice, but never changes a live claim.
        const expected = !hasLiveClaim && states.some((state) => state !== 'confirmed')
          ? { kind: 'ambiguous', candidates: [invoice], reason: 'restored-link' }
          : proposeInvoiceMatch(rec(1), [invoice], live);
        expect(proposeInvoiceMatch(rec(1), [invoice], [...history, ...live], released)).toEqual(expected);
        expect(proposeInvoiceMatch(rec(1), [invoice], [...live, ...history].reverse(), released)).toEqual(expected);
      },
    ), { numRuns: 150, seed: 20261116 });
  });

  it('matches late-scanned payments from pre-expiry blocks and reviews post-expiry blocks', () => {
    const lateScan = rec(1, { recordedAt: (NOW + 3600 + 86400) * 1000, blockTimestamp: String(NOW + 3599) });
    expect(proposeInvoiceMatch(lateScan, [invoice], []).kind).toBe('exact');
    const earlyClockPostExpiryBlock = rec(1, { recordedAt: (NOW + 60) * 1000, blockTimestamp: String(NOW + 3600) });
    expect(proposeInvoiceMatch(earlyClockPostExpiryBlock, [invoice], [])).toMatchObject({
      kind: 'ambiguous', reason: 'late-observation',
    });
    for (const offset of [0, 1, 7 * 24 * 3600_000]) {
      const late = rec(1, { recordedAt: (NOW + 3600) * 1000 + offset, blockTimestamp: String(NOW + 3600 + Math.floor(offset / 1000)) });
      expect(proposeInvoiceMatch(late, [invoice], [])).toMatchObject({
        kind: 'ambiguous', reason: 'late-observation',
      });
    }
    const edge = rec(1, { recordedAt: (NOW + 3600) * 1000 + 1, blockTimestamp: String(NOW + 3599) });
    expect(proposeInvoiceMatch(edge, [invoice], []).kind).toBe('exact');
  });

  it('keeps legacy records without canonical block time in manual review despite plausible wall time', () => {
    const legacy = { ...rec(1, { recordedAt: (NOW + 60) * 1000 + 86400 }) };
    delete legacy.blockTimestamp;
    expect(proposeInvoiceMatch(legacy, [invoice], [])).toMatchObject({
      kind: 'ambiguous', reason: 'missing-block-time',
    });
  });

  it('deduplicates the context by observation identity', () => {
    const updated = rec(1, { recordedAt: (NOW + 120) * 1000 });
    expect(proposeInvoiceMatch(updated, [invoice], [rec(1)]).kind).toBe('exact');
  });

  it('ignores invoices typed as registrations from other chains', () => {
    const foreign: RegisteredInvoice = { ...invoice, chainId: 1 };
    expect(proposeInvoiceMatch(rec(1), [foreign], []).kind).toBe('none');
  });
});
