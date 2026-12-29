import { describe, expect, it } from 'vitest';
import { MAX_FILTER_VALUES, MAX_INPUT_ROWS, MAX_QUERY_TEXT, applyActivityQuery, compareActivityRows, type ActivityQuery } from './query';
import { BASE_SEPOLIA, DIGEST, SEPOLIA, SEPOLIA_USDC, makeRow, mulberry32 } from './testkit.testutil';
import { MAX_ACTIVITY_ROWS, type ActivityRow } from './types';

const only = <T,>(values: readonly T[]): (readonly [T])[] => values.map((v) => [v] as const);
const hash = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const ids = (rows: readonly ActivityRow[]): string[] => rows.map((r) => r.id);
const block = (seconds: number): ActivityRow['time'] => ({ kind: 'block', seconds });
const recorded = (ms: number): ActivityRow['time'] => ({ kind: 'recorded', ms });
const UNKNOWN_TIME: ActivityRow['time'] = { kind: 'unknown' };

/** Four rows with distinct facts for filter tests. */
function fixture(): ActivityRow[] {
  return [
    makeRow({ id: 'a', direction: 'incoming', chainId: SEPOLIA, assetKey: SEPOLIA_USDC, status: 'observed', privacyMode: 'stealth', time: block(400), txRef: hash(0xaa), invoiceRef: DIGEST }),
    makeRow({ id: 'b', direction: 'outgoing', chainId: BASE_SEPOLIA, assetKey: undefined, status: 'submitted', privacyMode: 'unknown', time: recorded(300_000), txRef: hash(0xbb), invoiceRef: undefined }),
    makeRow({ id: 'c', direction: 'incoming', chainId: BASE_SEPOLIA, assetKey: 'native', status: 'pending', privacyMode: 'stealth', time: block(200), txRef: hash(0xcc), invoiceRef: undefined }),
    makeRow({ id: 'd', direction: 'outgoing', chainId: SEPOLIA, assetKey: 'native', status: 'failed', privacyMode: 'standard', time: UNKNOWN_TIME, txRef: undefined, invoiceRef: undefined }),
  ];
}

