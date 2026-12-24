import { describe, expect, it } from 'vitest';
import { isActivityRow } from './shape';
import { createMapContext, rowFromReconciliationRecord, rowFromWalletAttempt } from './map';
import { ACCOUNT, BASE_SEPOLIA, DIGEST, SELLER, SEPOLIA, TX, makeRow, resolution, validAttempt, validRecord } from './testkit.testutil';
import type { ActivityRow } from './types';

const exact = { kind: 'exact', minorUnits: 5n, decimals: 6, symbol: 'USDC', symbolFlagged: false, exact: '0.000005', compact: '0.000005', compactIsLossy: false } as const;
const variant = (patch: Record<string, unknown>): unknown => ({ ...makeRow(), ...patch });

describe('isActivityRow', () => {
  it('accepts every shape the mapper can emit', () => {
    const made = createMapContext({ scope: { sellerKeyId: SELLER, account: ACCOUNT, chainIds: [SEPOLIA, BASE_SEPOLIA, 999_999] } });
    if (!made.ok) throw new Error('scope');
    const rows: unknown[] = [
      rowFromReconciliationRecord(validRecord({ invoiceDigest: DIGEST }), made.ctx),
      rowFromReconciliationRecord(validRecord({ asset: 'native', blockTimestamp: '9999999999999999' }), made.ctx),
      rowFromReconciliationRecord(validRecord({ chainId: 999_999, amountMinorUnits: '42' }), made.ctx),
      rowFromReconciliationRecord({ ...validRecord(), provenance: 'imported-history' }, made.ctx),
      rowFromWalletAttempt(validAttempt({ nonce: 3 }), resolution('confirmed'), made.ctx),
      rowFromWalletAttempt({ ...validAttempt(), status: 'unknown', hash: undefined }, undefined, made.ctx),
    ].map((r) => (r.ok ? r.row : r));
    for (const row of rows) expect(isActivityRow(row), JSON.stringify(row, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).toBe(true);
  });
  it('accepts the optional-field variants', () => {
    for (const patch of [
      { amount: exact }, { amount: { kind: 'unknown-asset', minorUnits: 1n, raw: '1' } }, { fee: exact }, { fee: { kind: 'not-recorded' } },
      { time: { kind: 'recorded', ms: 5 } }, { time: { kind: 'unknown' } }, { assetKey: undefined }, { assetKey: `0x${'ab'.repeat(20)}` },
      { txRef: undefined }, { invoiceRef: TX }, { ordinal: undefined }, { provenance: 'live-scan' }, { verification: 'none' },
      { statusSource: { kind: 'wallet-attempt' } },
    ]) expect(isActivityRow(variant(patch)), JSON.stringify(patch, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).toBe(true);
  });
  it.each([
    ['null', null], ['array', []], ['string', 'row'], ['empty', {}],
    ['id number', { id: 5 }], ['id too long', { id: 'x'.repeat(601) }], ['sourceId missing', { sourceId: undefined }], ['direction', { direction: 'sideways' }],
    ['kind', { kind: 'swap' }], ['chainId 0', { chainId: 0 }], ['chainId float', { chainId: 1.5 }], ['assetKey bad', { assetKey: 'ETH' }],
    ['assetKey upper-case', { assetKey: `0x${'AB'.repeat(20)}` }], ['amount missing', { amount: undefined }], ['amount kind', { amount: { kind: 'zero' } }],
    ['amount array', { amount: [] }], ['exact amount number', { amount: { ...exact, minorUnits: 5 } }], ['exact amount negative', { amount: { ...exact, minorUnits: -1n } }],
    ['exact amount decimals 37', { amount: { ...exact, decimals: 37 } }], ['exact amount decimals float', { amount: { ...exact, decimals: 1.5 } }],
    ['exact amount symbol', { amount: { ...exact, symbol: 5 } }], ['exact amount flag', { amount: { ...exact, symbolFlagged: 'no' } }],
    ['exact amount lossy flag', { amount: { ...exact, compactIsLossy: 0 } }], ['exact amount text', { amount: { ...exact, exact: 5 } }],
    ['unknown-asset raw', { amount: { kind: 'unknown-asset', minorUnits: 1n, raw: 1 } }], ['unknown-asset units', { amount: { kind: 'unknown-asset', minorUnits: -1n, raw: '1' } }],
    ['fee missing', { fee: undefined }], ['fee kind', { fee: { kind: 'free' } }], ['fee exact bad', { fee: { ...exact, decimals: -1 } }], ['fee array', { fee: [] }],
    ['status', { status: 'paid' }], ['statusSource missing', { statusSource: undefined }], ['statusSource kind', { statusSource: { kind: 'x' } }],
    ['time missing', { time: undefined }], ['time kind', { time: { kind: 'now' } }], ['block NaN', { time: { kind: 'block', seconds: Number.NaN } }],
    ['block string', { time: { kind: 'block', seconds: '5' } }], ['recorded Infinity', { time: { kind: 'recorded', ms: Infinity } }],
    ['recorded string', { time: { kind: 'recorded', ms: '5' } }], ['txRef bad', { txRef: '0x12' }], ['invoiceRef bad', { invoiceRef: 5 }],
    ['ordinal negative', { ordinal: -1 }], ['privacyMode', { privacyMode: 'public' }], ['verification', { verification: 'trusted' }],
    ['provenance', { provenance: 'cloud' }], ['scopeKey', { scopeKey: 5 }],
  ] as const)('rejects %s', (_name, patch) => {
    const input: unknown = patch !== null && typeof patch === 'object' && !Array.isArray(patch) && Object.keys(patch).length > 0 ? variant(patch as Record<string, unknown>) : patch;
    expect(isActivityRow(input)).toBe(false);
  });
  it('is false, never a throw, for a throwing getter or Proxy', () => {
    const row = makeRow() as unknown as Record<string, unknown>;
    Object.defineProperty(row, 'status', { get(): never { throw new Error('boom'); } });
    expect(isActivityRow(row)).toBe(false);
    const proxy = new Proxy(makeRow(), { get(): never { throw new Error('boom'); } });
    expect(isActivityRow(proxy)).toBe(false);
    expect(isActivityRow(makeRow() as ActivityRow)).toBe(true);
  });
});
