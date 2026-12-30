/**
 * View-models for the recovery restore report (recovery `RestoreReport`) and for accepting a lost payment record (REG-2).
 * Pure data, no DOM. Re-exported by ./ui-model.ts.
 *
 * Fail closed: the success tone needs a restored report whose payment record is complete and whose entries are all known
 * and settled. An unknown value is "needs review" or "unknown", never final. Nothing here allows a spend.
 */
import { isRecoveryError } from './recovery/errors.js';
import type { CompletenessFlag } from './recovery/inventory.js';
import type {
  Reconciliation, ReconciliationDetail, ReconciliationEvidence, ReconciliationOutcome, RestoreArgs, RestoreChainStatus, RestoreReport, assessLocalState,
} from './recovery/restore.js';
import { RESTORE_PHASES, type RestorePhase } from './recovery/state.js';
import type { AcknowledgementItem } from './ui-model.js';
import { CONFIRMED_LABEL, CONFIRMED_SUMMARY, GIVEN_UP_PAID_LABEL, GIVEN_UP_PAID_NEXT, WATCHED_LABEL, disclosure, networkName, say, sayAll, type DisclosureText, type Tone } from './ui-model-text.js';

const freeze = Object.freeze;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
const DIGEST = /^sha256:[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------------------------------------------
// One reconciliation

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
  /** One instruction for the user, or null when nothing is needed. */
  readonly nextAction: string | null;
  readonly final: boolean;
  /** Abandoned after submission: the intent keeps being checked for late inclusion (W6-04). */
  readonly watched: boolean;
}

/** [label, tone, summary, next action]. */
type OutcomeText = readonly [string, Tone, string, string | null];
const OUTCOME_TEXT: Readonly<Record<ReconciliationOutcome, OutcomeText>> = freeze({
  confirmed: [CONFIRMED_LABEL, 'success', CONFIRMED_SUMMARY, null],
  included: ['Included, waiting for confirmations', 'info', 'The transaction is in a block and waiting for the required number of confirmations.', 'Do not pay again. Check it again later.'],
  failed: ['Failed', 'danger', 'The chain shows this attempt failed. A retry starts a new attempt.', null],
  'not-sent': ['Not sent', 'neutral', 'The record on this device shows this attempt was never sent.', null],
  unresolved: ['Not settled yet', 'warning', 'There is no final chain evidence for this payment yet. It is checked again before any spend.', 'Do not pay again. Check it again later.'],
  conflict: ['Conflicting evidence', 'danger', 'The evidence for this payment contradicts itself. It needs review and does not resolve by itself.', 'Do not pay again. This entry needs help from someone who can read the chain data.'],
  'abandoned-watched': [
    WATCHED_LABEL, 'warning', 'You stopped waiting for this payment, but a signed copy may still be included later, so it keeps being checked on the chain.', 'Check it before paying the same recipient again.',
  ],
});
const OUTCOMES: readonly ReconciliationOutcome[] = freeze(Object.keys(OUTCOME_TEXT) as ReconciliationOutcome[]);

const REC_EVIDENCE_TEXT: Readonly<Record<ReconciliationEvidence, string>> = freeze({
  'receipt-success': "A successful receipt of this payment's own transaction was found.",
  'receipt-reverted': "A failed receipt of this payment's own transaction was found.",
  'nullifiers-spent': 'All funds this payment spends are marked spent on the chain.',
  'nullifiers-partially-spent': 'Only some of the funds this payment spends are marked spent on the chain.',
  'not-found': 'Nothing for this payment was found on the chain.',
  'write-ahead-not-submitted': 'The record on this device shows it stopped before anything was sent.',
  'receipt-unbound': 'Receipts were found, but none belongs to this payment for certain.',
  'shield-event': 'The shield was found on the chain by the note it created.',
  'journal-missing': 'The recovery record shows this payment before sending, but the record on this device does not list it, so whether it was sent is not known.',
  'journal-conflict': 'The record on this device says it was not sent, but the recovery record saw it sent.',
});

