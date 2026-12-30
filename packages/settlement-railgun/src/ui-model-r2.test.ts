// UI model tests for the W6 pass 2 and pass 3 findings and the merged R2 behaviour (GP-RAILGUN-01). Each test is named
// with its finding id. Where it says "real provider", the view input comes from the provider over the synthetic chain.
import { readFileSync } from 'node:fs';
import {
  SettlementError, createIntent, detectRuntime, intentDigest, RUNTIME_PROFILES, type EligibilityResult, type JournalRecord, type Operation, type ProviderAvailability, type SettlementIntent,
  type SettlementState,
} from '@ghostpay/settlement-provider';
import { describe, expect, it } from 'vitest';
import { MAX_LOG_RANGE_BLOCKS } from './chain.js';
import { RAILGUN_ERROR_MAP, RAILGUN_ERROR_REASONS, RailgunSettlementError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { AbandonQuery, ReconcileEvidence, ReconcileResult, ReconcileStatus } from './provider.js';
import { RailgunRecoveryError, type RecoveryDetail, type RecoveryReason } from './recovery/errors.js';
import {
  DEPOSITOR, FakeChain, NOW, PAYEE_0ZK, PAYER_0ZK, SUBMITTER, TOKEN, authorizeReviewed, harness, lower, receiptOf, prepare, syntheticDeployment, type HarnessOptions,
} from './testkit.testutil.js';
import {
  abandonReviewView, authorizationSummary, authorizeProgressView, eligibilityView, proofProgressView, providerSelectionEntries, reconcileView, runtimeSupportView, settlementErrorView,
  syncProgressView, type AbandonReviewInput, type AuthorizationInput, type ReconcileViewInput,
} from './ui-model.js';
import { BANNED_COPY, ENABLED, PAYMENT, RAILGUN_DESCRIPTOR, SYNTHETIC_NOW, allStrings, preparedFor } from './ui-model.testutil.js';

const transferHash = lower(CAPTURE.transfer.receipt.transactionHash);
const WRAPPED = `0x${'abc'.padStart(64, '0')}` as const;

/** Every string is non-empty and passes the claims rules. */
function clean(v: unknown): void {
  for (const s of allStrings(v)) {
    expect(s, s).toMatch(/\S/);
    expect(s, s).not.toMatch(BANNED_COPY);
  }
}

const rc = (status: ReconcileStatus, evidence: ReconcileEvidence, over: Partial<ReconcileViewInput> = {}): ReconcileViewInput =>
  ({ status, evidence, state: 'submitted', abandonable: false, feeCheck: 'not-applicable', ...over });
const MATCH = rc('needs-scan', 'receipt-not-bound', { matchingDeposit: true });
const UNSEARCHED = rc('pending', 'log-range-too-large');
const review = (over: Partial<AbandonReviewInput> = {}) => abandonReviewView({ payment: PAYMENT, operation: 'deposit', state: 'submitted', everSubmitted: true, reconcile: MATCH, ...over });

const intent = (operation: Operation, amount: bigint, recipient: string): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600,
});
const deposit = (): SettlementIntent => intent('deposit', 1_000_000n, PAYER_0ZK);
const transfer = (): SettlementIntent => intent('private-transfer', 250_000n, PAYEE_0ZK);

async function submitted(op: 'deposit' | 'transfer', h: HarnessOptions = {}) {
  const s = await harness(h);
  const i = op === 'deposit' ? deposit() : transfer();
  await authorizeReviewed(s, i, { from: op === 'deposit' ? DEPOSITOR : SUBMITTER });
  const d = await intentDigest(i);
  const record = async (): Promise<JournalRecord> => (await s.guard.records()).find((r) => r.intentDigest === d) as JournalRecord;
  return { ...s, i, d, record };
}
/** The captured shield, landed through another contract: same note, token and amount, but not the calldata we signed. */
function landWrapped(chain: FakeChain): void {
  chain.receipts.set(WRAPPED, { ...receiptOf(CAPTURE.shield), transactionHash: WRAPPED, blockNumber: chain.block + 1n, to: DEPOSITOR });
  chain.txs.set(WRAPPED, { hash: WRAPPED, from: DEPOSITOR, to: DEPOSITOR, input: '0xdeadbeef' });
  chain.block += 5n;
}
const reviewOf = async (a: { readonly record: () => Promise<JournalRecord> }, operation: Operation, reconcile: ReconcileResult) => {
  const r = await a.record();
  return abandonReviewView({ payment: { ...PAYMENT, intentDigest: r.intentDigest }, operation, state: r.state, everSubmitted: r.everSubmitted, reconcile });
};

// ---------------------------------------------------------------------------------------------------------------
describe('AB2-R3-05: a deposit that is probably on the chain is never shown as "not counted"', () => {
  it('AB2-R3-05: matchingDeposit has its own text: it is most likely this deposit', () => {
    const v = reconcileView(MATCH);
    expect(v).toMatchObject({ status: 'needs-scan', label: 'Probably on the chain', tone: 'warning', canAbandon: false, acknowledgedExit: 'matching-deposit' });
    expect(v.explanation.summary).toMatch(/deposit that matches this attempt is on the chain\. It is most likely this one/);
    expect(allStrings(v).join(' ')).not.toMatch(/not counted|does not belong/);
    expect(v.nextAction).toMatch(/Do not deposit again/);
    clean(v);
  });

  it('AB2-R3-05: receipt-not-bound without a match also fits a transaction that could not be read', () => {
    const v = reconcileView(rc('needs-scan', 'receipt-not-bound'));
    expect(v.explanation.details.join(' ')).toMatch(/does not belong to this attempt, or its transaction could not be read/);
    expect(v.explanation.details.join(' ')).not.toMatch(/not counted/);
    expect(v).toMatchObject({ label: 'Rescan needed', acknowledgedExit: null });
    clean(v);
  });

  it('AB2-R3-05: a match is offered as an acknowledged exit only while the record is submitted', () => {
    for (const state of ['included', 'abandoned'] as const) {
      const v = reconcileView({ ...MATCH, state });
      expect(v).toMatchObject({ label: 'Probably on the chain', canAbandon: false, acknowledgedExit: null });
      expect(review({ state, reconcile: { ...MATCH, state } })).toMatchObject({ allowed: false, consent: null });
    }
  });

  it('AB2-R3-05: a match that is not the literal true, or that comes with other evidence, is "status unknown"', () => {
    for (const bad of [{ ...MATCH, matchingDeposit: 'yes' }, { ...MATCH, matchingDeposit: false }, { ...MATCH, evidence: 'no-receipt' }, { ...MATCH, status: 'confirmed' }, { ...MATCH, abandonable: true }]) {
      expect(reconcileView(bad as never), JSON.stringify(bad)).toMatchObject({ status: 'unknown', tone: 'danger', canAbandon: false, acknowledgedExit: null });
      expect(review({ reconcile: bad as never })).toMatchObject({ allowed: false, consent: null });
    }
  });
});

