/**
 * R1 view-models for chain reconciliation (provider `reconcile` / `abandon` results), the abandon review (W6-04) and the
 * recovery restore report (recovery `RestoreReport`). Pure data, no DOM. Re-exported by ./ui-model.ts.
 *
 * Fail closed throughout: malformed input is shown as unknown or "needs review", never as final, and the abandon review
 * is allowed only for the exact evidence the provider's `abandon` accepts.
 */
import {
  OPERATIONS,
  PRE_SUBMISSION_STATES,
  SETTLEMENT_STATES,
  lifecycleInvariantViolation,
  type Operation,
  type SettlementState,
} from '@ghostpay/settlement-provider';
import type { FeeCheck, ReconcileEvidence, ReconcileResult, ReconcileStatus } from './provider.js';
import type { Reconciliation, ReconciliationEvidence, ReconciliationOutcome, RestoreReport } from './recovery/restore.js';
import { RESTORE_PHASES, type RestorePhase } from './recovery/state.js';
import type { AcknowledgementItem } from './ui-model.js';
import {
  CONFIRMED_LABEL,
  CONFIRMED_SUMMARY,
  WATCHED_LABEL,
  WATCHED_NEXT,
  WATCHED_SUMMARY,
  disclosure,
  networkName,
  say,
  type DisclosureText,
  type Tone,
} from './ui-model-text.js';

const freeze = Object.freeze;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

// ---------------------------------------------------------------------------------------------------------------
// Reconcile result

const RECONCILE_STATUSES: readonly ReconcileStatus[] = freeze(['not-submitted', 'pending', 'included', 'confirmed', 'fee-discrepancy', 'failed', 'abandoned', 'needs-scan']);
const RECONCILE_EVIDENCE: readonly ReconcileEvidence[] = freeze([
  'none', 'receipt', 'receipt-not-bound', 'reverted-not-final', 'reverted-replayable', 'nullifier-spent', 'no-receipt', 'log-range-too-large',
]);
const FEE_CHECKS: readonly FeeCheck[] = freeze(['match', 'discrepancy', 'not-applicable']);
/** Evidence with which the provider's `abandon` accepts a submitted intent (provider.ts `abandon`). */
const ABANDON_EVIDENCE: readonly ReconcileEvidence[] = freeze(['no-receipt', 'reverted-replayable']);

/** A provider `ReconcileResult` (or `abandon` result) plus the journal record's `everSubmitted` when known. */
export type ReconcileViewInput = Pick<ReconcileResult, 'status' | 'state' | 'evidence' | 'abandonable' | 'feeCheck'> & {
  readonly everSubmitted?: boolean | undefined;
};

export interface ReconcileView {
  /** `unknown` when the input is malformed. */
  readonly status: ReconcileStatus | 'unknown';
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureText;
  readonly nextAction: string | null;
  /** True only for a pending, submitted result the provider marked abandonable with `no-receipt` or `reverted-replayable`. */
  readonly canAbandon: boolean;
  /** W6-CRYPTO-04: the on-chain fee or net amount differs from the reviewed disclosure. */
  readonly feeDifference: boolean;
}

/** [label, tone, summary, next action]. */
type StatusText = readonly [string, Tone, string, string | null];

const STATUS_TEXT: Readonly<Record<ReconcileStatus, StatusText>> = freeze({
  'not-submitted': ['Not sent', 'neutral', 'This attempt was not sent, so there is nothing on the chain to check.', null],
  pending: ['Sent, not on the chain yet', 'info', 'The transaction was sent, but the chain does not show it as included yet.', 'Do not send it again. Check again later.'],
  included: ['Included, waiting for confirmations', 'info', 'The transaction is in a block and waiting for the required number of confirmations.', null],
  confirmed: [CONFIRMED_LABEL, 'success', CONFIRMED_SUMMARY, null],
  'fee-discrepancy': ['Included, fee differs', 'warning', 'The transaction is on the chain, but the fee or the amount credited differs from what you reviewed.', 'Check the amounts on the chain before making another payment.'],
  failed: ['Failed', 'danger', 'The attempt failed. The chain was checked, so a retry starts a new attempt.', 'You can start a new attempt.'],
  abandoned: [WATCHED_LABEL, 'warning', WATCHED_SUMMARY, WATCHED_NEXT],
  'needs-scan': ['Rescan needed', 'warning', 'The chain evidence cannot be matched to this attempt yet, so your balance must be scanned again.', 'Rescan your balance, then check the status again.'],
});
const CANCELLED: StatusText = freeze(['Cancelled', 'neutral', 'The attempt was cancelled before anything was sent.', null] as const);

