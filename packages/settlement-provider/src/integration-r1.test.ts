// R1 integration-round tests (GP-RAILGUN-01, int-r1): follow-ups of the RAILGUN adapter (worker B) for this package.
// Each test name starts with the finding id it closes. Written before the implementation (red log in the int-r1 report).
import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import { InMemoryIntentJournal, SettlementGuard, type IntentJournalPort, type JournalRecord } from './journal.js';
import { transition, validateAbandonEvidence, type LifecycleRecord, type RevertedReplayableAbandonEvidence } from './lifecycle.js';
import { SYNTHETIC_FIXTURES, createMockProvider } from './mock.js';
import { runProviderConformance } from './conformance.js';
import { EXTERNAL_PARTIES, LOCAL_OBSERVERS, OBSERVERS, validateGuarantees, type PrivacyGuarantees } from './provider.js';

const D1 = 'sha256:' + '1'.repeat(64);
const D2 = 'sha256:' + '2'.repeat(64);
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

describe('R1-INT journal view: SettlementGuard.records()', () => {
  it('RG-REC-01 (journal view): records() lists every record, released ones included, checked like open()', async () => {
    const j = new InMemoryIntentJournal();
    const g = new SettlementGuard(j);
    const a = await g.acquire(D1, bytes(1));
    await g.acquire(D2, bytes(2));
    const failed = await g.advance(D1, a.version, 'failed', bytes(3));
    await g.release(D1, failed.version);
    const all = await g.records();
    expect(all.map((r) => [r.intentDigest, r.state, r.released])).toEqual([[D1, 'failed', true], [D2, 'authorized', false]]);
    expect((await g.open()).map((o) => o.record.intentDigest)).toEqual([D2]);
    expect(Object.isFrozen(all[0])).toBe(true);
  });
  it('RG-REC-01 (journal view): an inconsistent or malformed stored record fails closed; a port failure is JOURNAL_UNAVAILABLE', async () => {
    const bad = (rec: unknown): IntentJournalPort => ({
      get: () => Promise.resolve(undefined), putIfAbsent: () => Promise.resolve(true), compareAndSet: () => Promise.resolve(true),
      list: () => Promise.resolve([rec as JournalRecord]),
    });
    const base = { intentDigest: D1, version: 1, state: 'submitted', everSubmitted: true, released: false, payload: bytes() };
    expect(await code(() => new SettlementGuard(bad({ ...base, everSubmitted: false })).records())).toBe('INVALID_INPUT');
    expect(await code(() => new SettlementGuard(bad({ ...base, payload: 'x' })).records())).toBe('INVALID_INPUT');
    expect(await code(() => new SettlementGuard({ ...bad(base), list: () => Promise.resolve('x' as never) }).records())).toBe('INVALID_INPUT');
    expect(await code(() => new SettlementGuard({ ...bad(base), list: () => Promise.reject(new Error('idb')) }).records())).toBe('JOURNAL_UNAVAILABLE');
    expect((await new SettlementGuard(bad(base)).records())[0]?.state).toBe('submitted');
  });
});

describe('RG-PRIV-02: local-device observer', () => {
  const g = (over: Record<string, unknown>): Record<string, unknown> => ({
    operation: 'private-transfer', submission: 'self-submission', hiddenOnChain: ['amount'], publiclyObservable: ['timing'],
    visibleTo: [{ party: 'rpc-provider', items: ['ip-address'] }], assumptions: ['Local test.'], ...over,
  });
  it('RG-PRIV-02: guarantees can state what stays readable on the device (atRest, party local-device)', () => {
    expect(LOCAL_OBSERVERS).toEqual(['local-device']);
    expect(OBSERVERS).toEqual([...EXTERNAL_PARTIES, 'recipient', 'local-device']);
    const v: PrivacyGuarantees = validateGuarantees(g({ atRest: [{ party: 'local-device', items: ['amount', 'balance', 'sender-recipient-link'] }] }));
    expect(v.atRest).toEqual([{ party: 'local-device', items: ['amount', 'balance', 'sender-recipient-link'] }]);
    expect(Object.isFrozen(v.atRest)).toBe(true);
    expect(Object.isFrozen(v.atRest?.[0])).toBe(true);
    // Omitted stays omitted (the provider states nothing about local storage; never read as "nothing stored").
    expect('atRest' in validateGuarantees(g({}))).toBe(false);
  });
  it('RG-PRIV-02: atRest refuses network parties, unknown items and malformed lists; visibleTo refuses local-device', async () => {
    expect(await code(() => validateGuarantees(g({ atRest: [{ party: 'rpc-provider', items: ['amount'] }] })))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees(g({ atRest: [{ party: 'local-device', items: ['seed-phrase'] }] })))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees(g({ atRest: [{ party: 'local-device', items: [] }] })))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees(g({ atRest: 'all' })))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees(g({ atRest: [null] })))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees(g({ atRest: [{ party: 'local-device', items: ['amount'] }, { party: 'local-device', items: ['asset'] }] })))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees(g({ visibleTo: [{ party: 'local-device', items: ['amount'] }] })))).toBe('INVALID_INPUT');
  });
  it('RG-PRIV-02: the synthetic mock and the conformance suite are unchanged by the additive field', async () => {
    const r = await runProviderConformance(createMockProvider(), SYNTHETIC_FIXTURES);
    expect(r.checks.filter((c) => c.status === 'fail').map((c) => c.id)).toEqual([]);
    expect(r.passed).toBe(true);
  });
});