describe('review regressions', () => {
  it('orders rows that share an id and a second by their whole content, whatever the input order', () => {
    const a = makeRow({ id: 'in:x', sourceId: 'p', time: block(1_700_000_000) });
    const b = makeRow({ id: 'in:x', sourceId: 'q', time: recorded(1_700_000_000_500) });
    const c = makeRow({ id: 'in:x', sourceId: 'q', time: recorded(1_700_000_000_500), fee: { kind: 'not-recorded' } });
    const all = [a, b, c];
    const expected = ids(applyActivityQuery(all, {}).rows);
    const sources = (rows: readonly ActivityRow[]): string => rows.map((r) => `${r.sourceId}|${r.time.kind}|${r.fee.kind}`).join(' ');
    const reference = sources(applyActivityQuery(all, {}).rows);
    for (const perm of [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]]) {
      expect(ids(applyActivityQuery(perm, {}).rows)).toEqual(expected);
      expect(sources(applyActivityQuery(perm, {}).rows)).toBe(reference);
    }
  });
  it('breaks a content tie the same way whatever the key order of the row objects', () => {
    const x = makeRow({ id: 'in:z', sourceId: 'm' });
    const reordered = Object.fromEntries(Object.entries(x).reverse()) as unknown as ActivityRow;
    expect(compareActivityRows(x, reordered)).toBe(0);
    expect(compareActivityRows(reordered, x)).toBe(0);
  });
  it('sorts by the millisecond: the later of two recordings in one second comes first', () => {
    const early = makeRow({ id: 'in:e', time: recorded(1_700_000_000_100), txRef: hash(1) });
    const late = makeRow({ id: 'in:l', time: recorded(1_700_000_000_900), txRef: hash(9) });
    expect(ids(applyActivityQuery([early, late], {}).rows)).toEqual(['in:l', 'in:e']);
    expect(ids(applyActivityQuery([late, early], {}).rows)).toEqual(['in:l', 'in:e']);
    expect(ids(applyActivityQuery([late, early], {}, { order: 'oldest-first' }).rows)).toEqual(['in:e', 'in:l']);
  });
  it('refuses a fractional date bound instead of rounding it', () => {
    for (const dateRange of [{ fromSeconds: 1_700_000_000.5 }, { toSeconds: 0.5 }, { fromSeconds: Number.MAX_SAFE_INTEGER + 2 }]) {
      expect(applyActivityQuery(fixture(), { dateRange })).toMatchObject({ issue: 'invalid-date-range', rows: [] });
    }
  });
  it('places a row by its whole second', () => {
    const r = makeRow({ id: 'in:s', time: recorded(1_700_000_000_999) });
    expect(applyActivityQuery([r], { dateRange: { fromSeconds: 1_700_000_000, toSeconds: 1_700_000_000 } }).matchedCount).toBe(1);
    expect(applyActivityQuery([r], { dateRange: { fromSeconds: 1_700_000_001 } }).matchedCount).toBe(0);
  });
  it('counts a row as excluded only when that limitation alone keeps it out', () => {
    const noAssetNoTime = makeRow({ id: 'in:n', assetKey: undefined, time: UNKNOWN_TIME });
    const out = applyActivityQuery([noAssetNoTime], { assets: ['native'], dateRange: { fromSeconds: 0 } });
    expect(out).toMatchObject({ matchedCount: 0, excludedUnknownAsset: 0, excludedUnknownTime: 0, excludedOtherClock: 0 });
    // Removing the asset filter alone would not show it, nor would removing the range alone: neither count may claim it.
    const noAsset = makeRow({ id: 'in:a', assetKey: undefined, time: block(10) });
    expect(applyActivityQuery([noAsset], { assets: ['native'], dateRange: { fromSeconds: 0 } }).excludedUnknownAsset).toBe(1);
    expect(applyActivityQuery([noAsset], { assets: ['native'], dateRange: { fromSeconds: 100 } }).excludedUnknownAsset).toBe(0);
    const wrongClock = makeRow({ id: 'in:c', time: block(10) });
    expect(applyActivityQuery([wrongClock], { dateRange: { fromSeconds: 100 } }, { dateClock: 'recorded' }).excludedOtherClock).toBe(0);
    expect(applyActivityQuery([wrongClock], { dateRange: { fromSeconds: 0 } }, { dateClock: 'recorded' }).excludedOtherClock).toBe(1);
  });
});

describe('empty states', () => {
  it('reports an empty history, not "no matches", when there are no rows', () => {
    const out = applyActivityQuery([], {});
    expect(out).toMatchObject({ rows: [], totalCount: 0, matchedCount: 0, emptyKind: 'empty-history', issue: null });
    expect(applyActivityQuery([], { text: 'abc' }).emptyKind).toBe('empty-history');
  });
  it('reports no matches when rows exist but the query excludes them all', () => {
    const out = applyActivityQuery(fixture(), { text: 'ffff' });
    expect(out).toMatchObject({ rows: [], totalCount: 4, matchedCount: 0, emptyKind: 'no-matches', issue: null });
  });
  it('reports neither when something matches', () => {
    expect(applyActivityQuery(fixture(), {}).emptyKind).toBeNull();
  });
});

