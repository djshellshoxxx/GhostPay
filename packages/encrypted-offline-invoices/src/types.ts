/**
 * P04 encrypted authenticated offline invoices: public contract.
 *
 * Purpose: the frozen vocabulary every P04 module and consumer codes against (docs/future/modules/COMMON.md §3 and
 * P04 SPEC §4 on branch `future/p04-encrypted-offline-invoices`). Proposed future API; dormant, default off, not
 * imported by any application. Licence: UNLICENSED (GhostPay).
 *
 * No new cryptography lives here: signing and encryption are `@ghostpay/invoice-schema` (ADR-0002, ADR-0005,
 * ADR-0020). This package only selects, binds, bounds and gates those reviewed formats.
 */

/** Result type shared by every provider entry point. Failures carry a closed code and never any input bytes. */
export type ModuleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: P04ErrorCode; readonly retryable: boolean };

/** Per-operation context (COMMON §3). Every async completion rechecks the epoch, signal and deadline. */
export interface OperationContext {
  /** Caller-chosen identifier, 1-64 chars of `[A-Za-z0-9._:-]`. Binds previews and grants to one operation. */
  readonly operationId: string;
  /** Session epoch captured when the operation started; must equal the provider's current epoch throughout. */
  readonly sessionEpoch: number;
  /** User cancellation. An aborted operation produces no artifact, render, download or clipboard effect. */
  readonly signal: AbortSignal;
  /** Absolute deadline in epoch milliseconds on the provider's injected clock (capped to the 30 s budget). */
  readonly deadlineMs: number;
}

/** COMMON §3 asset reference. */
export interface AssetRefV1 {
  readonly schema: 'ghostpay.asset-ref/v1';
  readonly network: string;
  readonly asset: string;
  readonly decimals: number;
}

/** COMMON §3 capability descriptor. */
export interface CapabilityDescriptorV1 {
  readonly schema: 'ghostpay.capability/v1';
  readonly moduleId: string;
  readonly implementationVersion: string;
  readonly evidence: 'unavailable' | 'fixture-only' | 'testnet' | 'qualified';
  readonly chainsAndAssets: readonly AssetRefV1[];
  readonly requires: readonly string[];
  readonly optionalPorts: readonly string[];
  readonly limits: Readonly<Record<string, number>>;
  readonly reveals: readonly string[];
  readonly qualificationRef?: string;
}

declare const secretHandleBrand: unique symbol;
/**
 * Provider-issued, in-memory, non-serializable capability. It carries no data of its own: the provider resolves it
 * against its private registry. A cloned, deserialized, foreign or disposed handle resolves to nothing.
 */
export interface SecretHandle {
  readonly [secretHandleBrand]: true;
}

/** Closed failure codes. Messages are never returned; consumers map codes to localized text. */
export type P04ErrorCode =
  | 'DRAFT_INVALID'
  | 'DRAFT_TOO_LARGE'
  | 'UNSUPPORTED_VERSION'
  | 'UNSUPPORTED_FIELD'
  | 'UNSUPPORTED_POLICY'
  | 'PROTECTION_REQUIRED'
  | 'EXPIRY_NOT_SECOND_ALIGNED'
  | 'EXPIRY_OUT_OF_RANGE'
  | 'EXPIRED'
  | 'KEY_ROLE'
  | 'INVALID_HANDLE'
  | 'HANDLE_LIMIT'
  | 'PASSPHRASE_POLICY'
  | 'PASSPHRASE_REQUIRED'
  | 'PASSPHRASE_UNEXPECTED'
  | 'WRONG_PASSPHRASE'
  | 'ARTIFACT_MALFORMED'
  | 'ARTIFACT_TOO_LARGE'
  | 'ARTIFACT_UNSUPPORTED'
  | 'ARTIFACT_TAMPERED'
  | 'ARTIFACT_UNVERIFIED'
  | 'INVALID_SIGNATURE'
  | 'UNTRUSTED_SIGNER'
  | 'SENSITIVE_URL_PART'
  | 'URL_INVALID'
  | 'MEDIUM_UNSUPPORTED'
  | 'QR_CAPACITY'
  | 'SINK_NOT_REGISTERED'
  | 'SINK_MISMATCH'
  | 'SINK_FAILED'
  | 'PREVIEW_UNKNOWN'
  | 'DIGEST_MISMATCH'
  | 'GRANT_INVALID'
  | 'STALE_SESSION'
  | 'CANCELLED'
  | 'DEADLINE'
  | 'BUSY'
  | 'CONTEXT_INVALID'
  | 'INTERNAL';