describe('W6-04 follow-up: abandon evidence for a bound reverted spend whose nullifiers are unspent', () => {
  const REVERTED: RevertedReplayableAbandonEvidence = Object.freeze({
    chainId: 31337, operation: 'private-transfer', submittedAtBlock: 100, checkedAtBlock: 103, minConfirmations: 3, receiptFound: 'reverted-bound',
    revertedAtBlock: 101, nullifiersUnspent: true, userAcknowledged: true,
  });
  const submitted: LifecycleRecord = Object.freeze({ intentDigest: D1, state: 'submitted', everSubmitted: true });
  it('W6-04: a bound reverted spend at the finality depth with every nullifier unspent can be abandoned and stays watched', () => {
    expect(validateAbandonEvidence(REVERTED)).toEqual(REVERTED);
    expect(Object.isFrozen(validateAbandonEvidence({ ...REVERTED }))).toBe(true);
    const next = transition(submitted, 'abandoned', { reconciled: true, abandonEvidence: REVERTED });
    expect(next).toEqual({ intentDigest: D1, state: 'abandoned', everSubmitted: true });
    // Watched: a late inclusion (a replay of the public calldata) is still recorded.
    expect(transition(next, 'included', { reconciled: true }).state).toBe('included');
  });
  it('W6-04: the reverted variant is refused for deposits, before the depth, with a spent nullifier or without acknowledgement', async () => {
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, operation: 'deposit' }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, operation: 'deposit', nullifiersUnspent: null }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, revertedAtBlock: 102 }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, checkedAtBlock: 102, revertedAtBlock: 100 }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, revertedAtBlock: 104 }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, nullifiersUnspent: null }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, nullifiersUnspent: false }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, revertedAtBlock: -1 }))).toBe('INVALID_INPUT');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, revertedAtBlock: '101' }))).toBe('INVALID_INPUT');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, receiptFound: 'success' }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, receiptFound: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, userAcknowledged: false }))).toBe('CONSENT_REQUIRED');
    expect(await code(() => validateAbandonEvidence({ ...REVERTED, chainId: 11155111 }))).toBe('RECONCILIATION_REQUIRED');
    expect(validateAbandonEvidence({ ...REVERTED, chainId: 11155111, minConfirmations: 12, checkedAtBlock: 112, revertedAtBlock: 101 }).chainId).toBe(11155111);
    expect(await code(() => transition(submitted, 'abandoned', { reconciled: true, abandonEvidence: { ...REVERTED, operation: 'deposit' } }))).toBe('RECONCILIATION_REQUIRED');
  });
  it('W6-04: the no-receipt variant is unchanged and does not accept a reverted block', async () => {
    const noReceipt = { ...REVERTED, receiptFound: false } as Record<string, unknown>;
    delete noReceipt['revertedAtBlock'];
    expect(validateAbandonEvidence(noReceipt).receiptFound).toBe(false);
    expect('revertedAtBlock' in validateAbandonEvidence(noReceipt)).toBe(false);
    expect(await code(() => validateAbandonEvidence({ ...noReceipt, revertedAtBlock: 101 }))).toBe('INVALID_INPUT');
  });
});