describe('sorting', () => {
  it('is newest first by default, with known times before unknown ones', () => {
    expect(ids(applyActivityQuery(fixture(), {}).rows)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('can be oldest first, still with unknown times last', () => {
    expect(ids(applyActivityQuery(fixture(), {}, { order: 'oldest-first' }).rows)).toEqual(['c', 'b', 'a', 'd']);
  });
  it('orders a device-recorded time and a block time on one unix-seconds axis', () => {
    const rows = [makeRow({ id: 'x', time: block(1_700_000_000) }), makeRow({ id: 'y', time: recorded(1_700_000_001_999) })];
    expect(ids(applyActivityQuery(rows, {}).rows)).toEqual(['y', 'x']);
  });
  it('breaks ties by chain, then transaction, then ordinal, then id', () => {
    const t = block(500);
    const rows = [
      makeRow({ id: 'k5', time: t, chainId: 2, txRef: hash(1), ordinal: 0 }),
      makeRow({ id: 'k4', time: t, chainId: 1, txRef: undefined, ordinal: 0 }),
      makeRow({ id: 'k3', time: t, chainId: 1, txRef: hash(2), ordinal: 5 }),
      makeRow({ id: 'k2b', time: t, chainId: 1, txRef: hash(1), ordinal: 2 }),
      makeRow({ id: 'k2a', time: t, chainId: 1, txRef: hash(1), ordinal: 2 }),
      makeRow({ id: 'k1', time: t, chainId: 1, txRef: hash(1), ordinal: 1 }),
      makeRow({ id: 'k0', time: t, chainId: 1, txRef: hash(1), ordinal: undefined }),
    ];
    expect(ids(applyActivityQuery(rows, {}).rows)).toEqual(['k1', 'k2a', 'k2b', 'k0', 'k3', 'k4', 'k5']);
  });
  it('treats a non-finite time as unknown instead of corrupting the order', () => {
    const rows = [makeRow({ id: 'nan', time: block(Number.NaN) }), makeRow({ id: 'ok', time: block(5) }), makeRow({ id: 'inf', time: recorded(Infinity) })];
    expect(ids(applyActivityQuery(rows, {}).rows)).toEqual(['ok', 'inf', 'nan']);
  });
  it('does not mutate the input array or its rows', () => {
    const rows = Object.freeze(fixture().map((r) => Object.freeze(r)));
    const before = ids(rows);
    applyActivityQuery(rows, { directions: ['incoming'] });
    expect(ids(rows)).toEqual(before);
  });

  describe('total order', () => {
    function randomRows(seed: number, n: number): ActivityRow[] {
      const rand = mulberry32(seed);
      const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
      return Array.from({ length: n }, (_, i) => makeRow({
        id: `r${String(i)}`, chainId: pick([1, 2, 3]), txRef: pick([undefined, hash(1), hash(2), hash(3)]), ordinal: pick([undefined, 0, 1, 2]),
        time: pick([UNKNOWN_TIME, block(10), block(20), recorded(10_000), recorded(20_999)]), direction: pick(['incoming', 'outgoing'] as const),
        status: pick(['observed', 'pending', 'unknown'] as const),
      }));
    }
    it.each([['newest-first'], ['oldest-first']] as const)('is a strict total order on rows with distinct ids (%s)', (order) => {
      const rows = randomRows(0xc0ffee, 36);
      for (const a of rows) {
        expect(compareActivityRows(a, a, order)).toBe(0);
        for (const b of rows) {
          const ab = compareActivityRows(a, b, order);
          const ba = compareActivityRows(b, a, order);
          expect(Math.sign(ab) + Math.sign(ba)).toBe(0);
          if (a !== b) expect(ab).not.toBe(0);
          for (const c of rows) {
            if (ab < 0 && compareActivityRows(b, c, order) < 0) expect(compareActivityRows(a, c, order)).toBeLessThan(0);
          }
        }
      }
    });
    it('gives the same output for every permutation of the input', () => {
      const rows = randomRows(0xbeef, 60);
      const expected = ids(applyActivityQuery(rows, {}).rows);
      const rand = mulberry32(7);
      for (let round = 0; round < 40; round += 1) {
        const shuffled = [...rows];
        for (let i = shuffled.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rand() * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j] as ActivityRow, shuffled[i] as ActivityRow];
        }
        expect(ids(applyActivityQuery(shuffled, {}).rows)).toEqual(expected);
      }
    });
    it('is permutation-stable even for rows that share an id but differ in content', () => {
      const dup = [
        makeRow({ id: 'same', status: 'pending', time: block(5) }), makeRow({ id: 'same', status: 'observed', time: block(5) }),
        makeRow({ id: 'same', status: 'observed', time: block(5), amount: { kind: 'unknown-asset', minorUnits: 9n, raw: '9' } }),
        makeRow({ id: 'same', status: 'observed', time: block(5), amount: { kind: 'unknown-asset', minorUnits: 3n, raw: '3' }, assetKey: undefined, direction: 'outgoing', kind: 'approval', invoiceRef: DIGEST, privacyMode: 'unknown', verification: 'none', scopeKey: 'other' }),
      ];
      const key = (rows: readonly ActivityRow[]): string => rows.map((r) => `${r.status}|${r.direction}|${r.amount.kind === 'unknown-asset' ? r.amount.raw : '-'}`).join(',');
      const expected = key(applyActivityQuery(dup, {}).rows);
      for (const perm of [[0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]]) {
        expect(key(applyActivityQuery(perm.map((i) => dup[i] as ActivityRow), {}).rows)).toBe(expected);
      }
    });
  });
});

describe('filters', () => {
  it('filters by direction', () => {
    expect(ids(applyActivityQuery(fixture(), { directions: ['outgoing'] }).rows)).toEqual(['b', 'd']);
  });
  it('filters by chain', () => {
    expect(ids(applyActivityQuery(fixture(), { chainIds: [BASE_SEPOLIA] }).rows)).toEqual(['b', 'c']);
  });
  it('filters by status and privacy mode', () => {
    expect(ids(applyActivityQuery(fixture(), { statuses: ['pending', 'failed'] }).rows)).toEqual(['c', 'd']);
    expect(ids(applyActivityQuery(fixture(), { privacyModes: ['stealth'] }).rows)).toEqual(['a', 'c']);
    expect(ids(applyActivityQuery(fixture(), { privacyModes: ['unknown'] }).rows)).toEqual(['b']);
  });
  it('filters by asset, case-insensitively, and never matches a row with no recorded asset', () => {
    expect(ids(applyActivityQuery(fixture(), { assets: [SEPOLIA_USDC.toUpperCase().replace('0X', '0x')] }).rows)).toEqual(['a']);
    expect(ids(applyActivityQuery(fixture(), { assets: ['native'] }).rows)).toEqual(['c', 'd']);
    expect(ids(applyActivityQuery(fixture(), { assets: ['NATIVE', SEPOLIA_USDC] }).rows)).toEqual(['a', 'c', 'd']);
  });
  it('combines filters with AND', () => {
    expect(ids(applyActivityQuery(fixture(), { directions: ['incoming'], chainIds: [BASE_SEPOLIA], statuses: ['pending'] }).rows)).toEqual(['c']);
    expect(applyActivityQuery(fixture(), { directions: ['incoming'], chainIds: [999] }).emptyKind).toBe('no-matches');
  });
  it('treats an empty filter list as no filter, and a valid value nobody has as matching nothing', () => {
    expect(applyActivityQuery(fixture(), { directions: [], assets: [], chainIds: [], statuses: [], privacyModes: [] }).matchedCount).toBe(4);
    expect(applyActivityQuery(fixture(), { statuses: ['finalized'] })).toMatchObject({ matchedCount: 0, emptyKind: 'no-matches', issue: null });
  });
  it.each([
    ['status', { statuses: ['bogus'] }], ['direction', { directions: ['sideways'] }], ['privacy mode', { privacyModes: ['public'] }],
    ['asset', { assets: ['ETH'] }], ['asset address', { assets: [`0x${'g'.repeat(40)}`] }], ['chain id float', { chainIds: [1.5] }],
    ['chain id NaN', { chainIds: [Number.NaN] }], ['chain id zero', { chainIds: [0] }], ['chain id negative', { chainIds: [-1] }],
  ] as const)('refuses an unknown %s as a malformed query, not as an empty history', (_name, query) => {
    expect(applyActivityQuery(fixture(), query as unknown as ActivityQuery)).toMatchObject({ rows: [], emptyKind: null, issue: 'invalid-query', totalCount: 4 });
  });
  it('an undefined query is no query', () => {
    expect(applyActivityQuery(fixture(), undefined as unknown as ActivityQuery).matchedCount).toBe(4);
  });
  it('accounts for rows excluded because their asset is not recorded, only when they passed every other filter', () => {
    const out = applyActivityQuery(fixture(), { assets: ['native'], directions: ['outgoing'] });
    expect(ids(out.rows)).toEqual(['d']);
    expect(out.excludedUnknownAsset).toBe(1);
    expect(applyActivityQuery(fixture(), { assets: ['native'], directions: ['incoming'] }).excludedUnknownAsset).toBe(0);
    expect(applyActivityQuery(fixture(), {}).excludedUnknownAsset).toBe(0);
  });
});

describe('date range', () => {
  it('includes both bounds, and excludes rows with unknown time while counting them', () => {
    const out = applyActivityQuery(fixture(), { dateRange: { fromSeconds: 200, toSeconds: 400 } });
    expect(ids(out.rows)).toEqual(['a', 'b', 'c']);
    expect(out.excludedUnknownTime).toBe(1);
    expect(out.matchedCount).toBe(3);
  });
  it('supports a lower bound only and an upper bound only', () => {
    expect(ids(applyActivityQuery(fixture(), { dateRange: { fromSeconds: 301 } }).rows)).toEqual(['a']);
    expect(ids(applyActivityQuery(fixture(), { dateRange: { toSeconds: 299 } }).rows)).toEqual(['c']);
    expect(applyActivityQuery(fixture(), { dateRange: { toSeconds: 299 } }).excludedUnknownTime).toBe(1);
  });
  it('never includes an unknown-time row in a date range, even a very wide one', () => {
    const out = applyActivityQuery(fixture(), { dateRange: { fromSeconds: -1e15, toSeconds: 1e15 } });
    expect(ids(out.rows)).not.toContain('d');
    expect(out.excludedUnknownTime).toBe(1);
  });
  it('does not count an unknown-time row that another filter already excluded', () => {
    const out = applyActivityQuery(fixture(), { directions: ['incoming'], dateRange: { fromSeconds: 0 } });
    expect(out.excludedUnknownTime).toBe(0);
  });
  it('an empty range object is no range and excludes nothing', () => {
    const out = applyActivityQuery(fixture(), { dateRange: {} });
    expect(out.matchedCount).toBe(4);
    expect(out.excludedUnknownTime).toBe(0);
  });
  it('can be restricted to one clock; rows on the other clock are counted, not silently included', () => {
    const block200 = applyActivityQuery(fixture(), { dateRange: { fromSeconds: 0, toSeconds: 1000 } }, { dateClock: 'block' });
    expect(ids(block200.rows)).toEqual(['a', 'c']);
    expect(block200.excludedOtherClock).toBe(1);
    expect(block200.excludedUnknownTime).toBe(1);
    const rec = applyActivityQuery(fixture(), { dateRange: { fromSeconds: 0, toSeconds: 1000 } }, { dateClock: 'recorded' });
    expect(ids(rec.rows)).toEqual(['b']);
    expect(rec.excludedOtherClock).toBe(2);
    expect(applyActivityQuery(fixture(), { dateRange: { fromSeconds: 0 } }).excludedOtherClock).toBe(0);
  });
  it('floors a recorded millisecond time to seconds', () => {
    const rows = [makeRow({ id: 'r', time: recorded(300_999) })];
    expect(applyActivityQuery(rows, { dateRange: { fromSeconds: 300, toSeconds: 300 } }).matchedCount).toBe(1);
    expect(applyActivityQuery(rows, { dateRange: { fromSeconds: 301 } }).matchedCount).toBe(0);
  });
  it.each(only<unknown>([
    { fromSeconds: 10, toSeconds: 5 }, { fromSeconds: Number.NaN }, { toSeconds: Infinity }, { fromSeconds: '5' }, { toSeconds: null }, 5, 'x', null, [],
  ]))('fails closed with an issue for the invalid range %s', (dateRange) => {
    const out = applyActivityQuery(fixture(), { dateRange: dateRange as never });
    expect(out).toMatchObject({ rows: [], matchedCount: 0, emptyKind: null, issue: 'invalid-date-range' });
  });
});

describe('text search', () => {
  const rows = (): ActivityRow[] => fixture();
  it('matches a transaction hash by prefix or any substring, with or without 0x, case-insensitively', () => {
    const full = hash(0xaa);
    for (const text of [full, full.toUpperCase().replace('0X', '0x'), full.slice(2), full.slice(0, 20), full.slice(2, 20), full.slice(-6), '  aa  ', 'AA']) {
      expect(ids(applyActivityQuery(rows(), { text }).rows)).toContain('a');
    }
    expect(ids(applyActivityQuery(rows(), { text: 'bb' }).rows)).toEqual(['b']);
  });
  it('matches an invoice digest the same way', () => {
    expect(ids(applyActivityQuery(rows(), { text: DIGEST }).rows)).toEqual(['a']);
    expect(ids(applyActivityQuery(rows(), { text: DIGEST.slice(2, 12) }).rows)).toEqual(['a']);
    expect(ids(applyActivityQuery(rows(), { text: '0x3333' }).rows)).toEqual(['a']);
  });
  it('an empty, blank or bare 0x query is no text filter', () => {
    for (const text of ['', '   ', '0x', '0X', ' 0x ']) expect(applyActivityQuery(rows(), { text }).matchedCount).toBe(4);
  });
  it('is literal: no wildcards, no regular expressions, no surprises', () => {
    for (const text of ['*', '?', '%', '_', '.', '.*', '^', '$', '[a-f]', '(a+)+$', '\\d', 'a|b', 'a b', 'a\na', '0x0xaa', 'x', String.fromCharCode(0, 7, 27)]) {
      const out = applyActivityQuery(rows(), { text });
      expect(out.issue).toBeNull();
      expect(out.matchedCount).toBe(0);
    }
  });
  it('does not search other fields (no id, address, amount or status text)', () => {
    for (const text of ['incoming', 'observed', 'native', 'row', 'sepolia']) expect(applyActivityQuery(rows(), { text }).matchedCount).toBe(0);
  });
  it('rows without a transaction or invoice reference never match a non-empty needle', () => {
    expect(ids(applyActivityQuery(rows(), { text: 'dd' }).rows)).toEqual([]);
  });
  it('bounds the query length', () => {
    const exact = 'a'.repeat(MAX_QUERY_TEXT);
    expect(applyActivityQuery(rows(), { text: exact }).issue).toBeNull();
    const long = applyActivityQuery(rows(), { text: `${exact}a` });
    expect(long).toMatchObject({ rows: [], matchedCount: 0, emptyKind: null, issue: 'text-too-long' });
    expect(applyActivityQuery(rows(), { text: 'a'.repeat(100_000) }).issue).toBe('text-too-long');
  });
  it('a 66 character hash with 0x is within the bound', () => {
    expect(MAX_QUERY_TEXT).toBeGreaterThanOrEqual(66);
    expect(applyActivityQuery(rows(), { text: hash(0xaa) }).issue).toBeNull();
  });
});

describe('invalid queries fail closed', () => {
  it.each(only<unknown>([5, 'text', true, null, [], [{ text: 'a' }]]))('rejects the non-object query %s', (query) => {
    expect(applyActivityQuery(fixture(), query as ActivityQuery)).toMatchObject({ rows: [], matchedCount: 0, emptyKind: null, issue: 'invalid-query', totalCount: 4 });
  });
  it.each([
    ['directions', 'incoming'], ['directions', {}], ['assets', 5], ['chainIds', 1], ['statuses', 'pending'], ['privacyModes', null],
    ['directions', [5]], ['assets', [5]], ['chainIds', ['1']], ['statuses', [{}]], ['privacyModes', [null]], ['text', 5], ['text', ['a']], ['text', null],
    ['assets', Array.from({ length: MAX_FILTER_VALUES + 1 }, (_, i) => `a${String(i)}`)], ['chainIds', Array.from({ length: MAX_FILTER_VALUES + 1 }, (_, i) => i + 1)],
  ])('rejects %s = %s', (key, value) => {
    const out = applyActivityQuery(fixture(), { [key]: value });
    expect(out).toMatchObject({ rows: [], matchedCount: 0, issue: 'invalid-query' });
  });
  it('accepts exactly the maximum number of filter values', () => {
    const chainIds = Array.from({ length: MAX_FILTER_VALUES }, (_, i) => i + 1);
    expect(applyActivityQuery(fixture(), { chainIds }).issue).toBeNull();
  });
  it('does not throw on a hostile query object', () => {
    const getter = { get text(): string { throw new Error('boom'); } };
    expect(applyActivityQuery(fixture(), getter as unknown as ActivityQuery).issue).toBe('invalid-query');
    const proxy = new Proxy({}, { get(): never { throw new Error('boom'); }, has(): never { throw new Error('boom'); } });
    expect(applyActivityQuery(fixture(), proxy).issue).toBe('invalid-query');
  });
  it('reports an empty history for an invalid query only through the issue, not the empty kind', () => {
    expect(applyActivityQuery([], { text: 'a'.repeat(500) })).toMatchObject({ emptyKind: null, issue: 'text-too-long', totalCount: 0 });
  });
});

describe('bounds', () => {
  const many = (n: number): ActivityRow[] => Array.from({ length: n }, (_, i) => makeRow({ id: `r${String(i)}`, txRef: hash(i), time: block(i) }));
  it('truncates explicitly at maxRows, newest first', () => {
    const out = applyActivityQuery(many(10), {}, { maxRows: 3 });
    expect(ids(out.rows)).toEqual(['r9', 'r8', 'r7']);
    expect(out).toMatchObject({ truncated: true, truncatedCount: 7, matchedCount: 10, totalCount: 10 });
  });
  it('does not report truncation at exactly maxRows', () => {
    expect(applyActivityQuery(many(3), {}, { maxRows: 3 })).toMatchObject({ truncated: false, truncatedCount: 0 });
  });
  it('defaults to the documented row bound', () => {
    const out = applyActivityQuery(many(MAX_ACTIVITY_ROWS + 5), {});
    expect(out.rows).toHaveLength(MAX_ACTIVITY_ROWS);
    expect(out).toMatchObject({ truncated: true, truncatedCount: 5, matchedCount: MAX_ACTIVITY_ROWS + 5 });
  });
  it('refuses an input beyond the hard bound, with an issue', () => {
    const rows = Array.from({ length: MAX_INPUT_ROWS + 1 }, () => makeRow());
    expect(applyActivityQuery(rows, {})).toMatchObject({ rows: [], issue: 'input-too-large', emptyKind: null, totalCount: MAX_INPUT_ROWS + 1 });
  });
  it.each(only<unknown>([0, -1, 1.5, Number.NaN, MAX_ACTIVITY_ROWS + 1, '5', null, Infinity]))('rejects maxRows %s', (maxRows) => {
    expect(applyActivityQuery(fixture(), {}, { maxRows: maxRows as number })).toMatchObject({ rows: [], issue: 'invalid-options' });
  });
  it.each(only<unknown>(['sideways', 5, null]))('rejects an unknown order or date clock %s', (value) => {
    expect(applyActivityQuery(fixture(), {}, { order: value as never }).issue).toBe('invalid-options');
    expect(applyActivityQuery(fixture(), {}, { dateClock: value as never }).issue).toBe('invalid-options');
  });
  it('rejects rows that are not an array', () => {
    expect(applyActivityQuery('rows' as never, {})).toMatchObject({ rows: [], totalCount: 0, emptyKind: null, issue: 'invalid-rows' });
  });
});