/** Closed metadata policies (P11 stand-in; pure policy input, never receives keys). */
export type MetadataPolicyId = 'p04.minimal.v1' | 'p04.private-notes.v1';
/** Link protection. `bearer-key`: the AES key travels in the link. `separate-secret`: passphrase sent out of band. */
export type ProtectionMode = 'none' | 'bearer-key' | 'separate-secret';
export type FeePolicy = 'payer_pays' | 'seller_pays';
export type ExportMedium = 'url' | 'qr' | 'file';

/** Private draft fields supported by facade v1. Every other key is refused with `UNSUPPORTED_FIELD`. */
export const PRIVATE_FIELD_KEYS = Object.freeze(['memo'] as const);
export type PrivateFieldKey = (typeof PRIVATE_FIELD_KEYS)[number];

/**
 * Untrusted draft input. Strings only, so the JSON form is exact: integers are canonical unsigned decimals.
 * The facade builds a fixed-token invoice (`amountPolicy.mode = 'fixed_token'`) with no fiat breakdown.
 */
export interface InvoiceDraftV1 {
  readonly version: 1;
  /** Canonical decimal EVM chain id, 1 .. 2^53-1. */
  readonly chainId: string;
  /** `'native'` or a lowercase `0x` + 40 hex token address. */
  readonly assetId: string;
  /** Canonical positive decimal base units, at most 2^256-1. */
  readonly amountAtomic: string;
  /** Canonical unsigned decimal UTC epoch milliseconds; must be second-aligned (legacy invoices use seconds). */
  readonly expiresAt: string;
  /** Canonical lowercase `st:eth:0x<spendPub33><viewPub33>`. */
  readonly recipientMetaAddress: string;
  readonly metadataPolicyId: MetadataPolicyId;
  /** Required and explicit: the facade never defaults a signed fee term. */
  readonly feePolicy: FeePolicy;
  /** ISO 4217 code, three uppercase letters. Signed and public; the fiat amount is always "0" (no fiat breakdown). */
  readonly referenceCurrency: string;
  readonly protection: ProtectionMode;
  /** Optional private text; only `memo` in v1. Removed by `p04.minimal.v1`; requires protection other than `none`. */
  readonly privateFields?: Readonly<Partial<Record<PrivateFieldKey, string>>>;
}

/** Draft after strict validation (internal shape shared by draft.ts, policy.ts and provider.ts). */
export interface NormalizedDraftV1 {
  readonly chainId: number;
  readonly token: string;
  readonly tokenAmount: string;
  readonly expiresAtMs: number;
  readonly expiresAtSeconds: number;
  readonly metaAddress: string;
  readonly metadataPolicyId: MetadataPolicyId;
  readonly feePolicy: FeePolicy;
  readonly currency: string;
  readonly protection: ProtectionMode;
  /** Private fields retained by the metadata policy (signed and, unless `none`, encrypted). */
  readonly privateFields: Readonly<Partial<Record<PrivateFieldKey, string>>>;
  /** Private fields the metadata policy removed before signing, in PRIVATE_FIELD_KEYS order. */
  readonly removedPrivateFields: readonly PrivateFieldKey[];
}

/**
 * Disclosure codes. Truthful exposure labels for summaries, previews and capability descriptors.
 * A code names who can see what; it never claims anonymity.
 */
export const DISCLOSURE_CODES = Object.freeze([
  /** Chain, asset, amount, recipient meta-address, expiry, fee term, reference currency, signer key, creation time. */
  'link-holder:payment-terms',
  /** Any holder of the link can read every field, including private notes (plain or key-in-link). */
  'link-holder:all-fields',
  /** The AES key travels inside the link; encryption protects only against parties that never see the link. */
  'link-carries-key',
  /** Chain id, signer key and KDF parameters stay in clear text in a passphrase link. */
  'link-holder:chain-and-signer',
  /** Whoever holds both the link and the out-of-band passphrase can read every field. */
  'secret-holder:all-fields',
  /** A link holder can test passphrase guesses offline; scrypt slows guessing but a weak passphrase falls. */
  'link-holder:offline-passphrase-guessing',
  /** The link length reveals the approximate size of the encrypted content (no padding is applied). */
  'link-holder:content-size',
  /** The signer key proves key control only; it is not a real-world identity. */
  'signer-is-key-not-identity',
  /** Offline preparation/opening checks structure and signature only; no chain, manifest or price check. */
  'offline-structural-only',
  /** A wallet and its RPC see the payment fields once payment execution begins. */
  'wallet-and-rpc-see-payment',
  /** EVM settlement is public: amount, token and timing are visible on chain. */
  'settlement-public-on-chain',
  /** Private notes were removed by the minimal metadata policy before signing. */
  'minimized:memo',
  /** Opening or exporting copies the artifact into browser memory; JavaScript cannot guarantee erasure. */
  'browser-memory-not-zeroized',
] as const);
export type DisclosureCode = (typeof DISCLOSURE_CODES)[number];

