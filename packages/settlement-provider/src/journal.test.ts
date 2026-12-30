import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import { InMemoryIntentJournal, SettlementGuard, type IntentJournalPort, type JournalRecord } from './journal.js';
import { SETTLEMENT_STATES, TRANSITIONS } from './lifecycle.js';

const D1 = 'sha256:' + '1'.repeat(64);
const D2 = 'sha256:' + '2'.repeat(64);
const bytes = (...b: number[]): Uint8Array => new Uint8Array(b);
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try {
    await f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

describe('InMemoryIntentJournal (reference port)', () => {
  it('putIfAbsent inserts once; compareAndSet needs the stored version; values are copied', async () => {
    const j = new InMemoryIntentJournal();
    const rec: JournalRecord = { intentDigest: D1, version: 1, state: 'authorized', everSubmitted: false, released: false, payload: bytes(1, 2) };
    expect(await j.putIfAbsent(rec)).toBe(true);
    expect(await j.putIfAbsent({ ...rec, payload: bytes(9) })).toBe(false);
    rec.payload[0] = 7;
    const got = await j.get(D1);
    expect(got?.payload).toEqual(bytes(1, 2));
    got!.payload[0] = 8;
    expect((await j.get(D1))?.payload).toEqual(bytes(1, 2));
    expect(await j.compareAndSet(D1, 2, { ...rec, version: 3 })).toBe(false);
    expect(await j.compareAndSet(D1, 1, { ...rec, version: 2, state: 'proving' })).toBe(true);
    expect(await j.compareAndSet(D2, 1, { ...rec, intentDigest: D2 })).toBe(false);
    expect((await j.list()).map((r) => r.state)).toEqual(['proving']);
    expect(await j.get(D2)).toBeUndefined();
  });
});

describe('SettlementGuard (duplicate-submission guard)', () => {
  it('allows exactly one authorization per intent digest, forever', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const r = await g.acquire(D1, bytes(1));
    expect(r).toMatchObject({ intentDigest: D1, version: 1, state: 'authorized', released: false });
    expect(await code(() => g.acquire(D1, bytes(2)))).toBe('DUPLICATE_AUTHORIZATION');
    let cur = await g.advance(D1, 1, 'abandoned', bytes(3));
    cur = await g.release(D1, cur.version);
    expect(cur.released).toBe(true);
    expect(await code(() => g.acquire(D1, bytes(4)))).toBe('DUPLICATE_AUTHORIZATION');
    expect((await g.acquire(D2, bytes())).state).toBe('authorized');
  });

  it('concurrent acquires from many tabs: exactly one wins', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => code(() => g.acquire(D1, bytes(i)))));
    expect(results.filter((c) => c === 'NO_ERROR')).toHaveLength(1);
    expect(results.filter((c) => c === 'DUPLICATE_AUTHORIZATION')).toHaveLength(49);
  });

  it('advance enforces the lifecycle table, reconciliation and compare-and-set', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    await g.acquire(D1, bytes());
    expect(await code(() => g.advance(D1, 1, 'confirmed', bytes()))).toBe('ILLEGAL_TRANSITION');
    const sub = await g.advance(D1, 1, 'submitted', bytes(5));
    expect(sub).toMatchObject({ version: 2, everSubmitted: true });
    expect(await code(() => g.advance(D1, 1, 'included', bytes(), { reconciled: true }))).toBe('JOURNAL_CONFLICT');
    expect(await code(() => g.advance(D1, 2, 'failed', bytes()))).toBe('RECONCILIATION_REQUIRED');
    const race = await Promise.all([g.advance(D1, 2, 'included', bytes(), { reconciled: true }), g.advance(D1, 2, 'failed', bytes(), { reconciled: true })].map((p) => p.then(() => 'ok', (e: SettlementError) => e.code)));
    expect(race.sort()).toEqual(['JOURNAL_CONFLICT', 'ok']);
    expect(await code(() => g.advance(D2, 1, 'proving', bytes()))).toBe('INVALID_INPUT');
    expect(await code(() => g.advance(D1, 3, 'confirmed', 'x' as never, { reconciled: true }))).toBe('INVALID_INPUT');
  });

  it('release only on terminal states; idempotent once released', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    await g.acquire(D1, bytes());
    expect(await code(() => g.release(D1, 1))).toBe('ILLEGAL_TRANSITION');
    const sub = await g.advance(D1, 1, 'submitted', bytes());
    expect(await code(() => g.release(D1, sub.version))).toBe('RECONCILIATION_REQUIRED');
    const done = await g.advance(D1, sub.version, 'failed', bytes(), { reconciled: true });
    const rel = await g.release(D1, done.version);
    expect(await g.release(D1, rel.version)).toEqual(rel);
    expect(await code(() => g.advance(D1, rel.version, 'quoted', bytes()))).toBe('ILLEGAL_TRANSITION');
    expect(await code(() => g.release(D2, 1))).toBe('INVALID_INPUT');
  });

  it('lists open (non-terminal or unreleased) intents for restart reconciliation', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    await g.acquire(D1, bytes());
    await g.advance(D1, 1, 'submitted', bytes());
    await g.acquire(D2, bytes());
    const done = await g.advance(D2, 1, 'expired', bytes());
    expect((await g.open()).map((o) => [o.record.intentDigest, o.interruption.action])).toEqual([[D1, 'reconcile-chain'], [D2, 'none']]);
    await g.release(D2, done.version);
    expect((await g.open()).map((o) => o.record.intentDigest)).toEqual([D1]);
  });

  it('fails closed on a broken or hostile port', async () => {
    const broken: IntentJournalPort = {
      get: () => Promise.reject(new Error('quota')), putIfAbsent: () => Promise.reject(new Error('quota')),
      compareAndSet: () => Promise.reject(new Error('quota')), list: () => Promise.reject(new Error('quota')),
    };
    const g = new SettlementGuard(broken);
    expect(await code(() => g.acquire(D1, bytes()))).toBe('JOURNAL_UNAVAILABLE');
    expect(await code(() => g.advance(D1, 1, 'proving', bytes()))).toBe('JOURNAL_UNAVAILABLE');
    expect(await code(() => g.open())).toBe('JOURNAL_UNAVAILABLE');
    const lying: IntentJournalPort = { ...new InMemoryIntentJournal(), get: () => Promise.resolve({ intentDigest: D2 } as never), putIfAbsent: () => Promise.resolve(true), compareAndSet: () => Promise.resolve(true), list: () => Promise.resolve([{}] as never) };
    const h = new SettlementGuard(lying);
    expect(await code(() => h.advance(D1, 1, 'proving', bytes()))).toBe('INVALID_INPUT');
    expect(await code(() => h.open())).toBe('INVALID_INPUT');
    expect(await code(() => h.acquire('nope', bytes()))).toBe('INVALID_INPUT');
    expect(await code(() => h.acquire(D1, 'x' as never))).toBe('INVALID_INPUT');
  });

  it('fuzz: interleaved tabs never double-authorize, versions only grow, every write is a legal transition', async () => {
    const op = fc.record({ tab: fc.integer({ min: 0, max: 3 }), kind: fc.constantFrom('acquire', 'advance', 'release'), to: fc.constantFrom(...SETTLEMENT_STATES), reconciled: fc.boolean(), stale: fc.boolean() });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 30 }), async (ops) => {
        const journal = new InMemoryIntentJournal();
        const g = new SettlementGuard(journal);
        let authorizations = 0;
        let lastVersion = 0;
        let lastState: string | undefined;
        for (const o of ops) {
          const cur = await journal.get(D1);
          const v = (cur?.version ?? 1) - (o.stale ? 1 : 0);
          const run = o.kind === 'acquire' ? () => g.acquire(D1, bytes(o.tab)) : o.kind === 'advance' ? () => g.advance(D1, v, o.to, bytes(), { reconciled: o.reconciled }) : () => g.release(D1, v);
          const c = await code(run);
          if (o.kind === 'acquire' && c === 'NO_ERROR') authorizations++;
          const after = await journal.get(D1);
          if (after !== undefined) {
            if (after.version < lastVersion) return false;
            if (lastState !== undefined && after.state !== lastState && !TRANSITIONS[lastState as 'draft'].includes(after.state)) return false;
            lastVersion = after.version;
            lastState = after.state;
          }
        }
        return authorizations <= 1;
      }),
      { seed: 0x10a7, numRuns: 1000 },
    );
  });
});
