// Synthetic props for the R2 tests of the RAILGUN settlement UI. Written from the outputs of the view functions in
// packages/settlement-railgun/src/ui-model*.ts for local-chain (31337) inputs; synthetic digests and hashes only.
import { PAYMENT } from './fixtures.testutil';
import type {
  AbandonReviewProps, BackupStatusProps, EligibilityProps, JournalLossReviewProps, LocalStateProps, PossiblyPaidReviewProps, ProgressProps, ReconcileStatusProps, RestoreReportProps, SettlementErrorProps, UnreadableRecordsProps,
} from './types';

const digest = (b: string): string => `sha256:${b.repeat(32)}`;
export const SPENDER_HASH = `0x${'5a'.repeat(32)}`;

export const RECONCILE_MATCHING: ReconcileStatusProps = {
  status: 'needs-scan',
  label: 'Probably on the chain',
  tone: 'warning',
  explanation: {
    summary: 'A deposit that matches this attempt is on the chain. It is most likely this one, but the app could not tie it to this attempt.',
    details: [
      'It was found by the note it created. Its token and amount match too, unless the record of this attempt was repaired from a recovery record: then only the note could be compared.',
    ],
  },
  nextAction: 'Do not deposit again. Rescan your balance and look for this amount, then check the status again.',
  canAbandon: false,
  acknowledgedExit: 'matching-deposit',
  possiblyPaidIn: null,
  feeDifference: false,
  feeText: null,
};

export const RECONCILE_UNSEARCHED: ReconcileStatusProps = {
  status: 'pending',
  label: 'Sent, check not finished',
  tone: 'warning',
  explanation: {
    summary: 'The deposit was sent, but the search for it did not finish. It may already be on the chain.',
    details: [
      'The search did not finish: the RPC provider did not return the whole block range, or something in it could not be read.',
    ],
  },
  nextAction: 'Do not deposit again. Check again later, or check with the transaction hash from your wallet.',
  canAbandon: false,
  acknowledgedExit: 'search-incomplete',
  possiblyPaidIn: null,
  feeDifference: false,
  feeText: null,
};

export const RECONCILE_POSSIBLY_PAID: ReconcileStatusProps = {
  status: 'needs-scan',
  label: 'May already be paid',
  tone: 'warning',
  explanation: {
    summary: 'A final transaction on the chain spent the funds of this payment. The app cannot tell whether it is this payment or another one.',
    details: [
      'Funds in this attempt are already spent on the chain. The transaction that spent them may be this payment or another one.',
    ],
  },
  nextAction: 'Do not pay again before you know. Look at that transaction, or ask the recipient.',
  canAbandon: false,
  acknowledgedExit: 'possibly-paid',
  possiblyPaidIn: SPENDER_HASH,
  feeDifference: false,
  feeText: null,
};

export const RECONCILE_REPAIRED: ReconcileStatusProps = {
  status: 'confirmed',
  label: 'Confirmed on chain',
  tone: 'success',
  explanation: {
    summary: 'The transaction was included and reached the required number of confirmations. This does not show that the recipient has seen it in their wallet.',
    details: [
      "A receipt of this attempt's own transaction was found.",
    ],
  },
  nextAction: null,
  canAbandon: false,
  acknowledgedExit: null,
  possiblyPaidIn: null,
  feeDifference: false,
  feeText: 'The fee was not compared: this payment has no fee taken from its amount, or its record was repaired and the reviewed amounts are gone.',
};

export const RECONCILE_UNKNOWN: ReconcileStatusProps = {
  status: 'unknown',
  label: 'Status unknown',
  tone: 'danger',
  canAbandon: false,
  acknowledgedExit: null,
  possiblyPaidIn: null,
  feeDifference: false,
  feeText: null,
  explanation: {
    summary: 'The status check returned data that could not be read. Nothing is retried until the chain is checked again.',
    details: [],
  },
  nextAction: 'Check the status again. Do not send the payment again.',
};

