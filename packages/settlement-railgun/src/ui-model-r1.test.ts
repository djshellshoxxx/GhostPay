// R1 tests of worker F (GP-RAILGUN-01): the dormant UI view-models for the R1 provider, adapter and recovery changes.
// Each test name starts with the finding id it closes (wp-F, or the A/B/C/R1-INT follow-up it renders). Written before
// the implementation (red log in the fix-f report).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  OBSERVERS,
  RUNTIME_PROFILES,
  SETTLEMENT_ERROR_CODES,
  SettlementError,
  createIntent,
  detectRuntime,
  evaluateActivation,
  evaluateBoundActivation,
  intentDigest,
  validateGuarantees,
  type FeeDisclosure,
  type Operation,
  type PreparedOperation,
  type RecoveryRequirement,
  type SettlementState,
} from '@ghostpay/settlement-provider';
import { guaranteeFor } from './disclosures.js';
import { RAILGUN_ERROR_MAP, RAILGUN_ERROR_REASONS, RailgunSettlementError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ReconcileEvidence, ReconcileResult, ReconcileStatus } from './provider.js';
import {
  RECOVERY_REASON_CODES,
  RailgunRecoveryError,
  type Reconciliation,
  type ReconciliationEvidence,
  type ReconciliationOutcome,
  type RecoveryReason,
  type RestoreReport,
} from './recovery/index.js';
import {
  DEPOSITOR, EXIT, NOW, PAYEE_0ZK, PAYER_0ZK, SUBMITTER, authorizeReviewed, harness, lower, prepare, receiptOf, syntheticDeployment,
} from './testkit.testutil.js';
import {
  abandonReviewView,
  authorizationSummary,
  feeDisclosureView,
  probeRuntimeSupport,
  providerSelectionEntries,
  reconcileView,
  reconciliationItemView,
  recoveryChecklistView,
  restoreReportView,
  runtimeSupportView,
  settlementErrorView,
  syncProgressView,
  transactionStatusView,
  type ReconcileViewInput,
} from './ui-model.js';
import { LOCAL_PARTY_TEXT, PARTY_TEXT } from './ui-model-text.js';
import { BANNED_COPY, PAYMENT, RAILGUN_DESCRIPTOR, SYNTHETIC_NOW, allStrings, preparedFor } from './ui-model.testutil.js';

const clean = (v: unknown): void => {
  const texts = allStrings(v);
  expect(texts.length).toBeGreaterThan(0);
  for (const t of texts) expect(t, t).not.toMatch(BANNED_COPY);
};
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const rec = (outcome: ReconciliationOutcome, evidence: ReconciliationEvidence, over: Partial<Reconciliation> = {}): Reconciliation => ({
  intentDigest: DIGEST, chainId: 11155111, evidence, outcome, block: null, recommendedState: null, ...over,
});
const rc = (status: ReconcileStatus, evidence: ReconcileEvidence, over: Partial<ReconcileViewInput> = {}): ReconcileViewInput => ({
  status, evidence, state: 'submitted', abandonable: false, feeCheck: 'not-applicable', ...over,
});
/** Wording that would turn inclusion into delivery (W6-CRYPTO-01). */
const DELIVERY = /\b(delivered|deliver(y|ed)? to|arrived|has received|paid)\b/i;

const RECONCILE_STATUSES: readonly ReconcileStatus[] = ['not-submitted', 'pending', 'included', 'confirmed', 'fee-discrepancy', 'failed', 'abandoned', 'needs-scan'];
const RECONCILE_EVIDENCE: readonly ReconcileEvidence[] = [
  'none', 'receipt', 'receipt-not-bound', 'reverted-not-final', 'reverted-replayable', 'nullifier-spent', 'no-receipt', 'log-range-too-large',
];
const OUTCOMES: readonly ReconciliationOutcome[] = ['confirmed', 'included', 'failed', 'not-sent', 'unresolved', 'conflict', 'abandoned-watched'];
const EVIDENCE: readonly ReconciliationEvidence[] = [
  'receipt-success', 'receipt-reverted', 'nullifiers-spent', 'nullifiers-partially-spent', 'not-found', 'write-ahead-not-submitted',
  'receipt-unbound', 'shield-event', 'journal-missing', 'journal-conflict',
];

