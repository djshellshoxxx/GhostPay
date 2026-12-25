import { describe, expect, it } from 'vitest';
import type { ReconciliationRecord } from '@ghostpay/ux-vault/portable';
import { createMapContext, finalityKey, partitionMapResults, rowFromReconciliationRecord, rowFromWalletAttempt, type MapResult } from './map';
import { describeAmount } from './format';
import { EVIDENCE_STATUS_TO_ACTIVITY, RESOLUTION_STATE_TO_ACTIVITY } from './status';
import {
  ACCOUNT, BASE_SEPOLIA, DIGEST, MAX_UINT256, SELLER, SEPOLIA, SEPOLIA_USDC, TX, context, recordId, resolution,
  validAttempt, validRecord, without,
} from './testkit.testutil';
import type { ActivityRow } from './types';

const ctx = context();
const only = <T,>(values: readonly T[]): (readonly [T])[] => values.map((v) => [v] as const);

function rowOf(result: MapResult): ActivityRow {
  if (!result.ok) throw new Error(`expected a row, got ${result.reason} ${result.field ?? ''}`);
  return result.row;
}

describe('createMapContext', () => {
  it('builds a context from a valid scope', () => {
    const made = createMapContext({ scope: { account: ACCOUNT, chainIds: [SEPOLIA] } });
    expect(made.ok).toBe(true);
  });
  it('refuses an invalid scope with a typed reason', () => {
    expect(createMapContext({ scope: { chainIds: [1] } })).toEqual({ ok: false, reason: 'no-owner' });
    expect(createMapContext({ scope: null })).toEqual({ ok: false, reason: 'not-an-object' });
  });
  it('treats anything but a Set as an empty verified-finality input', () => {
    const base = validRecord();
    const key = finalityKey(SEPOLIA, TX);
    for (const bad of [[key], { has: () => true }, key, 1, null]) {
      const c = context({ verifiedFinalTx: bad });
      expect(rowOf(rowFromReconciliationRecord(base, c)).status).toBe('observed');
    }
  });
});

describe('verified-finality input is copied and cannot throw or lie', () => {
  const key = finalityKey(SEPOLIA, TX);
  it('does not throw on a Proxy-wrapped Set and finalizes nothing', () => {
    const c = context({ verifiedFinalTx: new Proxy(new Set([key]), {}) });
    expect(rowOf(rowFromReconciliationRecord(validRecord(), c)).status).toBe('observed');
  });
  it('ignores a subclass whose has() lies or throws, reading only the real members', () => {
    class Liar extends Set<string> { override has(): boolean { return true; } }
    class Thrower extends Set<string> { override has(): boolean { throw new Error('boom'); } }
    expect(rowOf(rowFromReconciliationRecord(validRecord(), context({ verifiedFinalTx: new Liar() }))).status).toBe('observed');
    expect(rowOf(rowFromReconciliationRecord(validRecord(), context({ verifiedFinalTx: new Thrower([key]) }))).status).toBe('finalized');
  });
  it('is a snapshot: a later change to the caller\'s Set does not finalize anything', () => {
    const live = new Set<string>();
    const c = context({ verifiedFinalTx: live });
    live.add(key);
    expect(rowOf(rowFromReconciliationRecord(validRecord(), c)).status).toBe('observed');
  });
  it('reads at most 200,000 keys and ignores the rest, so an oversized set finalizes nothing past the bound', () => {
    const junk = Array.from({ length: 200_000 }, (_, i) => `junk-${String(i)}`);
    expect(rowOf(rowFromReconciliationRecord(validRecord(), context({ verifiedFinalTx: new Set([key, ...junk]) }))).status).toBe('finalized');
    expect(rowOf(rowFromReconciliationRecord(validRecord(), context({ verifiedFinalTx: new Set([...junk, key]) }))).status).toBe('observed');
  });
  it('keeps only string members', () => {
    const c = context({ verifiedFinalTx: new Set<unknown>([5, null, key]) });
    expect(rowOf(rowFromReconciliationRecord(validRecord(), c)).status).toBe('finalized');
  });
});

