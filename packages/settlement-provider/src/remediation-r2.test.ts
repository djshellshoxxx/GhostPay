// R2 regression tests for the W6 pass 2 findings in this package. Each test is named with its finding id and was
// written to fail on the R1 code.
import { describe, expect, it } from 'vitest';
import {
  InMemoryIntentJournal, SettlementError, SettlementGuard, createIntent, encodeIntentContent, intentContentKey, payloadContext, validateAbandonEvidence, validateIntent,
  type AbandonEvidence, type JournalRecord, type SettlementIntent, type SettlementState,
} from './index.js';
import { SYNTHETIC_FIXTURES } from './mock.js';

const NOW = 1_800_000_000;
const D1 = 'sha256:' + '1'.repeat(64);
const D2 = 'sha256:' + '2'.repeat(64);
const SECRET = new Uint8Array(32).fill(7);
const PAY = {
  providerId: 'mock-synthetic', operation: 'withdrawal', submission: 'self-submission', chainId: 31337, asset: SYNTHETIC_FIXTURES.asset.address, amount: 1_000_000n,
  recipient: SYNTHETIC_FIXTURES.recipient, createdAt: NOW, expiresAt: NOW + 600,
} as const;
const KEY = 'hmac-sha256:' + 'a'.repeat(64);

async function code(f: () => unknown): Promise<string> {
  try {
    await f();
  } catch (e) {
    return e instanceof SettlementError ? e.code : `non-settlement:${String(e)}`;
  }
  return 'NO_ERROR';
}

/** A seal that binds (intentDigest, version, state) as the RAILGUN `SealContext` contract requires. Not encryption. */
interface Ctx { readonly intentDigest: string; readonly version: number; readonly state: SettlementState }
const seal = (text: string, c: Ctx): Uint8Array => new TextEncoder().encode(JSON.stringify([c.intentDigest, c.version, c.state, text]));
function open(b: Uint8Array, c: Ctx): string {
  const [d, v, s, text] = JSON.parse(new TextDecoder().decode(b)) as [string, number, string, string];
  if (d !== c.intentDigest || v !== c.version || s !== c.state) throw new Error('seal context does not match');
  return text;
}
const openRecord = (r: JournalRecord): string => open(r.payload, payloadContext(r));

async function submitted(g: SettlementGuard, d = D1): Promise<JournalRecord> {
  await g.acquire(d, seal('stub', { intentDigest: d, version: 1, state: 'authorized' }), { contentKey: KEY });
  return g.advance(d, 1, 'submitted', seal('payload', { intentDigest: d, version: 2, state: 'submitted' }));
}

describe('REG-04 / REG-04b: a payload kept by a journal move stays readable', () => {
  it('REG-04: advanceTo with the stored payload records what it was sealed for, over several steps', async () => {
    const journal = new InMemoryIntentJournal();
    const g = new SettlementGuard(journal);
    const sub = await submitted(g);
    expect(sub.sealedFor).toBeUndefined();
    expect(payloadContext(sub)).toEqual({ intentDigest: D1, version: 2, state: 'submitted' });
    const done = await g.advanceTo(D1, sub.version, 'confirmed', sub.payload, { reconciled: true });
    expect(done).toMatchObject({ state: 'confirmed', version: 4, sealedFor: { version: 2, state: 'submitted' } });
    expect(openRecord(done)).toBe('payload');
    expect(openRecord(await journal.get(D1) as JournalRecord)).toBe('payload');
  });
  it('REG-04: a re-sealed payload clears the old context', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const inc = await g.advanceTo(D1, sub.version, 'included', sub.payload, { reconciled: true });
    const back = await g.advance(D1, inc.version, 'submitted', seal('new', { intentDigest: D1, version: 4, state: 'submitted' }), { reconciled: true });
    expect('sealedFor' in back).toBe(false);
    expect(openRecord(back)).toBe('new');
  });
  it('REG-04b: release keeps the payload readable, also after a kept multi-step move', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const done = await g.advanceTo(D1, sub.version, 'confirmed', sub.payload, { reconciled: true });
    const rel = await g.release(D1, done.version);
    expect(rel).toMatchObject({ released: true, version: 5, sealedFor: { version: 2, state: 'submitted' } });
    expect(openRecord(rel)).toBe('payload');
    const s2 = await submitted(g, D2);
    const inc = await g.advance(D2, s2.version, 'included', seal('i', { intentDigest: D2, version: 3, state: 'included' }), { reconciled: true });
    const conf = await g.advance(D2, inc.version, 'confirmed', seal('c', { intentDigest: D2, version: 4, state: 'confirmed' }), { reconciled: true });
    expect(openRecord(await g.release(D2, conf.version))).toBe('c');
  });
  it('REG-04: the loser of an acquire race keeps a readable payload too', async () => {
    const journal = new InMemoryIntentJournal();
    const g = new SettlementGuard(journal);
    const put = journal.putIfAbsent.bind(journal);
    journal.putIfAbsent = async (r) => {
      if (r.intentDigest === D1) await put({ intentDigest: D2, version: 1, state: 'authorized', everSubmitted: false, released: false, payload: new Uint8Array(), contentKey: KEY });
      return put(r);
    };
    expect(await code(() => g.acquire(D1, seal('stub', { intentDigest: D1, version: 1, state: 'authorized' }), { contentKey: KEY }))).toBe('DUPLICATE_AUTHORIZATION');
    const lost = await journal.get(D1) as JournalRecord;
    expect(lost).toMatchObject({ state: 'abandoned', version: 2 });
    expect(openRecord(lost)).toBe('stub');
  });
  it('REG-04: a malformed sealedFor is refused (never trusted)', async () => {
    const bad = [null, 'x', {}, { version: 0, state: 'submitted' }, { version: 3, state: 'submitted' }, { version: 2, state: 'nope' }, { version: 1.5, state: 'submitted' }];
    for (const sealedFor of bad) {
      const journal = new InMemoryIntentJournal();
      await journal.putIfAbsent({ intentDigest: D1, version: 3, state: 'included', everSubmitted: true, released: false, payload: new Uint8Array(), sealedFor } as never);
      expect(await code(() => new SettlementGuard(journal).records())).toBe('INVALID_INPUT');
    }
  });
});

