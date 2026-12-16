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
}

export interface RuntimeSupportProps {
  readonly supported: boolean;
  readonly summary: string;
  readonly missing: readonly { readonly feature: string; readonly text: string }[];
  readonly details: readonly string[];
}