describe('rowFromReconciliationRecord', () => {
  it('maps a router-verified USDC record to an exact, block-timed, stealth row', () => {
    const rec = validRecord({ invoiceDigest: DIGEST });
    const row = rowOf(rowFromReconciliationRecord(rec, ctx));
    expect(row).toEqual({
      id: `in:${rec.id}`, sourceId: rec.id, direction: 'incoming', kind: 'payment', chainId: SEPOLIA, assetKey: SEPOLIA_USDC,
      amount: {
        kind: 'exact', minorUnits: 2_500_000n, decimals: 6, symbol: 'USDC', symbolFlagged: false, exact: '2.5', compact: '2.5', compactIsLossy: false,
      },
      fee: { kind: 'not-applicable' }, status: 'observed',
      statusSource: { kind: 'reconciliation-evidence', evidenceStatus: 'verified-at-scan', provenance: undefined, finalityAsserted: false },
      time: { kind: 'block', seconds: 1_700_000_000 }, txRef: TX, invoiceRef: DIGEST, ordinal: 3, privacyMode: 'stealth',
      verification: 'verified-at-scan', provenance: undefined, scopeKey: ctx.scope.key,
    });
  });
  it('uses the device-recorded clock, labelled as such, when the block time is absent (legacy record)', () => {
    const legacy = without(validRecord(), 'blockTimestamp');
    const row = rowOf(rowFromReconciliationRecord(legacy, ctx));
    expect(row.time).toEqual({ kind: 'recorded', ms: 1_700_000_100_000 });
  });
  it.each(['9999999999999999', '8640000000001'])('shows a block time outside the Date range as unknown, never as the device clock (%s)', (blockTimestamp) => {
    const row = rowOf(rowFromReconciliationRecord(validRecord({ blockTimestamp }), ctx));
    expect(row.time).toEqual({ kind: 'unknown' });
  });
  it('accepts the largest representable block time', () => {
    const row = rowOf(rowFromReconciliationRecord(validRecord({ blockTimestamp: '8640000000000' }), ctx));
    expect(row.time).toEqual({ kind: 'block', seconds: 8_640_000_000_000 });
  });
  it('resolves the native asset from the chain registry', () => {
    const row = rowOf(rowFromReconciliationRecord(validRecord({ asset: 'native', amountMinorUnits: '1500000000000000000' }), ctx));
    expect(row.assetKey).toBe('native');
    expect(row.amount).toMatchObject({ kind: 'exact', decimals: 18, symbol: 'ETH', exact: '1.5' });
  });
  it('shows raw base units, never invented decimals, for a chain or token the registry does not know', () => {
    const unknownChain = rowOf(rowFromReconciliationRecord(validRecord({ chainId: 999_999, asset: 'native', amountMinorUnits: '123456789' }), ctx));
    expect(unknownChain.amount).toEqual({ kind: 'unknown-asset', minorUnits: 123_456_789n, raw: '123456789' });
    const unknownToken = rowOf(rowFromReconciliationRecord(validRecord({ asset: `0x${'9a'.repeat(20)}`, amountMinorUnits: '42' }), ctx));
    expect(unknownToken.amount).toEqual({ kind: 'unknown-asset', minorUnits: 42n, raw: '42' });
    expect('decimals' in unknownToken.amount).toBe(false);
    expect('symbol' in unknownToken.amount).toBe(false);
  });
  it('keeps the largest uint256 amount exact', () => {
    const row = rowOf(rowFromReconciliationRecord(validRecord({ amountMinorUnits: MAX_UINT256.toString() }), ctx));
    expect(row.amount).toMatchObject({ kind: 'exact', minorUnits: MAX_UINT256, decimals: 6 });
    expect(row.amount.kind === 'exact' ? BigInt(row.amount.exact.replace('.', '').padEnd(MAX_UINT256.toString().length, '0')) : 0n).toBe(MAX_UINT256);
  });
  it.each([
    ['transactionHash', `0x${'AB'.repeat(32)}`], ['blockHash', `0x${'AB'.repeat(32)}`], ['stealthAddress', `0x${'AB'.repeat(20)}`],
    ['asset', `0x${SEPOLIA_USDC.slice(2).toUpperCase()}`], ['invoiceDigest', `0x${'AB'.repeat(32)}`], ['sellerKeyId', 'AB'.repeat(32)],
    ['transactionHash', `0X${'ab'.repeat(32)}`],
  ] as const)('rejects upper-case or 0X hex like the source does (%s)', (field, value) => {
    const result = rowFromReconciliationRecord({ ...validRecord({ invoiceDigest: DIGEST }), [field]: value }, ctx);
    expect(result).toMatchObject({ ok: false, reason: 'invalid-field', field });
  });
  it('rejects an upper-case seller key even when it names the scoped seller (the scope key is already lower-case)', () => {
    const upper = { ...validRecord(), sellerKeyId: SELLER.toUpperCase() };
    expect(rowFromReconciliationRecord(upper, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'sellerKeyId' });
  });
  it('rejects an upper-case account on an attempt even when it names the scoped account', () => {
    const upper = { ...validAttempt(), account: `0x${ACCOUNT.slice(2).toUpperCase()}` };
    expect(rowFromWalletAttempt(upper, undefined, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'account' });
  });
  it('passes the provenance of an imported record through', () => {
    const row = rowOf(rowFromReconciliationRecord({ ...validRecord(), provenance: 'imported-history' }, ctx));
    expect(row.provenance).toBe('imported-history');
    expect(row.statusSource).toMatchObject({ provenance: 'imported-history' });
  });

  describe('status', () => {
    const cases = [
      ['verified-at-scan', 'verified-router-scan'], ['pending-at-scan', 'router-scan-candidate'],
      ['unverified-at-scan', 'verified-router-scan'], ['invalidated-after-reorg', 'verified-router-scan'],
    ] as const;
    it.each(cases)('%s maps through the documented table and is passed through as verification', (evidenceStatus, evidenceSource) => {
      const row = rowOf(rowFromReconciliationRecord(validRecord({ evidenceStatus, evidenceSource }), ctx));
      expect(row.status).toBe(EVIDENCE_STATUS_TO_ACTIVITY[evidenceStatus]);
      expect(row.verification).toBe(evidenceStatus);
      expect(row.statusSource).toMatchObject({ kind: 'reconciliation-evidence', evidenceStatus, finalityAsserted: false });
    });
    it('never produces finalized from any current source state', () => {
      for (const [evidenceStatus, evidenceSource] of cases) {
        for (const provenance of [undefined, 'live-scan', 'imported-history'] as const) {
          for (const lateAcceptedAt of [undefined, 1_700_000_300_000]) {
            const rec = { ...validRecord({ evidenceStatus, evidenceSource, invoiceDigest: DIGEST }), ...(provenance === undefined ? {} : { provenance }),
              ...(lateAcceptedAt === undefined ? {} : { lateAcceptedAt }) };
            const result = rowFromReconciliationRecord(rec, ctx);
            // A lateAcceptedAt on a non-verified source is invalid at the source too and must be rejected, never finalized.
            if (result.ok) expect(result.row.status).not.toBe('finalized');
            else expect(result).toMatchObject({ reason: 'invalid-field', field: 'lateAcceptedAt' });
          }
        }
      }
    });
    it('produces finalized only from an explicit verified-finality input on a live, router-verified record', () => {
      const withFinality = context({ verifiedFinalTx: new Set([finalityKey(SEPOLIA, TX)]) });
      const live = rowOf(rowFromReconciliationRecord(validRecord(), withFinality));
      expect(live.status).toBe('finalized');
      expect(live.statusSource).toMatchObject({ finalityAsserted: true });
      expect(rowOf(rowFromReconciliationRecord({ ...validRecord(), provenance: 'live-scan' }, withFinality)).status).toBe('finalized');
      // Not for imported history, nor for evidence that is pending, unverified or invalidated, nor for another transaction.
      expect(rowOf(rowFromReconciliationRecord({ ...validRecord(), provenance: 'imported-history' }, withFinality)).status).toBe('observed');
      for (const [evidenceStatus, evidenceSource] of cases.slice(1)) {
        expect(rowOf(rowFromReconciliationRecord(validRecord({ evidenceStatus, evidenceSource }), withFinality)).status)
          .toBe(EVIDENCE_STATUS_TO_ACTIVITY[evidenceStatus]);
      }
      expect(rowOf(rowFromReconciliationRecord(validRecord({ transactionHash: `0x${'77'.repeat(32)}` }), withFinality)).status).toBe('observed');
      expect(rowOf(rowFromReconciliationRecord(validRecord({ chainId: BASE_SEPOLIA }), withFinality)).status).toBe('observed');
    });
  });

  describe('resolver and symbols', () => {
    const rec = validRecord();
    it('uses an injected resolver and sanitises a hostile symbol', () => {
      const c = context({ assets: () => ({ symbol: 'US\u202eDC\u200b', decimals: 6 }) });
      const row = rowOf(rowFromReconciliationRecord(rec, c));
      expect(row.amount).toMatchObject({ kind: 'exact', symbolFlagged: true });
      expect(row.amount.kind === 'exact' ? row.amount.symbol : '').toContain('U+202E');
      expect(row.amount.kind === 'exact' ? row.amount.symbol : '').not.toMatch(/[\u202e\u200b]/);
    });
    it.each(only<unknown>([undefined, null, 5, 'x', [], {}, { symbol: 'X' }, { decimals: 6 }, { symbol: 5, decimals: 6 }, { symbol: '', decimals: 6 },
      { symbol: 'X', decimals: 37 }, { symbol: 'X', decimals: -1 }, { symbol: 'X', decimals: 1.5 }, { symbol: 'X', decimals: Number.NaN }, { symbol: 'X', decimals: '6' }]))(
      'falls back to raw base units for resolver answer %s', (answer) => {
        const c = context({ assets: () => answer as never });
        expect(rowOf(rowFromReconciliationRecord(rec, c)).amount).toEqual({ kind: 'unknown-asset', minorUnits: 2_500_000n, raw: '2500000' });
      });
    it('falls back to raw base units, and does not throw, when the resolver throws', () => {
      const c = context({ assets: () => { throw new Error('boom'); } });
      expect(rowOf(rowFromReconciliationRecord(rec, c)).amount.kind).toBe('unknown-asset');
    });
    it('passes the chain id and asset key to the resolver', () => {
      const seen: unknown[] = [];
      rowFromReconciliationRecord(rec, context({ assets: (chain, asset) => { seen.push([chain, asset]); return undefined; } }));
      expect(seen).toEqual([[SEPOLIA, SEPOLIA_USDC]]);
    });
  });

  describe('malformed input is rejected, never thrown, never altered', () => {
    const FIELD_CASES: readonly (readonly [string, unknown, readonly unknown[]])[] = [
      ['version', 'version', [2, '1', undefined]],
      ['id', 'id', [undefined, '', 5, 'x'.repeat(513), {}]],
      ['sellerKeyId', 'sellerKeyId', [undefined, 'ab', 'zz'.repeat(32), 5]],
      ['chainId', 'chainId', [undefined, 0, -1, 1.5, Number.NaN, '1', Infinity, Number.MAX_SAFE_INTEGER + 1]],
      ['transactionHash', 'transactionHash', [undefined, '0x12', `0x${'zz'.repeat(32)}`, TX.slice(2), 5, `${TX}00`]],
      ['blockNumber', 'blockNumber', [undefined, '', '-1', '01', '1.5', 5, 'x'.repeat(17), '12345678901234567']],
      ['blockHash', 'blockHash', [undefined, '0x12', 5]],
      ['blockTimestamp', 'blockTimestamp', ['', '-1', '01', 'abc', 5, null, '12345678901234567']],
      ['logIndex', 'logIndex', [undefined, -1, 1.5, Number.NaN, '3', Infinity]],
      ['stealthAddress', 'stealthAddress', [undefined, '0x12', 5, `0x${'g'.repeat(40)}`]],
      ['asset', 'asset', [undefined, '', 'NATIVE', '0x12', 5, null]],
      ['amountMinorUnits', 'amountMinorUnits', [undefined, '', '0', '00', '01', '-5', '1.5', '1e3', '0x10', ' 5', '5 ', '5\n', 5, 5n, null, '9'.repeat(79), (MAX_UINT256 + 1n).toString()]],
      ['viewTagMatched', 'viewTagMatched', [undefined, 'true', 1, null]],
      ['invoiceDigest', 'invoiceDigest', ['', '0x12', 5, null, `0x${'z'.repeat(64)}`]],
      ['recordedAt', 'recordedAt', [undefined, 0, -1, 1.5, Number.NaN, '5', 8_640_000_000_000_001, Infinity]],
      ['evidenceStatus', 'evidenceStatus', [undefined, 'verified', 'finalized', '__proto__', 5, '']],
      ['evidenceSource', 'evidenceSource', [undefined, 'scan', 5, '']],
      ['lateAcceptedAt', 'lateAcceptedAt', [0, -1, '5', Number.NaN, 8_640_000_000_000_001, null]],
      ['provenance', 'provenance', ['live', 5, null, '']],
    ];
    it.each(FIELD_CASES.flatMap(([name, key, values]) => values.map((value) => [name, key, value] as const)))(
      'rejects a bad %s: %s', (name, key, value) => {
        const rec = { ...validRecord(), [key as string]: value };
        const out = rowFromReconciliationRecord(rec, ctx);
        expect(out).toMatchObject({ ok: false, reason: 'invalid-field', field: name });
      });
    it('reports the source id of a rejected record when the id itself is usable', () => {
      const rec = validRecord({ amountMinorUnits: '-5' });
      expect(rowFromReconciliationRecord(rec, ctx)).toEqual({ ok: false, reason: 'invalid-field', field: 'amountMinorUnits', id: rec.id });
      expect(rowFromReconciliationRecord({ ...validRecord(), id: 5 }, ctx)).toEqual({ ok: false, reason: 'invalid-field', field: 'id' });
    });
    it.each(only<unknown>([undefined, null, 5, 'record', true, [], [validRecord()], 10n, Symbol('r'), () => 1]))('rejects a non-object record %s', (rec) => {
      expect(rowFromReconciliationRecord(rec, ctx)).toEqual({ ok: false, reason: 'not-an-object' });
    });
    it('does not read inherited fields, and rejects any object that is not plain', () => {
      const inherited = Object.create(validRecord()) as unknown;
      expect(rowFromReconciliationRecord(inherited, ctx)).toEqual({ ok: false, reason: 'not-an-object' });
      class Holder { constructor(source: object) { Object.assign(this, source); } }
      expect(rowFromReconciliationRecord(new Holder(validRecord()), ctx)).toEqual({ ok: false, reason: 'not-an-object' });
      expect(rowFromWalletAttempt(new Holder(validAttempt()), undefined, ctx)).toEqual({ ok: false, reason: 'not-an-object' });
    });
    it('accepts a null-prototype record, as the source validator does', () => {
      expect(rowFromReconciliationRecord(Object.assign(Object.create(null) as object, validRecord()), ctx).ok).toBe(true);
    });
    it('rejects an unknown key on a record or an attempt, naming a fixed field', () => {
      expect(rowFromReconciliationRecord({ ...validRecord(), extra: 1 }, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'unsupported-fields' });
      expect(rowFromWalletAttempt({ ...validAttempt(), extra: 1 }, undefined, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'unsupported-fields' });
    });
    it('couples evidenceStatus to evidenceSource like the source (a verified status needs a verified scan)', () => {
      expect(rowFromReconciliationRecord(validRecord({ evidenceStatus: 'verified-at-scan', evidenceSource: 'router-scan-candidate' }), ctx))
        .toMatchObject({ ok: false, reason: 'invalid-field', field: 'evidenceSource' });
      expect(rowFromReconciliationRecord(validRecord({ evidenceStatus: 'pending-at-scan', evidenceSource: 'verified-router-scan' }), ctx))
        .toMatchObject({ ok: false, reason: 'invalid-field', field: 'evidenceSource' });
    });
    it('never finalizes a record the source would reject, even with an explicit finality input', () => {
      const withFinality = context({ verifiedFinalTx: new Set([finalityKey(SEPOLIA, TX)]) });
      const invalid = validRecord({ evidenceStatus: 'verified-at-scan', evidenceSource: 'router-scan-candidate' });
      expect(rowFromReconciliationRecord(invalid, withFinality).ok).toBe(false);
    });
    it('couples lateAcceptedAt to an invoice digest, a block time and a verified source', () => {
      const late = 1_700_000_300_000;
      expect(rowFromReconciliationRecord({ ...validRecord({ invoiceDigest: DIGEST }), lateAcceptedAt: late }, ctx).ok).toBe(true);
      expect(rowFromReconciliationRecord({ ...validRecord(), lateAcceptedAt: late }, ctx)).toMatchObject({ ok: false, field: 'lateAcceptedAt' });
      expect(rowFromReconciliationRecord({ ...without(validRecord({ invoiceDigest: DIGEST }), 'blockTimestamp'), lateAcceptedAt: late }, ctx))
        .toMatchObject({ ok: false, field: 'lateAcceptedAt' });
      // Every other leg satisfied, but the scan was a candidate, not a verified one: the source rejects it, so does this layer.
      const candidate = { ...validRecord({ evidenceStatus: 'unverified-at-scan', evidenceSource: 'router-scan-candidate', invoiceDigest: DIGEST }), lateAcceptedAt: late };
      expect(rowFromReconciliationRecord(candidate, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'lateAcceptedAt' });
      expect(rowFromReconciliationRecord({ ...candidate, evidenceSource: 'verified-router-scan' }, ctx).ok).toBe(true);
    });
    it('does not throw on a hostile object', () => {
      const getter = { ...validRecord(), get amountMinorUnits(): string { throw new Error('boom'); } };
      expect(rowFromReconciliationRecord(getter, ctx)).toEqual({ ok: false, reason: 'unreadable' });
      const proxy = new Proxy({}, { getOwnPropertyDescriptor(): never { throw new Error('boom'); }, get(): never { throw new Error('boom'); }, has(): never { throw new Error('boom'); } });
      expect(rowFromReconciliationRecord(proxy, ctx)).toEqual({ ok: false, reason: 'unreadable' });
    });
    it('rejects a record that is out of scope (another seller, or a chain outside the scope)', () => {
      const other = validRecord({ sellerKeyId: 'cd'.repeat(32) });
      expect(rowFromReconciliationRecord(other, ctx)).toEqual({ ok: false, reason: 'out-of-scope', id: other.id });
      const chain = validRecord({ chainId: 1 });
      expect(rowFromReconciliationRecord(chain, ctx)).toEqual({ ok: false, reason: 'out-of-scope', id: chain.id });
      const noSeller = context({ scope: { account: ACCOUNT, chainIds: [SEPOLIA] } });
      expect(rowFromReconciliationRecord(validRecord(), noSeller)).toMatchObject({ ok: false, reason: 'out-of-scope' });
    });
    it('never mutates the source record', () => {
      const rec = Object.freeze(validRecord({ invoiceDigest: DIGEST }));
      const before = JSON.stringify(rec);
      rowFromReconciliationRecord(rec, ctx);
      rowFromReconciliationRecord({ ...rec, amountMinorUnits: 'bad' }, ctx);
      expect(JSON.stringify(rec)).toBe(before);
    });
    it('rejects an id that does not match the evidence it names, as the source does', () => {
      const rec = { ...validRecord(), id: 'spoofed' };
      expect(rowFromReconciliationRecord(rec, ctx)).toEqual({ ok: false, reason: 'invalid-field', field: 'id', id: 'spoofed' });
      expect(recordId(validRecord())).toBe(validRecord().id);
    });
  });
});

