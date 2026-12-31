/**
 * View-models for the records a wallet keeps: payment records that do not open any more (REG-04, AB2-NEW-03) and the age of
 * the recovery phrase confirmation (FV-01, REG-3). Pure data, no DOM. Re-exported by ./ui-model.ts.
 *
 * Fail closed: anything unknown or malformed needs review, and only a repair the provider can do is offered as one.
 */
import { SETTLEMENT_STATES, lifecycleInvariantViolation, type SettlementState } from '@ghostpay/settlement-provider';
import type { RailgunRecoveryBindings } from './provider.js';
import { intentClass, isVerifiedInventory, type VerifiedRailgunInventory } from './recovery/inventory.js';
import { DEFAULT_MAX_BACKUP_AGE_SECONDS } from './recovery/safeguards.js';
import { disclosure, say, sayAll, type DisclosureText, type Tone } from './ui-model-text.js';

const freeze = Object.freeze;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

// ---------------------------------------------------------------------------------------------------------------
// Payment records that do not open

export interface UnreadableRecordsInput {
  /** Result of `provider.recoveryBindings()`. */
  readonly bindings: Pick<RailgunRecoveryBindings, 'journal' | 'unreadable'>;
  /** The provider's chain. */
  readonly chainId: number;
  /** The last verified inventory of this wallet, from the vault or the recovery file. */
  readonly previous?: VerifiedRailgunInventory | null | undefined;
}

/**
 * `repair`: call `provider.reconcile({ intentDigest, previous })`. `cancel`: `provider.abandon({ intentDigest,
 * userAcknowledged: true })`, because nothing was sent. `none`: nothing can be done here now.
 */
export type RecordAction = 'repair' | 'cancel' | 'none';

export interface UnreadableRecordView {
  readonly intentDigest: string;
  readonly action: RecordAction;
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureText;
  /** One instruction for the user, or null when nothing is needed. */
  readonly nextAction: string | null;
}

export interface UnreadableRecordsView {
  readonly count: number;
  readonly tone: Tone;
  readonly summary: string;
  readonly records: readonly UnreadableRecordView[];
  /** What a repair cannot bring back; empty when no record can be repaired. */
  readonly afterRepair: readonly string[];
}

type RecordKind = 'repairable' | 'no-evidence' | 'never-sent' | 'confirmed' | 'unknown';
/** [action, label, tone, summary, next action]. */
const RECORD_TEXT: Readonly<Record<RecordKind, readonly [RecordAction, string, Tone, string, string | null]>> = freeze({
  repairable: ['repair', 'Can be repaired', 'warning', 'The record of this payment does not open any more. It may already be on the chain. Your last recovery record holds what is needed to look for it.', 'Repair it from your last recovery record, then check its status. Do not pay again before that.'],
  'no-evidence': ['none', 'Cannot be repaired yet', 'danger', 'The record of this payment does not open any more, and the recovery record given here does not hold what is needed to look for it. It may already be on the chain.', 'Load your newest recovery record. Do not pay again before this payment is found or settled.'],
  'never-sent': ['cancel', 'Never sent', 'neutral', 'The record of this attempt does not open any more. It shows that nothing was sent.', 'Cancel it. A new payment starts a new attempt.'],
  confirmed: ['none', 'Confirmed, details lost', 'neutral', 'This payment is confirmed on the chain. Only its stored details do not open any more.', null],
  unknown: ['none', 'Needs review', 'danger', 'This entry could not be matched to a payment record on this device.', 'Reload the app. Do not pay again before this entry is explained.'],
});
/** Provider README "Exporting the inventory" (AB2-NEW-03): what the repaired record no longer knows. */
const AFTER_REPAIR: readonly string[] = freeze([
  'The reviewed amounts are gone, so the fee is not compared after a repair.',
  'If the payment is not found, the wait before you can stop waiting for it counts from the repair.',
  'A repaired deposit is recognised by the note it creates. Any other deposit to the same note then counts as a match.',
]);

/** Whether `provider.reconcile` can rebuild the record from this inventory (provider.ts `repairPayload`). */
function hasEvidence(previous: unknown, chainId: number, digest: string): boolean {
  if (!isVerifiedInventory(previous)) return false;
  const known = previous.intents.find((x) => x.intentDigest === digest && x.chainId === chainId);
  if (known === undefined) return false;
  const tree = known.nullifiers[0]?.treeNumber;
  return ((known.npk ?? null) !== null || known.nullifiers.length > 0) && known.nullifiers.every((n) => n.treeNumber === tree);
}

/** [kind, whether the spend gate is closed because of this record]. */
function recordKind(i: UnreadableRecordsInput, digest: string): readonly [RecordKind, boolean] {
  const r: unknown = i.bindings.journal.find((x) => isObj(x) && x.intentDigest === digest);
  if (!isObj(r) || !SETTLEMENT_STATES.includes(r['state'] as SettlementState) || typeof r['everSubmitted'] !== 'boolean') return ['unknown', true];
  const view = { state: r['state'] as SettlementState, everSubmitted: r['everSubmitted'] };
  if (view.state === 'confirmed') return ['confirmed', false];
  const c = intentClass(view);
  // The provider does not list a record that ended without a payment.
  if (lifecycleInvariantViolation(view) !== null || c === 'final') return ['unknown', true];
  if (c === 'before-submission') return ['never-sent', false];
  return [hasEvidence(i.previous, i.chainId, digest) ? 'repairable' : 'no-evidence', c === 'may-be-on-chain'];
}