describe('REG-02: the content key does not depend on the submission mode', () => {
  it('REG-02: self- and relayed-submission of one payment share the key (content encoding v2)', async () => {
    const self = createIntent(PAY);
    const relayed = createIntent({ ...PAY, submission: 'relayed-submission' });
    expect(new TextDecoder().decode(encodeIntentContent(self)))
      .toBe('["ghostpay.settlement-content/v2","mock-synthetic","withdrawal","31337","0x7e57000000000000000000000000000000000001","1000000","0x7e570000000000000000000000000000000000aa"]');
    expect(await intentContentKey(relayed, SECRET)).toBe(await intentContentKey(self, SECRET));
    expect(await intentContentKey(createIntent({ ...PAY, operation: 'deposit' }), SECRET)).not.toBe(await intentContentKey(self, SECRET));
  });
});

describe('REG-09: an identical payment after confirmation needs an explicit acknowledgement', () => {
  it('REG-09: repeatAcknowledged passes a confirmed record only, never one in progress or possibly on chain', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    expect(await code(() => g.acquire(D2, new Uint8Array(), { contentKey: KEY, repeatAcknowledged: true }))).toBe('DUPLICATE_AUTHORIZATION');
    await g.advanceTo(D1, sub.version, 'confirmed', sub.payload, { reconciled: true });
    expect(await code(() => g.acquire(D2, new Uint8Array(), { contentKey: KEY }))).toBe('DUPLICATE_AUTHORIZATION');
    expect(await code(() => g.acquire(D2, new Uint8Array(), { contentKey: KEY, repeatAcknowledged: 'yes' as never }))).toBe('INVALID_INPUT');
    expect((await g.acquire(D2, new Uint8Array(), { contentKey: KEY, repeatAcknowledged: true, exclusive: true })).state).toBe('authorized');
  });
});

describe('FV2-02 / W6-12: validateIntent reads every field once', () => {
  it('FV2-02: a getter cannot pass the check and store another value', () => {
    const base = createIntent(PAY);
    const reads: Record<string, number> = {};
    const lies: Partial<Record<keyof SettlementIntent, unknown>> = { recipient: { evil: true }, expiresAt: 1e30, createdAt: 'x', id: 7, asset: 'x', operation: 'x', submission: 'x', providerId: 1, amount: -1n, chainId: 1, version: 2 };
    const hostile = new Proxy({ ...base }, {
      get: (t, k) => {
        const key = String(k) as keyof SettlementIntent;
        reads[key] = (reads[key] ?? 0) + 1;
        return reads[key] === 1 ? t[key] : lies[key];
      },
    });
    expect(validateIntent(hostile)).toEqual(base);
    expect(Object.values(reads).every((n) => n === 1)).toBe(true);
    expect(Object.keys(reads).sort()).toEqual(Object.keys(base).sort());
  });
});

