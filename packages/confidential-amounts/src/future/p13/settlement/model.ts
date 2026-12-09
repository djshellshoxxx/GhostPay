/**
 * GP-P13-CV shared settlement-verification model: the types every settlement component exchanges.
 * Normative description: docs/future/modules/P13-confidential-amounts/SETTLEMENT-VERIFICATION.md (revision 3).
 * Dormant library code. Nothing here signs, submits, decrypts or contacts a network; settlement stays disabled by
 * `gate.ts`. Values that come from wallets, RPCs, SDKs or storage are untrusted until a checker returns.
 */
import type { Digest, P13ProtocolId } from '../asset.js';
import type { SecretAmount } from '../secret.js';

/** Lowercase `0x` + 40 hex address. */
export type LowerAddress = string;
/** Lowercase `0x` + 64 hex word (hash or handle). */
export type Word = string;
/** Canonical unsigned decimal string `^(0|[1-9][0-9]*)$`. */
export type DecimalString = string;

/** D5 rate bounds in parts per million (0.0900% .. 0.3199%). */
export const FEE_RATE_MIN_PPM = 900;
/** D5 upper bound (inclusive). */
export const FEE_RATE_MAX_PPM = 3199;
/** Rate denominator: `fee = floor(t * ratePpm / FEE_RATE_SCALE)`. */
export const FEE_RATE_SCALE = 1_000_000n;
/** The only rate the CT-1 router enforces (`floor(t / 400)`). */
export const CT1_ROUTER_RATE_PPM = 2500;
/** Interim OD-3 rule: sampled terms refuse amounts whose fee is zero at the minimum rate (`floor((D-1)/900)`). */
export const SAMPLED_MIN_AMOUNT_EXCLUSIVE = 1111n;

/** Spec section 7 resource bounds. */
export const LIMITS = Object.freeze({
  inputProofBytes: 4096,
  calldataBytes: 8192,
  receiptLogs: 1024,
  logTopics: 4,
  logDataBytes: 4096,
  statementJsonBytes: 64 * 1024,
  signers: 32,
  decryptions: 2,
  /**
   * Chosen so the worst-case document (every entry a `bound` entry, the largest legal entry, with a 16-digit chain id,
   * at the largest generation) seals under `registrySealedBytes`, so no transition can hit the byte cap; the byte cap
   * stays as a backstop. Asserted with the real sealer in registry.review-fixes.test.ts ("the worst-case document");
   * that test also pins the measured sizes (with the `keccak256:` invoice digest and `sha256:` statement and evidence
   * digests the registry requires, a bound entry is 462 canonical bytes, 463 with its comma; 2048 of them at generation
   * 2^53 - 1 seal to 948,342 bytes, 100,234 under the cap) and that room for 100 more such entries remains. A cancelled
   * signing attempt (released, attempt kept, no tx) is 362 bytes, so the bound entry stays the largest of every phase.
   */
  registryEntries: 2048,
  registrySealedBytes: 1024 * 1024,
  minConfirmationsMax: 1024,
  samplerDraws: 64,
  registryCasRetries: 8,
});

/** Canonical confidential fee terms (spec section 2.3). Every field is required. */
export interface FeeTermsV1 {
  readonly schema: 'ghostpay.p13.fee-terms/v1';
  /** Integer parts per million. */
  readonly ratePpm: number;
  /** `sampled` = D5 randomized rate (model only on CT-1); `protocol-fixed` = the CT-1 router constant. */
  readonly rateSource: 'sampled' | 'protocol-fixed';
  /** Only the CT-1 value until owner decision OD-1. */
  readonly basis: 'transferred';
  /** Only the CT-1 value until owner decision OD-2. */
  readonly rounding: 'floor';
  /** Derived from the invoice `feePolicy`: `payer_pays` -> `sender`, `seller_pays` -> `recipient`. */
  readonly responsibility: 'sender' | 'recipient';
  readonly collection: 'confidential';
}

/** Exact split of one transfer; `gross == net + fee`. */
export interface FeeSplit {
  readonly gross: bigint;
  readonly fee: bigint;
  readonly net: bigint;
}

/** Hiding commitments to the authorized amounts (`sha256:` digests over a fresh 32-byte blinding each). */
export interface AmountCommitments {
  readonly gross: Digest;
  readonly net: Digest;
  readonly fee: Digest;
}