/**
 * The payment records that do not open (`recoveryBindings().unreadable`) and what can be done for each. While a sent one is
 * not settled, the spend gate stays closed. The provider checks the inventory again and refuses one of another
 * wallet, and a locked wallet is `WALLET_UNAVAILABLE`, never a damaged record.
 */
export function unreadableRecordsView(i: UnreadableRecordsInput): UnreadableRecordsView {
  const b: unknown = isObj(i) ? i.bindings : null;
  if (!isObj(b) || !Array.isArray(b['journal']) || !Array.isArray(b['unreadable']) || !b['unreadable'].every((d) => typeof d === 'string')) {
    return freeze({ count: 0, tone: 'danger', summary: say('The payment records on this device could not be read. Spending stays blocked.'), records: freeze([]), afterRepair: freeze([]) });
  }
  const kinds = i.bindings.unreadable.map((digest) => [digest, ...recordKind(i, digest)] as const);
  const records = kinds.map(([intentDigest, kind]): UnreadableRecordView => {
    const [action, label, tone, summary, next] = RECORD_TEXT[kind];
    return freeze({ intentDigest, action, label: say(label), tone, explanation: disclosure(summary), nextAction: next === null ? null : say(next) });
  });
  const n = records.length;
  const open = kinds.some(([, k]) => k !== 'confirmed');
  const blocks = kinds.some(([, , b]) => b);
  const head = n === 1 ? '1 payment record does not open any more.' : `${String(n)} payment records do not open any more.`;
  return freeze({
    count: n, tone: open ? 'warning' : 'neutral',
    summary: say(n === 0 ? 'All payment records on this device open.' : !open ? `${head} Nothing needs to be done.` : `${head} ${blocks ? 'Spending stays blocked until every payment that may be on the chain is settled.' : 'The list says what to do.'}`),
    records: freeze(records), afterRepair: records.some((r) => r.action === 'repair') ? sayAll(AFTER_REPAIR) : freeze([]),
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Age of the recovery phrase confirmation

export interface BackupStatusInput {
  /** `confirmedAt` of the verified confirmation (Unix seconds), or null when there is none. */
  readonly confirmedAt: number | null;
  /** Unix seconds. */
  readonly now: number;
  /** `SpendSafeguardPolicy.maxBackupAgeSeconds`; default `DEFAULT_MAX_BACKUP_AGE_SECONDS` (90 days), as in the spend gate. */
  readonly maxBackupAgeSeconds?: number;
}

export type BackupStatus = 'current' | 'too-old' | 'missing' | 'unknown';

export interface BackupStatusView {
  readonly status: BackupStatus;
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureText;
  readonly nextAction: string | null;
  /** Same answer as the spend gate for the confirmation alone; every other check still applies. */
  readonly blocksSpending: boolean;
}

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const DAY = 86_400;
const daysText = (seconds: number): string => (seconds < DAY ? 'less than a day' : seconds < 2 * DAY ? '1 day' : `${String(Math.floor(seconds / DAY))} days`);
const WHY = 'Entering the phrase again shows that you still have it. Without it, a lost browser storage means lost funds.';
const ASK = 'Enter your recovery phrase again to confirm the backup.';
/** UI-V2-08: the largest limit that the spend gate takes (recovery/safeguards.ts, `policyOf`); a test compares the two. */
const MAX_BACKUP_LIMIT = 315_360_000;

/** Whether the recovery phrase confirmation still counts. Blocks spending only: balances and status checks go on. */
export function backupStatusView(i: BackupStatusInput): BackupStatusView {
  const out = (status: BackupStatus, label: string, tone: Tone, summary: string, next: string | null): BackupStatusView =>
    freeze({ status, label: say(label), tone, explanation: disclosure(summary, [WHY]), nextAction: next === null ? null : say(next), blocksSpending: status !== 'current' });
  const max: unknown = isObj(i) && i.maxBackupAgeSeconds !== undefined ? i.maxBackupAgeSeconds : DEFAULT_MAX_BACKUP_AGE_SECONDS;
  if (!isTime(max) || max > MAX_BACKUP_LIMIT) {
    return out('unknown', 'Backup limit not valid', 'danger', 'The setting of this app for how long a backup confirmation counts is not valid, so shielded transfers and unshielding are blocked. Your balance stays visible.', 'Use an app version with a valid setting.');
  }
  const at: unknown = isObj(i) ? i.confirmedAt : undefined;
  if (!isObj(i) || !isTime(i.now) || (at !== null && (!isTime(at) || at > i.now))) {
    return out('unknown', 'Backup status not known', 'danger', 'The time of your last confirmation could not be read, so shielded transfers and unshielding are blocked. Your balance stays visible.', ASK);
  }
  if (at === null) return out('missing', 'Backup not confirmed', 'warning', 'You have not confirmed your recovery phrase for this wallet, so shielded transfers and unshielding are blocked. Your balance stays visible.', ASK);
  const age = i.now - at;
  if (age > max) {
    return out('too-old', 'Confirm your backup again', 'warning', `You confirmed your recovery phrase ${daysText(age)} ago, and the limit is ${daysText(max)}. Shielded transfers and unshielding are blocked until you confirm it again; your balance stays visible.`, ASK);
  }
  return out('current', 'Backup confirmed', 'success', `You confirmed your recovery phrase. The app asks for it again in ${daysText(max - age)}.`, null);
}