const EVIDENCE_TEXT: Readonly<Record<ReconcileEvidence, string>> = freeze({
  none: 'No chain evidence was needed for this state.',
  receipt: "A receipt of this attempt's own transaction was found.",
  'receipt-not-bound': 'A receipt was found, but it does not belong to this attempt, so it is not counted.',
  'reverted-not-final': 'The transaction failed on the chain, but not enough blocks have passed yet to treat that as final.',
  'reverted-replayable': 'The transaction failed on the chain while its funds are still unspent. Its proof stays valid and is public, so anyone can send it again.',
  'nullifier-spent': 'Funds in this attempt were already spent on the chain by another transaction.',
  'no-receipt': "No receipt of this attempt's transaction was found.",
  'log-range-too-large': 'The block range to search was too large for the RPC provider, so the check did not finish.',
});

const ABANDON_NEXT: Readonly<Partial<Record<ReconcileEvidence, string>>> = freeze({
  'no-receipt': 'Nothing was found after the required number of blocks. You can keep waiting, or stop waiting for it.',
  'reverted-replayable': 'It failed on the chain but can still be sent again. You can keep waiting, or stop waiting for it.',
});

function validReconcile(v: unknown): v is ReconcileViewInput {
  return isObj(v) && oneOf(RECONCILE_STATUSES, v['status']) && oneOf(RECONCILE_EVIDENCE, v['evidence']) && oneOf(SETTLEMENT_STATES, v['state']) &&
    typeof v['abandonable'] === 'boolean' && oneOf(FEE_CHECKS, v['feeCheck']) && (v['everSubmitted'] === undefined || typeof v['everSubmitted'] === 'boolean');
}

/** Whether the provider's result allows `abandon` now (W6-04). */
const abandonOffered = (r: ReconcileViewInput): boolean =>
  r.status === 'pending' && r.state === 'submitted' && r.abandonable && ABANDON_EVIDENCE.includes(r.evidence);

/**
 * Plain view of a provider `reconcile` or `abandon` result. `confirmed` is inclusion at depth, not delivery
 * (W6-CRYPTO-01); a fee difference is a warning (W6-CRYPTO-04); `abandoned` is watched unless the record says it was
 * never sent (W6-04).
 */
