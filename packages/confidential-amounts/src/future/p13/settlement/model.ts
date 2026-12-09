/**
 * GP-P13-CV shared settlement-verification model: the types every settlement component exchanges.
 * Normative description: docs/future/modules/P13-confidential-amounts/SETTLEMENT-VERIFICATION.md.
 * Dormant library code. Nothing here signs, submits, decrypts or contacts a network; settlement stays disabled by
 * `gate.ts`. Values that come from wallets, RPCs, SDKs or storage are untrusted until a checker returns.
 */
import type { Digest, P13ProtocolId } from '../asset.js';
import type { SecretAmount } from '../secret.js';

/** Lowercase `0x` + 40 hex address. */
export type LowerAddress = string;
/** Lowercase `0x` + 64 hex word (hash or handle). */
export type Word = string;

/** D5 rate bounds in parts per million (0.0900% .. 0.3199%). */
export const FEE_RATE_MIN_PPM = 900;
/** D5 upper bound (inclusive). */
export const FEE_RATE_MAX_PPM = 3199;
/** Rate denominator: `fee = floor(t * ratePpm / FEE_RATE_SCALE)`. */
export const FEE_RATE_SCALE = 1_000_000n;
/** The only rate the CT-1 router enforces (`floor(t / 400)`). */
export const CT1_ROUTER_RATE_PPM = 2500;

/** Canonical confidential fee terms (spec section 2). Every field is required. */
export interface FeeTermsV1 {
  readonly schema: 'ghostpay.p13.fee-terms/v1';
  /** Integer parts per million. */
  readonly ratePpm: number;
  /** `sampled` = D5 randomized rate; `protocol-fixed` = the CT-1 router constant (not a D5 fee). */
  readonly rateSource: 'sampled' | 'protocol-fixed';
  readonly basis: 'transferred';
  readonly rounding: 'floor';
  /** `sender` = invoice `payer_pays`; `recipient` = invoice `seller_pays`. */
  readonly responsibility: 'sender' | 'recipient';
  readonly collection: 'confidential';
}

/** Exact plaintext split of one payment under fixed terms. `gross == net + fee`. */
export interface FeeSplit {
  readonly gross: bigint;
  readonly fee: bigint;
  readonly net: bigint;
}

/** Hiding commitments to the authorized amounts (`sha256:` digests). */
export interface AmountCommitments {
  readonly gross: Digest;
  readonly net: Digest;
  readonly fee: Digest;
}

/** Secret openings of {@link AmountCommitments}; kept only inside the encrypted record. */
export interface CommitmentOpenings {
  readonly gross: Uint8Array;
  readonly net: Uint8Array;
  readonly fee: Uint8Array;
}

/** Immutable record of what the payer authorized (spec section 3). Contains no plaintext amount. */
export interface SettlementStatementV1 {
  readonly schema: 'ghostpay.p13.settlement-statement/v1';
  readonly protocolId: P13ProtocolId;
  readonly protocolVersion: 1;
  readonly chainId: number;
  readonly assetDigest: Digest;
  readonly manifestDigest: Digest;
  readonly router: LowerAddress;
  readonly token: LowerAddress;
  readonly announcer: LowerAddress;
  /** FHEVM executor (host `CoprocessorAddress`), or `null` when unpinned. */
  readonly executor: LowerAddress | null;
  /** Host `InputVerifier`, or `null` when unpinned. */
  readonly inputVerifier: LowerAddress | null;
  readonly payer: LowerAddress;
  readonly stealth: LowerAddress;
  readonly feeRecipient: LowerAddress;
  readonly invoiceDigest: Digest;
  readonly recordId: string;
  readonly amountHandle: Word;
  readonly inputProofDigest: Digest;
  readonly commitments: AmountCommitments;
  readonly feeTerms: FeeTermsV1;
  /** Router `deadline` (decimal `uint256`). */
  readonly deadline: string;
  /** Router `maxBufferWei` (decimal `uint256`). */
  readonly maxBufferWei: string;
  /** 33-byte compressed key, lowercase hex. */
  readonly ephemeralPubKey: string;
  /** One byte, lowercase hex (`0x..`). */
  readonly viewTag: string;
  /** 32 random bytes, lowercase hex. Local reservation key only; never protocol replay protection. */
  readonly intentNonce: Word;
  /** Unix seconds. */
  readonly expiresAt: number;
  readonly sessionEpoch: number;
  readonly recordRevision: number;
}

/** A transaction as reported by a wallet or RPC (untrusted). */
export interface TxView {
  readonly hash: string;
  readonly from: string;
  readonly to: string | null;
  readonly input: string;
  /** Decimal wei. */
  readonly value: string;
  readonly chainId: number;
}

/** One receipt log (untrusted). */
export interface ReceiptLogView {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly logIndex: number;
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
}

/** A transaction receipt (untrusted). `status` 1 = success, 0 = reverted. */
export interface ReceiptView {
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
  readonly status: 0 | 1;
  readonly from: string;
  readonly to: string | null;
  readonly logs: readonly ReceiptLogView[];
}

/** Pinned EIP-712 domain of the gateway `InputVerification` contract. */
export interface InputVerificationDomain {
  readonly name: 'InputVerification';
  readonly version: '1';
  readonly chainId: number;
  readonly verifyingContract: LowerAddress;
}

/** Pinned coprocessor attestation trust root. */
export interface CoprocessorPins {
  readonly domain: InputVerificationDomain;
  readonly signers: readonly LowerAddress[];
  readonly threshold: number;
}

/**
 * Decryptions supplied by the caller from the SDK (KMS-verified inside its wasm; still untrusted here).
 * `payer` view: the payer decrypts the transferred handle and the delivered handle. `seller` view: delivered only.
 * Zero is a legal decrypted value (silent zero transfer), so amounts use the domain `0..2^64-1`.
 */
export type DecryptionView =
  | { readonly role: 'payer'; readonly transferred: SecretAmount; readonly delivered: SecretAmount }
  | { readonly role: 'seller'; readonly delivered: SecretAmount };

/** Chain view used for finality (untrusted). */
export interface FinalityView {
  readonly headNumber: number;
  readonly minConfirmations: number;
  /** Canonical block hash at the receipt's height, as the caller's RPC reports it now. */
  readonly canonicalHashAtHeight: string;
}

/** Outcome of one sub-check. `unpinned` means the check could not run because its trust root is not pinned. */
export type CheckResult = 'ok' | 'failed' | 'unpinned' | 'not-run';

/** Verdict of {@link SettlementStatementV1} against evidence (spec section 5). */
export interface SettlementVerdict {
  readonly state: 'verified' | 'unknown' | 'reverted';
  readonly reason:
    | 'delivered'
    | 'no-receipt'
    | 'reverted'
    | 'confirmations'
    | 'reorged'
    | 'binding-mismatch'
    | 'unverified-source'
    | 'ambiguous-logs'
    | 'not-decrypted'
    | 'zero-delivery'
    | 'underpaid'
    | 'conservation-mismatch';
  readonly statementDigest: Digest;
  /** `chainId:txHash:deliveredHandle`, present once the receipt identity checked out. */
  readonly evidenceKey?: string;
  /** Always `trust-based` on CT-1: no client-verifiable proof exists (spec section 1). */
  readonly trust: 'trust-based';
  readonly checks: {
    readonly receipt: CheckResult;
    readonly calldata: CheckResult;
    readonly announcement: CheckResult;
    readonly symbolic: CheckResult;
    readonly inputProof: CheckResult;
    readonly decryption: CheckResult;
    readonly finality: CheckResult;
  };
}
