/**
 * Shared P12 types. Normative semantics: docs/DESIGN.md. Experimental and dormant; not mounted by any app.
 */

export const STATEMENT_IDS = [
  'ghostpay.sd.stealth-receipt',
  'ghostpay.sd.invoice-fields',
  'ghostpay.sd.key-possession',
] as const;
export type StatementId = (typeof STATEMENT_IDS)[number];

export type ProofMethod = 'sigma-dleq+signature' | 'salted-commitment+signature' | 'signature';

export const ENVELOPE_SCHEMA = 'ghostpay.sd.envelope/v1';

/** Lowercase 0x-prefixed hex string. */
export type HexString = `0x${string}`;

export type VerificationStatus = 'valid' | 'invalid' | 'unsupported' | 'indeterminate' | 'stale';

/** Fixed reason codes. Results and errors never echo input text or secrets. */
export type ReasonCode =
  | 'TOO_LARGE'
  | 'MALFORMED'
  | 'ENVELOPE_SCHEMA'
  | 'UNKNOWN_STATEMENT'
  | 'UNSUPPORTED_VERSION'
  | 'METHOD_MISMATCH'
  | 'STATEMENT_MISMATCH'
  | 'BODY_SCHEMA'
  | 'BAD_POINT'
  | 'DERIVATION_MISMATCH'
  | 'PROOF_INVALID'
  | 'SIGNATURE_INVALID'
  | 'COMMITMENT_MISMATCH'
  | 'PIN_MISMATCH'
  | 'CHAIN_MISMATCH'
  | 'MISSING_REQUIRED_FIELD'
  | 'AUDIENCE_MISMATCH'
  | 'CHALLENGE_MISMATCH'
  | 'FUTURE_ISSUED'
  | 'ISSUED_BEFORE_CHALLENGE'
  | 'EXPIRED'
  | 'TOO_OLD'
  | 'ATTESTATION_EXPIRED'
  | 'ATTESTATION_NOT_YET_VALID'
  | 'NON_CANONICAL'
  | 'EVIDENCE_UNAVAILABLE'
  | 'EVIDENCE_NOT_FINAL'
  | 'EVIDENCE_NOT_FOUND'
  | 'EVIDENCE_MISMATCH'
  | 'EVIDENCE_UNAPPROVED_EMITTER'
  | 'EVIDENCE_REANNOUNCED'
  | 'REPLAYED'
  | 'REPLAY_STORE_UNAVAILABLE'
  | 'BAD_CONTEXT';

/** Claim identifiers. A claim appears in `established` only for a `valid` result. */
export type Claim =
  // S1
  | 'stealth-address-derivation'
  | 'shared-secret-dleq'
  | 'stealth-key-control-at-issuance'
  | 'announcement-on-chain-final'
  | 'announcement-unique-for-address'
  | 'payee-meta-address-pinned'
  // S2
  | 'issuer-attested-fields'
  | 'holder-presentation-binding'
  // S3
  | 'key-possession-at-issuance'
  // common
  | 'audience-challenge-binding';

/** Things a statement never establishes; returned so UIs cannot overstate a valid result. */
export type NonClaim =
  | 'payer-identity'
  | 'amount-or-asset'
  | 'invoice-correspondence'
  | 'funds-still-held'
  | 'real-world-identity'
  | 'completeness'
  | 'exclusive-key-control'
  | 'current-key-control'
  | 'invoice-paid'
  | 'invoice-valid-or-unexpired'
  | 'undisclosed-field-values'
  | 'absence-of-other-fields'
  | 'balance'
  | 'payment-authority'
  | 'announcement-on-chain-final'
  | 'meta-address-genuine'
  | 'announcement-authenticity'
  | 'verifier-origin-binding';