export function reconcileView(r: ReconcileViewInput): ReconcileView {
  if (!validReconcile(r)) {
    return freeze({
      status: 'unknown', label: say('Status unknown'), tone: 'danger', canAbandon: false, feeDifference: false,
      explanation: disclosure('The status check returned data that could not be read. Nothing is retried until the chain is checked again.'),
      nextAction: say('Check the status again. Do not send the payment again.'),
    });
  }
  const feeDifference = r.status === 'fee-discrepancy' || r.feeCheck === 'discrepancy';
  const shown: ReconcileStatus = feeDifference && (r.status === 'confirmed' || r.status === 'included') ? 'fee-discrepancy' : r.status;
  const [label, tone, summary, next] = shown === 'abandoned' && r.everSubmitted === false ? CANCELLED : STATUS_TEXT[shown];
  const canAbandon = abandonOffered(r);
  return freeze({
    status: r.status, label: say(label), tone, explanation: disclosure(summary, [EVIDENCE_TEXT[r.evidence]]),
    nextAction: canAbandon ? say(ABANDON_NEXT[r.evidence] ?? '') : next === null ? null : say(next),
    canAbandon, feeDifference,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Abandon review (W6-04)

export interface AbandonReviewInput {
  readonly operation: Operation;
  readonly state: SettlementState;
  /** The journal record's `everSubmitted`. */
  readonly everSubmitted: boolean;
  /** Latest provider `reconcile` result for this intent; required after submission. */
  readonly reconcile?: ReconcileViewInput | undefined;
}

export type AbandonKind = 'before-submission' | 'no-receipt' | 'reverted-replayable' | 'not-allowed';

export interface AbandonReviewView {
  readonly allowed: boolean;
  readonly kind: AbandonKind;
  readonly title: string;
  readonly summary: string;
  /** Residual risks (R1-W6-04): shown in full before the confirm button. */
  readonly warnings: readonly string[];
  /** Every item must be explicitly acknowledged before the UI enables the confirm button. */
  readonly acknowledgements: readonly AcknowledgementItem[];
  /** Confirm button text, or null when not allowed. */
  readonly confirmText: string | null;
  /** Why stopping is not offered, or null when it is. */
  readonly blockedReason: string | null;
}

const W_SIGNED = 'Nothing was found on the chain at the required depth, but a signed copy may still exist, for example in your wallet or with a broadcaster. It has no deadline and can still be included later.';
const W_DOUBLE_SHIELD = 'If you shield again and the old transaction is included later, both shields execute and both amounts leave your public address.';
const W_WATCHED = 'This payment keeps being checked on the chain. If it is included later, its status changes here.';
const W_RETRY_SAME = 'A retry of this payment must spend at least one of the same funds, so the old and the new transaction cannot both go through.';
const W_DIFFERENT = 'A different payment, with other funds or to another recipient, is not blocked: if the old one is included later, both go through.';
const W_REPLAY = 'The transaction failed on the chain, but its proof stays valid and is public: anyone, not only you, can send it again while its funds are unspent.';

const ACK = {
  cancel: 'I want to cancel this attempt.',
  'may-still-land': 'I understand the old transaction may still be included later.',
  'double-shield': 'I understand that shielding again moves both amounts if the old shield is included later.',
  'retry-same-funds': 'I understand a retry must spend at least one of the same funds.',
  'different-payment': 'I understand a different payment is not blocked, and both could go through.',
  'replayable-by-anyone': 'I understand anyone can send the failed transaction again while its funds are unspent.',
} as const;
type AckId = keyof typeof ACK;

const acks = (ids: readonly AckId[]): readonly AcknowledgementItem[] => freeze(ids.map((id) => freeze({ id, text: say(ACK[id]) })));

function refuse(reason: string): AbandonReviewView {
  return freeze({
    allowed: false, kind: 'not-allowed', title: say('Cannot stop this attempt'), summary: say(reason), warnings: freeze([]), acknowledgements: freeze([]),
    confirmText: null, blockedReason: say(reason),
  });
}

const REFUSAL: Readonly<Partial<Record<SettlementState, string>>> = freeze({
  included: 'The transaction is already in a block, so it cannot be stopped. Wait for the confirmations.',
  confirmed: 'The transaction is confirmed on the chain; there is nothing to stop.',
  failed: 'This attempt already ended as failed.',
  expired: 'This attempt already expired before anything was sent.',
});
const NO_EVIDENCE = 'It may still be included. Stopping is offered only after a status check finds nothing for it at the required depth.';

/**
 * What stopping an attempt means, with its residual warnings and the acknowledgements to collect. Mirrors the provider's
 * `abandon` rule (R1, W6-04): before submission always; after submission only with a pending, abandonable `no-receipt`
 * result, or for a spend a `reverted-replayable` one. The provider re-checks the chain; this view never replaces that.
 */
export function abandonReviewView(i: AbandonReviewInput): AbandonReviewView {
  if (!isObj(i) || !oneOf(OPERATIONS, i.operation) || !oneOf(SETTLEMENT_STATES, i.state) || typeof i.everSubmitted !== 'boolean') {
    return refuse('The record of this attempt could not be read. Check the chain first.');
  }
  if (lifecycleInvariantViolation({ state: i.state, everSubmitted: i.everSubmitted }) !== null) {
    return refuse('The record of this attempt is inconsistent. Check the chain first.');
  }
  if (PRE_SUBMISSION_STATES.includes(i.state)) {
    return freeze({
      allowed: true, kind: 'before-submission', title: say('Cancel this attempt?'),
      summary: say('Nothing was sent. Cancelling is final: this attempt cannot be resumed, and a new payment starts a new attempt.'),
      warnings: freeze([]), acknowledgements: acks(['cancel']), confirmText: say('Cancel attempt'), blockedReason: null,
    });
  }
  if (i.state === 'abandoned') return refuse(i.everSubmitted ? 'You already stopped waiting for this attempt. The app keeps checking the chain for it.' : 'This attempt was already cancelled.');
  if (i.state !== 'submitted') return refuse(REFUSAL[i.state] ?? NO_EVIDENCE);
  const r = i.reconcile;
  if (!validReconcile(r) || r.state !== i.state || !abandonOffered(r)) return refuse(NO_EVIDENCE);
  const deposit = i.operation === 'deposit';
  if (r.evidence === 'no-receipt') {
    return freeze({
      allowed: true, kind: 'no-receipt', title: say('Stop waiting for this payment?'),
      summary: say('You can stop waiting, but that does not cancel the transaction on the chain.'),
      warnings: freeze((deposit ? [W_SIGNED, W_DOUBLE_SHIELD, W_WATCHED] : [W_SIGNED, W_RETRY_SAME, W_DIFFERENT, W_WATCHED]).map(say)),
      acknowledgements: acks(deposit ? ['may-still-land', 'double-shield'] : ['may-still-land', 'retry-same-funds', 'different-payment']),
      confirmText: say('Stop waiting'), blockedReason: null,
    });
  }
  // reverted-replayable: the provider accepts it for spends only (a shield has no nullifiers to keep unspent).
  if (deposit) return refuse('A shield that failed on the chain cannot be stopped here. Check its status again.');
  return freeze({
    allowed: true, kind: 'reverted-replayable', title: say('Stop waiting for this failed payment?'),
    summary: say('You can stop waiting, but the failed transaction can still be sent again by anyone.'),
    warnings: freeze([W_REPLAY, W_RETRY_SAME, W_DIFFERENT, W_WATCHED].map(say)),
    acknowledgements: acks(['replayable-by-anyone', 'retry-same-funds', 'different-payment']),
    confirmText: say('Stop waiting'), blockedReason: null,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Restore report (recovery)

const OUTCOMES: readonly ReconciliationOutcome[] = freeze(['confirmed', 'included', 'failed', 'not-sent', 'unresolved', 'conflict', 'abandoned-watched']);
/** recovery/restore.ts: final outcomes (abandoned-watched is final for restore, but stays watched). */
const FINAL_OUTCOMES: readonly ReconciliationOutcome[] = freeze(['confirmed', 'failed', 'not-sent', 'abandoned-watched']);

export interface ReconciliationItemView {
  readonly intentDigest: string;
  /** `unknown` when the entry is malformed. */
  readonly outcome: ReconciliationOutcome | 'unknown';
  readonly label: string;
  readonly tone: Tone;
  /** Summary of the outcome; one detail explaining the evidence. */
  readonly explanation: DisclosureText;
  readonly final: boolean;
  /** Abandoned after submission: the intent keeps being checked for late inclusion (W6-04). */
  readonly watched: boolean;
}

const OUTCOME_TEXT: Readonly<Record<ReconciliationOutcome, readonly [string, Tone, string]>> = freeze({
  confirmed: [CONFIRMED_LABEL, 'success', CONFIRMED_SUMMARY],
  included: ['Included, waiting for confirmations', 'info', 'The transaction is in a block and waiting for the required number of confirmations.'],
  failed: ['Failed', 'danger', 'The chain shows this attempt failed. A retry starts a new attempt.'],
  'not-sent': ['Not sent', 'neutral', 'The record on this device shows this attempt was never sent.'],
  unresolved: ['Not found yet', 'warning', 'No final chain evidence for this payment was found yet. It is checked again before any spend.'],
  conflict: ['Conflicting evidence', 'danger', 'The evidence for this payment contradicts itself. It needs review and does not resolve by itself.'],
  'abandoned-watched': [WATCHED_LABEL, 'warning', 'You stopped waiting for this payment, but a signed copy may still be included later, so it keeps being checked on the chain.'],
});

const REC_EVIDENCE_TEXT: Readonly<Record<ReconciliationEvidence, string>> = freeze({
  'receipt-success': "A successful receipt of this payment's own transaction was found.",
  'receipt-reverted': "A failed receipt of this payment's own transaction was found.",
  'nullifiers-spent': 'All funds this payment spends are marked spent on the chain.',
  'nullifiers-partially-spent': 'Only some of the funds this payment spends are marked spent on the chain.',
  'not-found': 'Nothing for this payment was found on the chain.',
  'write-ahead-not-submitted': 'The record on this device shows it stopped before anything was sent.',
  'receipt-unbound': 'Receipts were found, but none belongs to this payment.',
  'shield-event': 'The shield was found on the chain by the note it created.',
  'journal-missing': 'The recovery record shows this payment before sending, but the record on this device does not list it, so whether it was sent is not known.',
  'journal-conflict': 'The record on this device says it was not sent, but the recovery record saw it sent.',
});
const REC_EVIDENCE: readonly ReconciliationEvidence[] = freeze(Object.keys(REC_EVIDENCE_TEXT) as ReconciliationEvidence[]);

/** One restore reconciliation. Malformed entries are "needs review", never final (fail closed). */
export function reconciliationItemView(rec: Reconciliation): ReconciliationItemView {
  if (!isObj(rec) || !oneOf(OUTCOMES, rec['outcome']) || !oneOf(REC_EVIDENCE, rec['evidence'])) {
    return freeze({
      intentDigest: isObj(rec) && typeof rec['intentDigest'] === 'string' && /^sha256:[0-9a-f]{64}$/.test(rec['intentDigest']) ? rec['intentDigest'] : '',
      outcome: 'unknown', label: say('Needs review'), tone: 'danger', final: false, watched: false,
      explanation: disclosure('This entry of the restore report could not be read.', ['It needs review before any spend and is checked again on the next restore.']),
    });
  }
  const [label, tone, summary] = OUTCOME_TEXT[rec.outcome];
  return freeze({
    intentDigest: rec.intentDigest, outcome: rec.outcome, label: say(label), tone, explanation: disclosure(summary, [REC_EVIDENCE_TEXT[rec.evidence]]),
    final: FINAL_OUTCOMES.includes(rec.outcome), watched: rec.outcome === 'abandoned-watched',
  });
}

export interface RestoreReportView {
  readonly phase: RestorePhase | 'unknown';
  readonly phaseLabel: string;
  readonly tone: Tone;
  readonly summary: string;
  /** Always false: only the recovery spend gate (`assertRailgunSpendSafeguards`) can allow a spend. */
  readonly canSpend: false;
  /** Set when the device's payment record was lost or its completeness is not known. */
  readonly journalWarning: string | null;
  /** One line per network completeness flag. */
  readonly flags: readonly string[];
  readonly items: readonly ReconciliationItemView[];
  readonly watchedCount: number;
  readonly unresolvedCount: number;
}

const PHASE_TEXT: Readonly<Record<RestorePhase, readonly [string, Tone, string]>> = freeze({
  'restore-required': ['Restore needed', 'warning', 'This wallet must be restored on this device before its balance can be used.'],
  'balances-unverified': ['Scanning balances', 'info', 'Balances are being rebuilt from the chain and are not checked yet.'],
  reconciling: ['Checking earlier payments', 'info', 'Earlier payments are being checked on the chain.'],
  restored: ['Restore finished', 'success', 'The wallet and its earlier payments were checked.'],
});
const GATE_NOTE = 'Spending is decided by the recovery checks, not by this report.';

const FLAG_TEXT: Readonly<Record<string, string>> = freeze({
  'creation-block-missing': 'the wallet creation block is not recorded, so the scan starts at the contract deployment block.',
  'creation-block-after-activity': 'the recorded wallet creation block is after its first activity, so the scan starts at the contract deployment block.',
  'first-activity-unknown': 'the first activity block is not recorded, so the scan starts at the contract deployment block.',
  'scan-start-unknown': 'no safe block to start the scan from is known, so the balance on this network cannot be rebuilt here.',
});

function flagText(f: unknown): string {
  if (!isObj(f) || typeof f['chainId'] !== 'number' || typeof f['flag'] !== 'string' || !Object.hasOwn(FLAG_TEXT, f['flag'])) {
    return say('A completeness check returned an unknown result; treat this restore as incomplete.');
  }
  return say(`${networkName(f['chainId'])}: ${FLAG_TEXT[f['flag']] ?? ''}`);
}

/** Plain view of a recovery `RestoreReport`. Never allows spending; an unreadable report is "Unknown restore state". */
export function restoreReportView(report: RestoreReport): RestoreReportView {
  if (!isObj(report) || !oneOf(RESTORE_PHASES, report['phase'])) {
    return freeze({
      phase: 'unknown', phaseLabel: say('Unknown restore state'), tone: 'danger', summary: say(`The restore report could not be read. ${GATE_NOTE}`), canSpend: false,
      journalWarning: null, flags: freeze([]), items: freeze([]), watchedCount: 0, unresolvedCount: 0,
    });
  }
  const [phaseLabel, tone, summary] = PHASE_TEXT[report.phase];
  const items = Array.isArray(report.reconciliations) ? report.reconciliations.map(reconciliationItemView) : [];
  const lost = report.journalLost === true || report.journalCoverage === 'lost';
  const journalWarning = lost
    ? 'The record of earlier payments on this device was lost or replaced, so payments it held can only be found on the chain.'
    : report.journalCoverage === 'complete' && report.journalLost === false ? null : 'Whether the record of earlier payments on this device is complete is not known.';
  return freeze({
    phase: report.phase, phaseLabel: say(phaseLabel), tone, summary: say(`${summary} ${GATE_NOTE}`), canSpend: false,
    journalWarning: journalWarning === null ? null : say(journalWarning),
    flags: freeze(Array.isArray(report.flags) ? report.flags.map(flagText) : []),
    items: freeze(items), watchedCount: items.filter((x) => x.watched).length,
    unresolvedCount: Array.isArray(report.unresolved) ? report.unresolved.length : 0,
  });
}
