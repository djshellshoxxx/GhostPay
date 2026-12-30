// UI model tests for the W6 pass 2 and pass 3 findings and the merged R2 behaviour (GP-RAILGUN-01). Each test is named
// with its finding id. Where it says "real provider", the view input comes from the provider over the synthetic chain.
import { SettlementError, createIntent, intentDigest, type JournalRecord, type Operation, type SettlementIntent, type SettlementState } from '@ghostpay/settlement-provider';
import { describe, expect, it } from 'vitest';
import { MAX_LOG_RANGE_BLOCKS } from './chain.js';
import { RAILGUN_ERROR_MAP, RAILGUN_ERROR_REASONS, RailgunSettlementError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { AbandonQuery, ReconcileEvidence, ReconcileResult, ReconcileStatus } from './provider.js';
import { RailgunRecoveryError, type RecoveryDetail, type RecoveryReason } from './recovery/errors.js';
import {
  DEPOSITOR, EXIT, FakeChain, NOW, PAYEE_0ZK, PAYER_0ZK, SUBMITTER, TOKEN, authorizeReviewed, harness, lower, receiptOf, syntheticDeployment, type HarnessOptions,
} from './testkit.testutil.js';
import { abandonReviewView, reconcileView, settlementErrorView, type AbandonReviewInput, type ReconcileViewInput } from './ui-model.js';
import { BANNED_COPY, allStrings } from './ui-model.testutil.js';

const shieldHash = lower(CAPTURE.shield.receipt.transactionHash);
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
const review = (over: Partial<AbandonReviewInput> = {}) => abandonReviewView({ operation: 'deposit', state: 'submitted', everSubmitted: true, reconcile: MATCH, ...over });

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
  return abandonReviewView({ operation, state: r.state, everSubmitted: r.everSubmitted, reconcile });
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
  it('AB2-NEW-07: the matching-deposit review warns about depositing twice and gives exactly the flags abandon needs', () => {
    const v = review();
    expect(v).toMatchObject({ allowed: true, kind: 'matching-deposit', blockedReason: null, consent: { userAcknowledged: true, acknowledgeMatchingDeposit: true } });
    expect(v.consent).not.toHaveProperty('acknowledgeUnsearched');
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['matching-deposit', 'deposit-twice']);
    const w = v.warnings.join(' ');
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

void EXIT;