/** Signed binding carried in every statement body. */
export interface StatementContext {
  readonly audience: string;
  readonly challenge: HexString;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/**
 * Verifier-owned replay registry. `consume` must be atomic for a given key, must keep a consumed key durably (across
 * restarts) until at least `expiresAtSec` (the verifier-derived retention, `retainUntilSec` in DESIGN step 7), and
 * must refuse with `unavailable` when `expiresAtSec` is not after its own clock. `MemoryReplayStore` is in-memory
 * only; a durable store is a pre-mount requirement (DESIGN section 7).
 */
export interface ReplayStore {
  consume(key: HexString, expiresAtSec: number): Promise<'consumed' | 'already-consumed' | 'unavailable'>;
}

export type ReplayPolicy =
  | { readonly policy: 'single-use'; readonly store: ReplayStore }
  | { readonly policy: 'reusable-evidence' };

// ---------- S1 evidence port (read-only; implemented by the caller with the verifier's own RPC) ----------

export interface AnnouncementLookup {
  readonly chainId: number;
  readonly txHash: HexString;
  readonly logIndex: number;
}

export type AnnouncementEvidence =
  | {
      readonly kind: 'found';
      /** Contract that emitted the ERC-5564 Announcement log (lowercase address). */
      readonly emitter: HexString;
      readonly schemeId: number;
      readonly stealthAddress: HexString;
      readonly ephemeralPublicKey: HexString;
      readonly metadata: HexString;
      /** True only when the caller's finality policy considers the block final. */
      readonly final: boolean;
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable' };

/** Asks how many Announcement logs name one stealth address (R1-09). */
export interface AnnouncementCountQuery {
  readonly chainId: number;
  readonly stealthAddress: HexString;
  /** The verifier's approved emitters. Count every Announcement log from any of them, whatever its scheme or finality. */
  readonly emitters: readonly HexString[];
}

export type AnnouncementCount =
  | {
      readonly kind: 'counted';
      /** Distinct (txHash, logIndex) Announcement logs for the address from the queried emitters. */
      readonly count: number;
      /** False when the port's search was capped, truncated or otherwise not exhaustive. */
      readonly complete: boolean;
    }
  | { readonly kind: 'unavailable' };

export interface AnnouncementEvidencePort {
  lookup(query: AnnouncementLookup, signal: AbortSignal): Promise<AnnouncementEvidence>;
  /**
   * Optional. When present, S1 verification also requires that the stealth address carries exactly one announcement
   * (R1-09): more than one is `invalid` (`EVIDENCE_REANNOUNCED`), an incomplete or unavailable count is
   * `indeterminate`. When absent the residual stays open and `announcement-unique-for-address` is never claimed.
   */
  countAnnouncements?(query: AnnouncementCountQuery, signal: AbortSignal): Promise<AnnouncementCount>;
}

// ---------- Expectations per statement (verifier-supplied, never from the proof) ----------

export interface StealthReceiptExpectations {
  readonly chainId: number;
  readonly payee?: { readonly spendingPublicKey: HexString; readonly viewingPublicKey: HexString };
  readonly evidence:
    | { readonly mode: 'crypto-only' }
    | {
        readonly mode: 'required';
        readonly port: AnnouncementEvidencePort;
        readonly approvedAnnouncers: readonly HexString[];
        /** Defaults to 10 000; max 60 000. */
        readonly timeoutMs?: number;
      };
}

export interface InvoiceFieldsExpectations {
  readonly issuerPublicKey: HexString;
  readonly requiredPaths?: readonly string[];
}

export interface KeyPossessionExpectations {
  readonly address?: HexString;
}

export interface ExpectationsByStatement {
  readonly 'ghostpay.sd.stealth-receipt': StealthReceiptExpectations;
  readonly 'ghostpay.sd.invoice-fields': InvoiceFieldsExpectations;
  readonly 'ghostpay.sd.key-possession': KeyPossessionExpectations;
}

export interface VerificationContext<S extends StatementId = StatementId> {
  readonly statement: S;
  readonly audience: string;
  readonly challenge: HexString;
  /**
   * When the verifier issued `challenge` (unix seconds, safe uint, <= nowSec + skew). The only trusted time anchor:
   * the prover-chosen `issuedAt` is bounded by it, never trusted on its own.
   */
  readonly challengeIssuedAtSec: number;
  readonly nowSec: number;
  readonly maxAgeSec: number;
  /** Default 300, max 3600. */
  readonly clockSkewSec?: number;
  readonly replay: ReplayPolicy;
  /** Replay-store `consume` timeout in ms, integer 1..60000, default 5000; on expiry the result is indeterminate. */
  readonly replayTimeoutMs?: number;
  readonly expectations: ExpectationsByStatement[S];
}

/** Public values a valid statement discloses, for display. */
export type DisclosedValues =
  | {
      readonly statement: 'ghostpay.sd.stealth-receipt';
      readonly chainId: number;
      readonly txHash: HexString;
      readonly logIndex: number;
      readonly stealthAddress: HexString;
      readonly payee: { readonly spendingPublicKey: HexString; readonly viewingPublicKey: HexString };
    }
  | {
      readonly statement: 'ghostpay.sd.invoice-fields';
      readonly issuerPublicKey: HexString;
      readonly holderPublicKey: HexString;
      readonly invoiceCommitment: HexString;
      readonly fields: readonly { readonly path: string; readonly value: FieldValue }[];
    }
  | { readonly statement: 'ghostpay.sd.key-possession'; readonly address: HexString };

export type FieldValue = string | number | boolean | null;

export interface VerificationResult {
  readonly status: VerificationStatus;
  readonly statement?: StatementId;
  readonly reason?: ReasonCode;
  readonly established: readonly Claim[];
  readonly notEstablished: readonly NonClaim[];
  /** Present only when status is 'valid'. */
  readonly disclosed?: DisclosedValues;
}

/** Envelope as parsed (body still untrusted `unknown`). */
export interface ParsedEnvelope {
  readonly statement: StatementId;
  readonly version: number;
  readonly method: string;
  readonly body: unknown;
}

/**
 * Outcome of a statement module's synchronous checks (steps 2-4 of DESIGN.md section 2).
 * On success it returns the signed context and anything the dispatcher needs for later steps.
 */
export type StatementCheck =
  | { readonly ok: false; readonly status: 'invalid' | 'stale'; readonly reason: ReasonCode }
  | {
      readonly ok: true;
      readonly context: StatementContext;
      readonly established: readonly Claim[];
      readonly disclosed: DisclosedValues;
      /** Extra non-claims for this particular result; merged after the module list (deduped, stable order). */
      readonly notEstablished?: readonly NonClaim[];
      /** Extra validity window (S2 attestation); dispatcher treats now >= notAfter as stale ATTESTATION_EXPIRED. */
      readonly notAfterSec?: number;
      /** Extra validity start (S2 attestation issuedAt); dispatcher treats notBefore > now + skew as invalid ATTESTATION_NOT_YET_VALID. */
      readonly notBeforeSec?: number;
      /**
       * Step 6 (S1 with required evidence only). Called by the dispatcher after context checks pass, with an
       * AbortSignal that fires on timeout. Must not throw; the dispatcher still maps a throw to indeterminate.
       */
      readonly evidence?: (signal: AbortSignal) => Promise<EvidenceOutcome>;
      /** Evidence timeout in ms (validated by the module; default 10 000). */
      readonly evidenceTimeoutMs?: number;
    };

export type EvidenceOutcome =
  | { readonly ok: true; readonly established: readonly Claim[]; readonly notEstablished?: readonly NonClaim[] }
  | { readonly ok: false; readonly status: 'invalid' | 'indeterminate'; readonly reason: ReasonCode };

/** A registered statement. `check` performs DESIGN.md steps 2-4 synchronously and never throws. */
export interface StatementModule<S extends StatementId = StatementId> {
  readonly id: S;
  readonly version: number;
  readonly method: ProofMethod;
  readonly maxEnvelopeChars: number;
  /** Fixed non-claims; dynamic extras come from `StatementCheck.notEstablished`. */
  readonly notEstablished: readonly NonClaim[];
  /** Step 0: true iff verifier expectations are well-formed (canonical pins, shapes). Pure; never throws. */
  validateExpectations(expectations: unknown): boolean;
  check(body: unknown, expectations: ExpectationsByStatement[S]): StatementCheck;
}

/** Error thrown by issuer-side (prove/create) APIs. Message never contains input or secret data. */
export class SelectiveDisclosureError extends Error {
  public constructor(public readonly code: ReasonCode | 'BAD_INPUT' | 'BAD_SECRET' | 'RNG_FAILURE' | 'EXPORT_BLOCKED' | 'RECEIPT_BLOCKED' | 'REGISTRY_UNAVAILABLE' | 'RECORD_STORE_CORRUPT') {
    super(`Selective disclosure operation failed (${code}).`);
    this.name = 'SelectiveDisclosureError';
  }
}