export const ABANDON_MATCHING: AbandonReviewProps = {
  payment: PAYMENT,
  allowed: true,
  kind: 'matching-deposit',
  title: 'Stop waiting although a matching deposit is on the chain?',
  summary: 'A deposit that matches this attempt is on the chain. It is most likely this one.',
  warnings: [
    'Rescan your balance first. If this amount is there, the deposit went through: do not deposit again.',
    'If you deposit again, you most likely deposit twice: both amounts leave your public address.',
    'The app searches the chain once more when you stop, and may not find that deposit again. Then it records only that the search did not finish.',
    'Stopping is refused until enough blocks have passed since the deposit was sent. A refusal changes nothing.',
    'This payment keeps being checked on the chain. If it is included later, its status changes here.',
  ],
  acknowledgements: [
    {
      id: 'matching-deposit',
      text: 'I understand a deposit that matches this attempt is on the chain and is most likely this one.',
    },
    {
      id: 'deposit-twice',
      text: 'I understand that if I deposit again, both amounts can leave my public address.',
    },
    {
      id: 'search-may-miss-it',
      text: 'I understand the app searches once more and may not find that deposit again.',
    },
  ],
  consent: {
    userAcknowledged: true,
    acknowledgeMatchingDeposit: true,
    acknowledgeUnsearched: true,
  },
  confirmText: 'Stop waiting anyway',
  blockedReason: null,
};

export const ABANDON_UNSEARCHED: AbandonReviewProps = {
  payment: PAYMENT,
  allowed: true,
  kind: 'search-incomplete',
  title: 'Stop waiting without a finished check?',
  summary: 'The search for this deposit did not finish, so nobody can say here whether it is on the chain.',
  warnings: [
    'This deposit may already be on the chain. If you deposit again, both can go through.',
    'If your wallet shows a transaction hash for this deposit, check the status with that hash first.',
    'Stopping is refused until enough blocks have passed since the deposit was sent. A refusal changes nothing.',
    'This payment keeps being checked on the chain. If it is included later, its status changes here.',
  ],
  acknowledgements: [
    {
      id: 'not-fully-searched',
      text: 'I understand the search did not finish and this deposit may already be on the chain.',
    },
    {
      id: 'deposit-twice',
      text: 'I understand that if I deposit again, both amounts can leave my public address.',
    },
  ],
  consent: {
    userAcknowledged: true,
    acknowledgeUnsearched: true,
  },
  confirmText: 'Stop waiting anyway',
  blockedReason: null,
};

export const ABANDON_POSSIBLY_PAID: AbandonReviewProps = {
  payment: PAYMENT,
  allowed: true,
  kind: 'possibly-paid',
  title: 'Stop waiting for a payment that may already be made?',
  summary: 'A final transaction on the chain spent the funds of this payment. The app cannot tell whether it is this payment.',
  warnings: [
    'Look at that transaction or ask the recipient first. You may be able to tell what the app cannot.',
    'If that transaction is this payment and you make it again, you pay twice.',
    'The app asks you once more before it makes the same payment again.',
  ],
  acknowledgements: [
    {
      id: 'maybe-paid',
      text: 'I understand this payment may already have been made.',
    },
    {
      id: 'pay-twice',
      text: 'I understand that if I make this payment again, I may pay twice.',
    },
  ],
  consent: {
    userAcknowledged: true,
    acknowledgePossiblyPaid: true,
  },
  confirmText: 'Stop waiting anyway',
  blockedReason: null,
};

export const RESTORE_LOST: RestoreReportProps = {
  phase: 'reconciling',
  phaseLabel: 'Checking earlier payments',
  tone: 'warning',
  summary: 'Earlier payments are being checked on the chain. Spending is decided by the recovery checks, not by this report.',
  canSpend: false,
  journal: 'lost',
  journalWarning: 'The record of earlier payments on this device was lost or replaced, so payments it held can only be found on the chain. One of them may still go through.',
  journalNextAction: 'Do not make a recent payment again before you have checked with the recipient. To go on, read what accepting the loss means.',
  missingText: null,
  networks: [
    'Local test chain (31337): scanned from the first block of your wallet, block 10, to block 200.',
  ],
  flags: [],
  items: [
    {
      intentDigest: digest('ab'),
      outcome: 'unresolved',
      label: 'Not settled yet',
      tone: 'warning',
      explanation: {
        summary: 'There is no final chain evidence for this payment yet. It is checked again before any spend.',
        details: [
          'The recovery record shows this payment before sending, but the record on this device does not list it, so whether it was sent is not known.',
        ],
      },
      nextAction: 'Do not pay again. Check it again later.',
      final: false,
      watched: false,
      acknowledgedExit: null,
    },
    {
      intentDigest: digest('01'),
      outcome: 'unresolved',
      label: 'Probably on the chain',
      tone: 'warning',
      explanation: {
        summary: 'This payment may have gone through: a transaction recorded for it succeeded, but it could not be matched for certain.',
        details: [
          'A transaction recorded for this payment succeeded on the chain. The data that would tie it to this payment is missing.',
        ],
      },
      nextAction: 'Do not pay again. Save a new recovery record on the device that made the payment, then restore again.',
      final: false,
      watched: false,
      acknowledgedExit: 'possibly-paid',
    },
  ],
  watchedCount: 0,
  unresolvedCount: 2,
};

