/**
 * Local prop types for the dormant RAILGUN settlement UI. They mirror, structurally, the view-models in
 * packages/settlement-railgun/src/ui-model*.ts so a future container can pass those objects straight through.
 * Declared here on purpose: this directory imports no settlement package, SDK or prover code.
 */

/** Visual weight only; every component also shows the text. */
export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** Short summary first, details on request. */
export interface DisclosureTextProps {
  readonly summary: string;
  readonly details: readonly string[];
}

export interface ProviderEntryProps {
  readonly id: string;
  readonly name: string;
  readonly maturityText: string;
  readonly selectable: boolean;
  readonly badgeText: string;
  readonly tone: Tone;
  readonly why: DisclosureTextProps;
}

export interface FeeLineProps {
  readonly kind: string;
  readonly label: string;
  readonly amountText: string;
  readonly rateText: string | null;
  readonly howText: string;
  readonly payerText: string;
  readonly sourceText: string;
  readonly blocking: boolean;
}

export interface FeeDisclosureProps {
  readonly status: 'ready' | 'blocked';
  readonly summary: string;
  readonly totals: readonly { readonly label: string; readonly value: string }[];
  readonly lines: readonly FeeLineProps[];
  readonly blockingReasons: readonly string[];
  readonly expiresText: string | null;
  /** R1 (W6-CRYPTO-04): "Contract fees as of block N.", or null when no fee was read from a contract. */
  readonly asOfText: string | null;
  /** R1 (W6-CRYPTO-04): governance caveat for contract fees; shown in full, not behind "More details". */
  readonly caveats: readonly string[];
  readonly details: readonly string[];
}

export interface AuthorizationProps {
  /** UI-V2-07: digest of the prepared payment; null when it cannot be reviewed. Ticks are for this payment only. */
  readonly intentDigest: string | null;
  /** UI-V2-06: why this payment cannot be reviewed, or null. Never offer Continue when it is set. */
  readonly blockedReason: string | null;
  readonly headline: string;
  readonly operationText: string;
  readonly submissionText: string;
  readonly signs: readonly { readonly kind: string; readonly kindText: string; readonly description: string }[];
  /** R2 (REG-09, REG-2): a repeated payment or an accepted journal loss; shown in full above the review. */
  readonly warnings: readonly string[];
  /** `payeeText` (DOC-4): what the payee of a self-submitted transfer can learn, or null. */
  readonly gasPayer: { readonly address: string | null; readonly text: string; readonly linkWarning: string; readonly payeeText: string | null };
  readonly hiddenOnChain: readonly string[];
  readonly observers: readonly { readonly party: string; readonly partyText: string; readonly sees: readonly string[] }[];
  /** R1 (RG-PRIV-01): every outside service contacted; the `external-services` acknowledgement names each one. */
  readonly contacts: readonly string[];
  /** R1-INT (RG-PRIV-02): what this device's storage keeps readable (`local-device`), shown apart from observers. */
  readonly atRest: readonly { readonly party: string; readonly partyText: string; readonly sees: readonly string[] }[];
  /** What `atRest` means, or that the provider does not say what it keeps. Always shown. */
  readonly atRestNote: string;
  readonly assumptions: readonly string[];
  readonly acknowledgements: readonly { readonly id: string; readonly text: string }[];
  /** R2 (REG-09): `authorize` flags that are valid once every item is confirmed. */
  readonly consent: { readonly repeatPayment?: boolean };
  readonly details: readonly string[];
}

export type StepState = 'done' | 'current' | 'pending' | 'failed';

export interface ProgressProps {
  readonly percent: number;
  readonly label: string;
  readonly valueText: string;
  readonly steps: readonly { readonly id: string; readonly label: string; readonly state: StepState }[];
  readonly detail: string;
  readonly estimated: boolean;
  readonly done: boolean;
  readonly failed: boolean;
}

export interface EligibilityProps {
  readonly status: string;
  readonly label: string;
  readonly tone: Tone;
  readonly canSpend: boolean;
  readonly explanation: DisclosureTextProps;
}

export interface TransactionStatusProps {
  readonly state: string;
  readonly label: string;
  readonly tone: Tone;
  readonly terminal: boolean;
  readonly explanation: DisclosureTextProps;
  readonly nextAction: string | null;
}

export interface RecoveryChecklistProps {
  readonly canSpend: boolean;
  readonly summary: string;
  readonly items: readonly {
    readonly id: string;
    readonly title: string;
    readonly kindText: string;
    readonly statusText: string;
    readonly mandatory: boolean;
    readonly needsNetwork: boolean;
    readonly done: boolean;
  }[];
  readonly error: string | null;
  /** R1 (W6-04): payments abandoned after submission that are still watched, or null. */
  readonly watchedText: string | null;
}

export interface RuntimeSupportProps {
  readonly supported: boolean;
  /** R1 (W5): `hint` (synchronous check, cannot see a blocking Content-Security-Policy) or `active` probe. */
  readonly probe: 'hint' | 'active';
  readonly summary: string;
  readonly missing: readonly { readonly feature: string; readonly text: string }[];
  readonly details: readonly string[];
}

/** R1: provider `reconcile` / `abandon` result view (ui-model `reconcileView`). */
export interface ReconcileStatusProps {
  readonly status: string;
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureTextProps;
  readonly nextAction: string | null;
  /** Offer "stop waiting" (opens the abandon review); never decided by the component itself. */
  readonly canAbandon: boolean;
  /** R2 (AB2-R3-05, AB2-R3-02): stopping needs one more acknowledgement; its review says why. Null otherwise. */
  readonly acknowledgedExit: string | null;
  /** AB2-R3-02: hash of the transaction the user should look at, or null. */
  readonly possiblyPaidIn: string | null;
  /** W6-CRYPTO-04: the fee or amount on the chain differs from the reviewed quote. */
  readonly feeDifference: boolean;
  /** AB2-NEW-03: result of the fee comparison, or null while there is none. */
  readonly feeText: string | null;
}