/** Commitment blindings; kept sealed on the payer device only. */
export interface CommitmentOpenings {
  readonly gross: Uint8Array;
  readonly net: Uint8Array;
  readonly fee: Uint8Array;
}

/** Authorized amounts handed to the payer verifier together with their openings. */
export interface AuthorizedAmounts {
  readonly gross: SecretAmount;
  readonly net: SecretAmount;
  readonly fee: SecretAmount;
  readonly openings: CommitmentOpenings;
}

/** Coprocessor input-attestation pins (spec section 3.3). */
export interface InputVerificationPins {
  readonly domain: {
    readonly name: 'InputVerification';
    readonly version: '1';
    readonly chainId: number;
    readonly verifyingContract: LowerAddress;
  };
  /** Distinct lowercase signer addresses, at most `LIMITS.signers`. */
  readonly signers: readonly LowerAddress[];
  /** `1 <= threshold <= signers.length`. */
  readonly threshold: number;
  readonly source: { readonly kind: 'fhevm-mock-fixture' | 'reviewed-chain-read'; readonly blockNumber: number };
}

/** Reviewed pin set; the manifest is read-only and lacks router/announcer/feeRecipient (spec section 3.3). */
export interface SettlementPinsV1 {
  readonly schema: 'ghostpay.p13.settlement-pins/v1';
  readonly chainId: number;
  readonly router: LowerAddress;
  readonly token: LowerAddress;
  readonly announcer: LowerAddress;
  readonly feeRecipient: LowerAddress;
  /** `FHEVMExecutor`; `null` = unpinned (V-SYM reports `unpinned`, verdict capped at `unknown`). */
  readonly executor: LowerAddress | null;
  readonly acl: LowerAddress | null;
  readonly inputVerification: InputVerificationPins | null;
  readonly provenance: 'fhevm-mock-fixture' | 'reviewed';
}

/** What the payer authorized (spec section 3.1). Frozen once locked; stored sealed. */
export interface PayerSettlementStatementV1 {
  readonly schema: 'ghostpay.p13.settlement-statement/v1';
  readonly protocolId: Extract<P13ProtocolId, 'ct1-zama'>;
  readonly protocolVersion: 1;
  readonly chainId: number;
  readonly assetDigest: Digest;
  readonly planDigest: Digest;
  readonly disclosureDigest: Digest;
  /** The stored P13 plan/record `invoiceDigest`: `keccak256:` + 64 lowercase hex. `terms.ts` carries the same 32 bytes as `0x` + 64 hex. */
  readonly invoiceDigest: Digest;
  readonly recordId: string;
  readonly pinsDigest: Digest;
  readonly router: LowerAddress;
  readonly token: LowerAddress;
  readonly announcer: LowerAddress;
  readonly feeRecipient: LowerAddress;
  readonly payer: LowerAddress;
  readonly stealth: LowerAddress;
  readonly amountHandle: Word;
  /** sha256 of the exact proof bytes; sealed (a linkage tag if it leaked). */
  readonly inputProofDigest: Digest;
  readonly commitments: AmountCommitments;
  readonly feeTerms: FeeTermsV1;
  readonly deadline: DecimalString;
  readonly maxBufferWei: DecimalString;
  /** Exact `msg.value`; equals `maxBufferWei`. */
  readonly value: DecimalString;
  /** `0x02`/`0x03` + 64 hex. */
  readonly ephemeralPubKey: string;
  /** `0x` + 2 hex. */
  readonly viewTag: string;
  readonly intentNonce: Word;
  /** Lock-time provenance only; never compared with the current epoch after submission. */
  readonly sessionEpoch: number;
  readonly lockedAt: number;
}

/** What the seller expects (spec section 3.2). `expectedNet` is passed separately and never serialized. */
export interface SellerExpectationV1 {
  readonly schema: 'ghostpay.p13.seller-expectation/v1';
  readonly protocolId: Extract<P13ProtocolId, 'ct1-zama'>;
  readonly chainId: number;
  readonly pinsDigest: Digest;
  readonly router: LowerAddress;
  readonly token: LowerAddress;
  readonly announcer: LowerAddress;
  /** The stored P13 plan/record `invoiceDigest`: `keccak256:` + 64 lowercase hex. `terms.ts` carries the same 32 bytes as `0x` + 64 hex. */
  readonly invoiceDigest: Digest;
  readonly stealth: LowerAddress;
  readonly ephemeralPubKey: string;
  readonly viewTag: string;
  readonly feeTerms: FeeTermsV1;
}