interface DetailText {
  /** The only outcome the recovery module gives this detail with. */
  readonly outcome: ReconciliationOutcome;
  readonly text: OutcomeText;
  readonly detail: string;
}
/** RV-C2-04, REG-1, REG-2, REG-03 (recovery/restore.ts `ReconciliationDetail`): these replace the outcome and evidence texts. */
/** The two R3 details (AB2-R3-02, C2V2-05) are named here because the recovery module may be older than these texts. */
type KnownDetail = ReconciliationDetail | 'possibly-paid-acknowledged' | 'shield-search-missing';
const DETAIL_TEXT: Readonly<Record<KnownDetail, DetailText>> = freeze({
  'spender-unbindable': {
    outcome: 'unresolved', detail: 'One transaction spent all of these funds. The data that would show whether it is this payment is missing.',
    text: ['Funds spent, not matched', 'warning', 'The funds of this payment are spent on the chain, most likely by this payment itself, but that could not be proven.',
      'Do not pay again. Save a new recovery record on the device that made the payment, then restore again.'],
  },
  'receipt-unbindable': {
    outcome: 'unresolved', detail: 'A transaction recorded for this payment succeeded on the chain. The data that would tie it to this payment is missing.',
    text: ['Probably on the chain', 'warning', 'This payment may have gone through: a transaction recorded for it succeeded, but it could not be matched for certain.',
      'Do not pay again. Save a new recovery record on the device that made the payment, then restore again.'],
  },
  'journal-loss-accepted': {
    outcome: 'abandoned-watched', detail: 'The record of this payment on this device was lost, and you accepted that. Nothing on the chain points to it.',
    text: ['Given up, still watched', 'warning', 'This payment has no result and its record was lost, so it was given up. It may still go through, so the app keeps checking the chain for it.',
      'Check with the recipient before you make this payment again.'],
  },
  'notes-spent-elsewhere': {
    outcome: 'abandoned-watched', detail: 'Funds of this payment were spent on the chain by a transaction that is not this payment.',
    text: ['Replaced by another payment', 'warning', 'Another transaction spent funds of this payment, and that is final. This payment can never go through.', 'Check the payment that spent these funds before you pay again.'],
  },
  'shield-search-missing': {
    outcome: 'unresolved', detail: 'The connection to the chain that this app uses has no search for deposits.',
    text: ['Deposit not looked for', 'warning', 'Nobody has looked for this deposit on the chain, so it may already be there.',
      'Do not deposit again. Check your balance, and restore again with an app version that can look for deposits.'],
  },
  'possibly-paid-acknowledged': {
    outcome: 'abandoned-watched', detail: 'All funds of this payment are spent on the chain. You stopped waiting knowing that it may already have been made.',
    text: [GIVEN_UP_PAID_LABEL, 'warning', 'A final transaction on the chain spent the funds of this payment, and the app cannot tell whether it is this payment.', GIVEN_UP_PAID_NEXT],
  },
});

const NEEDS_REVIEW: OutcomeText = freeze(['Needs review', 'danger', 'This entry of the restore report could not be read.', 'Do not pay again. Restore again; if this stays, use a newer app version.'] as const);

/** The text of a valid entry, or null when a value is unknown or the detail contradicts the outcome. */
function itemText(rec: unknown): readonly [OutcomeText, string] | null {
  if (!isObj(rec) || !oneOf(OUTCOMES, rec['outcome']) || typeof rec['evidence'] !== 'string' || !Object.hasOwn(REC_EVIDENCE_TEXT, rec['evidence'])) return null;
  const detail = rec['detail'];
  if (detail === undefined) return [OUTCOME_TEXT[rec['outcome']], REC_EVIDENCE_TEXT[rec['evidence'] as ReconciliationEvidence]];
  if (typeof detail !== 'string' || !Object.hasOwn(DETAIL_TEXT, detail)) return null;
  const d = DETAIL_TEXT[detail as KnownDetail];
  return d.outcome === rec['outcome'] ? [d.text, d.detail] : null;
}