/** Public, serializable summary of a prepared artifact. Never contains the bearer envelope or private fields. */
export interface InvoiceArtifactSummaryV1 {
  readonly version: 1;
  /** `keccak256:<64 hex>` of the domain-separated canonical invoice (invoice-schema `invoiceDigest`). */
  readonly canonicalDigest: string;
  /** `sha256:<64 hex>` of the exact `#gpi=v1.` envelope fragment bytes. */
  readonly artifactDigest: string;
  readonly encodedBytes: number;
  readonly validation: 'offline-structural';
  readonly protection: ProtectionMode;
  readonly disclosureCodes: readonly DisclosureCode[];
}

export interface PreparedInvoiceV1 {
  readonly version: 1;
  readonly artifact: SecretHandle;
  readonly summary: InvoiceArtifactSummaryV1;
}

/** Authenticated payment terms. Present only after the signature verified. */
export type OpenedAmountV1 =
  | { readonly mode: 'fixed_token'; readonly amountAtomic: string }
  | { readonly mode: 'fiat_quote'; readonly currency: string; readonly minorUnits: string };

/** Signed quote terms, with times converted exactly to canonical decimal UTC epoch milliseconds. */
export interface OpenedQuoteV1 {
  readonly source: string;
  readonly timestampMs: string;
  /** The quote must not be used at or after this instant. */
  readonly expiresAtMs: string;
  readonly maxSlippageBps: number;
}

/** Signed gas-buffer policy of a `v: 2` invoice (ADR-0024). Reported, never evaluated, by P04. */
export interface OpenedBufferPolicyV1 {
  readonly accepted: boolean;
  readonly maxWei: string;
  readonly minWei: string;
  readonly refund: 'none';
}

/** Result of opening an artifact: authenticated terms plus a scoped handle for private fields. */
export interface OpenedInvoiceV1 {
  readonly version: 1;
  readonly validation: 'offline-structural';
  readonly invoiceVersion: 1 | 2;
  readonly canonicalDigest: string;
  readonly artifactDigest: string;
  readonly chainId: string;
  readonly assetId: string;
  readonly amount: OpenedAmountV1;
  readonly recipientMetaAddress: string;
  readonly feePolicy: FeePolicy;
  readonly referenceCurrency: string;
  /** Signed fiat reference amount (P04-created fixed-token invoices carry `"0"`). */
  readonly fiat: { readonly currency: string; readonly minorUnits: string };
  /** Signed quote terms (P04-created fixed-token invoices carry source `seller:fixed`, slippage 0). */
  readonly quote: OpenedQuoteV1;
  /** Signed tax terms. */
  readonly tax: { readonly rateBps: number; readonly minorUnits: string };
  /** Signed buffer policy; present exactly on `v: 2` invoices. */
  readonly bufferPolicy: OpenedBufferPolicyV1 | undefined;
  /** Canonical decimal UTC epoch milliseconds (exact conversion of the signed seconds). */
  readonly expiresAt: string;
  /** Expiry state at the provider's injected clock when opened. Not payment eligibility. */
  readonly expiry: 'unexpired' | 'expired';
  readonly signature: 'valid';
  /** Compressed signer key, 66 lowercase hex. A key, not an identity. */
  readonly signerKey: string;
  readonly signerPinned: boolean;
  readonly protection: ProtectionMode;
  readonly hasPrivateFields: boolean;
  /**
   * `true` when there are no line items, or the signed line items plus signed tax equal the signed fiat total. Computed
   * at `open` so eligibility can apply the apps/web totals rule without revealing private fields.
   */
  readonly totalsConsistent: boolean;
  /** Read only through `revealPrivateFields`; disposed with the artifact. */
  readonly privateFields: SecretHandle | undefined;
  readonly disclosureCodes: readonly DisclosureCode[];
}