/** Untrusted transaction snapshot (RPC object; RPC-trusted, not recomputed from a signed envelope). */
export interface TxView {
  readonly hash: string;
  readonly from: string;
  readonly to: string | null;
  readonly input: string;
  readonly value: string;
  readonly chainId: number;
  /** EIP-2718 type; only 0, 1, 2 are accepted. */
  readonly type: number;
}

/** Untrusted receipt log snapshot. */
export interface ReceiptLogView {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly logIndex: number;
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
  readonly removed?: boolean;
}

/** Untrusted receipt snapshot. */
export interface ReceiptView {
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
  readonly status: 0 | 1;
  readonly from: string;
  readonly to: string | null;
  readonly logs: readonly ReceiptLogView[];
}

/** Chain view taken in the same RPC snapshot as the receipt. */
export interface ChainView {
  readonly headNumber: number;
  /** Canonical block hash at `receipt.blockNumber`, or `null` when the node has none. */
  readonly canonicalHashAtReceiptHeight: string | null;
  /** `1 <= minConfirmations <= LIMITS.minConfirmationsMax`. */
  readonly minConfirmations: number;
}

/** One user-decrypt result, bound to the handle and contract it came from. KMS check ran inside the SDK wasm. */
export interface DecryptionEvidence {
  readonly handle: Word;
  readonly contractAddress: LowerAddress;
  readonly value: SecretAmount;
  readonly source: 'user-decrypt';
}

/** Everything one evidence check reads; one RPC snapshot. `receipt: null` = not mined / not found. */
export interface SettlementEvidence {
  readonly tx: TxView | null;
  readonly receipt: ReceiptView | null;
  readonly chain: ChainView;
  readonly decryptions: readonly DecryptionEvidence[];
  /** Payer only: the exact `inputProof` bytes of the authorized call. */
  readonly proofBytes?: Uint8Array;
}

/** Handles extracted from one receipt (spec 5.2, 5.3); private, never serialized. */
export interface ExtractedHandles {
  /** VerifyInput input handle; `null` when the executor is unpinned. */
  readonly amount: Word | null;
  readonly transferred: Word;
  readonly fee: Word | null;
  readonly net: Word | null;
  readonly delivered: Word;
}

/** Per-check outcome. */
export type CheckResult =
  | 'ok'
  | 'failed'
  | 'unpinned'
  | 'pin-stale'
  | 'caller-attested'
  | 'not-run'
  | 'not-applicable';

/** Verdict reasons; each maps to one state (spec 5.5). */
export type SettlementReason =
  | 'delivered'
  | 'no-receipt'
  | 'confirmations'
  | 'not-decrypted'
  | 'reorged'
  | 'reverted'
  | 'binding-mismatch'
  | 'ambiguous-logs'
  | 'unverified-source'
  | 'zero-delivery'
  | 'underpaid'
  | 'conservation-mismatch';

/** Private verdict; contains no amount and no raw handle. */
export interface SettlementVerdict {
  readonly state: 'verified' | 'unknown' | 'reverted';
  readonly reason: SettlementReason;
  readonly view: 'payer' | 'seller';
  /** Digest of the statement (payer) or expectation (seller) judged. */
  readonly subjectDigest: Digest;
  /** `digestOf({chainId, txHash})`, or null when no receipt was judged. */
  readonly evidenceKeyDigest: Digest | null;
  readonly retryable: boolean;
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

/** Registry phases (spec section 6). `signing`: a wallet signature may be outstanding for this entry. */
export type RegistryPhase = 'locked' | 'signing' | 'submitted' | 'bound' | 'released' | 'manual-review';

/** One sealed registry entry. */
export interface RegistryEntryV1 {
  readonly recordId: string;
  readonly invoiceDigest: Digest;
  readonly statementDigest: Digest;
  readonly phase: RegistryPhase;
  readonly chainId: number;
  readonly txHash: Word | null;
  readonly evidenceKeyDigest: Digest | null;
  /**
   * 32-char lowercase hex signing-attempt nonce. Non-null only while `phase` is `signing`, or on a `released` entry
   * without a tx (a cancelled attempt, kept so it is never pruned and a late hash lands in its review entry).
   */
  readonly attempt: string | null;
}
