// R2 regression tests (GP-RAILGUN-01 remediation round 2, work package AB2, settlement-provider part). Each test name
// starts with the W6 pass-2 finding id it closes. Written before the fix (red run in the AB2 report).
import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import { InMemoryIntentJournal, SettlementGuard, type JournalPayloadContext, type JournalRecord } from './journal.js';
import { createIntent, validateAbandonEvidence, validateIntent, type AbandonEvidence, type SettlementIntent } from './lifecycle.js';
import { SYNTHETIC_FIXTURES, SYNTHETIC_NOW } from './mock.js';

const D1 = 'sha256:' + '1'.repeat(64);
const field = (t: object, k: PropertyKey): unknown => Reflect.get(t, k) as unknown;
const bytes = (...b: number[]): Uint8Array => new Uint8Array(b);
const code = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

const EVIDENCE: AbandonEvidence = Object.freeze({
  chainId: 31337, operation: 'deposit', submittedAtBlock: 100, checkedAtBlock: 101, minConfirmations: 1, receiptFound: false, nullifiersUnspent: null, userAcknowledged: true,
});

async function submitted(g: SettlementGuard): Promise<JournalRecord> {
  const r = await g.acquire(D1, bytes());
  return g.advance(D1, r.version, 'submitted', bytes(1));
}

const intent = (): SettlementIntent => createIntent({
  providerId: 'mock', operation: 'withdrawal', submission: 'self-submission', chainId: 31337, asset: SYNTHETIC_FIXTURES.asset.address, amount: 5n,
  recipient: SYNTHETIC_FIXTURES.recipient, createdAt: SYNTHETIC_NOW, expiresAt: SYNTHETIC_NOW + 600,
});

// ------------------------------------------------------------------------------------------------------- FV2-02 / W6-12

describe('FV2-02 / W6-12: validateIntent reads each caller field once', () => {
  it('FV2-02: every field of the caller object is read exactly once (Proxy read counter)', () => {
    const base = intent();
    const reads = new Map<PropertyKey, number>();
    const raw = new Proxy({ ...base }, {
      get: (t, k) => {
        reads.set(k, (reads.get(k) ?? 0) + 1);
        return field(t, k);
      },
    });
    expect(validateIntent(raw)).toEqual(base);
    for (const k of ['version', 'id', 'providerId', 'operation', 'submission', 'chainId', 'asset', 'amount', 'recipient', 'createdAt', 'expiresAt']) {
      expect(reads.get(k), k).toBe(1);
    }
  });

  it('FV2-02: a getter that changes its answer after validation cannot plant an unvalidated value in the result', () => {
    const base = intent();
    let n = 0;
    const recipient = new Proxy({ ...base }, {
      get: (t, k) => (k === 'recipient' ? (++n === 1 ? base.recipient : { toString: () => 'x' }) : field(t, k)),
    });
    const v = validateIntent(recipient);
    expect(typeof v.recipient).toBe('string');
    expect(v.recipient).toBe(base.recipient);
    let m = 0;
    const expiry = new Proxy({ ...base }, {
      get: (t, k) => (k === 'expiresAt' ? (++m === 1 ? base.expiresAt : 1e30) : field(t, k)),
    });
    expect(validateIntent(expiry).expiresAt).toBe(base.expiresAt);
    let a = 0;
    const asset = new Proxy({ ...base }, {
      get: (t, k) => (k === 'asset' ? (++a === 1 ? base.asset : base.asset.toUpperCase()) : field(t, k)),
    });
    expect(validateIntent(asset).asset).toBe(base.asset);
  });
});

// ------------------------------------------------------------------------------------------------------- REG-04 / REG-04b