export const RESTORE_ACCEPTED: RestoreReportProps = {
  phase: 'restored',
  phaseLabel: 'Restored, payment record lost',
  tone: 'warning',
  summary: 'The wallet was rebuilt, and you accepted that the record of earlier payments was lost. Spending is decided by the recovery checks, not by this report.',
  canSpend: false,
  journal: 'loss-accepted',
  journalWarning: 'Payments made after your last recovery record are not known here, and one of them may still go through. If you make the same payment again, it can be paid twice.',
  journalNextAction: 'Check with the recipient before you repeat a payment. Save the new recovery record now.',
  missingText: null,
  networks: [
    'Local test chain (31337): scanned from the first block of your wallet, block 10, to block 200.',
  ],
  flags: [],
  items: [
    {
      intentDigest: digest('ab'),
      outcome: 'abandoned-watched',
      label: 'Given up, still watched',
      tone: 'warning',
      explanation: {
        summary: 'This payment has no result and its record was lost, so it was given up. It may still go through, so the app keeps checking the chain for it.',
        details: [
          'The record of this payment on this device was lost, and you accepted that. Nothing on the chain points to it.',
        ],
      },
      nextAction: 'Check with the recipient before you make this payment again.',
      final: true,
      watched: true,
      acknowledgedExit: null,
    },
  ],
  watchedCount: 1,
  unresolvedCount: 0,
};

/** The wallet and the recovery record of the synthetic loss (UI-V2-04). */
const LOSS_SUBJECT = { walletFingerprint: digest('c3'), inventorySequence: 3, text: 'Recovery record number 3 of this wallet' };

export const GIVE_UP: PossiblyPaidReviewProps = {
  payment: { intentDigest: digest('01'), text: 'Payment on Local test chain (31337), amount not known' },
  allowed: true,
  kind: 'possibly-paid',
  title: 'Give up a payment that may already be made?',
  summary: 'A transaction on the chain may be this payment. The app cannot tell whether it is.',
  needsLossAcceptance: true,
  warnings: [
    'Ask the recipient first, or look for this payment in your wallet history. You may be able to tell what the app cannot.',
    'If it was made and you make it again, you pay twice.',
    'The restore checks the chain again. It does not use this answer while that transaction is not final, or when it can tell by then.',
    'This answer counts only together with accepting the lost payment record. Confirm that review as well.',
  ],
  acknowledgements: ABANDON_POSSIBLY_PAID.acknowledgements,
  consent: { possiblyPaidAcknowledged: [digest('01')] },
  confirmText: 'Give up this payment',
  blockedReason: null,
};

export const LOSS_READY: JournalLossReviewProps = {
  kind: 'ready',
  subject: LOSS_SUBJECT,
  allowed: true,
  title: 'Accept the lost payment record?',
  summary: 'Without the lost record the app cannot know every payment you made. Accept this only if you know what it means.',
  tone: 'warning',
  warnings: [
    'Payments made after your last recovery record are not known here. One of them may still go through. If you make the same payment again, it can be paid twice. Check with the recipient first.',
    'Unfinished payments that the chain does not show are given up and only watched.',
    'The recorded start of your wallet is dropped, so the next balance scan starts at the contract start and takes longer.',
  ],
  waitingRules: [
    'The loss can be accepted only after enough new blocks since the restore that first found it. Payments still on their way can show up in that time.',
    'The wait starts again when the payment record was there in between, when the recovery record was saved again later, or when the new payment record loses entries.',
    'If the payment record is lost again later, this acceptance ends and the wait starts again.',
  ],
  acknowledgements: [
    {
      id: 'payments-unknown',
      text: 'I understand that recent payments may be missing here and that one of them may still go through.',
    },
    {
      id: 'pay-twice',
      text: 'I understand that repeating such a payment can pay it twice, and I will check with the recipient first.',
    },
    {
      id: 'given-up',
      text: 'I understand that unfinished payments without a result are given up and only watched.',
    },
  ],
  consent: {
    journalLossAcknowledged: true,
  },
  confirmText: 'Accept the loss and restore',
  blockedReason: null,
};

