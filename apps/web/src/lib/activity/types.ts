/**
 * Activity-history view-model types. Presentation only: nothing here decides settlement, finality or payment.
 * Every field is derived from an existing authoritative record (see map.ts); the source record is never altered.
 */
import type { ReconciliationRecord } from '@ghostpay/ux-vault/portable';

export type ActivityDirection = 'incoming' | 'outgoing';

/** Closed presentation codes. This is a read-only mapping target (see status.ts), not a state machine. */
export const ACTIVITY_STATUSES = [
  'submitted', 'pending', 'observed', 'unverified', 'confirmed', 'finalized', 'failed', 'unknown', 'needs-reconciliation',
] as const;
export type ActivityStatus = (typeof ACTIVITY_STATUSES)[number];

export const ACTIVITY_DIRECTIONS = ['incoming', 'outgoing'] as const;

/** Only what a source proves. `standard` is reserved for a future source that records a non-stealth destination. */
export const ACTIVITY_PRIVACY_MODES = ['stealth', 'standard', 'unknown'] as const;
export type ActivityPrivacyMode = (typeof ACTIVITY_PRIVACY_MODES)[number];

/** Mirrors `AttemptInput.kind` (duplicateAttemptJournal.ts); incoming rows are always `payment`. */
export type ActivityKind = 'payment' | 'approval' | 'registry' | 'transaction';

export type EvidenceStatus = ReconciliationRecord['evidenceStatus'];

/** Scan evidence passed through unchanged. `none`: an outgoing row has no scan evidence. */
export type ActivityVerification = EvidenceStatus | 'none';

/** Hard bound on rows handled by one query or snapshot. */
export const MAX_ACTIVITY_ROWS = 20_000;

/** Fields shared by an exact amount and an exact fee. All money is bigint; `exact` is a decimal string. */
export interface ExactAmountFields {
  readonly minorUnits: bigint;
  readonly decimals: number;
  /** Sanitised for display (hostile characters are shown as visible code-point markers). */
  readonly symbol: string;
  /** True when sanitising altered or flagged the symbol. */
  readonly symbolFlagged: boolean;
  /** Full-precision decimal string, trailing zeros trimmed. Always available. */
  readonly exact: string;
  /** Short display string. Check `compactIsLossy` before presenting it as the amount. */
  readonly compact: string;
  /** True when `compact` is not equal to `exact` (truncated, abbreviated or `<` form). */
  readonly compactIsLossy: boolean;
}

export type ActivityAmount =
  | ({ readonly kind: 'exact' } & ExactAmountFields)
  /** Asset not in the registry: raw base units only, never a guessed decimals value. */
  | { readonly kind: 'unknown-asset'; readonly minorUnits: bigint; readonly raw: string }
  /** The source does not record an amount. Never rendered as zero. */
  | { readonly kind: 'unknown' };

export type ActivityFee =
  | ({ readonly kind: 'exact' } & ExactAmountFields)
  | { readonly kind: 'not-recorded' }
  | { readonly kind: 'not-applicable' };

/**
 * `kind` names the clock. A block time (chain header, unix seconds) and a recorded time (this device's clock when the
 * record was written, milliseconds) are different facts and are never merged into one value.
 */
export type ActivityTime =
  | { readonly kind: 'block'; readonly seconds: number }
  | { readonly kind: 'recorded'; readonly ms: number }
  | { readonly kind: 'unknown' };

export type AttemptResolutionTag =
  | 'no-hash' | 'not-found' | 'pending' | 'confirmed' | 'reverted' | 'mismatch' | 'replaced' | 'nonce-consumed' | 'rpc-error'
  /** No resolution was supplied (the RPC has not been asked yet). */
  | 'unresolved'
  /** A resolution was supplied but malformed; it was not trusted. */
  | 'invalid'
  /** A resolution was supplied for an attempt without a hash; it contradicts the record and was not used. */
  | 'ignored';

/** The raw source fact behind `status`, kept for details and audit. */
export type ActivityStatusSource =
  | {
    readonly kind: 'reconciliation-evidence';
    readonly evidenceStatus: EvidenceStatus;
    readonly provenance: 'live-scan' | 'imported-history' | undefined;
    readonly finalityAsserted: boolean;
  }
  | {
    readonly kind: 'wallet-attempt';
    readonly attemptStatus: 'unknown' | 'submitted';
    readonly resolution: AttemptResolutionTag;
    /** From `pending` / `not-found` resolutions: a receipt was seen in a block that is no longer canonical. */
    readonly reorged: boolean;
    readonly finalityAsserted: boolean;
  };

export interface ActivityRow {
  /** Unique within a scope: `in:` or `out:` plus the source id. */
  readonly id: string;
  /** The id of the source record, for the caller to look the untouched record up. */
  readonly sourceId: string;
  readonly direction: ActivityDirection;
  readonly kind: ActivityKind;
  readonly chainId: number;
  /** `native` or a lowercase 0x ERC-20 address; undefined when the source does not record the asset. */
  readonly assetKey: string | undefined;
  readonly amount: ActivityAmount;
  readonly fee: ActivityFee;
  readonly status: ActivityStatus;
  readonly statusSource: ActivityStatusSource;
  readonly time: ActivityTime;
  /** Normalised lowercase 0x transaction hash. */
  readonly txRef: string | undefined;
  /** Lowercase 0x invoice digest (seller-entered association; not verified invoice content). */
  readonly invoiceRef: string | undefined;
  /** Stable intra-transaction ordering key: log index (incoming) or recorded account nonce (outgoing). */
  readonly ordinal: number | undefined;
  readonly privacyMode: ActivityPrivacyMode;
  readonly verification: ActivityVerification;
  readonly provenance: 'live-scan' | 'imported-history' | undefined;
  readonly scopeKey: string;
}

export interface ActivityScope {
  /** Seller key id (hash of the public key pair) for incoming records. */
  readonly sellerKeyId?: string;
  /** Wallet account (0x address) for outgoing attempts. */
  readonly account?: string;
  readonly chainIds: readonly number[];
}