describe('AB2-R3-05 / REG-08 / AB2-NEW-07: the acknowledged exits of the abandon review', () => {
  // UI-V2-01: `abandon` searches again, and that search may end before it reaches the match. The consent then also needs
  // `acknowledgeUnsearched`, and the review says so.
  it('AB2-NEW-07 / UI-V2-01: the matching-deposit review warns about depositing twice and gives exactly the flags abandon needs', () => {
    const v = review();
    expect(v).toMatchObject({ allowed: true, kind: 'matching-deposit', blockedReason: null });
    expect(v.consent).toEqual({ userAcknowledged: true, acknowledgeMatchingDeposit: true, acknowledgeUnsearched: true });
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['matching-deposit', 'deposit-twice', 'search-may-miss-it']);
    expect(v.acknowledgements[2]?.text).toMatch(/may not find that deposit again/);
    const w = v.warnings.join(' ');
    expect(w).toMatch(/searches the chain once more when you stop.*may not find that deposit again/);
    expect(w).toMatch(/most likely deposit twice/);
    expect(w).toMatch(/enough blocks have passed/);
    expect(w).toMatch(/keeps being checked/);
    clean(v);
  });

  it('REG-08: the search-incomplete review says the deposit may already be on the chain', () => {
    const v = review({ reconcile: UNSEARCHED });
    expect(v).toMatchObject({ allowed: true, kind: 'search-incomplete', consent: { userAcknowledged: true, acknowledgeUnsearched: true } });
    expect(v.consent).not.toHaveProperty('acknowledgeMatchingDeposit');
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['not-fully-searched', 'deposit-twice']);
    expect(`${v.summary} ${v.warnings.join(' ')}`).toMatch(/may already be on the chain/);
    expect(v.warnings.join(' ')).toMatch(/both can go through/);
    expect(v.warnings.join(' ')).toMatch(/transaction hash/);
    clean(v);
  });

  it('REG-08: an unfinished search is its own status, never "not on the chain yet"', () => {
    const v = reconcileView(UNSEARCHED);
    expect(v).toMatchObject({ label: 'Sent, check not finished', tone: 'warning', canAbandon: false, acknowledgedExit: 'search-incomplete' });
    expect(v.explanation.summary).toMatch(/may already be on the chain/);
    const was = reconcileView(rc('needs-scan', 'log-range-too-large', { state: 'included' }));
    expect(was).toMatchObject({ label: 'Check not finished', tone: 'warning', acknowledgedExit: null });
    clean([v, was]);
  });

  it('AB2-NEW-07 / REG-08: only a submitted deposit has these exits; every other combination is refused without consent', () => {
    for (const operation of ['private-transfer', 'withdrawal', 'exit-to-origin'] as const) {
      for (const reconcile of [MATCH, UNSEARCHED]) expect(review({ operation, reconcile })).toMatchObject({ allowed: false, consent: null, acknowledgements: [] });
    }
    for (const reconcile of [rc('needs-scan', 'receipt-not-bound'), rc('needs-scan', 'log-range-too-large'), { ...UNSEARCHED, abandonable: true }, { ...UNSEARCHED, state: 'included' as SettlementState }]) {
      expect(review({ reconcile }), JSON.stringify(reconcile)).toMatchObject({ allowed: false, consent: null });
    }
  });

  it('W6-04: the plain reviews ask for no extra flag', () => {
    const plain = { userAcknowledged: true };
    expect(review({ reconcile: rc('pending', 'no-receipt', { abandonable: true }) }).consent).toEqual(plain);
    expect(review({ operation: 'withdrawal', reconcile: rc('pending', 'reverted-replayable', { abandonable: true }) }).consent).toEqual(plain);
    expect(review({ state: 'quoted', everSubmitted: false, reconcile: undefined }).consent).toEqual(plain);
  });

  it('AB2-R3-05 / AB2-NEW-07 real provider: the matching deposit goes from status to review to abandon with the consent of the view', async () => {
    const a = await submitted('deposit');
    landWrapped(a.chain);
    const r = await a.provider.reconcile({ intentDigest: a.d });
    expect(reconcileView(r)).toMatchObject({ label: 'Probably on the chain', acknowledgedExit: 'matching-deposit' });
    const v = await reviewOf(a, 'deposit', r);
    expect(v.kind).toBe('matching-deposit');
    const done = await a.provider.abandon({ intentDigest: a.d, ...(v.consent as Omit<AbandonQuery, 'intentDigest'>) });
    const after = reconcileView({ ...done, everSubmitted: (await a.record()).everSubmitted });
    expect(after).toMatchObject({ status: 'abandoned', label: 'Stopped waiting, still watched', tone: 'warning', acknowledgedExit: null });
    expect(after.explanation.summary).toMatch(/most likely this one/);
    expect(after.nextAction).toMatch(/Do not deposit again/);
    clean(after);
    // Checked again later it is still the same watched record, not a new exit.
    expect(reconcileView(await a.provider.reconcile({ intentDigest: a.d }))).toMatchObject({ label: 'Probably on the chain', acknowledgedExit: null });
  });

  it('REG-08 real provider: the unsearched deposit goes from status to review to abandon with the consent of the view', async () => {
    const a = await submitted('deposit');
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    const r = await a.provider.reconcile({ intentDigest: a.d });
    const v = await reviewOf(a, 'deposit', r);
    expect(v.kind).toBe('search-incomplete');
    const done = await a.provider.abandon({ intentDigest: a.d, ...(v.consent as Omit<AbandonQuery, 'intentDigest'>) });
    const after = reconcileView(done);
    expect(after).toMatchObject({ label: 'Stopped waiting, still watched', tone: 'warning' });
    expect(after.explanation.summary).toMatch(/may already be on the chain/);
    clean(after);
  });
});