describe('REG-08: abandoning a deposit whose search could not be completed', () => {
  const evidence: AbandonEvidence = { chainId: 31337, operation: 'deposit', submittedAtBlock: 10, checkedAtBlock: 200_000, minConfirmations: 1, receiptFound: false, nullifiersUnspent: null, userAcknowledged: true };
  it('REG-08: searchIncomplete is recorded for deposits and refused for spends, reverted evidence and other values', async () => {
    expect(validateAbandonEvidence(evidence)).not.toHaveProperty('searchIncomplete');
    expect(validateAbandonEvidence({ ...evidence, searchIncomplete: true })).toMatchObject({ searchIncomplete: true });
    expect(await code(() => validateAbandonEvidence({ ...evidence, searchIncomplete: false }))).toBe('INVALID_INPUT');
    expect(await code(() => validateAbandonEvidence({ ...evidence, operation: 'withdrawal', nullifiersUnspent: true, searchIncomplete: true }))).toBe('INVALID_INPUT');
    expect(await code(() => validateAbandonEvidence({ ...evidence, searchIncomplete: true, userAcknowledged: false }))).toBe('CONSENT_REQUIRED');
  });
  it('AB2-NEW-07: matchingDeposit is recorded for deposits and refused for spends, reverted evidence and other values', async () => {
    expect(validateAbandonEvidence(evidence)).not.toHaveProperty('matchingDeposit');
    expect(validateAbandonEvidence({ ...evidence, matchingDeposit: true, searchIncomplete: true })).toMatchObject({ matchingDeposit: true, searchIncomplete: true });
    expect(await code(() => validateAbandonEvidence({ ...evidence, matchingDeposit: 'yes' }))).toBe('INVALID_INPUT');
    expect(await code(() => validateAbandonEvidence({ ...evidence, operation: 'withdrawal', nullifiersUnspent: true, matchingDeposit: true }))).toBe('INVALID_INPUT');
    expect(await code(() => validateAbandonEvidence({ ...evidence, matchingDeposit: true, receiptFound: 'reverted-bound', revertedAtBlock: 11 }))).toBe('INVALID_INPUT');
  });
});

describe('AB2-NEW-03: a payload that does not open any more can be replaced without changing the state', () => {
  it('AB2-NEW-03: replacePayload keeps state, flags and tag, drops the old context and writes the next version', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const kept = await g.advanceTo(D1, sub.version, 'included', sub.payload, { reconciled: true });
    expect(kept.sealedFor).toEqual({ version: 2, state: 'submitted' });
    const next = await g.replacePayload(D1, kept.version, seal('rebuilt', { intentDigest: D1, version: 4, state: 'included' }));
    expect(next).toMatchObject({ state: 'included', version: 4, everSubmitted: true, released: false, contentKey: KEY });
    expect('sealedFor' in next).toBe(false);
    expect(openRecord(next)).toBe('rebuilt');
    expect((await g.records())[0]).toEqual(next);
  });
  it('AB2-NEW-03: only a record that may still be on chain accepts it: submitted, included or watched', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const bytes = new Uint8Array([1]);
    expect(await code(() => g.replacePayload(D1, 1, bytes))).toBe('INVALID_INPUT');
    const first = await g.acquire(D1, new Uint8Array(), { contentKey: KEY });
    expect(await code(() => g.replacePayload(D1, first.version, bytes))).toBe('ILLEGAL_TRANSITION');
    const sub = await g.advance(D1, 1, 'submitted', new Uint8Array([2]));
    expect(await code(() => g.replacePayload(D1, 1, bytes))).toBe('JOURNAL_CONFLICT');
    expect(await code(() => g.replacePayload(D1, sub.version, 'x' as never))).toBe('INVALID_INPUT');
    const watched = await g.advance(D1, sub.version, 'abandoned', new Uint8Array([3]), {
      reconciled: true, abandonEvidence: { chainId: 31337, operation: 'withdrawal', submittedAtBlock: 1, checkedAtBlock: 9, minConfirmations: 1, receiptFound: false, nullifiersUnspent: true, userAcknowledged: true },
    });
    const again = await g.replacePayload(D1, watched.version, bytes);
    expect(again).toMatchObject({ state: 'abandoned', everSubmitted: true });
    const done = await g.advanceTo(D1, again.version, 'confirmed', bytes, { reconciled: true });
    expect(await code(() => g.replacePayload(D1, done.version, new Uint8Array([4])))).toBe('ILLEGAL_TRANSITION');
    expect((await g.release(D1, done.version)).released).toBe(true);
    await g.acquire(D2, new Uint8Array());
    const dropped = await g.advance(D2, 1, 'abandoned', new Uint8Array([5]));
    expect(await code(() => g.replacePayload(D2, dropped.version, bytes))).toBe('ILLEGAL_TRANSITION');
  });
});