export const LOSS_WAITING: JournalLossReviewProps = {
  kind: 'waiting',
  subject: LOSS_SUBJECT,
  allowed: false,
  title: 'More blocks needed first',
  summary: 'Not enough new blocks have passed since the restore that found the loss.',
  tone: 'info',
  warnings: [],
  waitingRules: [
    'The loss can be accepted only after enough new blocks since the restore that first found it. Payments still on their way can show up in that time.',
    'The wait starts again when the payment record was there in between, when the recovery record was saved again later, or when the new payment record loses entries.',
    'If the payment record is lost again later, this acceptance ends and the wait starts again.',
  ],
  acknowledgements: [],
  consent: null,
  confirmText: null,
  blockedReason: 'Not enough new blocks have passed since the restore that found the loss. 4 of 12 blocks have passed.',
};

export const LOSS_OFF: JournalLossReviewProps = {
  kind: 'switched-off',
  subject: LOSS_SUBJECT,
  allowed: false,
  title: 'The loss cannot be accepted now',
  summary: 'Spending after a lost payment record is switched off in this app. Spending stays blocked; your balance stays visible.',
  tone: 'warning',
  warnings: [],
  waitingRules: [],
  acknowledgements: [],
  consent: null,
  confirmText: null,
  blockedReason: 'Spending after a lost payment record is switched off in this app. Spending stays blocked; your balance stays visible.',
};

export const ERROR_REPEAT: SettlementErrorProps = {
  code: 'DUPLICATE_AUTHORIZATION',
  reason: 'REPEAT_PAYMENT',
  detail: null,
  title: 'Same payment already on record',
  summary: 'A payment with the same recipient, token and amount is already confirmed on the chain, or may already have been made. Nothing was sent now.',
  nextAction: 'Check that you did not mean the first payment. If you want to pay it again, go back to the review and confirm that you pay twice.',
  tone: 'warning',
  retryable: false,
};

export const ERROR_BACKUP_OLD: SettlementErrorProps = {
  code: 'RECOVERY_SAFEGUARD_UNMET',
  reason: 'BACKUP_UNCONFIRMED',
  detail: 'backup-too-old',
  title: 'Confirm your backup again',
  summary: 'You confirmed your recovery phrase too long ago. Shielded transfers and unshielding are blocked until you confirm it again; your balance stays visible.',
  nextAction: 'Enter your recovery phrase again to confirm the backup.',
  tone: 'warning',
  retryable: false,
};

export const BACKUP_OLD: BackupStatusProps = {
  status: 'too-old',
  label: 'Confirm your backup again',
  tone: 'warning',
  explanation: {
    summary: 'You confirmed your recovery phrase 91 days ago, and the limit is 90 days. Shielded transfers and unshielding are blocked until you confirm it again; your balance stays visible.',
    details: [
      'Entering the phrase again shows that you still have it. Without it, a lost browser storage means lost funds.',
    ],
  },
  nextAction: 'Enter your recovery phrase again to confirm the backup.',
  blocksSpending: true,
};

export const BACKUP_CURRENT: BackupStatusProps = {
  status: 'current',
  label: 'Backup confirmed',
  tone: 'success',
  explanation: {
    summary: 'You confirmed your recovery phrase. The app asks for it again in 89 days.',
    details: [
      'Entering the phrase again shows that you still have it. Without it, a lost browser storage means lost funds.',
    ],
  },
  nextAction: null,
  blocksSpending: false,
};

export const LOCAL_SYNC: LocalStateProps = {
  status: 'sync-required',
  label: 'Scan needed',
  tone: 'warning',
  explanation: {
    summary: 'The balance scan on this device does not cover everything your recovery record names, so the balance may be incomplete.',
    details: [
      'Local test chain (31337).',
    ],
  },
  nextAction: 'Run a balance scan. If the message stays, restore the wallet.',
};