describe('UI-V2-01: the matching-deposit review also works when the search of `abandon` does not reach the match', () => {
  const consentOf = (v: { readonly consent: unknown }) => v.consent as Omit<AbandonQuery, 'intentDigest'>;

  it('UI-V2-01 real provider: a deposit that landed far after the submission, checked with the hash from the wallet', async () => {
    const a = await submitted('deposit');
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 10n;
    landWrapped(a.chain);
    const r = await a.provider.reconcile({ intentDigest: a.d, txHash: WRAPPED });
    const v = await reviewOf(a, 'deposit', r);
    expect(v.kind).toBe('matching-deposit');
    const after = reconcileView(await a.provider.abandon({ intentDigest: a.d, ...consentOf(v) }));
    expect(after).toMatchObject({ status: 'abandoned', label: 'Stopped waiting, still watched', tone: 'warning' });
    expect(after.explanation.summary).toMatch(/may already be on the chain/);
    clean(after);
  });

  it('UI-V2-01 real provider: the RPC provider serves no logs at all', async () => {
    const a = await submitted('deposit');
    landWrapped(a.chain);
    a.chain.getLogs = () => Promise.reject(new Error('method not found'));
    const r = await a.provider.reconcile({ intentDigest: a.d, txHash: WRAPPED });
    const v = await reviewOf(a, 'deposit', r);
    expect(v.kind).toBe('matching-deposit');
    expect((await a.provider.abandon({ intentDigest: a.d, ...consentOf(v) })).status).toBe('abandoned');
  });

  it('UI-V2-01 real provider: a match found with a search start that `abandon` does not take', async () => {
    const a = await submitted('deposit');
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 10n;
    const from = Number(a.chain.block);
    landWrapped(a.chain);
    const r = await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: from });
    const v = await reviewOf(a, 'deposit', r);
    expect(v.kind).toBe('matching-deposit');
    expect((await a.provider.abandon({ intentDigest: a.d, ...consentOf(v) })).status).toBe('abandoned');
  });

  it('UI-V2-01 real provider: the wider consent does not stop a deposit that is certainly ours or too young', async () => {
    const own = await submitted('deposit');
    const hash = lower(CAPTURE.shield.receipt.transactionHash);
    const v = review();
    own.chain.receipts.set(hash, { ...receiptOf(CAPTURE.shield), blockNumber: own.chain.block + 1n });
    own.chain.block += 5n;
    await expect(own.provider.abandon({ intentDigest: own.d, ...consentOf(v) })).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRED' });
    const young = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 50 }) } });
    landWrapped(young.chain);
    await expect(young.provider.abandon({ intentDigest: young.d, ...consentOf(v) })).rejects.toThrow();
    expect((await young.record()).state).toBe('submitted');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('UI-V2-07: a review names the payment it is about', () => {
  const other = `sha256:${'b2'.repeat(32)}`;

  it('UI-V2-07: every review, allowed or refused, carries the digest and a short payment line', () => {
    const cases = [
      review(), review({ reconcile: UNSEARCHED }), review({ reconcile: rc('pending', 'no-receipt', { abandonable: true }) }), review({ state: 'quoted', everSubmitted: false, reconcile: undefined }),
      review({ state: 'confirmed', reconcile: undefined }),
    ];
    for (const v of cases) {
      expect(v.payment).toEqual({ intentDigest: PAYMENT.intentDigest, text: 'Shield of 1.5 tUSD on Local test chain (31337)' });
      clean(v);
    }
    expect(cases.map((v) => v.allowed)).toEqual([true, true, true, true, false]);
    expect(review({ payment: { ...PAYMENT, intentDigest: other } }).payment?.intentDigest).toBe(other);
    expect(review({ operation: 'withdrawal', reconcile: rc('pending', 'no-receipt', { abandonable: true }) }).payment?.text).toBe('Unshield of 1.5 tUSD on Local test chain (31337)');
  });

  it('AB2-NEW-03 / UI-V2-07: a repaired record without an amount is still offered, and the line says that the amount is not known', () => {
    const v = review({ payment: { ...PAYMENT, amount: null } });
    expect(v).toMatchObject({ allowed: true, payment: { text: 'Shield on Local test chain (31337), amount not known' } });
    clean(v);
  });

  it('UI-V2-07 real provider: a status check of another payment never opens the review', async () => {
    const a = await submitted('deposit');
    landWrapped(a.chain);
    const r = await a.provider.reconcile({ intentDigest: a.d });
    expect(review({ payment: { ...PAYMENT, intentDigest: a.d }, reconcile: r }).allowed).toBe(true);
    const v = review({ payment: { ...PAYMENT, intentDigest: other }, reconcile: r });
    expect(v).toMatchObject({ allowed: false, consent: null, payment: { intentDigest: other } });
    expect(v.blockedReason).toMatch(/belongs to another payment/);
    clean(v);
  });

  it('UI-V2-07: without a readable payment nothing can be stopped', () => {
    const asset = PAYMENT.amount?.asset;
    for (const bad of [
      undefined, null, 'x', {}, { ...PAYMENT, intentDigest: 'x' }, { ...PAYMENT, intentDigest: undefined }, { ...PAYMENT, chainId: '31337' }, { ...PAYMENT, chainId: -1 }, { ...PAYMENT, amount: undefined },
      { ...PAYMENT, amount: { value: 5, asset } }, { ...PAYMENT, amount: { value: -1n, asset } }, { ...PAYMENT, amount: { value: 1n } }, { ...PAYMENT, amount: { value: 1n, asset: { ...asset, decimals: 6.5 } } },
      { ...PAYMENT, amount: { value: 1n, asset: { ...asset, symbol: 'fully audited' } } }, { ...PAYMENT, amount: { value: 1n, asset: { ...asset, symbol: '' } } },
    ]) {
      const v = review({ payment: bad as never });
      expect(v, String(JSON.stringify(bad, (_k, x: unknown) => (typeof x === 'bigint' ? String(x) : x)))).toMatchObject({ allowed: false, kind: 'not-allowed', payment: null, consent: null });
      expect(v.blockedReason).toMatch(/could not be read/);
      clean(v);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('FV2-03 / REG-03 / R1-ABANDON-SCAN: each result of the provider says what the chain showed', () => {
  it('FV2-03 real provider: an included spend that re-reads as reverted is shown as failed on the chain and can be given up', async () => {
    const a = await submitted('transfer', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer), blockNumber: a.chain.block });
    const inc = await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash });
    expect(reconcileView(inc)).toMatchObject({ status: 'included', canAbandon: false, acknowledgedExit: null });
    expect((await reviewOf(a, 'private-transfer', inc)).blockedReason).toMatch(/already in a block/);
    a.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer, 'reverted'), blockNumber: a.chain.block + 1n });
    a.chain.block += 5n;
    const r = await a.provider.reconcile({ intentDigest: a.d });
    expect(r).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'reverted-replayable' });
    const v = reconcileView(r);
    expect(v).toMatchObject({ label: 'Failed on the chain, can be sent again', tone: 'warning', canAbandon: true });
    expect(v.explanation.summary).not.toMatch(/does not show it/);
    const rv = await reviewOf(a, 'private-transfer', r);
    expect(rv).toMatchObject({ allowed: true, kind: 'reverted-replayable', consent: { userAcknowledged: true } });
    expect((await a.provider.abandon({ intentDigest: a.d, ...(rv.consent as Omit<AbandonQuery, 'intentDigest'>) })).status).toBe('abandoned');
  });

  it('REG-03: "failed" says whether the chain was read, another payment took the funds, or only the record says so', () => {
    const own = reconcileView(rc('failed', 'receipt', { state: 'failed' }));
    const other = reconcileView(rc('failed', 'nullifier-spent', { state: 'failed' }));
    const record = reconcileView(rc('failed', 'none', { state: 'failed' }));
    expect(own.explanation.summary).toMatch(/failed on the chain/);
    expect(other.explanation.summary).toMatch(/can never go through/);
    expect(record.explanation.summary).toMatch(/record on this device/);
    expect(record.explanation.summary).not.toMatch(/chain was checked/);
    for (const v of [own, other, record]) expect(v.tone).toBe('danger');
    clean([own, other, record]);
  });

  it('REG-03: spent funds that cannot be told apart from this payment are not blamed on another transaction', () => {
    const v = reconcileView(rc('needs-scan', 'nullifier-spent'));
    expect(v.explanation.details.join(' ')).toMatch(/already spent on the chain/);
    expect(v.explanation.details.join(' ')).toMatch(/may be this payment/);
    clean(v);
  });

  it('W6-10: a failure that is not final yet is neither "not on the chain" nor final', () => {
    const v = reconcileView(rc('pending', 'reverted-not-final'));
    expect(v).toMatchObject({ label: 'Failed on the chain, not final yet', tone: 'warning', canAbandon: false, acknowledgedExit: null });
    expect(v.nextAction).toMatch(/Do not send it again/);
    clean(v);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('REG-2 / REG-09 / FV-01: every refusal says what failed and what clears it', () => {
  const recovery = (reason: RecoveryReason, detail: RecoveryDetail | null) => settlementErrorView(new RailgunRecoveryError(reason, 'fixed', detail));

  it('REG-2: a lost journal has its own error text: spending stays blocked and a newer copy or a full scan does not help', () => {
    const lost = recovery('INVENTORY_INCOMPLETE', 'journal-lost');
    const plain = recovery('INVENTORY_INCOMPLETE', null);
    expect(lost).toMatchObject({ reason: 'INVENTORY_INCOMPLETE', detail: 'journal-lost', tone: 'danger', retryable: false });
    expect(lost.title).not.toBe(plain.title);
    expect(lost.summary).toMatch(/Spending stays blocked/);
    expect(lost.nextAction).not.toMatch(/newer copy|full scan/);
    expect(plain).toMatchObject({ detail: null });
    clean([lost, plain]);
  });

  it('REG-2: the waiting rule of an accepted loss is a wait, not "run the scan again"', () => {
    const v = recovery('SCAN_INCOMPLETE', 'journal-loss-too-recent');
    expect(v).toMatchObject({ detail: 'journal-loss-too-recent', tone: 'info', retryable: true });
    expect(v.summary).toMatch(/more blocks/);
    expect(v.nextAction).toMatch(/Wait/);
    expect(v.nextAction).not.toMatch(/scan again/);
  });

  it('FV-01 / REG-3: an old backup confirmation asks for the recovery phrase again and says balances stay visible', () => {
    const v = recovery('BACKUP_UNCONFIRMED', 'backup-too-old');
    expect(v.title).not.toBe(recovery('BACKUP_UNCONFIRMED', null).title);
    expect(v.summary).toMatch(/too long ago/);
    expect(v.summary).toMatch(/balance stays visible/);
    expect(v.nextAction).toMatch(/recovery phrase/);
  });

  it('REG-5: a scan that started too late is cleared by a restore, not by the same scan', () => {
    const v = recovery('SCAN_INCOMPLETE', 'scan-starts-too-late');
    expect(v.nextAction).toMatch(/[Rr]estore/);
    expect(v.retryable).toBe(false);
  });

  it('REG-2: a detail this version does not know is a blocked, fail-closed text and is not copied into the view', () => {
    const v = recovery('INVENTORY_INCOMPLETE', 'made-up-detail' as RecoveryDetail);
    expect(v).toMatchObject({ reason: 'INVENTORY_INCOMPLETE', detail: 'unknown', tone: 'danger', retryable: false });
    expect(v.summary).toMatch(/does not know/);
    expect(allStrings(v).join(' ')).not.toMatch(/made-up/);
    clean(v);
  });

  it('REG-09: REPEAT_PAYMENT says the same payment is confirmed and leads back to the review, never to a plain retry', () => {
    const v = settlementErrorView(new RailgunSettlementError('REPEAT_PAYMENT', 'fixed'));
    expect(v).toMatchObject({ code: 'DUPLICATE_AUTHORIZATION', reason: 'REPEAT_PAYMENT', detail: null, tone: 'warning', retryable: false });
    expect(v.summary).toMatch(/already confirmed on the chain/);
    expect(v.nextAction).toMatch(/review/);
    expect(v.nextAction).toMatch(/pay it again/);
    expect(v.title).not.toBe(settlementErrorView(new SettlementError('DUPLICATE_AUTHORIZATION', 'fixed')).title);
    clean(v);
  });

  it('F2 own texts: every adapter reason has a summary of its own, different from its code text and from every other reason', () => {
    const seen = new Set<string>();
    for (const r of RAILGUN_ERROR_REASONS) {
      const v = settlementErrorView(new RailgunSettlementError(r, 'fixed'));
      expect(v.summary, r).not.toBe(settlementErrorView(new SettlementError(RAILGUN_ERROR_MAP[r], 'fixed')).summary);
      expect(v.tone, r).not.toBe('success');
      seen.add(v.summary);
      clean(v);
    }
    expect(seen.size).toBe(RAILGUN_ERROR_REASONS.length);
  });

  it('F2 own texts: a code or reason that is not in the tables is a generic failure, never blank', () => {
    const odd = new RailgunRecoveryError('SCAN_STALE', 'fixed');
    Object.assign(odd, { reason: 'NEW_REASON' });
    const v = settlementErrorView(odd);
    expect(v).toMatchObject({ reason: null, title: 'Unexpected error', tone: 'danger', retryable: false });
    const rail = new RailgunSettlementError('ABORTED', 'fixed');
    Object.assign(rail, { reason: 'NEW_REASON' });
    expect(settlementErrorView(rail)).toMatchObject({ reason: null, title: 'Unexpected error', tone: 'danger', retryable: false });
    const code = new SettlementError('INVALID_INPUT', 'fixed');
    Object.assign(code, { code: 'NEW_CODE' });
    expect(settlementErrorView(code)).toMatchObject({ code: 'INVALID_INPUT', title: 'Unexpected error', tone: 'danger', retryable: false });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('REG-09 / REG-2 / DOC-4: the review before authorizing', () => {
  const summary = async (operation: Operation, over: Partial<AuthorizationInput> = {}) =>
    authorizationSummary({ prepared: await preparedFor(operation, 'self-submission'), chainId: 31337, recipient: '0zk1synthetic', gasPayerAddress: SUBMITTER, ...over });

  it('REG-09: a repeated payment adds a warning and an acknowledgement, and only then the repeatPayment flag', async () => {
    const plain = await summary('private-transfer');
    expect(plain).toMatchObject({ warnings: [], consent: {} });
    const again = await summary('private-transfer', { repeatPayment: true });
    expect(again.consent).toEqual({ repeatPayment: true });
    expect(again.acknowledgements.map((a) => a.id)).toEqual(['repeat-payment', ...plain.acknowledgements.map((a) => a.id)]);
    expect(again.acknowledgements[0]?.text).toMatch(/pay it again/);
    expect(again.warnings.join(' ')).toMatch(/already confirmed on the chain/);
    expect(again.warnings.join(' ')).toMatch(/pays twice/);
    clean([again.warnings, again.acknowledgements]);
  });

  it('REG-09: a repeat value that is not a boolean shows the warning but never gives the flag', async () => {
    const odd = await summary('private-transfer', { repeatPayment: 'yes' as never });
    expect(odd.acknowledgements.map((a) => a.id)).toContain('repeat-payment');
    expect(odd.consent).toEqual({});
    expect((await summary('private-transfer', { repeatPayment: false })).warnings).toEqual([]);
  });

  it('REG-2: after an accepted journal loss every payment shows the pay-twice warning and its acknowledgement', async () => {
    const v = await summary('private-transfer', { journalLossAccepted: true, repeatPayment: true });
    expect(v.acknowledgements.map((a) => a.id).slice(0, 2)).toEqual(['repeat-payment', 'journal-loss']);
    expect(v.warnings).toHaveLength(2);
    expect(v.warnings[1]).toMatch(/recovery record are not known here/);
    expect(v.warnings[1]).toMatch(/paid twice/);
    expect(v.consent).toEqual({ repeatPayment: true });
    clean([v.warnings, v.acknowledgements]);
  });

  it('DOC-4: a self-submitted shielded transfer tells the payer that the payee can learn the public address', async () => {
    const v = await summary('private-transfer');
    expect(v.gasPayer.payeeText).toContain(SUBMITTER);
    expect(v.gasPayer.payeeText).toMatch(/payee can look up the transaction/);
    expect(v.gasPayer.payeeText).toMatch(/likely learn/);
    expect(v.acknowledgements.find((a) => a.id === 'gas-payer-link')?.text).toMatch(/the payee can likely see it too/);
    expect((await summary('private-transfer', { gasPayerAddress: 'nonsense' })).gasPayer.payeeText).toMatch(/your public wallet address/);
    for (const op of ['deposit', 'withdrawal'] as const) expect((await summary(op)).gasPayer.payeeText, op).toBeNull();
    const relayed = authorizationSummary({ prepared: await preparedFor('private-transfer', 'relayed-submission'), chainId: 31337, recipient: '0zk1synthetic', gasPayerAddress: SUBMITTER });
    expect(relayed.gasPayer.payeeText).toBeNull();
    clean(v.gasPayer);
  });

  it('REG-09 real provider: the refusal of a repeated deposit leads to a review whose consent is accepted', async () => {
    const a = await submitted('deposit');
    const hash = lower(CAPTURE.shield.receipt.transactionHash);
    a.chain.receipts.set(hash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block });
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: hash })).status).toBe('confirmed');
    const refused = await authorizeReviewed(a, deposit(), { from: DEPOSITOR }).then(() => null, (e: unknown) => e);
    expect(settlementErrorView(refused)).toMatchObject({ reason: 'REPEAT_PAYMENT', title: 'Same payment already on record' });
    const again = deposit();
    const v = authorizationSummary({ prepared: await prepare(a.provider, again), chainId: 31337, recipient: PAYER_0ZK, gasPayerAddress: DEPOSITOR, repeatPayment: true });
    expect((await authorizeReviewed(a, again, { from: DEPOSITOR, ...v.consent })).operation).toBe('deposit');
  });
});

describe('F2 fail closed: a value this version does not know is never blank and never a success', () => {
  const NEW = 'new-value' as never;

  it('AB2-NEW-03: a confirmed payment says whether its fee was compared', () => {
    const at = (feeCheck: 'match' | 'discrepancy' | 'not-applicable') => reconcileView(rc('confirmed', 'receipt', { state: 'confirmed', feeCheck }));
    expect(at('match').feeText).toMatch(/match what you reviewed/);
    expect(at('discrepancy').feeText).toMatch(/differ/);
    expect(at('not-applicable').feeText).toMatch(/not compared/);
    expect(reconcileView(rc('pending', 'no-receipt')).feeText).toBeNull();
    expect(reconcileView(rc('confirmed', 'receipt', { feeCheck: NEW }))).toMatchObject({ status: 'unknown', feeText: null });
  });

  it('eligibility: an unknown status blocks spending and says so', () => {
    const result = { status: NEW, reason: 'synthetic', source: 'synthetic', checkedAt: SYNTHETIC_NOW } as unknown as EligibilityResult;
    const v = eligibilityView(result, 'required', SYNTHETIC_NOW, 600);
    expect(v).toMatchObject({ status: 'unknown', tone: 'danger', canSpend: false });
    expect(v.explanation.summary).toMatch(/does not know/);
    clean(v);
  });

  it('sync and proof progress: an unknown state is a stopped, blocked state', () => {
    const s = syncProgressView({ status: NEW, source: 'chain-events', progress: 1 });
    expect(s).toMatchObject({ tone: 'danger', canSpend: false, done: false, failed: true, percent: 0 });
    expect(s.detail).toMatch(/Spending stays blocked/);
    const p = proofProgressView({ stage: NEW, stagePercent: 100 });
    expect(p).toMatchObject({ done: false, failed: true, estimated: false, percent: 0, label: 'Proof progress not known' });
    expect(p.steps.every((x) => x.state === 'pending')).toBe(true);
    clean([s, p]);
  });

  it('authorize progress: each phase of the provider has its text; an unknown phase or fraction claims nothing', () => {
    const sync = authorizeProgressView({ phase: 'sync', fraction: 0.5 });
    const prove = authorizeProgressView({ phase: 'prove', fraction: 1 });
    expect(sync).toMatchObject({ percent: 50, done: false, failed: false });
    expect(prove).toMatchObject({ percent: 99, done: false, estimated: true });
    expect(sync.label).not.toBe(prove.label);
    const odd = authorizeProgressView({ phase: NEW, fraction: Number.NaN });
    expect(odd).toMatchObject({ percent: 0, done: false, label: 'Working on this payment' });
    expect(authorizeProgressView(null as never)).toMatchObject({ percent: 0, label: 'Working on this payment' });
    // Also true for a relayed payment: authorize only returns unsigned transactions.
    for (const v of [sync, prove, odd]) expect(v.detail).toBe('Keep this page open. Nothing is sent to the chain during this step.');
    clean([sync, prove, odd]);
  });

  it('availability: degraded is offered with its limit; an unknown or malformed answer is not selectable', () => {
    const at = (availability: unknown) => providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED, availability: availability as ProviderAvailability }], 31337)[0];
    const a = { reason: 'Spends wait until the status can be read.', checkedAt: SYNTHETIC_NOW, dependsOn: [] };
    const degraded = at({ ...a, status: 'degraded' });
    expect(degraded).toMatchObject({ badge: 'limited', selectable: true, tone: 'warning' });
    expect(degraded?.why.details[0]).toBe(a.reason);
    expect(at({ ...a, status: 'available' })).toMatchObject({ badge: 'testnet-only', selectable: true });
    for (const bad of [{ ...a, status: 'new' }, { ...a, status: undefined }, null, 'available']) expect(at(bad)).toMatchObject({ badge: 'unavailable', selectable: false, tone: 'warning' });
    clean(degraded);
    // The provider's own text for this state (provider.ts `availability`).
    const own = 'No reachable Private POI node: spends wait until POI status can be read.';
    expect(readFileSync(new URL('./provider.ts', import.meta.url), 'utf8')).toContain(own);
    expect(at({ ...a, status: 'degraded', reason: own })?.why.details[0]).toBe(own);
  });
});