/** Flags for the provider's `abandon`; valid once every item of the review is confirmed. */
export interface AbandonConsentProps {
  readonly userAcknowledged: true;
  readonly acknowledgeMatchingDeposit?: true;
  readonly acknowledgeUnsearched?: true;
  readonly acknowledgePossiblyPaid?: true;
}

/** UI-V2-07: ui-model `ReviewedPaymentView`, the payment a review is about. */
export interface ReviewedPaymentProps {
  readonly intentDigest: string;
  /** For example "Shield of 1.5 tUSD on Ethereum Sepolia test network". */
  readonly text: string;
}

/** R1 (W6-04): ui-model `abandonReviewView`. `Consent` is what the review hands over once every item is confirmed. */
export interface AbandonReviewProps<Consent = AbandonConsentProps> {
  /** UI-V2-07: null when the payment could not be read; then nothing can be confirmed. */
  readonly payment: ReviewedPaymentProps | null;
  readonly allowed: boolean;
  readonly kind: 'before-submission' | 'no-receipt' | 'reverted-replayable' | 'matching-deposit' | 'search-incomplete' | 'possibly-paid' | 'not-allowed';
  readonly title: string;
  readonly summary: string;
  readonly warnings: readonly string[];
  readonly acknowledgements: readonly { readonly id: string; readonly text: string }[];
  /** Null when stopping is not allowed. */
  readonly consent: Consent | null;
  readonly confirmText: string | null;
  readonly blockedReason: string | null;
}

/** UI-V2-10: argument for the next restore; one digest per review. */
export interface PossiblyPaidConsentProps {
  readonly possiblyPaidAcknowledged: readonly string[];
}

/** UI-V2-10: ui-model `possiblyPaidReviewView`, shown with the same component as the abandon review. */
export interface PossiblyPaidReviewProps extends AbandonReviewProps<PossiblyPaidConsentProps> {
  /** The restore needs the acceptance of the lost record too (`JournalLossReview`). */
  readonly needsLossAcceptance: boolean;
}

/** R1: ui-model `reconciliationItemView`. */
export interface ReconciliationItemProps {
  readonly intentDigest: string;
  readonly outcome: string;
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureTextProps;
  readonly nextAction: string | null;
  readonly final: boolean;
  readonly watched: boolean;
  /** UI-V2-10: this payment can be given up as "may be paid" (opens its review), or null. */
  readonly acknowledgedExit: 'possibly-paid' | null;
}

/** R1: ui-model `restoreReportView`. Spending is never decided here. */
export interface RestoreReportProps {
  readonly phase: string;
  readonly phaseLabel: string;
  readonly tone: Tone;
  readonly summary: string;
  readonly canSpend: false;
  /** R2 (REG-2): `complete`, `lost`, `loss-accepted` or `unknown`. */
  readonly journal: string;
  readonly journalWarning: string | null;
  readonly journalNextAction: string | null;
  /** Payments of this device that the recovery record does not list, or null. */
  readonly missingText: string | null;
  /** One line per network: where the balance scan started and how far it came. */
  readonly networks: readonly string[];
  readonly flags: readonly string[];
  readonly items: readonly ReconciliationItemProps[];
  readonly watchedCount: number;
  readonly unresolvedCount: number;
}

/** R1: ui-model `settlementErrorView`. Never carries the error message. */
export interface SettlementErrorProps {
  readonly code: string;
  readonly reason: string | null;
  /** R2 (REG-2): what exactly the recovery check refused, `unknown`, or null. For code, never shown. */
  readonly detail: string | null;
  readonly title: string;
  readonly summary: string;
  readonly nextAction: string;
  readonly tone: Tone;
  readonly retryable: boolean;
}

/** R2 (REG-2): ui-model `journalLossReviewView`. */
export interface JournalLossReviewProps {
  readonly kind: string;
  /** UI-V2-04, UI-V2-07: the wallet and recovery record this is about; null when not known. Ticks are for it only. */
  readonly subject: { readonly walletFingerprint: string; readonly inventorySequence: number; readonly text: string } | null;
  readonly allowed: boolean;
  readonly title: string;
  readonly summary: string;
  readonly tone: Tone;
  readonly warnings: readonly string[];
  readonly waitingRules: readonly string[];
  readonly acknowledgements: readonly { readonly id: string; readonly text: string }[];
  /** Flag for the restore; null when the loss cannot be accepted now. */
  readonly consent: { readonly journalLossAcknowledged: true } | null;
  readonly confirmText: string | null;
  readonly blockedReason: string | null;
}

/** R2 (REG-04, AB2-NEW-03): ui-model `unreadableRecordsView`. */
export interface UnreadableRecordsProps {
  readonly count: number;
  readonly tone: Tone;
  readonly summary: string;
  readonly records: readonly {
    readonly intentDigest: string;
    readonly action: 'repair' | 'cancel' | 'none';
    readonly label: string;
    readonly tone: Tone;
    readonly explanation: DisclosureTextProps;
    readonly nextAction: string | null;
  }[];
  readonly afterRepair: readonly string[];
}

/** R2 (FV-01): ui-model `backupStatusView`. */
export interface BackupStatusProps {
  readonly status: string;
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureTextProps;
  readonly nextAction: string | null;
  readonly blocksSpending: boolean;
}

/** R2 (RG-REC-04): ui-model `localStateView`. Never a permission to spend. */
export interface LocalStateProps {
  readonly status: string;
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureTextProps;
  readonly nextAction: string | null;
}