/** Private fields released by an explicit `revealPrivateFields` call. Plain text only; never render as markup. */
export interface RevealedPrivateFieldsV1 {
  readonly memo?: string;
  readonly lineItems: readonly {
    readonly description: string;
    readonly quantity: string;
    readonly unitMinorUnits: string;
  }[];
}

/** Bytes released to an approved sink. Transient: the sink must not persist or return them. */
export interface ExportPayload {
  readonly medium: ExportMedium;
  /** `url`/`qr`: full link `<base><#gpi=v1.…>`; `file`: payment-request JSON. */
  readonly text: string;
  /** Only for `file`: the generic, non-identifying invoice-schema request file name. */
  readonly fileName?: string;
  /** Only for `file`: `application/json`. */
  readonly mimeType?: string;
}

/**
 * Closed, reviewed renderer/download/clipboard adapter registered when the provider is created.
 * Identity (object reference) is the binding: an unregistered or different object is refused.
 */
export interface InvoiceArtifactSink {
  /** 1-64 chars of `[a-z0-9.-]`, starting with a letter. Public, non-secret label. */
  readonly sinkId: string;
  readonly media: readonly ExportMedium[];
  /**
   * Receives transient bytes once per consumed grant. Its return value is ignored. `signal` is provider-owned and
   * aborts on `lock()`, a session change the provider observes, revocation of the artifact, or cancellation of a
   * caller signal that supports `addEventListener`. It does not abort on the deadline. A sink must write nothing
   * once it is aborted; any non-`ok` export result means "possibly written".
   */
  deliver(payload: ExportPayload, signal: AbortSignal): Promise<void> | void;
}

/** Serializable export preview. Knowing or replaying it authorizes nothing. */
export interface InvoiceExportPreviewV1 {
  readonly version: 1;
  readonly previewId: string;
  readonly canonicalDigest: string;
  readonly artifactDigest: string;
  /** `sha256:<64 hex>` of the exact payload text the sink would receive for this medium. */
  readonly payloadDigest: string;
  readonly sinkId: string;
  readonly medium: ExportMedium;
  readonly encodedBytes: number;
  readonly sessionEpoch: number;
  readonly disclosureCodes: readonly DisclosureCode[];
  /** Preview validity end, canonical decimal UTC epoch ms: min(now + preview TTL, invoice expiry). */
  readonly expiresAt: string;
}

/** Single-use, nonserializable export authority issued by `authorizeExport`. */
export type InvoiceExportGrant = SecretHandle;

/** Key roles (P06 stand-in). Only `invoice-authentication` may sign invoices. */
export type KeyRole = 'spend' | 'view' | 'invoice-authentication';

/** Open options. Any malformed value is `CONTEXT_INVALID`; nothing is coerced. */
export interface OpenOptions {
  /** Compressed signer keys trusted out of band (66 hex, no 0x; at most `LIMITS.maxPinnedSigners`). Copied. */
  readonly pinnedSigners?: readonly string[];
  /** Must be a boolean when present. `true` refuses any signer outside `pinnedSigners` (`UNTRUSTED_SIGNER`). */
  readonly requirePinnedSigner?: boolean;
}

/** Fresh checks a consumer performed immediately before payment (A07). Offline success alone is never enough. */
export interface CurrentPaymentChecks {
  /** Provider-clock or consumer-clock epoch milliseconds at the time of the check. */
  readonly nowMs: number;
  /** Chain the wallet/consumer will actually use, canonical decimal. */
  readonly selectedChainId: string;
  /** Asset the consumer will actually send: `'native'` or lowercase 0x address. */
  readonly selectedAssetId: string;
  /** Whether the deployment manifest for `selectedChainId` was verified in this session. */
  readonly manifestVerified: boolean;
  /** The exact recipient meta-address the consumer is about to pay. */
  readonly expectedRecipientMetaAddress: string;
  /** The exact base-unit amount the consumer is about to send. */
  readonly expectedAmountAtomic?: string;
  /** The canonical digest the user reviewed. */
  readonly reviewedCanonicalDigest: string;
}