// ---------------------------------------------------------------------------------------------------------------
describe('W6-CRYPTO-01: "confirmed" means included at depth, never delivered', () => {
  it('W6-CRYPTO-01: the confirmed transaction, reconcile and restore views say included at depth and that delivery is not shown', () => {
    const tx = transactionStatusView({ state: 'confirmed', everSubmitted: true });
    expect(tx.label).toBe('Confirmed on chain');
    expect(tx.explanation.summary).toMatch(/included and reached the required number of confirmations/);
    expect(tx.explanation.summary).toMatch(/does not show that the recipient/);
    const r = reconcileView(rc('confirmed', 'receipt', { state: 'confirmed', feeCheck: 'match' }));
    expect(r.label).toBe('Confirmed on chain');
    expect(r.explanation.summary).toMatch(/does not show that the recipient/);
    const restored = reconciliationItemView(rec('confirmed', 'receipt-success'));
    expect(restored.explanation.summary).toMatch(/does not show that the recipient/);
    for (const v of [tx, r, restored]) {
      clean(v);
      for (const t of allStrings(v)) expect(t, t).not.toMatch(DELIVERY);
    }
  });

  it('W6-CRYPTO-01: the authorization summary says so before the user approves', async () => {
    const s = authorizationSummary({ prepared: await preparedFor('private-transfer', 'self-submission'), chainId: 31337, recipient: '0zk1x' });
    expect(s.details.join(' ')).toMatch(/"Confirmed on chain" means[^.]*included[^.]*\. It does not show that the recipient/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('W6-CRYPTO-04: fees read on chain are labelled as of block N with the governance caveat; a fee difference is flagged', () => {
  const depositIntent = () => createIntent({
    providerId: 'railgun-v2', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: lower(CAPTURE.token.address), amount: 1_000_000n,
    recipient: PAYER_0ZK, createdAt: NOW, expiresAt: NOW + 600,
  });

  it('W6-CRYPTO-04: the real RAILGUN quote is labelled with its block and the 50% owner caveat', async () => {
    const s = await harness();
    const p = await prepare(s.provider, depositIntent());
    const block = p.providerData['feeAsOfBlock'];
    expect(block).toMatch(/^[0-9]+$/);
    const v = feeDisclosureView(p.fees, { requiredKinds: ['protocol-shield'], nowSeconds: NOW, asOfBlock: block });
    expect(v.status).toBe('ready');
    expect(v.asOfText).toBe(`Contract fees as of block ${String(block)}.`);
    expect(v.lines.find((l) => l.kind === 'protocol-shield')?.sourceText).toBe(`Read from the contract at block ${String(block)}`);
    const caveats = v.caveats.join(' ');
    expect(caveats).toMatch(/can change before your transaction is included/);
    expect(caveats).toMatch(/up to 50%/);
    expect(caveats).toMatch(/no deadline/);
    expect(caveats).toMatch(/fee difference/);
    clean(v);
  });

  it('W6-CRYPTO-04: without a valid block the fee reads "when quoted" and the caveat still shows (fail closed)', async () => {
    const p = await preparedFor('deposit', 'self-submission');
    for (const asOfBlock of [undefined, -1, 1.5, '12x', '', Number.NaN, '99999999999999999999', 2 ** 60]) {
      const v = feeDisclosureView(p.fees, { requiredKinds: ['protocol-shield'], nowSeconds: SYNTHETIC_NOW, asOfBlock });
      expect(v.asOfText, String(asOfBlock)).toBe('Contract fees as of the quote; its block was not given.');
      expect(v.lines.find((l) => l.kind === 'protocol-shield')?.sourceText).toBe('Read from the contract when quoted');
      expect(v.caveats.length).toBeGreaterThan(0);
    }
    expect(feeDisclosureView(p.fees, { requiredKinds: ['protocol-shield'], nowSeconds: SYNTHETIC_NOW, asOfBlock: 0 }).asOfText).toBe('Contract fees as of block 0.');
  });

  it('W6-CRYPTO-04: a quote with no fee read from a contract has no as-of line and no governance caveat', () => {
    const asset = { id: '0x7e57000000000000000000000000000000000001', symbol: 'tUSD', decimals: 6 };
    const d: FeeDisclosure = {
      asset, grossAmount: 100n, netAmount: 100n, expiresAt: SYNTHETIC_NOW + 60,
      components: [
        { kind: 'network-gas', payer: 'sender', asset: { id: 'native', symbol: 'tETH', decimals: 18 }, amount: { kind: 'exact', value: 1n }, deductedFromAmount: false, source: 'estimate' },
        { kind: 'ghostpay-service', payer: 'sender', asset, amount: { kind: 'exact', value: 0n }, deductedFromAmount: true, source: 'quote' },
      ],
    };
    expect(feeDisclosureView(d, { requiredKinds: [], nowSeconds: SYNTHETIC_NOW, asOfBlock: 5 })).toMatchObject({ asOfText: null, caveats: [] });
  });

  it('W6-CRYPTO-04: a fee-discrepancy reconcile result is a warning, never shown as confirmed', () => {
    for (const state of ['included', 'confirmed'] as const) {
      const v = reconcileView(rc('fee-discrepancy', 'receipt', { state, feeCheck: 'discrepancy' }));
      expect(v).toMatchObject({ label: 'Included, fee differs', tone: 'warning', feeDifference: true, canAbandon: false });
      expect(v.explanation.summary).toMatch(/differs from what you reviewed/);
      expect(v.nextAction).toMatch(/Check the amounts on the chain/);
      clean(v);
    }
    expect(reconcileView(rc('confirmed', 'receipt', { state: 'confirmed', feeCheck: 'match' })).feeDifference).toBe(false);
    // A "confirmed" status whose fee check found a difference is still shown as a fee difference (fail closed).
    expect(reconcileView(rc('confirmed', 'receipt', { state: 'confirmed', feeCheck: 'discrepancy' }))).toMatchObject({ label: 'Included, fee differs', feeDifference: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('RG-PRIV-01: every outside party is named and needs consent', () => {
  it('RG-PRIV-01: a Sepolia-shaped RAILGUN spend asks consent for the POI node, indexer and proof-file host even without a service list', async () => {
    const base = await preparedFor('private-transfer', 'relayed-submission');
    const prepared: PreparedOperation = { ...base, guarantees: validateGuarantees(guaranteeFor('private-transfer', 'relayed-submission', false)) };
    const s = authorizationSummary({ prepared, chainId: 11155111, recipient: PAYEE_0ZK });
    expect(s.contacts).toEqual(['rpc-provider', 'broadcaster', 'eligibility-service', 'indexer', 'p2p-network', 'artifact-host']);
    const ack = s.acknowledgements.find((a) => a.id === 'external-services')?.text ?? '';
    for (const re of [/RPC provider/, /broadcaster/, /Proof of Innocence/, /indexer/, /peer-to-peer/, /proof-file host/]) expect(ack).toMatch(re);
    expect(s.observers.map((o) => o.party)).toEqual(expect.arrayContaining(['eligibility-service', 'indexer', 'artifact-host']));
    expect(s.observers.find((o) => o.party === 'eligibility-service')?.sees).toEqual(expect.arrayContaining(['which shield a later unshield came from', 'that you paid this recipient']));
    expect(s.details.join(' ')).toMatch(/relayed quote/);
  });

  it('RG-PRIV-01: services from the capability report are kept, de-duplicated and listed in a fixed order', async () => {
    const s = authorizationSummary({
      prepared: await preparedFor('withdrawal', 'relayed-submission'), chainId: 31337, recipient: EXIT, externalServices: ['p2p-network', 'indexer', 'broadcaster', 'indexer'],
    });
    expect(s.contacts).toEqual(['broadcaster', 'indexer', 'p2p-network']);
  });

  it('RG-PRIV-01: the RAILGUN provider entry and the balance scan name the outside services', () => {
    const [e] = providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: { enabled: false, reason: 'off', code: 'PROVIDER_DISABLED' } }], 11155111);
    const why = e?.why.details.join(' ') ?? '';
    for (const re of [/Proof of Innocence node/, /blinded commitments/, /indexer/, /proof-file host/]) expect(why).toMatch(re);
    const scan = syncProgressView({ status: 'started', source: 'chain-events', alsoContacts: ['eligibility-service', 'indexer', 'indexer'] });
    expect(scan.detail).toMatch(/also contacts the eligibility service \(Proof of Innocence node\) and an indexer/);
    expect(scan.detail).toMatch(/blinded commitments of your notes/);
    expect(syncProgressView({ status: 'started', source: 'chain-events' }).detail).not.toMatch(/also contacts/);
    clean(scan);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('RG-PRIV-02 / R1-INT: what stays on this device (local-device) is shown on its own', () => {
  it('RG-PRIV-02: the RAILGUN atRest list is rendered under the local-device party and needs an acknowledgement', async () => {
    const base = await preparedFor('withdrawal', 'self-submission');
    const prepared: PreparedOperation = { ...base, guarantees: validateGuarantees(guaranteeFor('withdrawal', 'self-submission', true)) };
    const s = authorizationSummary({ prepared, chainId: 31337, recipient: EXIT, gasPayerAddress: SUBMITTER });
    expect(s.atRest).toHaveLength(1);
    expect(s.atRest[0]).toMatchObject({ party: 'local-device', partyText: LOCAL_PARTY_TEXT['local-device'] });
    expect(s.atRest[0]?.sees).toEqual(expect.arrayContaining(["the recipient's public 0x address", 'your shielded balance', 'which shield a later unshield came from']));
    expect(s.atRestNote).toMatch(/readable in this device's storage/);
    expect(s.acknowledgements.find((a) => a.id === 'device-storage')?.text).toMatch(/this device's storage/);
    expect(s.observers.map((o) => o.party)).not.toContain('local-device');
    const own = { ...s, signs: [], assumptions: [] };
    clean(own);
  });

  it('RG-PRIV-02: a provider that states nothing about local storage is never shown as storing nothing (fail closed)', async () => {
    const s = authorizationSummary({ prepared: await preparedFor('private-transfer', 'self-submission'), chainId: 31337, recipient: '0zk1x' });
    expect(s.atRest).toEqual([]);
    expect(s.atRestNote).toMatch(/does not say what it keeps/);
    expect(s.acknowledgements.find((a) => a.id === 'device-storage')?.text).toMatch(/does not say what it keeps/);
    for (const t of allStrings(s)) expect(t).not.toMatch(/nothing is (stored|kept)|stores nothing|keeps nothing/i);
  });

  it('RG-PRIV-02: every observer of the settlement-provider contract has party text', () => {
    const all: Readonly<Record<string, string>> = { ...PARTY_TEXT, ...LOCAL_PARTY_TEXT };
    for (const o of OBSERVERS) expect(all[o], o).toMatch(/\S/);
    expect(LOCAL_PARTY_TEXT['local-device']).toMatch(/access to this device's storage/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('W6-04 / W6-13 (A finding 4): records are classified with classifyRecord', () => {
  it('W6-04: an intent abandoned after submission is "still watched", not "cancelled before anything was sent"', () => {
    const v = transactionStatusView({ state: 'abandoned', everSubmitted: true });
    expect(v).toMatchObject({ label: 'Stopped waiting, still watched', tone: 'warning', terminal: false });
    expect(v.explanation.summary).toMatch(/may still be included later/);
    expect(v.explanation.summary).not.toMatch(/before anything was sent/);
    expect(v.nextAction).toMatch(/status changes here/);
    const before = transactionStatusView({ state: 'abandoned', everSubmitted: false });
    expect(before).toMatchObject({ label: 'Cancelled', terminal: true, nextAction: null });
    expect(before.explanation.summary).toMatch(/before anything was sent/);
    clean([v, before]);
  });

  it('W6-04: an abandoned record whose everSubmitted is unknown is shown as watched (fail closed)', () => {
    expect(transactionStatusView({ state: 'abandoned' })).toMatchObject({ label: 'Stopped waiting, still watched', terminal: false });
    expect(transactionStatusView({ state: 'abandoned', interrupted: true }).nextAction).toMatch(/status changes here/);
  });

  it('W6-13: an inconsistent record is shown as "check the chain first" whatever its state', () => {
    const bad: { state: SettlementState; everSubmitted: boolean }[] = [
      { state: 'confirmed', everSubmitted: false }, { state: 'proved', everSubmitted: true }, { state: 'expired', everSubmitted: true }, { state: 'submitted', everSubmitted: false },
    ];
    for (const r of bad) {
      const v = transactionStatusView(r);
      expect(v, r.state).toMatchObject({ label: 'Record inconsistent', tone: 'danger', terminal: false });
      expect(v.nextAction).toMatch(/Checking the chain/);
    }
  });

  it('W6-04: the recovery checklist counts watched intents from the spend gate', () => {
    const reqs: RecoveryRequirement[] = [{ id: 'mnemonic', kind: 'secret-material', description: 'Recovery phrase written down offline', mandatory: true, offlineCapable: true }];
    const v = recoveryChecklistView(reqs, { mnemonic: 'verified' }, { watchedIntents: [DIGEST, `sha256:${'cd'.repeat(32)}`] });
    expect(v.watchedText).toBe('2 payments you stopped waiting for are still being checked on the chain. A signed copy may still be included later.');
    expect(recoveryChecklistView(reqs, { mnemonic: 'verified' }, { watchedIntents: [DIGEST] }).watchedText).toMatch(/^1 payment you stopped waiting for is still/);
    expect(recoveryChecklistView(reqs, { mnemonic: 'verified' }).watchedText).toBeNull();
    expect(recoveryChecklistView(reqs, { mnemonic: 'verified' }, { watchedIntents: 'x' as never }).watchedText).toBeNull();
    clean(v);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('R1 error codes and reasons: fixed plain text, never the error message', () => {
  const LEAKY = 'boom 0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef chain 11155111 block 123456 amount 250000';
  const noLeak = (v: unknown): void => {
    clean(v);
    for (const t of allStrings(v)) expect(t, t).not.toMatch(/deadbeef|123456|250000|boom/);
  };

  it('every SettlementErrorCode has its own title, a summary and a next action', () => {
    const titles = new Set<string>();
    for (const code of SETTLEMENT_ERROR_CODES) {
      const v = settlementErrorView(new SettlementError(code, LEAKY));
      expect(v).toMatchObject({ code, reason: null });
      expect(v.summary.length).toBeGreaterThan(10);
      expect(v.nextAction.length).toBeGreaterThan(5);
      noLeak(v);
      titles.add(v.title);
    }
    expect(titles.size).toBe(SETTLEMENT_ERROR_CODES.length);
  });

  it('R1 codes: QUOTE_CHANGED, DEPENDENCY_UNAVAILABLE and RECIPIENT_INVALID say what happened and what to do', () => {
    const q = settlementErrorView(new SettlementError('QUOTE_CHANGED', LEAKY));
    expect(q).toMatchObject({ title: 'Fees or terms changed', tone: 'warning', retryable: true });
    expect(q.summary).toMatch(/changed since you reviewed/);
    expect(q.nextAction).toMatch(/Review the new quote/);
    expect(settlementErrorView(new SettlementError('DEPENDENCY_UNAVAILABLE', LEAKY)).summary).toMatch(/could not be reached or took too long/);
    expect(settlementErrorView(new SettlementError('RECIPIENT_INVALID', LEAKY)).summary).toMatch(/checksum/);
    expect(settlementErrorView(new SettlementError('RECONCILIATION_REQUIRED', LEAKY)).nextAction).toMatch(/Do not send it again/);
  });

  it('every RAILGUN reason keeps its code and fixed text; the R1 reasons have their own text', () => {
    for (const r of RAILGUN_ERROR_REASONS) {
      const v = settlementErrorView(new RailgunSettlementError(r, LEAKY));
      expect(v, r).toMatchObject({ reason: r, code: RAILGUN_ERROR_MAP[r] });
      noLeak(v);
    }
    const own = ['PORT_TIMEOUT', 'RETRY_NOT_EXCLUSIVE', 'NULLIFIER_SPENT', 'ENGINE_MISMATCH', 'VERIFIER_KAT_FAILED', 'GAS_BELOW_ESTIMATE', 'TOKEN_DECIMALS_MISMATCH'] as const;
    for (const r of own) {
      const byReason = settlementErrorView(new RailgunSettlementError(r, LEAKY));
      const byCode = settlementErrorView(new SettlementError(RAILGUN_ERROR_MAP[r], LEAKY));
      expect(byReason.summary, r).not.toBe(byCode.summary);
    }
    expect(settlementErrorView(new RailgunSettlementError('PORT_TIMEOUT', LEAKY)).title).toBe('Took too long');
    expect(settlementErrorView(new RailgunSettlementError('RETRY_NOT_EXCLUSIVE', LEAKY)).summary).toMatch(/same funds/);
    expect(settlementErrorView(new RailgunSettlementError('NULLIFIER_SPENT', LEAKY)).summary).toMatch(/already spent on the chain/);
    expect(settlementErrorView(new RailgunSettlementError('ENGINE_MISMATCH', LEAKY)).summary).toMatch(/not the wallet/);
    expect(settlementErrorView(new RailgunSettlementError('VERIFIER_KAT_FAILED', LEAKY)).summary).toMatch(/self-test/);
  });

  it('every recovery reason keeps its code and fixed text; ENGINE_WALLET_MISMATCH names the wrong wallet', () => {
    for (const r of Object.keys(RECOVERY_REASON_CODES) as RecoveryReason[]) {
      const v = settlementErrorView(new RailgunRecoveryError(r, LEAKY));
      expect(v, r).toMatchObject({ reason: r, code: RECOVERY_REASON_CODES[r] });
      noLeak(v);
    }
    const m = settlementErrorView(new RailgunRecoveryError('ENGINE_WALLET_MISMATCH', LEAKY));
    expect(m.summary).toMatch(/not the one in your recovery record/);
    expect(m.nextAction).toMatch(/Restore from your recovery phrase/);
    expect(settlementErrorView(new RailgunRecoveryError('BACKUP_UNCONFIRMED', LEAKY)).summary).toMatch(/recovery phrase/);
  });

  it('anything that is not a SettlementError, including a look-alike object, is a generic failure (fail closed)', () => {
    for (const e of [new Error(LEAKY), LEAKY, null, undefined, 42, { code: 'QUOTE_CHANGED', reason: 'PORT_TIMEOUT', message: LEAKY }]) {
      const v = settlementErrorView(e);
      expect(v).toMatchObject({ code: 'INVALID_INPUT', reason: null, title: 'Unexpected error', retryable: false, tone: 'danger' });
      expect(v.nextAction).toMatch(/Check the transaction status/);
      noLeak(v);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('R1 (B) reconcile statuses and evidence', () => {
  it('every status and evidence value has text; abandon is offered only for a pending, submitted, abandonable result', () => {
    for (const status of RECONCILE_STATUSES) {
      for (const evidence of RECONCILE_EVIDENCE) {
        for (const abandonable of [true, false]) {
          const state: SettlementState = status === 'pending' ? 'submitted' : status === 'abandoned' ? 'abandoned' : 'included';
          const v = reconcileView(rc(status, evidence, { state, abandonable }));
          expect(v.status).toBe(status);
          const offered = status === 'pending' && abandonable && (evidence === 'no-receipt' || evidence === 'reverted-replayable');
          expect(v.canAbandon, `${status}/${evidence}/${String(abandonable)}`).toBe(offered);
          clean(v);
        }
      }
    }
  });

  it('needs-scan says why: an unbound receipt is not counted, spent funds need a rescan', () => {
    const unbound = reconcileView(rc('needs-scan', 'receipt-not-bound'));
    expect(unbound).toMatchObject({ label: 'Rescan needed', tone: 'warning', canAbandon: false });
    expect(unbound.explanation.details.join(' ')).toMatch(/does not belong to this attempt/);
    expect(reconcileView(rc('needs-scan', 'nullifier-spent')).explanation.details.join(' ')).toMatch(/already spent on the chain/);
    expect(reconcileView(rc('pending', 'reverted-replayable', { abandonable: true })).explanation.details.join(' ')).toMatch(/anyone can send it again/);
    expect(reconcileView(rc('pending', 'no-receipt', { abandonable: true })).nextAction).toMatch(/stop waiting/);
  });

  it('an abandoned result is "still watched" unless it was never sent', () => {
    expect(reconcileView(rc('abandoned', 'none', { state: 'abandoned', everSubmitted: false }))).toMatchObject({ label: 'Cancelled', tone: 'neutral' });
    expect(reconcileView(rc('abandoned', 'no-receipt', { state: 'abandoned', everSubmitted: true }))).toMatchObject({ label: 'Stopped waiting, still watched', tone: 'warning' });
    expect(reconcileView(rc('abandoned', 'none', { state: 'abandoned' })).label).toBe('Stopped waiting, still watched');
  });

  it('a malformed result is "status unknown" and never offers abandon (fail closed)', () => {
    for (const bad of [rc('weird' as never, 'receipt', { abandonable: true }), rc('pending', 'odd' as never, { abandonable: true }), null, 'pending', { status: 'pending' }]) {
      const v = reconcileView(bad as never);
      expect(v).toMatchObject({ label: 'Status unknown', tone: 'danger', canAbandon: false, feeDifference: false });
      clean(v);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('W6-04 abandon flow: residual warnings and acknowledgements', () => {
  const pending = (evidence: ReconcileEvidence, abandonable = true) => rc('pending', evidence, { abandonable, state: 'submitted' });

  it('W6-04 (R1-W6-04-DEPOSIT): a submitted deposit with no receipt at depth warns that both shields can execute', () => {
    const v = abandonReviewView({ payment: PAYMENT, operation: 'deposit', state: 'submitted', everSubmitted: true, reconcile: pending('no-receipt') });
    expect(v).toMatchObject({ allowed: true, kind: 'no-receipt', blockedReason: null });
    expect(v.warnings.join(' ')).toMatch(/signed copy may still exist/);
    expect(v.warnings.join(' ')).toMatch(/both shields execute/);
    expect(v.warnings.join(' ')).toMatch(/keeps being checked/);
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['may-still-land', 'double-shield']);
    clean(v);
  });

  it('W6-04 (R1-W6-04-RETRY): a submitted spend with no receipt warns about retries with other funds and about different payments', () => {
    const v = abandonReviewView({ payment: PAYMENT, operation: 'withdrawal', state: 'submitted', everSubmitted: true, reconcile: pending('no-receipt') });
    expect(v).toMatchObject({ allowed: true, kind: 'no-receipt' });
    expect(v.warnings.join(' ')).toMatch(/must spend at least one of the same funds/);
    expect(v.warnings.join(' ')).toMatch(/A different payment[^.]*is not blocked/);
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['may-still-land', 'retry-same-funds', 'different-payment']);
    clean(v);
  });

  it('W6-04 (R1-INT-W6-04): a reverted-replayable spend warns that anyone can resend the old proof', () => {
    const v = abandonReviewView({ payment: PAYMENT, operation: 'private-transfer', state: 'submitted', everSubmitted: true, reconcile: pending('reverted-replayable') });
    expect(v).toMatchObject({ allowed: true, kind: 'reverted-replayable' });
    expect(v.warnings.join(' ')).toMatch(/anyone, not only you, can send it again/);
    expect(v.acknowledgements.map((a) => a.id)).toEqual(['replayable-by-anyone', 'retry-same-funds', 'different-payment']);
    clean(v);
  });

  it('W6-04: before submission, cancelling is final and needs one confirmation', () => {
    for (const state of ['draft', 'quoted', 'authorized', 'proving', 'proved'] as const) {
      const v = abandonReviewView({ payment: PAYMENT, operation: 'deposit', state, everSubmitted: false });
      expect(v).toMatchObject({ allowed: true, kind: 'before-submission' });
      expect(v.summary).toMatch(/Nothing was sent/);
      expect(v.acknowledgements.map((a) => a.id)).toEqual(['cancel']);
    }
  });

  it('W6-04: the view refuses unless the provider reported abandonable evidence (fail closed)', () => {
    const cases: Omit<Parameters<typeof abandonReviewView>[0], 'payment'>[] = [
      { operation: 'withdrawal', state: 'submitted', everSubmitted: true },
      { operation: 'withdrawal', state: 'submitted', everSubmitted: true, reconcile: pending('no-receipt', false) },
      { operation: 'withdrawal', state: 'submitted', everSubmitted: true, reconcile: pending('reverted-not-final') },
      { operation: 'deposit', state: 'submitted', everSubmitted: true, reconcile: pending('reverted-replayable') },
      { operation: 'withdrawal', state: 'submitted', everSubmitted: true, reconcile: rc('needs-scan', 'no-receipt', { abandonable: true }) },
      { operation: 'withdrawal', state: 'included', everSubmitted: true, reconcile: pending('no-receipt') },
      { operation: 'withdrawal', state: 'confirmed', everSubmitted: true },
      { operation: 'withdrawal', state: 'abandoned', everSubmitted: true },
      { operation: 'withdrawal', state: 'proved', everSubmitted: true },
      { operation: 'nonsense' as Operation, state: 'submitted', everSubmitted: true, reconcile: pending('no-receipt') },
    ];
    for (const c of cases) {
      const v = abandonReviewView({ payment: PAYMENT, ...c });
      expect(v, JSON.stringify(c)).toMatchObject({ allowed: false, kind: 'not-allowed', acknowledgements: [] });
      expect(v.blockedReason).toMatch(/\S/);
      clean(v);
    }
    expect(abandonReviewView({ payment: PAYMENT, ...cases[5] } as never).blockedReason).toMatch(/in a block/);
    expect(abandonReviewView({ payment: PAYMENT, ...cases[8] } as never).blockedReason).toMatch(/Check the chain first/);
  });

  it('W6-04: after submission, abandon is offered only with provider evidence (property)', () => {
    const states = fc.constantFrom<SettlementState>('submitted', 'included', 'confirmed', 'failed', 'abandoned');
    fc.assert(fc.property(fc.constantFrom<Operation>('deposit', 'private-transfer', 'withdrawal'), states, fc.constantFrom(...RECONCILE_STATUSES), fc.constantFrom(...RECONCILE_EVIDENCE), fc.boolean(),
      (operation, state, status, evidence, abandonable) => {
        const v = abandonReviewView({ payment: PAYMENT, operation, state, everSubmitted: true, reconcile: rc(status, evidence, { abandonable, state }) });
        const plain = abandonable && (evidence === 'no-receipt' || (evidence === 'reverted-replayable' && operation !== 'deposit'));
        // AB2-R3-05 / REG-08 (R3): an unfinished deposit search has a review of its own, with its own consent flag.
        const unsearched = !abandonable && evidence === 'log-range-too-large' && operation === 'deposit';
        const expected = state === 'submitted' && status === 'pending' && (plain || unsearched);
        return v.allowed === expected && (v.consent !== null) === expected && (v.allowed || v.acknowledgements.length === 0) &&
          (v.consent?.acknowledgeUnsearched === true) === (expected && unsearched);
      }), { numRuns: 6000, seed: 404 });
  });

  it('W6-04 end to end: a real RAILGUN spend reverted at depth, the review view, abandon, and the watched status', async () => {
    const s = await harness({ over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    const i = createIntent({
      providerId: 'railgun-v2', operation: 'private-transfer', submission: 'self-submission', chainId: 31337, asset: lower(CAPTURE.token.address), amount: 250_000n,
      recipient: PAYEE_0ZK, createdAt: NOW, expiresAt: NOW + 600,
    });
    const d = await intentDigest(i);
    await authorizeReviewed(s, i, { from: SUBMITTER });
    const hash = lower(CAPTURE.transfer.receipt.transactionHash);
    s.chain.receipts.set(hash, { ...receiptOf(CAPTURE.transfer, 'reverted'), blockNumber: 1002n });
    s.chain.block = 1004n;
    const r: ReconcileResult = await s.provider.reconcile({ intentDigest: d, txHash: hash });
    const before = (await s.guard.records()).find((x) => x.intentDigest === d);
    expect(before?.state).toBe('submitted');
    expect(reconcileView({ ...r, everSubmitted: before?.everSubmitted }).canAbandon).toBe(true);
    const review = abandonReviewView({ payment: { ...PAYMENT, intentDigest: d }, operation: 'private-transfer', state: before?.state as SettlementState, everSubmitted: before?.everSubmitted === true, reconcile: r });
    expect(review).toMatchObject({ allowed: true, kind: 'reverted-replayable' });
    const ab = await s.provider.abandon({ intentDigest: d, txHashes: [hash], userAcknowledged: true });
    const after = (await s.guard.records()).find((x) => x.intentDigest === d);
    expect(transactionStatusView({ state: after?.state as SettlementState, everSubmitted: after?.everSubmitted }).label).toBe('Stopped waiting, still watched');
    expect(reconcileView({ ...ab, everSubmitted: after?.everSubmitted }).label).toBe('Stopped waiting, still watched');
    expect(abandonReviewView({ payment: { ...PAYMENT, intentDigest: d }, operation: 'private-transfer', state: after?.state as SettlementState, everSubmitted: true, reconcile: ab }).allowed).toBe(false);
    void DEPOSITOR;
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('C recovery outcomes in the restore report', () => {
  it('every outcome and evidence value has text; abandoned-watched is watched and final', () => {
    for (const o of OUTCOMES) {
      for (const e of EVIDENCE) {
        const v = reconciliationItemView(rec(o, e));
        expect(v).toMatchObject({ outcome: o, intentDigest: DIGEST, watched: o === 'abandoned-watched' });
        expect(v.final).toBe(['confirmed', 'failed', 'not-sent', 'abandoned-watched'].includes(o));
        expect(v.explanation.details.length).toBe(1);
        clean(v);
      }
    }
    const w = reconciliationItemView(rec('abandoned-watched', 'not-found'));
    expect(w).toMatchObject({ label: 'Stopped waiting, still watched', tone: 'warning' });
    expect(w.explanation.summary).toMatch(/keeps being checked/);
  });

  it('receipt-unbound, shield-event, journal-missing and journal-conflict are explained', () => {
    const detail = (e: ReconciliationEvidence): string => reconciliationItemView(rec('unresolved', e)).explanation.details.join(' ');
    expect(detail('receipt-unbound')).toMatch(/none belongs to this payment/);
    expect(detail('shield-event')).toMatch(/found on the chain by the note it created/);
    expect(detail('journal-missing')).toMatch(/does not list it/);
    expect(detail('journal-conflict')).toMatch(/says it was not sent/);
    expect(reconciliationItemView(rec('conflict', 'journal-conflict'))).toMatchObject({ label: 'Conflicting evidence', tone: 'danger', final: false });
  });

  it('a malformed reconciliation is "needs review", never final (fail closed)', () => {
    for (const bad of [rec('weird' as never, 'not-found'), rec('confirmed', 'odd' as never), null]) {
      const v = reconciliationItemView(bad as never);
      expect(v).toMatchObject({ label: 'Needs review', tone: 'danger', final: false, watched: false });
    }
  });

  it('the report never allows spending, warns about a lost or unknown journal, and lists completeness flags per network', () => {
    const base: RestoreReport = {
      phase: 'reconciling', walletFingerprint: `sha256:${'ef'.repeat(32)}`, inventorySequence: 2, canSpend: false, journalLost: false,
      flags: [{ chainId: 11155111, flag: 'first-activity-unknown' }], chains: [],
      reconciliations: [rec('abandoned-watched', 'not-found'), rec('unresolved', 'journal-missing', { intentDigest: `sha256:${'01'.repeat(32)}` }), rec('confirmed', 'receipt-success', { intentDigest: `sha256:${'02'.repeat(32)}` })],
      unresolved: [`sha256:${'01'.repeat(32)}`], nextInventory: null, journalCoverage: 'complete',
    };
    const v = restoreReportView(base, null);
    expect(v).toMatchObject({ phase: 'reconciling', phaseLabel: 'Checking earlier payments', canSpend: false, watchedCount: 1, unresolvedCount: 1, journalWarning: null });
    expect(v.summary).toMatch(/Spending is decided by the recovery checks/);
    expect(v.flags).toEqual(['Ethereum Sepolia test network: the first activity block is not recorded, so the scan starts at the contract deployment block.']);
    expect(v.items.map((x) => x.outcome)).toEqual(['abandoned-watched', 'unresolved', 'confirmed']);
    clean(v);
    expect(restoreReportView({ ...base, journalLost: true }, null).journalWarning).toMatch(/lost/);
    expect(restoreReportView({ ...base, journalCoverage: 'lost' }, null).journalWarning).toMatch(/lost/);
    const noCoverage = Object.fromEntries(Object.entries(base).filter(([k]) => k !== 'journalCoverage')) as unknown as RestoreReport;
    expect('journalCoverage' in noCoverage).toBe(false);
    expect(restoreReportView(noCoverage, null).journalWarning).toMatch(/not known/);
    for (const phase of ['restore-required', 'balances-unverified', 'restored'] as const) expect(restoreReportView({ ...base, phase }, null).canSpend).toBe(false);
    expect(restoreReportView({ ...base, flags: [{ chainId: 11155111, flag: 'odd' } as never] }, null).flags).toEqual([
      'A completeness check returned an unknown result; treat this restore as incomplete.',
    ]);
    expect(restoreReportView({ ...base, phase: 'odd' as never }, null)).toMatchObject({ phaseLabel: 'Unknown restore state', tone: 'danger', canSpend: false });
    expect(restoreReportView(null as never, null)).toMatchObject({ phaseLabel: 'Unknown restore state', items: [], canSpend: false });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('W5 (A, detectRuntimeAsync): runtime support needs the active probe', () => {
  const required = RAILGUN_DESCRIPTOR.runtime;

  it('W5: a synchronous report is only a hint; under a strict CSP it says everything is present, but proving stays off', () => {
    const v = runtimeSupportView(required, detectRuntime(RUNTIME_PROFILES['strict-csp-like']));
    expect(v).toMatchObject({ supported: false, probe: 'hint', missing: [] });
    expect(v.summary).toMatch(/not been tested yet/);
    clean(v);
  });

  it('W5: the active probe finds a CSP that blocks WebAssembly and blob: workers', async () => {
    const v = await probeRuntimeSupport(required, { globals: RUNTIME_PROFILES['strict-csp-like'], timeoutMs: 500 });
    expect(v).toMatchObject({ supported: false, probe: 'active' });
    expect(v.missing.map((m) => m.feature)).toEqual(['webassembly', 'web-worker']);
    const details = v.details.join(' ');
    expect(details).toMatch(/wasm-unsafe-eval/);
    expect(details).toMatch(/blob:/);
    clean(v);
  });

  it('W5: the active probe on an ordinary static host reports support', async () => {
    expect(await probeRuntimeSupport(required, { globals: RUNTIME_PROFILES['static-hosting-like'], timeoutMs: 500 })).toMatchObject({ supported: true, probe: 'active', missing: [], details: [] });
  });

  it('W5: a provider that needs neither WebAssembly nor workers is supported from the hint alone', () => {
    expect(runtimeSupportView(['bigint', 'crypto-random'], detectRuntime(RUNTIME_PROFILES['strict-csp-like']))).toMatchObject({ supported: true, probe: 'hint' });
  });

  it('W5: bad probe options or a malformed requirement list fail closed, never throw', async () => {
    expect(await probeRuntimeSupport(required, { timeoutMs: 0 })).toMatchObject({ supported: false, probe: 'active' });
    expect(await probeRuntimeSupport(['nonsense' as never], { globals: RUNTIME_PROFILES['static-hosting-like'] })).toMatchObject({ supported: false });
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('W6-07 / W6S-10 (A): provider selection needs an authenticated, bound activation off the local chain', () => {
  const legacyApproval = { approvalId: 'appr-1', scope: 'railgun-v2', chainIds: [11155111, 31337], expiresAt: SYNTHETIC_NOW + 3600 };

  it('W6S-10: a legacy, unauthenticated approval does not make RAILGUN selectable on Sepolia', () => {
    const legacy = evaluateActivation(RAILGUN_DESCRIPTOR, 11155111, legacyApproval, SYNTHETIC_NOW);
    expect(legacy.enabled).toBe(true);
    const [e] = providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: legacy }], 11155111);
    expect(e).toMatchObject({ badge: 'disabled', selectable: false, tone: 'danger' });
    expect(e?.why.summary).toMatch(/not authenticated/);
    const look = providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: { ...legacy, authenticated: 'yes' as never } }], 11155111);
    expect(look[0]?.selectable).toBe(false);
  });

  it('W6S-10: a bound approval checked by a verifier is selectable on Sepolia; the local chain needs no verifier', async () => {
    const bound = {
      ...legacyApproval, issuedAt: SYNTHETIC_NOW - 60, deploymentDigest: DIGEST, providerVersion: RAILGUN_DESCRIPTOR.version, signature: 'synthetic-signature',
    };
    const sepolia = await evaluateBoundActivation(RAILGUN_DESCRIPTOR, 11155111, bound, SYNTHETIC_NOW, { deploymentDigest: DIGEST, deploymentStatus: 'owner-approved', verifier: () => true });
    expect(sepolia).toMatchObject({ enabled: true, authenticated: true });
    const runtime = detectRuntime(RUNTIME_PROFILES['static-hosting-like']);
    expect(providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: sepolia, runtime }], 11155111)[0]).toMatchObject({ badge: 'testnet-only', selectable: true });
    const local = await evaluateBoundActivation(RAILGUN_DESCRIPTOR, 31337, bound, SYNTHETIC_NOW, { deploymentDigest: DIGEST, deploymentStatus: 'synthetic' });
    expect(local).toMatchObject({ enabled: true, authenticated: false });
    expect(providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: local, runtime }], 31337)[0]).toMatchObject({ badge: 'testnet-only', selectable: true });
  });
});