describe('rowFromWalletAttempt', () => {
  it('maps a submitted attempt without a resolution to submitted, with an unknown amount and no fee', () => {
    const attempt = validAttempt({ txDigest: `0x${'66'.repeat(32)}`, nonce: 7 });
    const row = rowOf(rowFromWalletAttempt(attempt, undefined, ctx));
    expect(row).toEqual({
      id: `out:${attempt.id}`, sourceId: attempt.id, direction: 'outgoing', kind: 'payment', chainId: SEPOLIA, assetKey: undefined,
      amount: { kind: 'unknown' }, fee: { kind: 'not-recorded' }, status: 'submitted',
      statusSource: { kind: 'wallet-attempt', attemptStatus: 'submitted', resolution: 'unresolved', reorged: false, finalityAsserted: false },
      time: { kind: 'recorded', ms: 1_700_000_200_000 }, txRef: TX, invoiceRef: undefined, ordinal: 7, privacyMode: 'unknown',
      verification: 'none', provenance: undefined, scopeKey: ctx.scope.key,
    });
  });
  it('never derives an amount or an invoice reference from the call digest', () => {
    const row = rowOf(rowFromWalletAttempt(validAttempt({ txDigest: DIGEST }), undefined, ctx));
    expect(row.amount).toEqual({ kind: 'unknown' });
    expect(row.invoiceRef).toBeUndefined();
    const shown = describeAmount(row.amount);
    expect(shown.masked ? '' : shown.text).toBe('Amount not recorded');
    expect(shown.masked ? '' : shown.text).not.toMatch(/\b0\b/);
  });
  it('maps an attempt without a hash to unknown with no transaction reference', () => {
    const attempt = { ...without(validAttempt(), 'hash'), status: 'unknown' as const };
    const row = rowOf(rowFromWalletAttempt(attempt, undefined, ctx));
    expect(row).toMatchObject({ status: 'unknown', txRef: undefined, ordinal: undefined });
    expect(row.statusSource).toMatchObject({ attemptStatus: 'unknown', resolution: 'unresolved' });
    expect(rowOf(rowFromWalletAttempt(attempt, resolution('no-hash'), ctx)).statusSource).toMatchObject({ resolution: 'no-hash' });
  });
  it.each(['payment', 'approval', 'registry', 'transaction'] as const)('passes the attempt kind %s through', (kind) => {
    expect(rowOf(rowFromWalletAttempt(validAttempt({ kind }), undefined, ctx)).kind).toBe(kind);
  });
  it.each(Object.entries(RESOLUTION_STATE_TO_ACTIVITY).filter(([state]) => state !== 'no-hash') as [keyof typeof RESOLUTION_STATE_TO_ACTIVITY, string][])(
    'resolution %s maps to %s', (state, status) => {
      const row = rowOf(rowFromWalletAttempt(validAttempt(), resolution(state), ctx));
      expect(row.status).toBe(status);
      expect(row.statusSource).toMatchObject({ kind: 'wallet-attempt', attemptStatus: 'submitted', resolution: state, finalityAsserted: false });
    });
  it('a reorged pending or not-found resolution needs reconciliation and says so', () => {
    for (const state of ['pending', 'not-found'] as const) {
      const row = rowOf(rowFromWalletAttempt(validAttempt(), resolution(state, { reorged: true }), ctx));
      expect(row.status).toBe('needs-reconciliation');
      expect(row.statusSource).toMatchObject({ resolution: state, reorged: true });
    }
  });
  it('unknown, not-found, rpc-error and malformed resolutions are never failed and never unpaid', () => {
    for (const r of [resolution('not-found'), resolution('rpc-error'), { state: 'weird' }, null, 'confirmed']) {
      const row = rowOf(rowFromWalletAttempt(validAttempt(), r, ctx));
      expect(row.status).toBe('unknown');
    }
  });
  it('produces finalized only from an explicit verified-finality input on a confirmed, non-reorged resolution', () => {
    const withFinality = context({ verifiedFinalTx: new Set([finalityKey(SEPOLIA, TX)]) });
    const confirmed = rowOf(rowFromWalletAttempt(validAttempt(), resolution('confirmed'), withFinality));
    expect(confirmed.status).toBe('finalized');
    expect(confirmed.statusSource).toMatchObject({ finalityAsserted: true });
    for (const state of ['pending', 'reverted', 'mismatch', 'replaced', 'nonce-consumed', 'rpc-error', 'not-found'] as const) {
      expect(rowOf(rowFromWalletAttempt(validAttempt(), resolution(state), withFinality)).status).not.toBe('finalized');
    }
    expect(rowOf(rowFromWalletAttempt(validAttempt(), undefined, withFinality)).status).toBe('submitted');
    expect(rowOf(rowFromWalletAttempt(validAttempt({ hash: `0x${'88'.repeat(32)}` }), resolution('confirmed'), withFinality)).status).toBe('confirmed');
  });
  it('never produces finalized from any current source state', () => {
    const states = Object.keys(RESOLUTION_STATE_TO_ACTIVITY) as (keyof typeof RESOLUTION_STATE_TO_ACTIVITY)[];
    for (const state of states) {
      for (const reorged of [true, false]) {
        const row = rowOf(rowFromWalletAttempt(validAttempt(), resolution(state, state === 'pending' || state === 'not-found' ? { reorged } : {}), ctx));
        expect(row.status).not.toBe('finalized');
      }
    }
    expect(rowOf(rowFromWalletAttempt(validAttempt(), undefined, ctx)).status).not.toBe('finalized');
  });
  it('accepts the optional fields', () => {
    const attempt = validAttempt({ hash: `0x${'ab'.repeat(32)}`, nonce: 0, replacements: [`0x${'99'.repeat(32)}`], txDigest: DIGEST });
    const row = rowOf(rowFromWalletAttempt(attempt, undefined, ctx));
    expect(row.txRef).toBe(`0x${'ab'.repeat(32)}`);
    expect(row.ordinal).toBe(0);
  });
  it('rejects an upper-case or 0X hash and never finalizes it', () => {
    const withFinality = context({ verifiedFinalTx: new Set([finalityKey(SEPOLIA, `0x${'ab'.repeat(32)}`)]) });
    for (const hash of [`0x${'AB'.repeat(32)}`, `0X${'ab'.repeat(32)}`]) {
      expect(rowFromWalletAttempt(validAttempt({ hash }), resolution('confirmed'), withFinality)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'hash' });
    }
  });

  describe('malformed input is rejected, never thrown, never altered', () => {
    const FIELD_CASES: readonly (readonly [string, readonly unknown[]])[] = [
      ['id', [undefined, '', 5, 'not-a-uuid', 'x'.repeat(36), '123e4567-e89b-12d3-a456-42661417400g']],
      ['key', [undefined, '0x12', 5]],
      ['chainId', [undefined, 0, -1, 1.5, Number.NaN, '1']],
      ['account', [undefined, '0x12', 5, `0x${'g'.repeat(40)}`]],
      ['kind', [undefined, 'swap', 5, '__proto__']],
      ['createdAt', [undefined, 0, -1, 1.5, Number.NaN, '5', 8_640_000_000_000_001, Infinity]],
      ['status', [undefined, 'confirmed', 5, '']],
      ['hash', ['0x12', 5, null, `0x${'z'.repeat(64)}`]],
      ['txDigest', ['0x12', 5, null]],
      ['nonce', [-1, 1.5, Number.NaN, '5', null, Number.MAX_SAFE_INTEGER + 1]],
      ['replacements', [[], 'x', [5], ['0x12'], Array.from({ length: 9 }, (_, i) => `0x${i.toString(16).repeat(64)}`), null, [TX], [`0x${'99'.repeat(32)}`, `0x${'99'.repeat(32)}`]]],
    ];
    it.each(FIELD_CASES.flatMap(([name, values]) => values.map((value) => [name, value] as const)))('rejects a bad %s: %s', (name, value) => {
      const attempt = { ...validAttempt({ nonce: 1 }), [name]: value };
      const out = rowFromWalletAttempt(attempt, undefined, ctx);
      expect(out).toMatchObject({ ok: false, reason: 'invalid-field', field: name });
    });
    it('rejects a status that contradicts the hash', () => {
      expect(rowFromWalletAttempt(validAttempt({ status: 'unknown' }), undefined, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'hash' });
      const noHash = without(validAttempt(), 'hash');
      expect(rowFromWalletAttempt(noHash, undefined, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'hash' });
      expect(rowFromWalletAttempt({ ...noHash, status: 'unknown', nonce: 1 }, undefined, ctx)).toMatchObject({ ok: false, reason: 'invalid-field', field: 'nonce' });
    });
    it('reports the source id of a rejected attempt when the id is usable', () => {
      const attempt = validAttempt();
      expect(rowFromWalletAttempt({ ...attempt, kind: 'swap' }, undefined, ctx)).toEqual({ ok: false, reason: 'invalid-field', field: 'kind', id: attempt.id });
    });
    it.each(only<unknown>([undefined, null, 5, 'attempt', [], [validAttempt()], 10n]))('rejects a non-object attempt %s', (attempt) => {
      expect(rowFromWalletAttempt(attempt, undefined, ctx)).toEqual({ ok: false, reason: 'not-an-object' });
    });
    it('does not throw on a hostile attempt or a hostile resolution', () => {
      const getter = { ...validAttempt(), get hash(): string { throw new Error('boom'); } };
      expect(rowFromWalletAttempt(getter, undefined, ctx)).toEqual({ ok: false, reason: 'unreadable' });
      const hostileResolution = { get state(): string { throw new Error('boom'); } };
      expect(rowOf(rowFromWalletAttempt(validAttempt(), hostileResolution, ctx)).status).toBe('unknown');
      const proxy = new Proxy({}, { getOwnPropertyDescriptor(): never { throw new Error('boom'); }, get(): never { throw new Error('boom'); } });
      expect(rowFromWalletAttempt(proxy, undefined, ctx)).toEqual({ ok: false, reason: 'unreadable' });
    });
    it('rejects an attempt for another account or a chain outside the scope', () => {
      const other = validAttempt({ account: `0x${'ee'.repeat(20)}` });
      expect(rowFromWalletAttempt(other, undefined, ctx)).toEqual({ ok: false, reason: 'out-of-scope', id: other.id });
      expect(rowFromWalletAttempt(validAttempt({ chainId: 1 }), undefined, ctx)).toMatchObject({ ok: false, reason: 'out-of-scope' });
      const sellerOnly = context({ scope: { sellerKeyId: SELLER, chainIds: [SEPOLIA] } });
      expect(rowFromWalletAttempt(validAttempt(), undefined, sellerOnly)).toMatchObject({ ok: false, reason: 'out-of-scope' });
    });
    it('never mutates the attempt or the resolution', () => {
      const attempt = Object.freeze(validAttempt({ nonce: 1, replacements: Object.freeze([`0x${'99'.repeat(32)}`]) }));
      const res = Object.freeze(resolution('confirmed'));
      const before = JSON.stringify([attempt, { ...res, blockNumber: 0, confirmations: 0, accountNonce: 0 }]);
      rowFromWalletAttempt(attempt, res, ctx);
      expect(JSON.stringify([attempt, { ...res, blockNumber: 0, confirmations: 0, accountNonce: 0 }])).toBe(before);
    });
  });
});

