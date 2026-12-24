import { describe, expect, it } from 'vitest';
import {
  MAX_SCOPE_CHAINS, ScopeMismatchError, acceptSnapshot, assertSameScope, emptySnapshot, parseScope, scopeKey, switchScope,
  type HistorySnapshot,
} from './scope';
import { makeRow } from './testkit.testutil';
import { MAX_ACTIVITY_ROWS, type ActivityRow } from './types';

const SELLER = 'ab'.repeat(32);
const ACCOUNT = `0x${'cd'.repeat(20)}`;
const OTHER_ACCOUNT = `0x${'ef'.repeat(20)}`;

/** `it.each` spreads array items into arguments; wrap every case so arrays are passed as values. */
const only = <T,>(values: readonly T[]): (readonly [T])[] => values.map((v) => [v] as const);
const rowIn = (key: string, id = 'in:1'): ActivityRow => makeRow({ id, sourceId: id.slice(3), scopeKey: key });
const snap = (key: string, generation: number, rows: readonly ActivityRow[] = []): HistorySnapshot => ({ scopeKey: key, generation, rows });

describe('parseScope / scopeKey', () => {
  it('lowercases identifiers and sorts and dedupes the chain set', () => {
    const out = parseScope({ sellerKeyId: SELLER.toUpperCase(), account: ACCOUNT.toUpperCase().replace('0X', '0x'), chainIds: [84532, 11155111, 84532] });
    expect(out).toEqual({
      ok: true,
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainIds: [84532, 11155111], key: `v1|s=${SELLER}|a=${ACCOUNT}|c=84532,11155111` },
    });
  });
  it('accepts a seller-only or an account-only scope', () => {
    expect(scopeKey({ sellerKeyId: SELLER, chainIds: [1] })).toBe(`v1|s=${SELLER}|a=|c=1`);
    expect(scopeKey({ account: ACCOUNT, chainIds: [1] })).toBe(`v1|s=|a=${ACCOUNT}|c=1`);
  });
  it('is order-insensitive in the chain set and distinct for any different input', () => {
    const base = scopeKey({ account: ACCOUNT, chainIds: [1, 10] });
    expect(scopeKey({ account: ACCOUNT, chainIds: [10, 1] })).toBe(base);
    const others = [
      scopeKey({ account: OTHER_ACCOUNT, chainIds: [1, 10] }), scopeKey({ account: ACCOUNT, chainIds: [1] }),
      scopeKey({ account: ACCOUNT, chainIds: [1, 10, 11] }), scopeKey({ sellerKeyId: SELLER, chainIds: [1, 10] }),
      scopeKey({ sellerKeyId: SELLER, account: ACCOUNT, chainIds: [1, 10] }),
    ];
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
  });
  it('a seller id and an account never produce the same key', () => {
    expect(scopeKey({ sellerKeyId: 'ab'.repeat(32), chainIds: [1] })).not.toBe(scopeKey({ account: `0x${'ab'.repeat(20)}`, chainIds: [1] }));
  });
  it.each(only<unknown>([null, undefined, 5, 'x', true, [], 10n, Symbol('s')]))('rejects a non-object scope %s', (value) => {
    expect(parseScope(value)).toEqual({ ok: false, reason: 'not-an-object' });
    expect(scopeKey(value)).toBeUndefined();
  });
  it('requires an owner', () => {
    expect(parseScope({ chainIds: [1] })).toEqual({ ok: false, reason: 'no-owner' });
  });
  it.each(only<unknown>(['', 'ab', 'zz'.repeat(32), 'ab'.repeat(33), 5, null, ['ab'.repeat(32)]]))('rejects seller key id %s', (sellerKeyId) => {
    expect(parseScope({ sellerKeyId, chainIds: [1] })).toEqual({ ok: false, reason: 'invalid-seller-key' });
  });
  it.each(only<unknown>(['', '0x', `0x${'a'.repeat(39)}`, `0x${'g'.repeat(40)}`, 'cd'.repeat(20), 5, null, [ACCOUNT]]))('rejects account %s', (account) => {
    expect(parseScope({ account, chainIds: [1] })).toEqual({ ok: false, reason: 'invalid-account' });
  });
  it.each([
    [undefined], [[]], ['1'], [{}], [[0]], [[-1]], [[1.5]], [[Number.NaN]], [['1']], [[Infinity]], [[Number.MAX_SAFE_INTEGER + 1]], [[null]],
    [Array.from({ length: MAX_SCOPE_CHAINS + 1 }, (_, i) => i + 1)],
  ])('rejects chain ids %s', (chainIds) => {
    expect(parseScope({ account: ACCOUNT, chainIds })).toEqual({ ok: false, reason: 'invalid-chain-ids' });
  });
  it('accepts exactly the maximum number of chains', () => {
    const chainIds = Array.from({ length: MAX_SCOPE_CHAINS }, (_, i) => i + 1);
    expect(parseScope({ account: ACCOUNT, chainIds }).ok).toBe(true);
  });
  it('does not throw on a hostile object', () => {
    const hostile = { get account(): string { throw new Error('boom'); }, chainIds: [1] };
    expect(parseScope(hostile)).toEqual({ ok: false, reason: 'unreadable' });
    expect(parseScope(new Proxy({}, { get(): never { throw new Error('boom'); } }))).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('assertSameScope', () => {
  const key = scopeKey({ account: ACCOUNT, chainIds: [1] }) as string;
  it('passes for an identical key', () => {
    expect(() => { assertSameScope(key, key); }).not.toThrow();
  });
  it('throws a typed error for a different or non-string key, without leaking either key', () => {
    const other = scopeKey({ account: OTHER_ACCOUNT, chainIds: [1] }) as string;
    expect(() => { assertSameScope(key, other); }).toThrow(ScopeMismatchError);
    try { assertSameScope(key, other); } catch (e) {
      expect(e).toBeInstanceOf(ScopeMismatchError);
      expect((e as Error).name).toBe('ScopeMismatchError');
      expect((e as Error).message).not.toContain(ACCOUNT);
      expect((e as Error).message).not.toContain(OTHER_ACCOUNT);
    }
    expect(() => { assertSameScope(key, undefined as unknown as string); }).toThrow(ScopeMismatchError);
    expect(() => { assertSameScope(key, `${key} `); }).toThrow(ScopeMismatchError);
  });
});

describe('acceptSnapshot', () => {
  const A = scopeKey({ account: ACCOUNT, chainIds: [1] }) as string;
  const B = scopeKey({ account: OTHER_ACCOUNT, chainIds: [1] }) as string;

  it('accepts a newer snapshot of the same scope', () => {
    const incoming = snap(A, 5, [rowIn(A)]);
    expect(acceptSnapshot(snap(A, 4), incoming)).toEqual({ accepted: true, snapshot: incoming });
  });
  it('rejects a stale or equal generation', () => {
    expect(acceptSnapshot(snap(A, 5), snap(A, 4))).toEqual({ accepted: false, reason: 'stale-generation' });
    expect(acceptSnapshot(snap(A, 5), snap(A, 5))).toEqual({ accepted: false, reason: 'stale-generation' });
    expect(acceptSnapshot(snap(A, 5), snap(A, 0))).toEqual({ accepted: false, reason: 'stale-generation' });
  });
  it('rejects another scope even with a higher generation, so a late result never shows another account', () => {
    expect(acceptSnapshot(snap(A, 5), snap(B, 99, [rowIn(B)]))).toEqual({ accepted: false, reason: 'scope-mismatch' });
  });
  it('rejects a snapshot whose rows carry another scope key', () => {
    expect(acceptSnapshot(snap(A, 1), snap(A, 2, [rowIn(A, 'in:1'), rowIn(B, 'in:2')]))).toEqual({ accepted: false, reason: 'row-scope-mismatch' });
  });
  it('rejects too many rows', () => {
    const rows = Array.from({ length: MAX_ACTIVITY_ROWS + 1 }, (_, i) => rowIn(A, `in:${String(i)}`));
    expect(acceptSnapshot(snap(A, 1), snap(A, 2, rows))).toEqual({ accepted: false, reason: 'too-many-rows' });
    expect(acceptSnapshot(snap(A, 1), snap(A, 2, rows.slice(0, MAX_ACTIVITY_ROWS))).accepted).toBe(true);
  });
  it.each(only<unknown>([
    null, undefined, 5, 'x', [], {}, { scopeKey: A }, { scopeKey: A, generation: 2 }, { scopeKey: A, generation: 2, rows: 'no' },
    { scopeKey: 5, generation: 2, rows: [] }, { scopeKey: A, generation: -1, rows: [] }, { scopeKey: A, generation: 1.5, rows: [] },
    { scopeKey: A, generation: Number.NaN, rows: [] }, { scopeKey: A, generation: '2', rows: [] },
    { scopeKey: A, generation: Number.MAX_SAFE_INTEGER + 1, rows: [] },
    { scopeKey: A, generation: 2, rows: [null] }, { scopeKey: A, generation: 2, rows: ['row'] }, { scopeKey: A, generation: 2, rows: [{}] },
    { scopeKey: A, generation: 2, rows: [{ scopeKey: A }] }, { scopeKey: A, generation: 2, rows: [{ id: 'in:1', scopeKey: A }] },
    { scopeKey: A, generation: 2, rows: [() => 1] }, { scopeKey: A, generation: 2, rows: [Symbol('row')] },
    { scopeKey: A, generation: 2, rows: [{ ...makeRow({ scopeKey: A }), status: 'bogus' }] },
  ]))('rejects a malformed snapshot %s', (incoming) => {
    expect(acceptSnapshot(snap(A, 0), incoming)).toEqual({ accepted: false, reason: 'invalid-snapshot' });
  });
  it('does not throw on a hostile snapshot', () => {
    const hostile = { scopeKey: A, get generation(): number { throw new Error('boom'); }, rows: [] };
    expect(acceptSnapshot(snap(A, 0), hostile)).toEqual({ accepted: false, reason: 'invalid-snapshot' });
    const rowThrows = { scopeKey: A, generation: 3, rows: [{ get scopeKey(): string { throw new Error('boom'); } }] };
    expect(acceptSnapshot(snap(A, 0), rowThrows)).toEqual({ accepted: false, reason: 'invalid-snapshot' });
  });
  it('keeps its own frozen copy: a producer that keeps the array or a row cannot change what was accepted', () => {
    const rows = [rowIn(A, 'in:1')];
    const result = acceptSnapshot(snap(A, 1), snap(A, 2, rows));
    if (!result.accepted) throw new Error('expected accepted');
    rows.push(rowIn(B, 'in:2'));
    (rows[0] as { scopeKey: string }).scopeKey = B;
    expect(result.snapshot.rows).toHaveLength(1);
    expect(result.snapshot.rows[0]?.scopeKey).toBe(A);
    expect(Object.isFrozen(result.snapshot)).toBe(false);
    expect(Object.isFrozen(result.snapshot.rows)).toBe(true);
    expect(Object.isFrozen(result.snapshot.rows[0])).toBe(true);
    expect(Object.isFrozen(result.snapshot.rows[0]?.amount)).toBe(true);
    expect(() => { (result.snapshot.rows as ActivityRow[]).push(rowIn(B)); }).toThrow(TypeError);
  });
  it('reads a getter-backed scopeKey once, into the copy, so a getter that changes its answer cannot split check from use', () => {
    let reads = 0;
    const row = Object.defineProperties({ ...rowIn(A) }, { scopeKey: { enumerable: true, get(): string { reads += 1; return reads === 1 ? A : B; } } });
    const result = acceptSnapshot(snap(A, 1), snap(A, 2, [row as ActivityRow]));
    expect(result.accepted).toBe(true);
    expect(reads).toBe(1);
    if (result.accepted) expect(result.snapshot.rows[0]?.scopeKey).toBe(A);
    expect(reads).toBe(1);
  });
  it('rejects, not throws, when the copy itself is hostile', () => {
    const row = Object.defineProperties({ ...rowIn(A) }, { scopeKey: { enumerable: true, get(): never { throw new Error('boom'); } } });
    expect(acceptSnapshot(snap(A, 1), snap(A, 2, [row as ActivityRow]))).toEqual({ accepted: false, reason: 'invalid-snapshot' });
  });
  it('rejects a Proxy row or array it cannot copy', () => {
    expect(acceptSnapshot(snap(A, 1), snap(A, 2, [new Proxy(rowIn(A), {}) as ActivityRow]))).toEqual({ accepted: false, reason: 'invalid-snapshot' });
    expect(acceptSnapshot(snap(A, 1), { scopeKey: A, generation: 2, rows: new Proxy([rowIn(A)], {}) })).toEqual({ accepted: false, reason: 'invalid-snapshot' });
  });
  it('never mutates the current snapshot or the incoming one', () => {
    const current = Object.freeze(snap(A, 1, Object.freeze([rowIn(A)])));
    const incoming = Object.freeze(snap(A, 2, Object.freeze([rowIn(A, 'in:9')])));
    expect(acceptSnapshot(current, incoming).accepted).toBe(true);
    expect(current.generation).toBe(1);
  });
});

describe('emptySnapshot / switchScope', () => {
  const A = scopeKey({ account: ACCOUNT, chainIds: [1] }) as string;
  const B = scopeKey({ account: OTHER_ACCOUNT, chainIds: [1] }) as string;
  it('creates an empty snapshot', () => {
    expect(emptySnapshot(A, 0)).toEqual({ scopeKey: A, generation: 0, rows: [] });
  });
  it('switches scope only with a newer generation and clears the rows', () => {
    const shown = snap(A, 3, [rowIn(A)]);
    expect(switchScope(shown, B, 4)).toEqual({ accepted: true, snapshot: { scopeKey: B, generation: 4, rows: [] } });
    expect(switchScope(shown, B, 3)).toEqual({ accepted: false, reason: 'stale-generation' });
    expect(switchScope(shown, B, 2)).toEqual({ accepted: false, reason: 'stale-generation' });
  });
  it.each([['', 4], [5, 4], [null, 4], ['x'.repeat(2000), 4], [B, -1], [B, 1.5], [B, Number.NaN], [B, '4'], [B, undefined]])(
    'rejects a malformed switch %s %s', (key, generation) => {
      expect(switchScope(snap(A, 3), key, generation)).toEqual({ accepted: false, reason: 'invalid-snapshot' });
    });
  it('A to B to A: results issued before the second switch are all stale, so no old account data returns', () => {
    let shown = emptySnapshot(A, 0);
    const lateA = snap(A, 2, [rowIn(A, 'in:late-a')]);   // request issued in the first A session
    const toB = switchScope(shown, B, 3);
    expect(toB.accepted).toBe(true);
    shown = (toB as { snapshot: HistorySnapshot }).snapshot;
    expect(acceptSnapshot(shown, lateA)).toEqual({ accepted: false, reason: 'scope-mismatch' });
    const backToA = switchScope(shown, A, 4);
    expect(backToA.accepted).toBe(true);
    shown = (backToA as { snapshot: HistorySnapshot }).snapshot;
    // Same scope again, but the result predates the switch: generation 2 < 4.
    expect(acceptSnapshot(shown, lateA)).toEqual({ accepted: false, reason: 'stale-generation' });
    expect(acceptSnapshot(shown, snap(A, 5, [rowIn(A)])).accepted).toBe(true);
  });
  it('out-of-order results in one scope: the older one is rejected after the newer one is accepted', () => {
    const shown = emptySnapshot(A, 0);
    const newer = acceptSnapshot(shown, snap(A, 2, [rowIn(A, 'in:new')]));
    expect(newer.accepted).toBe(true);
    const current = (newer as { snapshot: HistorySnapshot }).snapshot;
    expect(acceptSnapshot(current, snap(A, 1, [rowIn(A, 'in:old')]))).toEqual({ accepted: false, reason: 'stale-generation' });
  });
});