export const UNREADABLE: UnreadableRecordsProps = {
  count: 4,
  tone: 'warning',
  summary: '4 payment records do not open any more. Spending stays blocked until every payment that may be on the chain is settled.',
  records: [
    {
      intentDigest: digest('05'),
      action: 'repair',
      label: 'Can be repaired',
      tone: 'warning',
      explanation: {
        summary: 'The record of this payment does not open any more. It may already be on the chain. Your last recovery record holds what is needed to look for it.',
        details: [],
      },
      nextAction: 'Repair it from your last recovery record, then check its status. Do not pay again before that.',
    },
    {
      intentDigest: digest('06'),
      action: 'cancel',
      label: 'Never sent',
      tone: 'neutral',
      explanation: {
        summary: 'The record of this attempt does not open any more. It shows that nothing was sent.',
        details: [],
      },
      nextAction: 'Cancel it. A new payment starts a new attempt.',
    },
    {
      intentDigest: digest('07'),
      action: 'none',
      label: 'Confirmed, details lost',
      tone: 'neutral',
      explanation: {
        summary: 'This payment is confirmed on the chain. Only its stored details do not open any more.',
        details: [],
      },
      nextAction: null,
    },
    {
      intentDigest: digest('08'),
      action: 'none',
      label: 'Cannot be repaired yet',
      tone: 'danger',
      explanation: {
        summary: 'The record of this payment does not open any more, and the recovery record given here does not hold what is needed to look for it. It may already be on the chain.',
        details: [],
      },
      nextAction: 'Load your newest recovery record. Do not pay again before this payment is found or settled.',
    },
  ],
  afterRepair: [
    'The reviewed amounts are gone, so the fee is not compared after a repair.',
    'If the payment is not found, the wait before you can stop waiting for it counts from the repair.',
    'A repaired deposit is recognised by the note it creates. Any other deposit to the same note then counts as a match.',
  ],
};

export const UNREADABLE_BROKEN: UnreadableRecordsProps = {
  count: 0,
  tone: 'danger',
  summary: 'The payment records on this device could not be read. Spending stays blocked.',
  records: [],
  afterRepair: [],
};

export const BACKUP_UNKNOWN: BackupStatusProps = {
  status: 'unknown',
  label: 'Backup status not known',
  tone: 'danger',
  explanation: {
    summary: 'The time of your last confirmation could not be read, so shielded transfers and unshielding are blocked. Your balance stays visible.',
    details: [
      'Entering the phrase again shows that you still have it. Without it, a lost browser storage means lost funds.',
    ],
  },
  nextAction: 'Enter your recovery phrase again to confirm the backup.',
  blocksSpending: true,
};

export const LOCAL_OK: LocalStateProps = {
  status: 'consistent',
  label: 'Wallet data present',
  tone: 'info',
  explanation: {
    summary: 'The wallet data on this device fits your recovery record. The recovery checks still run before every payment.',
    details: [
      'Local test chain (31337).',
    ],
  },
  nextAction: null,
};

export const PROGRESS_AUTHORIZE: ProgressProps = {
  percent: 50,
  label: 'Generating the proof on this device',
  valueText: 'Generating the proof on this device, about 50 percent',
  steps: [],
  detail: 'Keep this page open. Nothing is sent to the chain during this step.',
  estimated: true,
  done: false,
  failed: false,
};

export const PROGRESS_UNKNOWN: ProgressProps = {
  percent: 0,
  label: 'Proof progress not known',
  valueText: 'Proof progress not known',
  estimated: false,
  done: false,
  failed: true,
  steps: [
    {
      id: 'load-artifacts',
      label: 'Downloading proof files',
      state: 'pending',
    },
    {
      id: 'check-artifacts',
      label: 'Checking proof file fingerprints',
      state: 'pending',
    },
    {
      id: 'prepare-inputs',
      label: 'Preparing proof inputs from your keys on this device',
      state: 'pending',
    },
    {
      id: 'generate-proof',
      label: 'Generating the proof on this device',
      state: 'pending',
    },
    {
      id: 'check-proof',
      label: 'Checking the proof on this device',
      state: 'pending',
    },
    {
      id: 'build-transaction',
      label: 'Building the transaction',
      state: 'pending',
    },
  ],
  detail: 'The app cannot tell how far the proof is. Check the transaction status before you try again.',
};

export const ELIGIBILITY_UNKNOWN: EligibilityProps = {
  status: 'unknown',
  label: 'Result not readable',
  tone: 'danger',
  canSpend: false,
  explanation: {
    summary: 'The eligibility check returned a status this app version does not know. Spending stays blocked.',
    details: [],
  },
};