describe('partitionMapResults', () => {
  it('keeps every rejection visible instead of dropping it', () => {
    const good = validRecord();
    const results: MapResult[] = [
      rowFromReconciliationRecord(good, ctx),
      rowFromReconciliationRecord(validRecord({ amountMinorUnits: 'x' }), ctx),
      rowFromReconciliationRecord(null, ctx),
      rowFromWalletAttempt(validAttempt(), undefined, ctx),
    ];
    const out = partitionMapResults(results);
    expect(out.rows.map((r) => r.id)).toEqual([`in:${good.id}`, `out:${validAttempt().id}`]);
    expect(out.rejected).toEqual([
      { reason: 'invalid-field', field: 'amountMinorUnits', id: validRecord({ amountMinorUnits: 'x' }).id },
      { reason: 'not-an-object', field: undefined, id: undefined },
    ]);
    expect(out.rows.length + out.rejected.length).toBe(results.length);
  });
});

describe('finalityKey', () => {
  it('is chain-scoped and lowercase', () => {
    expect(finalityKey(1, `0x${'AB'.repeat(32)}`)).toBe(`1:0x${'ab'.repeat(32)}`);
    expect(finalityKey(1, TX)).not.toBe(finalityKey(2, TX));
  });
});

describe('record identity round trip (documentation of the unaltered source)', () => {
  it('maps the ids of the records it is given one to one', () => {
    const recs: ReconciliationRecord[] = [validRecord({ logIndex: 1 }), validRecord({ logIndex: 2 }), validRecord({ logIndex: 3 })];
    const rows = recs.map((r) => rowOf(rowFromReconciliationRecord(r, ctx)));
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
    expect(rows.map((r) => r.ordinal)).toEqual([1, 2, 3]);
  });
});