describe('REG-INFO-2: probe and authenticated only choose what the UI shows', () => {
  it('REG-INFO-2: a forged activation makes the entry selectable, but the provider still refuses without a bound approval', async () => {
    const forged = { enabled: true, reason: 'forged', authenticated: true } as const;
    expect(providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: forged }], 11155111)[0]?.selectable).toBe(true);
    const good = await harness();
    const unbound = await harness({ over: { approval: { ...good.options.approval, deploymentDigest: `sha256:${'0'.repeat(64)}` } as never } });
    const refused = await authorizeReviewed(unbound, deposit(), { from: DEPOSITOR }).then(() => null, (e: unknown) => e);
    expect(settlementErrorView(refused)).toMatchObject({ code: 'ACTIVATION_REFUSED', tone: 'danger' });
  });

  it('REG-INFO-2: a claimed active probe is shown as given; the view carries no permission field', () => {
    const v = runtimeSupportView(RAILGUN_DESCRIPTOR.runtime, detectRuntime(RUNTIME_PROFILES['strict-csp-like']), { probe: 'active' });
    expect(v.supported).toBe(true);
    expect(Object.keys(v).sort()).toEqual(['details', 'missing', 'probe', 'summary', 'supported']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('UI-V2-06: a prepared payment with a value that this version does not know', () => {
  const UNKNOWN = ['new-value', '', 'constructor', '__proto__', undefined, null, 7] as const;
  const input = async (over: Partial<AuthorizationInput> = {}): Promise<AuthorizationInput> => ({
    prepared: await preparedFor('private-transfer', 'self-submission'), chainId: 31337, recipient: '0zk1synthetic', gasPayerAddress: SUBMITTER, ...over,
  });
  const blocked = (v: ReturnType<typeof authorizationSummary>, name: string): void => {
    expect(v.blockedReason, name).toMatch(/does not know/);
    expect(v, name).toMatchObject({ acknowledgements: [], consent: {}, signs: [], observers: [], contacts: [], hiddenOnChain: [], atRest: [] });
    expect(v.gasPayer).toMatchObject({ address: null, payeeText: null });
    for (const s of allStrings(v)) expect(s, name).not.toMatch(/new-value|constructor|__proto__|undefined|null/);
    clean(v);
  };

  it('UI-V2-06: is shown as a payment that cannot be reviewed, with nothing to confirm, and does not throw', async () => {
    const i = await input();
    const p = i.prepared;
    const g = p.guarantees;
    for (const x of UNKNOWN) {
      const cases: readonly (readonly [string, object])[] = [
        ['operation', { prepared: { ...p, operation: x } }], ['submission', { prepared: { ...p, submission: x } }], ['step', { prepared: { ...p, steps: [...p.steps, { ...p.steps[0], kind: x }] } }],
        ['hidden item', { prepared: { ...p, guarantees: { ...g, hiddenOnChain: [...g.hiddenOnChain, x] } } }], ['public item', { prepared: { ...p, guarantees: { ...g, publiclyObservable: [x] } } }],
        ['party', { prepared: { ...p, guarantees: { ...g, visibleTo: [...g.visibleTo, { party: x, items: ['amount'] }] } } }],
        ['item a party sees', { prepared: { ...p, guarantees: { ...g, visibleTo: [{ party: 'rpc-provider', items: ['amount', x] }] } } }],
        ['device party', { prepared: { ...p, guarantees: { ...g, atRest: [{ party: x, items: ['amount'] }] } } }], ['device item', { prepared: { ...p, guarantees: { ...g, atRest: [{ party: 'local-device', items: [x] }] } } }],
        ['service', { externalServices: ['rpc-provider', x] }],
      ];
      for (const [name, over] of cases) blocked(authorizationSummary({ ...i, ...over }), `${name} ${String(x)}`);
    }
  });

  it('UI-V2-06: a malformed payment, network or recipient is blocked in the same way', async () => {
    const i = await input();
    const p = i.prepared;
    const bad: readonly (readonly [string, unknown])[] = [
      ['nothing', null], ['no payment', { ...i, prepared: undefined }], ['no steps', { ...i, prepared: { ...p, steps: [] } }], ['steps', { ...i, prepared: { ...p, steps: 'x' } }], ['a step', { ...i, prepared: { ...p, steps: [null] } }],
      ['fees', { ...i, prepared: { ...p, fees: { ...p.fees, grossAmount: 5 } } }], ['no guarantees', { ...i, prepared: { ...p, guarantees: null } }], ['assumptions', { ...i, prepared: { ...p, guarantees: { ...p.guarantees, assumptions: undefined } } }],
      ['device list', { ...i, prepared: { ...p, guarantees: { ...p.guarantees, atRest: 'x' } } }], ['digest', { ...i, prepared: { ...p, intentDigest: 'x' } }], ['network', { ...i, chainId: '31337' }], ['recipient', { ...i, recipient: undefined }],
      ['services', { ...i, externalServices: 'rpc-provider' }],
    ];
    for (const [name, x] of bad) blocked(authorizationSummary(x as never), name);
  });

  it('UI-V2-06 / UI-V2-07: a payment that can be reviewed has no blocking reason and names its digest', async () => {
    const i = await input();
    const v = authorizationSummary(i);
    expect(v).toMatchObject({ blockedReason: null, intentDigest: i.prepared.intentDigest });
    expect(v.acknowledgements.length).toBeGreaterThan(0);
    const other = await preparedFor('private-transfer', 'self-submission');
    expect(other.intentDigest).not.toBe(i.prepared.intentDigest);
    expect(authorizationSummary({ ...i, prepared: other })).toMatchObject({ headline: v.headline, intentDigest: other.intentDigest });
    expect(authorizationSummary({ ...i, chainId: '1' as never }).intentDigest).toBeNull();
  });
});

// The provider side of AB2-R3-02 is another lane. These are its shapes: `ReconcileResult.possiblyPaidIn` and
// `AbandonQuery.acknowledgePossiblyPaid`.
describe('AB2-R3-02: a spend whose funds are gone and that may already be paid', () => {
  const HASH = `0x${'5a'.repeat(32)}`;
  const paid = (state: SettlementState, status: ReconcileStatus = 'needs-scan', over: Partial<ReconcileViewInput> = {}) => rc(status, 'nullifier-spent', { state, possiblyPaidIn: HASH, ...over });
  const review = (over: Partial<AbandonReviewInput> = {}) => abandonReviewView({ payment: PAYMENT, operation: 'private-transfer', state: 'submitted', everSubmitted: true, reconcile: paid('submitted'), ...over });

  it('AB2-R3-02: the result shows the transaction and says that it may be this payment', () => {
    for (const state of ['submitted', 'abandoned'] as const) {
      const v = reconcileView(paid(state));
      expect(v).toMatchObject({ label: 'May already be paid', tone: 'warning', canAbandon: false, acknowledgedExit: 'possibly-paid', possiblyPaidIn: HASH });
      expect(v.nextAction).toMatch(/Do not pay again/);
      clean(v);
    }
    const ended = reconcileView(paid('abandoned', 'abandoned'));
    expect(ended).toMatchObject({ label: 'Given up, may already be paid', tone: 'warning', acknowledgedExit: null, possiblyPaidIn: HASH });
    expect(reconcileView(paid('abandoned', 'abandoned', { possiblyPaidIn: undefined }))).toMatchObject({ label: 'Given up, may already be paid', possiblyPaidIn: null });
    expect(reconcileView(rc('needs-scan', 'nullifier-spent', { state: 'submitted' }))).toMatchObject({ acknowledgedExit: null, possiblyPaidIn: null });
    clean(ended);
  });

  it('AB2-R3-02: stopping has its own review and its own consent flag, also when it is already watched', () => {
    for (const v of [review(), review({ operation: 'withdrawal' }), review({ state: 'abandoned', reconcile: paid('abandoned') })]) {
      expect(v).toMatchObject({ allowed: true, kind: 'possibly-paid', confirmText: 'Stop waiting anyway', consent: { userAcknowledged: true, acknowledgePossiblyPaid: true } });
      expect(v.acknowledgements.map((a) => a.id)).toEqual(['maybe-paid', 'pay-twice']);
      expect(v.warnings.join(' ')).toMatch(/pay twice/);
      clean(v);
    }
  });

  it('AB2-R3-02: a deposit, an ended payment or a value that does not fit never opens that review', () => {
    expect(review({ operation: 'deposit' }).allowed).toBe(false);
    expect(review({ state: 'abandoned', reconcile: paid('abandoned', 'abandoned') }).allowed).toBe(false);
    expect(review({ state: 'abandoned' }).allowed).toBe(false);
    expect(review({ state: 'abandoned', reconcile: undefined }).blockedReason).toMatch(/already stopped waiting/);
    for (const bad of [
      paid('submitted', 'needs-scan', { possiblyPaidIn: 'x' }), paid('submitted', 'needs-scan', { possiblyPaidIn: true as never }), paid('submitted', 'needs-scan', { possiblyPaidIn: null as never }),
      paid('submitted', 'confirmed'), paid('submitted', 'needs-scan', { evidence: 'receipt' }), paid('submitted', 'needs-scan', { abandonable: true }),
    ]) {
      expect(reconcileView(bad)).toMatchObject({ status: 'unknown', acknowledgedExit: null, possiblyPaidIn: null });
      expect(review({ reconcile: bad }).allowed).toBe(false);
    }
  });

  it('AB2-R3-02: the repeat question also covers a payment that only may have been made', async () => {
    const e = settlementErrorView(new RailgunSettlementError('REPEAT_PAYMENT', 'fixed'));
    const v = authorizationSummary({ prepared: await preparedFor('private-transfer', 'self-submission'), chainId: 31337, recipient: '0zk1synthetic', gasPayerAddress: SUBMITTER, repeatPayment: true });
    for (const text of [e.summary, v.warnings.join(' '), v.acknowledgements[0]?.text ?? '']) expect(text).toMatch(/may already have been made/);
  });
});

describe('UI-V2-09 / r2-items-from-docs item 5: the record of the UI decisions', () => {
  const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
  const header = /^\/\*\*[\s\S]*?\*\//.exec(read('ui-model.ts'))?.[0] ?? '';
  const ids = [...header.matchAll(/^ \* - ((?:R1-F|UI)-[A-Z0-9-]+):/gm)].map((m) => m[1]!);
  /** The section "UI model" of a DEVIATIONS.md, or null. */
  const section = (doc: string): string | null => /^## [^\n]*UI model[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(doc)?.[1] ?? null;
  const missing = (doc: string): readonly string[] => { const s = section(doc); return s === null ? [] : ids.filter((id) => !s.includes(`| ${id} |`)); };

  it('lists each decision once, with its effect, and does not claim a record elsewhere that may not exist', () => {
    expect(ids).toEqual([
      'R1-F-OBSERVER', 'R1-F-DEVICE-ACK', 'R1-F-CONSENT', 'R1-F-AUTH', 'R1-F-RUNTIME', 'R1-F-WATCHED', 'R1-F-FEE-BLOCK', 'R1-F-ERRORS',
      'UI-MATCHING-DEPOSIT', 'UI-REVIEW-SUBJECT', 'UI-LOSS-INPUTS', 'UI-GIVE-UP', 'UI-UNKNOWN', 'UI-BACKUP-LIMIT',
    ]);
    expect(header).toMatch(/This list is the record/);
    if (section(read('../DEVIATIONS.md')) === null) expect(header).not.toMatch(/recorded[^.]*in\s+\*?\s*DEVIATIONS\.md/);
  });

  it('a section "UI model" in DEVIATIONS.md, where present, has a row for each of them', () => {
    expect(missing(read('../DEVIATIONS.md'))).toEqual([]);
    const rows = ids.map((id) => `| ${id} | x | y | z |`).join('\n');
    expect(missing(`# D\n\n## UI model\n\n${rows}\n`)).toEqual([]);
    expect(missing(`# D\n\n## UI model\n\n${rows.replace('| R1-F-AUTH |', '| other |')}\n\n## Next\n\n| R1-F-AUTH |\n`)).toEqual(['R1-F-AUTH']);
  });
});