/** One restore reconciliation. Malformed or unknown entries are "needs review", never final (fail closed). */
export function reconciliationItemView(rec: Reconciliation): ReconciliationItemView {
  const t = itemText(rec);
  if (t === null) {
    const [label, tone, summary, next] = NEEDS_REVIEW;
    return freeze({
      intentDigest: isObj(rec) && typeof rec['intentDigest'] === 'string' && DIGEST.test(rec['intentDigest']) ? rec['intentDigest'] : '',
      outcome: 'unknown', label: say(label), tone, final: false, watched: false, nextAction: say(next ?? ''),
      explanation: disclosure(summary, ['It needs review before any spend and is checked again on the next restore.']),
    });
  }
  const [[label, tone, summary, next], evidence] = t;
  return freeze({
    intentDigest: rec.intentDigest, outcome: rec.outcome, label: say(label), tone, explanation: disclosure(summary, [evidence]),
    nextAction: next === null ? null : say(next), final: FINAL_OUTCOMES.includes(rec.outcome), watched: rec.outcome === 'abandoned-watched',
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Restore report

/**
 * REG-2: what the report says about this device's record of earlier payments. `loss-accepted` only for a restored
 * report; `unknown` when the fields are missing, unknown or contradict each other.
 */
export type JournalStatus = 'complete' | 'lost' | 'loss-accepted' | 'unknown';

export interface RestoreReportView {
  readonly phase: RestorePhase | 'unknown';
  readonly phaseLabel: string;
  readonly tone: Tone;
  readonly summary: string;
  /** Always false: only the recovery spend gate (`assertRailgunSpendSafeguards`) can allow a spend. */
  readonly canSpend: false;
  readonly journal: JournalStatus;
  /** Set when the device's payment record was lost or its completeness is not known. */
  readonly journalWarning: string | null;
  /** What to do about it; null when the record is complete. */
  readonly journalNextAction: string | null;
  /** Payments this device holds that the recovery record does not list; null when there are none. */
  readonly missingText: string | null;
  /** One line per network: where its balance scan started and how far it came. */
  readonly networks: readonly string[];
  /** One line per network completeness flag. */
  readonly flags: readonly string[];
  readonly items: readonly ReconciliationItemView[];
  readonly watchedCount: number;
  readonly unresolvedCount: number;
}

/** [label, tone, summary]. */
type PhaseText = readonly [string, Tone, string];
const PHASE_TEXT: Readonly<Record<RestorePhase, PhaseText>> = freeze({
  'restore-required': ['Restore needed', 'warning', 'This wallet must be restored on this device before its balance can be used.'],
  'balances-unverified': ['Scanning balances', 'info', 'Balances are being rebuilt from the chain and are not checked yet.'],
  reconciling: ['Checking earlier payments', 'info', 'Earlier payments are being checked on the chain.'],
  restored: ['Restore finished', 'success', 'The wallet and its earlier payments were checked.'],
});
const GATE_NOTE = 'Spending is decided by the recovery checks, not by this report.';
/** REG-2: `restored` with anything but a complete payment record is not a success. */
const RESTORED_TEXT: Readonly<Record<Exclude<JournalStatus, 'complete'>, PhaseText>> = freeze({
  lost: ['Restored, spending blocked', 'warning', 'The wallet was rebuilt, but the record of earlier payments on this device was lost. Spending stays blocked.'],
  'loss-accepted': ['Restored, payment record lost', 'warning', 'The wallet was rebuilt, and you accepted that the record of earlier payments was lost.'],
  unknown: ['Restored, record not checked', 'warning', 'The wallet was rebuilt, but whether the record of earlier payments is complete is not known. Treat spending as blocked.'],
});
const RESTORED_OPEN: PhaseText = freeze(['Restored, review needed', 'warning', 'The wallet was rebuilt, but an entry of this report is not settled or could not be read.'] as const);

const JOURNAL_TEXT: Readonly<Record<Exclude<JournalStatus, 'complete'>, readonly [string, string]>> = freeze({
  lost: [
    'The record of earlier payments on this device was lost or replaced, so payments it held can only be found on the chain. One of them may still go through.',
    'Do not make a recent payment again before you have checked with the recipient. To go on, read what accepting the loss means.',
  ],
  'loss-accepted': [
    'Payments made after your last recovery record are not known here, and one of them may still go through. If you make the same payment again, it can be paid twice.',
    'Check with the recipient before you repeat a payment. Save the new recovery record now.',
  ],
  unknown: ['Whether the record of earlier payments on this device is complete is not known.', 'Restore again with the record of this device. Do not repeat a recent payment before that.'],
});

/** Text per completeness flag; the scan start is safe for all but the last one. */
const FLAG_TEXT: Readonly<Record<CompletenessFlag['flag'], string>> = freeze({
  'creation-block-missing': 'the wallet creation block is not recorded, so the scan starts at the contract deployment block.',
  'creation-block-after-activity': 'the recorded wallet creation block is after its first activity, so the scan starts at the contract deployment block.',
  'first-activity-unknown': 'the first activity block is not recorded, so the scan starts at the contract deployment block.',
  'scan-start-unknown': 'no safe block to start the scan from is known, so the balance on this network cannot be rebuilt here.',
});

const SCAN_SOURCE_TEXT: Readonly<Record<RestoreChainStatus['source'], string>> = freeze({
  'creation-block': 'the first block of your wallet', 'deployment-block': 'the start of the contract',
});
const isBlock = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** [text, whether the entry could be read]. */
function networkText(c: unknown): readonly [string, boolean] {
  if (!isObj(c) || typeof c['chainId'] !== 'number' || typeof c['source'] !== 'string' || !Object.hasOwn(SCAN_SOURCE_TEXT, c['source']) || !isBlock(c['startBlock']) ||
    !(c['scannedToBlock'] === null || isBlock(c['scannedToBlock']))) {
    return [say('The scan of a network could not be read; treat this restore as incomplete.'), false];
  }
  const from = `from ${SCAN_SOURCE_TEXT[c['source'] as RestoreChainStatus['source']]}, block ${String(c['startBlock'])},`;
  return [say(`${networkName(c['chainId'])}: ${c['scannedToBlock'] === null ? `the scan ${from} is not finished.` : `scanned ${from} to block ${String(c['scannedToBlock'])}.`}`), true];
}

/** [text, whether the scan can still be complete]. */
function flagText(f: unknown): readonly [string, boolean] {
  if (!isObj(f) || typeof f['chainId'] !== 'number' || typeof f['flag'] !== 'string' || !Object.hasOwn(FLAG_TEXT, f['flag'])) {
    return [say('A completeness check returned an unknown result; treat this restore as incomplete.'), false];
  }
  const flag = f['flag'] as CompletenessFlag['flag'];
  return [say(`${networkName(f['chainId'])}: ${FLAG_TEXT[flag]}`), flag !== 'scan-start-unknown'];
}

function journalStatus(r: RestoreReport): JournalStatus {
  if (r.phase === 'restored' && r.journalCoverage === 'lost' && r.journalLossAccepted === true) return 'loss-accepted';
  if ((r.journalLost as unknown) === true || r.journalCoverage === 'lost') return 'lost';
  return r.journalCoverage === 'complete' && (r.journalLost as unknown) === false && r.journalLossAccepted !== true ? 'complete' : 'unknown';
}

const readable = (r: unknown): r is RestoreReport => isObj(r) && oneOf(RESTORE_PHASES, r['phase']);

/** Plain view of a recovery `RestoreReport`. Never allows spending; an unreadable report is "Unknown restore state". */
export function restoreReportView(report: RestoreReport): RestoreReportView {
  if (!readable(report)) {
    return freeze({
      phase: 'unknown', phaseLabel: say('Unknown restore state'), tone: 'danger', summary: say(`The restore report could not be read. ${GATE_NOTE}`), canSpend: false, journal: 'unknown',
      journalWarning: null, journalNextAction: null, missingText: null, networks: freeze([]), flags: freeze([]), items: freeze([]), watchedCount: 0, unresolvedCount: 0,
    });
  }
  const items = Array.isArray(report.reconciliations) ? report.reconciliations.map(reconciliationItemView) : [];
  const flags = Array.isArray(report.flags) ? report.flags.map(flagText) : [];
  const networks = Array.isArray(report.chains) ? report.chains.map(networkText) : [];
  const unresolved: readonly unknown[] = Array.isArray(report.unresolved) ? report.unresolved : [];
  const listed = new Set(items.map((x) => x.intentDigest));
  const missing = unresolved.filter((d) => typeof d === 'string' && !listed.has(d)).length;
  const settled = Array.isArray(report.reconciliations) && items.every((x) => x.final) && Array.isArray(report.unresolved) && unresolved.length === 0 && Array.isArray(report.flags) && Array.isArray(report.chains) &&
    [...flags, ...networks].every(([, ok]) => ok);
  const journal = journalStatus(report);
  const base = PHASE_TEXT[report.phase];
  const [phaseLabel, tone, summary]: PhaseText = report.phase !== 'restored'
    ? [base[0], journal === 'complete' ? base[1] : 'warning', base[2]]
    : journal !== 'complete' ? RESTORED_TEXT[journal] : settled ? base : RESTORED_OPEN;
  const [warning, next] = journal === 'complete' ? [null, null] : JOURNAL_TEXT[journal];
  return freeze({
    phase: report.phase, phaseLabel: say(phaseLabel), tone, summary: say(`${summary} ${GATE_NOTE}`), canSpend: false, journal,
    journalWarning: warning === null ? null : say(warning), journalNextAction: next === null ? null : say(next),
    missingText: missing === 0 ? null : say(`${missing === 1 ? '1 payment on this device is' : `${String(missing)} payments on this device are`} missing from the recovery record. Save a new recovery record, then restore again.`),
    networks: freeze(networks.map(([text]) => text)), flags: freeze(flags.map(([text]) => text)), items: freeze(items), watchedCount: items.filter((x) => x.watched).length, unresolvedCount: unresolved.length,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Local wallet data against the recovery record

type LocalAssessment = ReturnType<typeof assessLocalState>[number];

export interface LocalStateView {
  readonly status: LocalAssessment['status'] | 'unknown';
  readonly label: string;
  readonly tone: Tone;
  /** `consistent` is not a permission to spend: only the spend gate decides. */
  readonly explanation: DisclosureText;
  readonly nextAction: string | null;
}

const LOCAL_TEXT: Readonly<Record<LocalStateView['status'], readonly [string, Tone, string, string | null]>> = freeze({
  consistent: ['Wallet data present', 'info', 'The wallet data on this device fits your recovery record. The recovery checks still run before every payment.', null],
  'sync-required': ['Scan needed', 'warning', 'The balance scan on this device does not cover everything your recovery record names, so the balance may be incomplete.', 'Run a balance scan. If the message stays, restore the wallet.'],
  'restore-required': ['Restore needed', 'warning', 'The wallet data for this network is missing on this device or belongs to another wallet.', 'Restore the wallet from your recovery phrase.'],
  unknown: ['Wallet data not checked', 'danger', 'The check of the wallet data on this device could not be read. Treat spending as blocked.', 'Reload the app, then restore the wallet if this stays.'],
});

/** Plain view of one `assessLocalState` entry (RG-REC-03, RG-REC-04). */
export function localStateView(a: LocalAssessment): LocalStateView {
  const status = isObj(a) && typeof a['status'] === 'string' && Object.hasOwn(LOCAL_TEXT, a['status']) ? a.status : 'unknown';
  const [label, tone, summary, next] = LOCAL_TEXT[status];
  return freeze({ status, label: say(label), tone, explanation: disclosure(summary, isObj(a) && typeof a['chainId'] === 'number' ? [`${networkName(a['chainId'])}.`] : []), nextAction: next === null ? null : say(next) });
}

// ---------------------------------------------------------------------------------------------------------------
// Accepting a lost payment record (REG-2, owner decision OD-18)

export interface JournalLossReviewInput {
  /** The last `restoreRailgunWallet` report, or null when no restore ran since the loss. */
  readonly report: RestoreReport | null;
  /** `SpendSafeguardPolicy.allowAcceptedJournalLoss`: the owner's switch (OD-18), off by default. */
  readonly ownerAllows: boolean;
  /** What the last attempt to accept the loss threw, if anything. */
  readonly lastError?: unknown;
  /**
   * Blocks since the restore that first found this loss, on the network that is furthest behind, and the number of
   * blocks needed there (`minConfirmations`). Give both or neither; anything else is shown as "waiting".
   */
  readonly blocksSinceFound?: number;
  readonly blocksNeeded?: number;
}

export type JournalLossKind = 'ready' | 'waiting' | 'restore-first' | 'switched-off' | 'accepted' | 'no-loss' | 'unknown';

/** Flag to pass to `restoreRailgunWallet` once every acknowledgement is ticked. */
export type JournalLossConsent = Required<Pick<RestoreArgs, 'journalLossAcknowledged'>>;

export interface JournalLossReviewView {
  readonly kind: JournalLossKind;
  readonly allowed: boolean;
  readonly title: string;
  readonly summary: string;
  readonly tone: Tone;
  readonly warnings: readonly string[];
  /** How the wait works and what starts it again. */
  readonly waitingRules: readonly string[];
  /** Every item must be explicitly acknowledged before the UI enables the confirm button. */
  readonly acknowledgements: readonly AcknowledgementItem[];
  /** Valid only after every acknowledgement; null when not allowed. The restore checks the wait again. */
  readonly consent: JournalLossConsent | null;
  readonly confirmText: string | null;
  /** Why the loss cannot be accepted now, or null when it can. */
  readonly blockedReason: string | null;
}

const LOSS_WARNINGS: readonly string[] = freeze([
  // The wording that recovery/README.md "Lost journal" requires.
  'Payments made after your last recovery record are not known here. One of them may still go through. If you make the same payment again, it can be paid twice. Check with the recipient first.',
  'Unfinished payments that the chain does not show are given up and only watched.',
  'The recorded start of your wallet is dropped, so the next balance scan starts at the contract start and takes longer.',
]);
const WAITING_RULES: readonly string[] = freeze([
  'The loss can be accepted only after enough new blocks since the restore that first found it. Payments still on their way can show up in that time.',
  'The wait starts again when the payment record was there in between, when the recovery record was saved again later, or when the new payment record loses entries.',
  'If the payment record is lost again later, this acceptance ends and the wait starts again.',
]);
const LOSS_ACKS: readonly AcknowledgementItem[] = freeze([
  freeze({ id: 'payments-unknown', text: say('I understand that recent payments may be missing here and that one of them may still go through.') }),
  freeze({ id: 'pay-twice', text: say('I understand that repeating such a payment can pay it twice, and I will check with the recipient first.') }),
  freeze({ id: 'given-up', text: say('I understand that unfinished payments without a result are given up and only watched.') }),
]);
const BLOCKED_TITLE = 'The loss cannot be accepted now';
/** [title, reason, tone]. */
const LOSS_BLOCKED: Readonly<Record<Exclude<JournalLossKind, 'ready'>, readonly [string, string, Tone]>> = freeze({
  waiting: ['More blocks needed first', 'Not enough new blocks have passed since the restore that found the loss.', 'info'],
  'restore-first': [BLOCKED_TITLE, 'Run a restore first. It records the loss, and the wait starts there.', 'info'],
  'switched-off': [BLOCKED_TITLE, 'Spending after a lost payment record is switched off in this app. Spending stays blocked; your balance stays visible.', 'warning'],
  accepted: ['Loss already accepted', 'You accepted this loss in the last restore.', 'neutral'],
  'no-loss': ['Nothing was lost', 'The record of earlier payments is complete, so there is nothing to accept.', 'neutral'],
  unknown: ['Restore state not known', 'The restore report could not be read, so nothing can be accepted. Restore again.', 'danger'],
});

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Payments with chain evidence that is not settled: the restore accepts nothing while one of them is open (RV-C2-04). */
const heldUp = (r: RestoreReport): number => {
  const recs: readonly Reconciliation[] = Array.isArray(r.reconciliations) ? r.reconciliations : [];
  return recs.filter((x) => {
    const v = reconciliationItemView(x);
    return !v.final && (v.outcome !== 'unresolved' || x.evidence === 'nullifiers-spent' || x.detail !== undefined);
  }).length;
};

function lossKind(i: JournalLossReviewInput): JournalLossKind {
  if (i.report === null) return 'restore-first';
  if (!readable(i.report)) return 'unknown';
  const status = journalStatus(i.report);
  if (status !== 'lost') return status === 'complete' ? 'no-loss' : status === 'loss-accepted' ? 'accepted' : 'unknown';
  if ((i.ownerAllows as unknown) !== true) return 'switched-off';
  if (isRecoveryError(i.lastError, 'SCAN_INCOMPLETE') && i.lastError.detail === 'journal-loss-too-recent') return 'waiting';
  const counted = i.blocksSinceFound !== undefined || i.blocksNeeded !== undefined;
  return counted && !(isCount(i.blocksSinceFound) && isCount(i.blocksNeeded) && i.blocksSinceFound >= i.blocksNeeded) ? 'waiting' : 'ready';
}

/**
 * Whether and how the user can accept a lost payment record. The view never decides: `restoreRailgunWallet` checks the
 * wait again (`journal-loss-too-recent`), and the spend gate honours the acceptance only with the owner's switch.
 */
export function journalLossReviewView(i: JournalLossReviewInput): JournalLossReviewView {
  const kind = isObj(i) ? lossKind(i) : 'unknown';
  if (kind !== 'ready') {
    const [title, reason, tone] = LOSS_BLOCKED[kind];
    const count = kind === 'waiting' && isCount(i.blocksSinceFound) && isCount(i.blocksNeeded) && i.blocksSinceFound < i.blocksNeeded
      ? ` ${String(i.blocksSinceFound)} of ${String(i.blocksNeeded)} blocks have passed.` : '';
    return freeze({
      kind, allowed: false, title: say(title), summary: say(reason), tone, warnings: freeze([]), waitingRules: kind === 'waiting' || kind === 'restore-first' ? sayAll(WAITING_RULES) : freeze([]),
      acknowledgements: freeze([]), consent: null, confirmText: null, blockedReason: say(`${reason}${count}`),
    });
  }
  const open = heldUp(i.report as RestoreReport);
  const openText = `${open === 1 ? '1 payment has' : `${String(open)} payments have`} chain evidence that is not settled. The restore accepts nothing until it is, and its report says which one.`;
  return freeze({
    kind, allowed: true, title: say('Accept the lost payment record?'), summary: say('Without the lost record the app cannot know every payment you made. Accept this only if you know what it means.'), tone: 'warning',
    warnings: sayAll([...LOSS_WARNINGS, ...(open === 0 ? [] : [openText])]), waitingRules: sayAll(WAITING_RULES), acknowledgements: LOSS_ACKS,
    consent: freeze({ journalLossAcknowledged: true }), confirmText: say('Accept the loss and restore'), blockedReason: null,
  });
}