export type EligibilityBlocker =
  /** The opened result did not come from a provider `open` in this realm (copied, parsed or hand-built). */
  | 'unauthenticated-invoice'
  /** The artifact was revoked, or the provider was locked or its session changed, after `open`. */
  | 'stale-invoice'
  /**
   * Terms this gate cannot evaluate offline: fiat quote, `v: 2` buffer policy, or `payer_pays` (the payer sends a
   * fee-grossed amount). Use the reviewed app flow.
   */
  | 'unsupported-terms'
  /** Signed line items plus signed tax do not equal the signed fiat total (the apps/web `totalsMismatch` rule). */
  | 'totals-mismatch'
  | 'expired'
  | 'chain-mismatch'
  | 'asset-mismatch'
  | 'manifest-unverified'
  | 'recipient-mismatch'
  | 'amount-mismatch'
  | 'digest-mismatch'
  | 'invalid-checks';

export interface PaymentEligibilityV1 {
  readonly eligible: boolean;
  readonly blockers: readonly EligibilityBlocker[];
}

/** Injected environment. Pure dependency injection keeps the provider testable and network-free. */
export interface ProviderDeps {
  /** Epoch milliseconds: a safe integer in [`MIN_CLOCK_MS`, `MAX_EPOCH_MS`]. Any other reading fails closed. */
  readonly clock: () => number;
  /**
   * The consumer's current session epoch: a safe integer that strictly increases on every lock, unlock or seller
   * replacement and is never reused. A value lower than one already seen is refused (`STALE_SESSION`). A change the
   * provider never samples and that later returns to an earlier value cannot be detected (DEVIATIONS 9).
   */
  readonly currentSessionEpoch: () => number;
  /** Link base for `url`/`qr` exports, e.g. `https://example.org/app/` (no query, no fragment, no credentials). */
  readonly linkBaseUrl: string;
  /** Closed sink set. Registered once; later additions are impossible. */
  readonly sinks: readonly InvoiceArtifactSink[];
  /**
   * Deterministic randomness for fixtures only; defaults to `globalThis.crypto`. Never set in production: it feeds
   * invoice nonces, AES-GCM keys and IVs, scrypt salts and preview ids.
   */
  readonly unsafeTestRng?: Pick<Crypto, 'getRandomValues'>;
  /** scrypt N for passphrase links (invoice-schema allow-list); default invoice-schema's 2^17. */
  readonly scryptN?: number;
}

/** Stable numeric limits. Budgets are targets pending browser/mobile benchmarking (SPEC §6). */
export const LIMITS = Object.freeze({
  /** UTF-8 bytes of the JSON draft before normalization. */
  maxDraftBytes: 32_768,
  /** UTF-8 bytes per private text field (invoice-schema's lower memo limit of 500 code points also applies). */
  maxPrivateFieldBytes: 2_048,
  /** UTF-8 bytes across all private text fields. */
  maxPrivateTotalBytes: 8_192,
  /** invoice-schema MAX_DECODED_BYTES. */
  maxEnvelopeBytes: 16_384,
  /** Characters accepted from a pasted/scanned URL or fragment before any decoding. */
  maxImportTextChars: 24_576,
  /** Byte-mode capacity of QR version 40 at error-correction level L. */
  maxQrBytes: 2_953,
  /** Operation budget cap in milliseconds. */
  operationBudgetMs: 30_000,
  /** Export preview validity in milliseconds. */
  previewTtlMs: 120_000,
  /** Live handles (artifacts, keys, passphrases, grants, private fields) per provider; open previews have a separate cap of the same size. */
  maxLiveHandles: 256,
  /** Out-of-band pinned signer keys accepted by one `open`. */
  maxPinnedSigners: 64,
});

/** Largest accepted time: 9999-12-31T23:59:59Z in epoch milliseconds (invoice-schema MAX_INVOICE_TIME × 1000). */
export const MAX_EPOCH_MS = 253_402_300_799_000;

/** Smallest accepted clock reading (2000-01-01T00:00:00Z). Rejects seconds-scale and zero clocks. */
export const MIN_CLOCK_MS = 946_684_800_000;

/** Helpers for building results. */
export function ok<T>(value: T): ModuleResult<T> {
  return { ok: true, value };
}
export function fail<T = never>(code: P04ErrorCode, retryable = false): ModuleResult<T> {
  return { ok: false, code, retryable };
}