describe('REG-04 / REG-04b: guard moves can re-seal the payload for each new version and state', () => {
  it('REG-04: advanceTo calls a payload function once per step with that step\'s (intentDigest, version, state)', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const seen: JournalPayloadContext[] = [];
    const done = await g.advanceTo(D1, sub.version, 'confirmed', (ctx) => {
      seen.push(ctx);
      return Promise.resolve(bytes(ctx.version, ctx.state.length));
    }, { reconciled: true });
    expect(seen).toEqual([{ intentDigest: D1, version: sub.version + 1, state: 'included' }, { intentDigest: D1, version: sub.version + 2, state: 'confirmed' }]);
    expect(done).toMatchObject({ state: 'confirmed', version: sub.version + 2 });
    expect([...done.payload]).toEqual([sub.version + 2, 'confirmed'.length]);
    expect(Object.isFrozen(seen[0])).toBe(true);
  });

  it('REG-04: advance takes a payload function too; a synchronous function works; bytes keep working', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const r = await g.acquire(D1, bytes());
    const p = await g.advance(D1, r.version, 'proving', (ctx) => bytes(ctx.version));
    expect([...p.payload]).toEqual([2]);
    expect([...(await g.advance(D1, p.version, 'proved', bytes(7))).payload]).toEqual([7]);
  });

  it('REG-04: a payload function that fails or returns no bytes refuses without writing', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    expect(await code(() => g.advance(D1, sub.version, 'included', () => 'x' as never, { reconciled: true }))).toBe('INVALID_INPUT');
    expect(await code(() => g.advance(D1, sub.version, 'included', () => Promise.reject(new Error('seal down')), { reconciled: true }))).toBe('INVALID_INPUT');
    const own = new SettlementError('JOURNAL_UNAVAILABLE', 'seal timed out');
    expect(await code(() => g.advanceTo(D1, sub.version, 'confirmed', () => Promise.reject(own), { reconciled: true }))).toBe('JOURNAL_UNAVAILABLE');
    expect(await code(() => g.advance(D1, sub.version, 'included', 42 as never, { reconciled: true }))).toBe('INVALID_INPUT');
    expect(await g.records()).toMatchObject([{ state: 'submitted', version: sub.version }]);
  });

  it('REG-04b: release can store a payload re-sealed for the released version; without one it keeps the old payload (compatible)', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const conf = await g.advanceTo(D1, sub.version, 'confirmed', bytes(9), { reconciled: true });
    const seen: JournalPayloadContext[] = [];
    const rel = await g.release(D1, conf.version, (ctx) => {
      seen.push(ctx);
      return bytes(ctx.version);
    });
    expect(seen).toEqual([{ intentDigest: D1, version: conf.version + 1, state: 'confirmed' }]);
    expect(rel).toMatchObject({ released: true, version: conf.version + 1 });
    expect([...rel.payload]).toEqual([conf.version + 1]);

    const g2 = new SettlementGuard(new InMemoryIntentJournal());
    const s2 = await submitted(g2);
    const c2 = await g2.advanceTo(D1, s2.version, 'confirmed', bytes(9), { reconciled: true });
    const r2 = await g2.release(D1, c2.version);
    expect([...r2.payload]).toEqual([9]);
    // Already released: returned unchanged, no write, the payload function is not called.
    let calls = 0;
    expect(await g2.release(D1, r2.version, () => bytes(++calls))).toEqual(r2);
    expect(calls).toBe(0);
    const g3 = new SettlementGuard(new InMemoryIntentJournal());
    const s3 = await submitted(g3);
    const c3 = await g3.advanceTo(D1, s3.version, 'confirmed', bytes(9), { reconciled: true });
    expect(await code(() => g3.release(D1, c3.version, 'x' as never))).toBe('INVALID_INPUT');
  });

  it('REG-04: reseal rewrites only the payload (version + 1, same state and flags), released records included', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const ab = await g.advance(D1, sub.version, 'abandoned', bytes(2), { reconciled: true, abandonEvidence: EVIDENCE });
    const seen: JournalPayloadContext[] = [];
    const re = await g.reseal(D1, ab.version, (ctx) => {
      seen.push(ctx);
      return bytes(7);
    });
    expect(seen).toEqual([{ intentDigest: D1, version: ab.version + 1, state: 'abandoned' }]);
    expect(re).toEqual({ ...ab, version: ab.version + 1, payload: bytes(7) });
    expect([...re.payload]).toEqual([7]);
    expect(await code(() => g.reseal(D1, ab.version, bytes(1)))).toBe('JOURNAL_CONFLICT');
    expect(await code(() => g.reseal(D1, re.version, 'x' as never))).toBe('INVALID_INPUT');
    expect(await code(() => g.reseal('sha256:' + '2'.repeat(64), 1, bytes(1)))).toBe('INVALID_INPUT');
    const g2 = new SettlementGuard(new InMemoryIntentJournal());
    const s2 = await submitted(g2);
    const c2 = await g2.advanceTo(D1, s2.version, 'confirmed', bytes(9), { reconciled: true });
    const r2 = await g2.release(D1, c2.version);
    expect(await g2.reseal(D1, r2.version, bytes(3))).toMatchObject({ released: true, state: 'confirmed', version: r2.version + 1 });
  });
});

// ------------------------------------------------------------------------------------------------------- REG-08

describe('REG-08: abandon evidence can state an incomplete, user-acknowledged search', () => {
  it('REG-08: searchIncomplete: true is accepted only as a literal true and only without a receipt', () => {
    expect(validateAbandonEvidence({ ...EVIDENCE, searchIncomplete: true })).toMatchObject({ receiptFound: false, searchIncomplete: true });
    expect(validateAbandonEvidence(EVIDENCE)).not.toHaveProperty('searchIncomplete');
    expect(() => validateAbandonEvidence({ ...EVIDENCE, searchIncomplete: false })).toThrow(SettlementError);
    expect(() => validateAbandonEvidence({ ...EVIDENCE, searchIncomplete: 'yes' })).toThrow(SettlementError);
    const reverted = { ...EVIDENCE, operation: 'private-transfer', receiptFound: 'reverted-bound', revertedAtBlock: 101, nullifiersUnspent: true };
    expect(validateAbandonEvidence(reverted)).toMatchObject({ receiptFound: 'reverted-bound' });
    expect(() => validateAbandonEvidence({ ...reverted, searchIncomplete: true })).toThrow(SettlementError);
  });
});
