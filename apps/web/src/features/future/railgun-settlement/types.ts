/**
 * Local prop types for the dormant RAILGUN settlement UI. They mirror, structurally, the view-models in
 * packages/settlement-railgun/src/ui-model.ts so a future container can pass those objects straight through.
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
  readonly headline: string;
  readonly operationText: string;
  readonly submissionText: string;
  readonly signs: readonly { readonly kind: string; readonly kindText: string; readonly description: string }[];
  readonly gasPayer: { readonly address: string | null; readonly text: string; readonly linkWarning: string };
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
  /** W6-CRYPTO-04: the fee or amount on the chain differs from the reviewed quote. */
  readonly feeDifference: boolean;
}

/** R1 (W6-04): ui-model `abandonReviewView`. */
export interface AbandonReviewProps {
  readonly allowed: boolean;
  readonly kind: 'before-submission' | 'no-receipt' | 'reverted-replayable' | 'not-allowed';
  readonly title: string;
  readonly summary: string;
  readonly warnings: readonly string[];
  readonly acknowledgements: readonly { readonly id: string; readonly text: string }[];
  readonly confirmText: string | null;
  readonly blockedReason: string | null;
}

/** R1: ui-model `reconciliationItemView`. */
export interface ReconciliationItemProps {
  readonly intentDigest: string;
  readonly outcome: string;
  readonly label: string;
  readonly tone: Tone;
  readonly explanation: DisclosureTextProps;
  readonly final: boolean;
  readonly watched: boolean;
}

/** R1: ui-model `restoreReportView`. Spending is never decided here. */
export interface RestoreReportProps {
  readonly phase: string;
  readonly phaseLabel: string;
  readonly tone: Tone;
  readonly summary: string;
  readonly canSpend: false;
  readonly journalWarning: string | null;
  readonly flags: readonly string[];
  readonly items: readonly ReconciliationItemProps[];
  readonly watchedCount: number;
  readonly unresolvedCount: number;
}

/** R1: ui-model `settlementErrorView`. Never carries the error message. */
export interface SettlementErrorProps {
  readonly code: string;
  readonly reason: string | null;
  readonly title: string;
  readonly summary: string;
  readonly nextAction: string;
  readonly tone: Tone;
  readonly retryable: boolean;
}
