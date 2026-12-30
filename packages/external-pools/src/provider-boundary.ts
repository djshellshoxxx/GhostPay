import { getAddress, isAddress } from 'viem';
import { assertAccounting, feeFloor } from './accounting.js';
import { ExternalPoolError, causeChain, fail, isUserRefusal, safeReadProp } from './errors.js';
import { assertChainAllowed, isChainAllowed } from './guard.js';
import { VaultRestoreError } from './snapshot-restore.js';
import type { Address, Hex } from './types.js';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
const SYMBOL_RE = /^[A-Z0-9]{2,12}$/;
const HEX32_RE = /^0x[0-9a-f]{64}$/;
const HEX32_ANYCASE_RE = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_HEX_RE = /^0x(?:[0-9a-fA-F]{2})+$/;
const MAX_SIGNATURE_HEX_LEN = 2 + 8192 * 2;
const ATTEMPT_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
/** Most chains or assets one declaration or policy may list. */
const MAX_LIST = 64;
/** Longest diagnostic text that is searched for secrets. The rest is dropped. */
const MAX_DIAGNOSTIC_CHARS = 4_096;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads exact own data properties without invoking prototype chains or property getters. */
function snapshotOwnData<T extends object>(
  input: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): T | undefined {
  try {
    if (!isPlainRecord(input)) return undefined;
    const allowed = new Set([...requiredKeys, ...optionalKeys]);
    const ownKeys = Reflect.ownKeys(input);
    for (const key of ownKeys) {
      if (typeof key !== 'string' || !allowed.has(key)) return undefined;
    }
    const out: Record<string, unknown> = {};
    for (const key of requiredKeys) {
      const desc = Object.getOwnPropertyDescriptor(input, key);
      if (desc === undefined || !('value' in desc)) return undefined;
      out[key] = desc.value;
    }
    for (const key of optionalKeys) {
      const desc = Object.getOwnPropertyDescriptor(input, key);
      if (desc === undefined) continue;
      if (!('value' in desc)) return undefined;
      out[key] = desc.value;
    }
    return out as T;
  } catch {
    return undefined;
  }
}

/** Reads a dense array by index, at most `max` items. Never uses the iterator of the input, which could be endless. */
function snapshotArray(input: unknown, max: number): readonly unknown[] | undefined {
  try {
    if (!Array.isArray(input) || input.length === 0 || input.length > max) return undefined;
    const length = input.length;
    const out: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const desc = Object.getOwnPropertyDescriptor(input, String(i));
      if (desc === undefined || !('value' in desc)) return undefined;
      out.push(desc.value);
    }
    return out;
  } catch {
    return undefined;
  }
}

function normalizeNonZeroAddress(raw: unknown): Address | undefined {
  if (typeof raw !== 'string' || !isAddress(raw, { strict: false })) return undefined;
  const checksummed = getAddress(raw);
  if (checksummed.toLowerCase() === ZERO_ADDRESS) return undefined;
  return checksummed;
}

/* =========================== 1. Provider Capability Verifier =========================== */

/** Declared key-custody model. Only `'client-only'` satisfies noncustodial requirements. */
export type ProviderCustodyModel = 'client-only' | 'relayed-key' | 'custodial';

/** Explicit qualification gating state for future dormant confidential settlement providers. */
export type ProviderQualificationStatus = 'paused' | 'unqualified' | 'qualified-testnet';

/** Approved initial EVM testnet stablecoin asset descriptor. */
export interface ApprovedStablecoinAsset {
  readonly chainId: number;
  readonly symbol: string;
  readonly address: Address;
  readonly decimals: number;
}

/**
 * Approved initial Circle testnet stablecoin descriptors on `ALLOWED_CHAIN_IDS`
 * (Ethereum Sepolia `11155111` and Base Sepolia `84532`). Dormant reference table only. "Approved" means accepted by
 * {@link verifyProviderCapabilities}. It is not an owner decision to use an asset with RAILGUN or any other pool.
 */
export const APPROVED_TESTNET_STABLECOINS: readonly ApprovedStablecoinAsset[] = Object.freeze([
  Object.freeze({
    chainId: 11155111,
    symbol: 'USDC',
    address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238',
    decimals: 6,
  }),
  Object.freeze({
    chainId: 11155111,
    symbol: 'EURC',
    address: '0x08210F9170F89Ab7658F0B5E3fF39b0E03C594D4',
    decimals: 6,
  }),
  Object.freeze({
    chainId: 84532,
    symbol: 'USDC',
    address: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    decimals: 6,
  }),
  Object.freeze({
    chainId: 84532,
    symbol: 'EURC',
    address: '0x808456652fdb597867f38412077A9182bf77359F',
    decimals: 6,
  }),
]);

/** Protocol-agnostic capability declaration supplied by a candidate confidential settlement provider. */
export interface ProviderCapabilityDeclaration {
  readonly providerId: string;
  readonly chainIds: readonly number[];
  readonly assets: readonly ApprovedStablecoinAsset[];
  readonly custody: ProviderCustodyModel;
  readonly qualificationStatus: ProviderQualificationStatus;
  readonly clientSideSigningOnly: boolean;
  readonly requiresRelayedPrivateKey?: boolean;
  readonly supportsIndependentRecovery: boolean;
}

/** Policy governing capability verification. */
export interface CapabilityPolicy {
  readonly approvedAssets: readonly ApprovedStablecoinAsset[];
  /** Explicit opt-in for dormant inspection of paused/unqualified providers; default `false` refuses them. */
  readonly allowPausedOrUnqualified?: boolean;
}

export type CapabilityRejectionCode =
  | 'INVALID_DECLARATION'
  | 'CUSTODY_VIOLATION'
  | 'PROVIDER_PAUSED'
  | 'PROVIDER_UNQUALIFIED'
  | 'RECOVERY_UNSUPPORTED'
  | 'CHAIN_NOT_ALLOWED'
  | 'ASSET_INVALID'
  | 'ASSET_NOT_APPROVED';

export type CapabilityVerificationResult =
  | {
      readonly ok: true;
      readonly dormant: true;
      readonly settlementActive: false;
      readonly providerId: string;
      readonly chainIds: readonly number[];
      readonly assets: readonly ApprovedStablecoinAsset[];
      readonly custody: 'client-only';
      readonly qualificationStatus: ProviderQualificationStatus;
    }
  | {
      readonly ok: false;
      readonly dormant: true;
      readonly settlementActive: false;
      readonly reasons: readonly CapabilityRejectionCode[];
    };

function normalizeAsset(raw: unknown): ApprovedStablecoinAsset | undefined {
  const snap = snapshotOwnData<ApprovedStablecoinAsset>(raw, ['chainId', 'symbol', 'address', 'decimals']);
  if (snap === undefined) return undefined;
  if (!isChainAllowed(snap.chainId)) return undefined;
  if (typeof snap.symbol !== 'string' || !SYMBOL_RE.test(snap.symbol)) return undefined;
  const address = normalizeNonZeroAddress(snap.address);
  if (address === undefined) return undefined;
  if (typeof snap.decimals !== 'number' || !Number.isInteger(snap.decimals) || snap.decimals < 0 || snap.decimals > 18) {
    return undefined;
  }
  return Object.freeze({ chainId: snap.chainId, symbol: snap.symbol, address, decimals: snap.decimals });
}

function rejectCapabilities(reasons: readonly CapabilityRejectionCode[]): CapabilityVerificationResult {
  return Object.freeze({
    ok: false,
    dormant: true,
    settlementActive: false,
    reasons: Object.freeze([...new Set(reasons)]),
  });
}

/**
 * Verifies declared provider capabilities against approved EVM testnets (`ALLOWED_CHAIN_IDS`),
 * approved initial stablecoin asset descriptors, noncustodial signing (`custody: 'client-only'`),
 * independent recovery support, and explicit paused/unqualified gating.
 *
 * @remarks Dormant, protocol-independent boundary (GP-CS-001). Makes zero claims of active
 *   confidential settlement (`settlementActive` is always `false`). Never throws on malformed input.
 */
export function verifyProviderCapabilities(
  declaration: ProviderCapabilityDeclaration,
  policy: CapabilityPolicy,
): CapabilityVerificationResult {
  const pol = snapshotOwnData<CapabilityPolicy>(policy, ['approvedAssets'], ['allowPausedOrUnqualified']);
  const policyAssets = snapshotArray(pol?.approvedAssets, MAX_LIST);
  if (pol === undefined || policyAssets === undefined) return rejectCapabilities(['INVALID_DECLARATION']);
  const approvedIndex = new Map<string, ApprovedStablecoinAsset>();
  for (const rawAsset of policyAssets) {
    const asset = normalizeAsset(rawAsset);
    if (asset === undefined) return rejectCapabilities(['INVALID_DECLARATION']);
    approvedIndex.set(`${String(asset.chainId)}:${asset.address.toLowerCase()}`, asset);
  }

  const decl = snapshotOwnData<ProviderCapabilityDeclaration>(
    declaration,
    ['providerId', 'chainIds', 'assets', 'custody', 'qualificationStatus', 'clientSideSigningOnly', 'supportsIndependentRecovery'],
    ['requiresRelayedPrivateKey'],
  );
  if (decl === undefined) return rejectCapabilities(['INVALID_DECLARATION']);

  const reasons: CapabilityRejectionCode[] = [];
  if (typeof decl.providerId !== 'string' || !PROVIDER_ID_RE.test(decl.providerId)) {
    reasons.push('INVALID_DECLARATION');
  }
  if (
    decl.custody !== 'client-only' ||
    decl.clientSideSigningOnly !== true ||
    // Only an absent value or `false` is a clean answer. A string or a number may come from JSON.
    (decl.requiresRelayedPrivateKey !== undefined && decl.requiresRelayedPrivateKey !== false)
  ) {
    reasons.push('CUSTODY_VIOLATION');
  }
  if (decl.supportsIndependentRecovery !== true) {
    reasons.push('RECOVERY_UNSUPPORTED');
  }

  const allowDormantInspection = pol.allowPausedOrUnqualified === true;
  if (decl.qualificationStatus === 'paused') {
    if (!allowDormantInspection) reasons.push('PROVIDER_PAUSED');
  } else if (decl.qualificationStatus === 'unqualified') {
    if (!allowDormantInspection) reasons.push('PROVIDER_UNQUALIFIED');
  } else if (decl.qualificationStatus !== 'qualified-testnet') {
    reasons.push('PROVIDER_UNQUALIFIED');
  }

  const verifiedChains: number[] = [];
  const chainSet = new Set<number>();
  const rawChainIds = snapshotArray(decl.chainIds, MAX_LIST);
  if (rawChainIds === undefined) {
    reasons.push('INVALID_DECLARATION');
  } else {
    for (const id of rawChainIds) {
      if (typeof id !== 'number' || !isChainAllowed(id) || chainSet.has(id)) {
        reasons.push('CHAIN_NOT_ALLOWED');
      } else {
        chainSet.add(id);
        verifiedChains.push(id);
      }
    }
  }

  const verifiedAssets: ApprovedStablecoinAsset[] = [];
  const rawAssets = snapshotArray(decl.assets, MAX_LIST);
  if (rawAssets === undefined) {
    reasons.push('ASSET_INVALID');
  } else {
    for (const rawAsset of rawAssets) {
      const asset = normalizeAsset(rawAsset);
      if (asset === undefined || !chainSet.has(asset.chainId)) {
        reasons.push('ASSET_INVALID');
        continue;
      }
      const approved = approvedIndex.get(`${String(asset.chainId)}:${asset.address.toLowerCase()}`);
      if (approved === undefined || approved.decimals !== asset.decimals || approved.symbol !== asset.symbol) {
        reasons.push('ASSET_NOT_APPROVED');
        continue;
      }
      verifiedAssets.push(asset);
    }
  }

  if (reasons.length > 0) return rejectCapabilities(reasons);

  return Object.freeze({
    ok: true,
    dormant: true,
    settlementActive: false,
    providerId: decl.providerId,
    chainIds: Object.freeze(verifiedChains),
    assets: Object.freeze(verifiedAssets),
    custody: 'client-only',
    qualificationStatus: decl.qualificationStatus,
  });
}

/** Throwing wrapper over {@link verifyProviderCapabilities} with fail-closed `ExternalPoolError` mapping. */
export function assertProviderCapabilities(
  declaration: ProviderCapabilityDeclaration,
  policy: CapabilityPolicy,
): Extract<CapabilityVerificationResult, { readonly ok: true }> {
  const result = verifyProviderCapabilities(declaration, policy);
  if (result.ok) return result;
  if (result.reasons.includes('CUSTODY_VIOLATION')) {
    return fail('NOT_SUPPORTED', 'provider custody must be strictly client-only');
  }
  if (result.reasons.includes('CHAIN_NOT_ALLOWED')) {
    return fail('CHAIN_NOT_ALLOWED', 'provider declares a disallowed chain');
  }
  if (result.reasons.includes('PROVIDER_PAUSED') || result.reasons.includes('PROVIDER_UNQUALIFIED')) {
    return fail('POOL_NOT_ACTIVE', 'provider is paused or unqualified');
  }
  if (result.reasons.includes('ASSET_NOT_APPROVED') || result.reasons.includes('RECOVERY_UNSUPPORTED')) {
    return fail('NOT_SUPPORTED', 'provider does not satisfy approved asset or recovery requirements');
  }
  return fail('INVALID_INPUT', 'provider capability declaration is invalid');
}

/* =========================== 2. Explicit Consent & Fee Bound Guard =========================== */

/** Quote terms bound to an explicit user consent record. */
export interface ProviderQuoteTerms {
  readonly providerId: string;
  readonly chainId: number;
  readonly asset: Address;
  readonly grossAmount: bigint;
  readonly feeAmount: bigint;
  readonly netAmount: bigint;
  readonly maxFeeBps: number;
  readonly expiresAt: number;
  readonly quoteDigest: Hex;
}

/** Explicit payer/user consent record authorizing one bounded provider quote. */
export interface ExplicitProviderConsent extends ProviderQuoteTerms {
  readonly acknowledged: true;
  readonly signature?: Hex;
}

/** Verification policy for {@link verifyProviderConsent}. */
export interface ConsentGuardOptions {
  /** Trusted current Unix timestamp in seconds. */
  readonly nowSeconds: number;
  /** Caller policy upper bound on fee basis points (`0..10000`). */
  readonly maxAllowedFeeBps: number;
  /** Optional detached signature verifier; when supplied, `consent.signature` is required and must verify strictly `true`. */
  readonly verifySignature?: (consent: Readonly<ExplicitProviderConsent>) => boolean;
}

/** Verified, dormant consent snapshot. Grants no signing or active settlement authority. */
export interface VerifiedProviderConsent {
  readonly ok: true;
  readonly dormant: true;
  readonly settlementActive: false;
  readonly providerId: string;
  readonly chainId: number;
  readonly asset: Address;
  readonly grossAmount: bigint;
  readonly feeAmount: bigint;
  readonly netAmount: bigint;
  readonly maxFeeBps: number;
  readonly expiresAt: number;
  readonly quoteDigest: Hex;
}

const QUOTE_KEYS = [
  'providerId',
  'chainId',
  'asset',
  'grossAmount',
  'feeAmount',
  'netAmount',
  'maxFeeBps',
  'expiresAt',
  'quoteDigest',
] as const;

/**
 * Validates an explicit user consent record against quoted provider terms, expiry, chain allowlist,
 * exact conservation (`assertAccounting`), and fee bounds (`feeFloor`).
 *
 * @throws ExternalPoolError `ACK_REQUIRED`, `CHAIN_NOT_ALLOWED`, `ACCOUNTING_MISMATCH`, `FEE_TOO_HIGH`, or `INVALID_INPUT`.
 */
export function verifyProviderConsent(
  quote: ProviderQuoteTerms,
  consent: ExplicitProviderConsent,
  options: ConsentGuardOptions,
): VerifiedProviderConsent {
  const opt = snapshotOwnData<ConsentGuardOptions>(options, ['nowSeconds', 'maxAllowedFeeBps'], ['verifySignature']);
  if (
    opt === undefined ||
    typeof opt.nowSeconds !== 'number' ||
    !Number.isSafeInteger(opt.nowSeconds) ||
    opt.nowSeconds < 0 ||
    typeof opt.maxAllowedFeeBps !== 'number' ||
    !Number.isInteger(opt.maxAllowedFeeBps) ||
    opt.maxAllowedFeeBps < 0 ||
    opt.maxAllowedFeeBps > 10_000
  ) {
    return fail('INVALID_INPUT', 'consent guard options are invalid');
  }

  const q = snapshotOwnData<ProviderQuoteTerms>(quote, QUOTE_KEYS);
  if (q === undefined) return fail('INVALID_INPUT', 'provider quote terms are malformed');

  const c = snapshotOwnData<ExplicitProviderConsent>(consent, ['acknowledged', ...QUOTE_KEYS], ['signature']);
  if (c === undefined || c.acknowledged !== true) {
    return fail('ACK_REQUIRED', 'explicit provider consent is required');
  }

  assertChainAllowed(q.chainId);
  if (c.chainId !== q.chainId) return fail('ACK_REQUIRED', 'consent chain does not match quote');
  assertChainAllowed(c.chainId);

  if (typeof q.providerId !== 'string' || !PROVIDER_ID_RE.test(q.providerId)) {
    return fail('INVALID_INPUT', 'invalid provider identifier');
  }
  const qAsset = normalizeNonZeroAddress(q.asset);
  const cAsset = normalizeNonZeroAddress(c.asset);
  if (qAsset === undefined) return fail('INVALID_INPUT', 'invalid quote asset address');
  if (cAsset === undefined) return fail('ACK_REQUIRED', 'invalid consent asset address');
  if (typeof q.quoteDigest !== 'string' || !HEX32_RE.test(q.quoteDigest)) {
    return fail('INVALID_INPUT', 'invalid quote digest');
  }
  if (typeof q.expiresAt !== 'number' || !Number.isSafeInteger(q.expiresAt) || q.expiresAt <= 0) {
    return fail('INVALID_INPUT', 'invalid quote expiry');
  }
  if (opt.nowSeconds >= q.expiresAt) {
    return fail('INVALID_INPUT', 'provider quote has expired');
  }

  if (
    c.providerId !== q.providerId ||
    cAsset.toLowerCase() !== qAsset.toLowerCase() ||
    c.grossAmount !== q.grossAmount ||
    c.feeAmount !== q.feeAmount ||
    c.netAmount !== q.netAmount ||
    c.maxFeeBps !== q.maxFeeBps ||
    c.expiresAt !== q.expiresAt ||
    c.quoteDigest !== q.quoteDigest
  ) {
    return fail('ACK_REQUIRED', 'consent terms do not match quote');
  }

  assertAccounting(q.grossAmount, q.netAmount, q.feeAmount, 0n);
  if (q.grossAmount === 0n || q.netAmount === 0n) {
    return fail('ACCOUNTING_MISMATCH', 'quote gross and net amounts must be positive');
  }

  if (
    typeof q.maxFeeBps !== 'number' ||
    !Number.isInteger(q.maxFeeBps) ||
    q.maxFeeBps < 0 ||
    q.maxFeeBps > 10_000
  ) {
    return fail('INVALID_INPUT', 'invalid quote fee cap');
  }
  if (q.maxFeeBps > opt.maxAllowedFeeBps) {
    return fail('FEE_TOO_HIGH', 'quoted fee cap exceeds caller policy');
  }
  const maxFee = feeFloor(q.grossAmount, q.maxFeeBps);
  if (q.feeAmount > maxFee) {
    return fail('FEE_TOO_HIGH', 'quoted fee exceeds allowed fee bound');
  }

  if (c.signature !== undefined) {
    if (
      typeof c.signature !== 'string' ||
      c.signature.length > MAX_SIGNATURE_HEX_LEN ||
      !SIGNATURE_HEX_RE.test(c.signature)
    ) {
      return fail('ACK_REQUIRED', 'consent signature is malformed');
    }
  }
  if (opt.verifySignature !== undefined) {
    if (typeof opt.verifySignature !== 'function' || c.signature === undefined) {
      return fail('ACK_REQUIRED', 'signed provider consent is required');
    }
    const frozenConsent: Readonly<ExplicitProviderConsent> = Object.freeze({ ...c, asset: cAsset });
    let sigOk: unknown;
    try {
      sigOk = opt.verifySignature(frozenConsent);
    } catch {
      return fail('ACK_REQUIRED', 'provider consent signature verification failed');
    }
    if (sigOk !== true) {
      // The check is synchronous. A promise is refused, and its later rejection must not become an unhandled one.
      if (sigOk instanceof Promise) sigOk.catch(() => undefined);
      return fail('ACK_REQUIRED', 'provider consent signature verification failed');
    }
  }

  return Object.freeze({
    ok: true,
    dormant: true,
    settlementActive: false,
    providerId: q.providerId,
    chainId: q.chainId,
    asset: qAsset,
    grossAmount: q.grossAmount,
    feeAmount: q.feeAmount,
    netAmount: q.netAmount,
    maxFeeBps: q.maxFeeBps,
    expiresAt: q.expiresAt,
    quoteDigest: q.quoteDigest,
  });
}

/* =========================== 3. Interrupted Settlement Reconciliation State Machine =========================== */

export const SETTLEMENT_PHASES = Object.freeze([
  'deposit-prepared',
  'deposit-submitted',
  'deposit-uncertain',
  'deposit-confirmed',
  'withdrawal-prepared',
  'withdrawal-submitted',
  'withdrawal-uncertain',
  'withdrawal-confirmed',
  'reconciled',
] as const);

export type SettlementLifecyclePhase = (typeof SETTLEMENT_PHASES)[number];

export interface SettlementReconciliationState {
  readonly attemptId: string;
  readonly phase: SettlementLifecyclePhase;
  readonly depositTxHash: Hex | null;
  readonly withdrawalTxHash: Hex | null;
  /** Structural invariant: uncertain transactions NEVER auto-resubmit. */
  readonly autoResubmitAllowed: false;
  /** True only in `'reconciled'` after verified on-chain confirmation and journal sync. */
  readonly settled: boolean;
  /** True while deposit or withdrawal status is uncertain and requires reconciliation. */
  readonly requiresReconciliation: boolean;
  readonly stepCount: number;
}

export type SettlementReconciliationEvent =
  | { readonly type: 'DEPOSIT_SUBMITTED'; readonly txHash: Hex }
  | { readonly type: 'DEPOSIT_OUTCOME_UNCERTAIN'; readonly txHash?: Hex }
  | { readonly type: 'DEPOSIT_CONFIRMED'; readonly txHash: Hex; readonly verifiedOnChain: true }
  | { readonly type: 'WITHDRAWAL_PREPARED' }
  | { readonly type: 'WITHDRAWAL_SUBMITTED'; readonly txHash: Hex }
  | { readonly type: 'WITHDRAWAL_OUTCOME_UNCERTAIN'; readonly txHash?: Hex }
  | { readonly type: 'WITHDRAWAL_CONFIRMED'; readonly txHash: Hex; readonly verifiedOnChain: true }
  | { readonly type: 'MARK_RECONCILED'; readonly journalSynced: true };

function normalizeTxHash(raw: unknown): Hex {
  if (typeof raw !== 'string' || !HEX32_ANYCASE_RE.test(raw)) {
    return fail('INVALID_INPUT', 'transaction hash must be 32-byte hex');
  }
  return raw.toLowerCase() as Hex;
}

const STATE_KEYS = ['attemptId', 'phase', 'depositTxHash', 'withdrawalTxHash', 'autoResubmitAllowed', 'settled', 'requiresReconciliation', 'stepCount'] as const;

/** Which hashes a phase must (`true`), must not (`false`) or may (`undefined`) carry: `[deposit, withdrawal]`. */
const PHASE_HASHES: Readonly<Record<SettlementLifecyclePhase, readonly [boolean | undefined, boolean | undefined]>> = Object.freeze({
  'deposit-prepared': [false, false],
  'deposit-submitted': [true, false],
  'deposit-uncertain': [undefined, false],
  'deposit-confirmed': [true, false],
  'withdrawal-prepared': [true, false],
  'withdrawal-submitted': [true, true],
  'withdrawal-uncertain': [true, undefined],
  'withdrawal-confirmed': [true, true],
  reconciled: [true, true],
} as const);

function hashFits(value: unknown, required: boolean | undefined): boolean {
  if (value === null) return required !== true;
  return required !== false && typeof value === 'string' && HEX32_RE.test(value);
}

/** Reads the state once and checks it. A stored state is untrusted: a wrong phase could allow a second submission. */
function checkedState(raw: SettlementReconciliationState): SettlementReconciliationState {
  const state = snapshotOwnData<SettlementReconciliationState>(raw, STATE_KEYS);
  if (
    state === undefined ||
    typeof state.attemptId !== 'string' ||
    !ATTEMPT_ID_RE.test(state.attemptId) ||
    !SETTLEMENT_PHASES.includes(state.phase) ||
    state.autoResubmitAllowed !== false ||
    typeof state.settled !== 'boolean' ||
    typeof state.requiresReconciliation !== 'boolean' ||
    typeof state.stepCount !== 'number' ||
    !Number.isSafeInteger(state.stepCount) ||
    state.stepCount < 0
  ) {
    return fail('INVALID_INPUT', 'settlement reconciliation state is invalid');
  }
  const expectedSettled = state.phase === 'reconciled';
  const expectedReconcile = state.phase === 'deposit-uncertain' || state.phase === 'withdrawal-uncertain';
  if (state.settled !== expectedSettled || state.requiresReconciliation !== expectedReconcile) {
    fail('INVALID_INPUT', 'settlement state invariants do not match phase');
  }
  const [deposit, withdrawal] = PHASE_HASHES[state.phase];
  if (
    !hashFits(state.depositTxHash, deposit) ||
    !hashFits(state.withdrawalTxHash, withdrawal) ||
    (state.depositTxHash !== null && state.depositTxHash === state.withdrawalTxHash)
  ) {
    fail('INVALID_INPUT', 'settlement transaction hashes do not match phase');
  }
  return state;
}

/** Creates an initial prepared settlement state (`deposit-prepared`, `settled: false`). */
export function createSettlementState(attemptId: string): SettlementReconciliationState {
  if (typeof attemptId !== 'string' || !ATTEMPT_ID_RE.test(attemptId)) {
    return fail('INVALID_INPUT', 'attemptId must be a non-empty safe ASCII identifier');
  }
  return Object.freeze({
    attemptId,
    phase: 'deposit-prepared',
    depositTxHash: null,
    withdrawalTxHash: null,
    autoResubmitAllowed: false,
    settled: false,
    requiresReconciliation: false,
    stepCount: 0,
  });
}

/** True ONLY for freshly prepared phases; strictly `false` when uncertain, submitted, confirmed, or reconciled. */
export function canAttemptSubmission(state: SettlementReconciliationState): boolean {
  const { phase } = checkedState(state);
  return phase === 'deposit-prepared' || phase === 'withdrawal-prepared';
}

function nextState(
  prev: SettlementReconciliationState,
  patch: Pick<SettlementReconciliationState, 'phase' | 'depositTxHash' | 'withdrawalTxHash'>,
): SettlementReconciliationState {
  return Object.freeze({
    attemptId: prev.attemptId,
    phase: patch.phase,
    depositTxHash: patch.depositTxHash,
    withdrawalTxHash: patch.withdrawalTxHash,
    autoResubmitAllowed: false,
    settled: patch.phase === 'reconciled',
    requiresReconciliation: patch.phase === 'deposit-uncertain' || patch.phase === 'withdrawal-uncertain',
    stepCount: prev.stepCount + 1,
  });
}

/**
 * Deterministic pure reducer for interrupted confidential settlement reconciliation.
 *
 * @security Never auto-resubmits an uncertain transaction (`deposit-uncertain` / `withdrawal-uncertain`
 *   reject submission events) and never marks an unverified submission as settled.
 */
export function reduceSettlementState(
  rawState: SettlementReconciliationState,
  rawEvent: SettlementReconciliationEvent,
): SettlementReconciliationState {
  const state = checkedState(rawState);
  const event = snapshotOwnData<{ type: string; txHash?: unknown; verifiedOnChain?: unknown; journalSynced?: unknown }>(
    rawEvent,
    ['type'],
    ['txHash', 'verifiedOnChain', 'journalSynced'],
  );
  if (event === undefined || typeof event.type !== 'string') {
    return fail('INVALID_INPUT', 'settlement reconciliation event is invalid');
  }

  switch (event.type) {
    case 'DEPOSIT_SUBMITTED': {
      const txHash = normalizeTxHash(event.txHash);
      if (state.phase !== 'deposit-prepared') {
        return fail('NOTE_STATE', 'deposit submission is only allowed from deposit-prepared');
      }
      return nextState(state, { phase: 'deposit-submitted', depositTxHash: txHash, withdrawalTxHash: null });
    }
    case 'DEPOSIT_OUTCOME_UNCERTAIN': {
      if (state.phase !== 'deposit-prepared' && state.phase !== 'deposit-submitted') {
        return fail('NOTE_STATE', 'deposit uncertainty is only valid during deposit submission');
      }
      const eventHash = event.txHash === undefined ? null : normalizeTxHash(event.txHash);
      if (state.depositTxHash !== null && eventHash !== null && state.depositTxHash !== eventHash) {
        return fail('NOTE_STATE', 'uncertain deposit hash conflicts with recorded submission');
      }
      return nextState(state, {
        phase: 'deposit-uncertain',
        depositTxHash: state.depositTxHash ?? eventHash,
        withdrawalTxHash: null,
      });
    }
    case 'DEPOSIT_CONFIRMED': {
      if (event.verifiedOnChain !== true) {
        return fail('INVALID_INPUT', 'deposit confirmation requires verified on-chain evidence');
      }
      const txHash = normalizeTxHash(event.txHash);
      if (state.phase !== 'deposit-submitted' && state.phase !== 'deposit-uncertain') {
        return fail('NOTE_STATE', 'deposit confirmation requires a submitted or uncertain deposit');
      }
      if (state.depositTxHash !== null && state.depositTxHash !== txHash) {
        return fail('NOTE_STATE', 'confirmed deposit hash does not match recorded submission');
      }
      return nextState(state, { phase: 'deposit-confirmed', depositTxHash: txHash, withdrawalTxHash: null });
    }
    case 'WITHDRAWAL_PREPARED': {
      if (state.phase !== 'deposit-confirmed' || state.depositTxHash === null) {
        return fail('NOTE_STATE', 'withdrawal preparation requires a confirmed deposit');
      }
      return nextState(state, {
        phase: 'withdrawal-prepared',
        depositTxHash: state.depositTxHash,
        withdrawalTxHash: null,
      });
    }
    case 'WITHDRAWAL_SUBMITTED': {
      const txHash = normalizeTxHash(event.txHash);
      if (state.phase !== 'withdrawal-prepared' || state.depositTxHash === null) {
        return fail('NOTE_STATE', 'withdrawal submission is only allowed from withdrawal-prepared');
      }
      if (txHash === state.depositTxHash) {
        return fail('NOTE_STATE', 'withdrawal transaction hash must differ from deposit hash');
      }
      return nextState(state, {
        phase: 'withdrawal-submitted',
        depositTxHash: state.depositTxHash,
        withdrawalTxHash: txHash,
      });
    }
    case 'WITHDRAWAL_OUTCOME_UNCERTAIN': {
      if (state.phase !== 'withdrawal-prepared' && state.phase !== 'withdrawal-submitted') {
        return fail('NOTE_STATE', 'withdrawal uncertainty is only valid during withdrawal submission');
      }
      const eventHash = event.txHash === undefined ? null : normalizeTxHash(event.txHash);
      if (state.withdrawalTxHash !== null && eventHash !== null && state.withdrawalTxHash !== eventHash) {
        return fail('NOTE_STATE', 'uncertain withdrawal hash conflicts with recorded submission');
      }
      if (eventHash !== null && eventHash === state.depositTxHash) {
        return fail('NOTE_STATE', 'withdrawal transaction hash must differ from deposit hash');
      }
      return nextState(state, {
        phase: 'withdrawal-uncertain',
        depositTxHash: state.depositTxHash,
        withdrawalTxHash: state.withdrawalTxHash ?? eventHash,
      });
    }
    case 'WITHDRAWAL_CONFIRMED': {
      if (event.verifiedOnChain !== true) {
        return fail('INVALID_INPUT', 'withdrawal confirmation requires verified on-chain evidence');
      }
      const txHash = normalizeTxHash(event.txHash);
      if (state.phase !== 'withdrawal-submitted' && state.phase !== 'withdrawal-uncertain') {
        return fail('NOTE_STATE', 'withdrawal confirmation requires a submitted or uncertain withdrawal');
      }
      if (txHash === state.depositTxHash) {
        return fail('NOTE_STATE', 'withdrawal transaction hash must differ from deposit hash');
      }
      if (state.withdrawalTxHash !== null && state.withdrawalTxHash !== txHash) {
        return fail('NOTE_STATE', 'confirmed withdrawal hash does not match recorded submission');
      }
      return nextState(state, {
        phase: 'withdrawal-confirmed',
        depositTxHash: state.depositTxHash,
        withdrawalTxHash: txHash,
      });
    }
    case 'MARK_RECONCILED': {
      if (event.journalSynced !== true) {
        return fail('INVALID_INPUT', 'reconciliation requires completed journal synchronization');
      }
      if (state.phase !== 'withdrawal-confirmed' || state.depositTxHash === null || state.withdrawalTxHash === null) {
        return fail('NOTE_STATE', 'settlement cannot be marked reconciled before withdrawal confirmation');
      }
      return nextState(state, {
        phase: 'reconciled',
        depositTxHash: state.depositTxHash,
        withdrawalTxHash: state.withdrawalTxHash,
      });
    }
    default:
      return fail('INVALID_INPUT', 'unknown settlement reconciliation event');
  }
}

/* =========================== 4. Privacy-Preserving Error Redactor =========================== */

export type PublicDiagnosticCode =
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_NETWORK_ERROR'
  | 'PROVIDER_RATE_LIMITED'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_REJECTED'
  | 'PROVIDER_INVALID_RESPONSE'
  | 'CHAIN_NOT_ALLOWED'
  | 'CONSENT_REQUIRED'
  | 'FEE_OUT_OF_BOUNDS'
  | 'ACCOUNTING_ERROR'
  | 'STATE_CONFLICT'
  | 'VAULT_ERROR'
  | 'UNKNOWN_PROVIDER_ERROR';

export interface RedactedProviderError {
  readonly code: PublicDiagnosticCode;
  readonly retryable: boolean;
  /** Static allowlisted message; never echoes untrusted error text, addresses, hashes, amounts, notes, secrets, or URLs. */
  readonly message: string;
}

const DIAGNOSTIC_TABLE: Readonly<Record<PublicDiagnosticCode, { readonly retryable: boolean; readonly message: string }>> =
  Object.freeze({
    PROVIDER_TIMEOUT: { retryable: true, message: 'provider request timed out' },
    PROVIDER_NETWORK_ERROR: { retryable: true, message: 'provider network error' },
    PROVIDER_RATE_LIMITED: { retryable: true, message: 'provider rate limit reached' },
    PROVIDER_UNAVAILABLE: { retryable: true, message: 'provider service unavailable' },
    PROVIDER_REJECTED: { retryable: false, message: 'provider rejected the request' },
    PROVIDER_INVALID_RESPONSE: { retryable: false, message: 'provider returned an invalid response' },
    CHAIN_NOT_ALLOWED: { retryable: false, message: 'chain is not allowed' },
    CONSENT_REQUIRED: { retryable: false, message: 'explicit user consent is required' },
    FEE_OUT_OF_BOUNDS: { retryable: false, message: 'quoted fee exceeds policy bounds' },
    ACCOUNTING_ERROR: { retryable: false, message: 'amount accounting check failed' },
    STATE_CONFLICT: { retryable: false, message: 'operation conflicts with current state' },
    VAULT_ERROR: { retryable: false, message: 'local encrypted vault error' },
    UNKNOWN_PROVIDER_ERROR: { retryable: false, message: 'provider request failed' },
  });

function makeDiagnostic(code: PublicDiagnosticCode): RedactedProviderError {
  const entry = DIAGNOSTIC_TABLE[code];
  return Object.freeze({ code, retryable: entry.retryable, message: entry.message });
}

const SECRET_NAME = String.raw`[\w-]*(?:api[_-]?key|private[_-]?key|spending[_-]?key|viewing[_-]?key|encryption[_-]?key|token|secret|passphrase|password|seed|mnemonic|phrase|nullifier|note|commitment|preimage|authorization)`;
/** `name: value`, also with quotes. The value runs to its closing quote, or to the next separator. */
const SECRET_PAIR_RE = new RegExp(String.raw`["']?\b${SECRET_NAME}["']?\s*[:=]\s*(?:"(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|[^,;}]+)`, 'gi');
/** `passphrase is value`. Only for names that always mean a secret, because `note is missing` is a useful text. */
const SPOKEN_SECRET_RE = /\b(?:passphrase|password|mnemonic|(?:seed|recovery) phrase|(?:private|spending|viewing|encryption|api)[ _-]?key|secret)\s+(?:is|was)\s+[^,;}]+/gi;
/** 12 or more words of 3 to 8 letters: a wallet phrase as plain text, a list, a JSON array, numbered or in capitals. */
const PHRASE_RE = /(?<![a-z])(?:[a-z]{3,8}[\s\d,;:.'"()[\]_/\\-]{1,16}){11,}[a-z]{3,8}(?![a-z])/gi;
/** `host/path` without a scheme. The path of an RPC endpoint often is its key. */
const BARE_ENDPOINT_RE = /(?<![\w.-])(?:localhost|(?:[\w-]{1,63}\.){1,8}[a-z0-9-]{1,24})(?::\d{1,5})?\/[^\s"'<>]+/gi;

const REDACTIONS: readonly (readonly [RegExp, string])[] = [
  [/(?:https?|wss?|socks5h?|file):\/\/[^\s"'<>]+/gi, '[redacted-url]'],
  [BARE_ENDPOINT_RE, '[redacted-url]'],
  [PHRASE_RE, '[redacted-secret]'],
  [SECRET_PAIR_RE, '[redacted-secret]'],
  [SPOKEN_SECRET_RE, '[redacted-secret]'],
  [/\b(?:bearer|basic)\s+[\w.~+/=-]{8,}/gi, '[redacted-secret]'],
  [/\b0zk[0-9a-z]{8,}/gi, '[redacted-address]'],
  [/\b0x[0-9a-fA-F]{8,}\b/g, '[redacted-hex]'],
  [/\b[0-9a-fA-F]{32,}\b/g, '[redacted-hex]'],
  [/\b\d+(?:[.,_]\d+)?\s*(?:wei|gwei|eth|usdc|eurc|usd|eur|bps)\b/gi, '[redacted-amount]'],
  [/\b\d{4,}(?:[.,_]\d+)?\b/g, '[redacted-amount]'],
];
const UNPRINTABLE_RE = /[^\x21-\x7e]+/g;

/**
 * Finds what must go, as ranges of `text`. Every run of whitespace is read as one space. `hidden` says how to read a run of
 * other characters outside printable ASCII, for example a zero-width space: as a gap, or as nothing.
 */
function findSecrets(text: string, hidden: '' | ' '): { readonly start: number; readonly end: number; readonly label: string }[] {
  let view = '';
  /** Position in `text` of each character of `view`. */
  const at: number[] = [];
  for (const { 0: part, index } of text.matchAll(/[\x21-\x7e]+|[^\x21-\x7e]+/g)) {
    const shown = /^[\x21-\x7e]/.test(part) ? part : /[\t-\r ]/.test(part) ? ' ' : hidden;
    for (let i = 0; i < shown.length; i++) at.push(index + i);
    view += shown;
  }
  return REDACTIONS.flatMap(([re, label]) =>
    [...view.matchAll(re)].map((m) => ({ start: at[m.index]!, end: at[m.index + m[0].length - 1]! + 1, label })),
  );
}

/**
 * Strips URLs, `host/path` endpoints, hexadecimal addresses/hashes/payloads, key=value secrets, numeric amounts,
 * wallet phrases, bearer tokens and control characters from arbitrary diagnostic text.
 *
 * @remarks Best effort, for text that a person reads. Prefer a fixed message where one is possible. The patterns run on two
 *   readings of the text, with an invisible character as a gap and as nothing. What either reading finds is removed. Known
 *   gaps: wallet words separated by other signs (`|`, `*`, `=`, HTML tags), a secret that is only found when one invisible
 *   character is a gap and the next one is nothing, and values without a known name next to them.
 */
export function redactSensitiveText(input: string): string {
  if (typeof input !== 'string') return '';
  // A cut may split a secret, so the last, partial word goes too.
  const text = input.length > MAX_DIAGNOSTIC_CHARS ? input.slice(0, MAX_DIAGNOSTIC_CHARS).replace(/\S+$/, '') : input;
  const hits = [...findSecrets(text, ' '), ...findSecrets(text, '')].sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let done = 0;
  for (const { start, end, label } of hits) {
    if (start >= done) out += text.slice(done, start) + label;
    done = Math.max(done, end);
  }
  return (out + text.slice(done)).replace(UNPRINTABLE_RE, ' ').trim().slice(0, 160);
}

/**
 * Maps any thrown provider/RPC/vault value into a fixed, privacy-preserving public diagnostic code.
 * Never throws and never includes addresses, hashes, amounts, notes, secrets, or raw URLs.
 */
export function redactProviderError(error: unknown): RedactedProviderError {
  try {
    return classifyProviderError(error);
  } catch {
    return makeDiagnostic('UNKNOWN_PROVIDER_ERROR'); // a hostile object, for example a revoked proxy
  }
}

const REFUSAL_RE = /revert|\brejected\b|\bdenied\b|\bunauthorized\b|\bforbidden\b|\bcancell?ed\b|\bdeclined\b/i;

/** True when the error or one of its causes says that the request was refused or reverted. */
function isRefusal(error: unknown): boolean {
  if (isUserRefusal(error)) return true;
  const texts = causeChain(error).flatMap((e) => [safeReadProp(e, 'name'), safeReadProp(e, 'message')]);
  return texts.some((t) => typeof t === 'string' && REFUSAL_RE.test(t));
}

function classifyProviderError(error: unknown): RedactedProviderError {
  if (error instanceof ExternalPoolError) {
    switch (error.code) {
      case 'CHAIN_NOT_ALLOWED':
        return makeDiagnostic('CHAIN_NOT_ALLOWED');
      case 'ACK_REQUIRED':
        return makeDiagnostic('CONSENT_REQUIRED');
      case 'FEE_TOO_HIGH':
        return makeDiagnostic('FEE_OUT_OF_BOUNDS');
      case 'ACCOUNTING_MISMATCH':
        return makeDiagnostic('ACCOUNTING_ERROR');
      case 'NOTE_STATE':
        return makeDiagnostic('STATE_CONFLICT');
      case 'VAULT_LOCKED':
      case 'VAULT_CORRUPT':
      case 'VAULT_BAD_PASSPHRASE':
        return makeDiagnostic('VAULT_ERROR');
      case 'POOL_NOT_ACTIVE':
      case 'ASP_UNAVAILABLE':
      case 'STATE_UNAVAILABLE':
        return makeDiagnostic('PROVIDER_UNAVAILABLE');
      case 'RELAYER_SCHEMA_DRIFT':
      case 'SDK_OUTPUT_REJECTED':
        return makeDiagnostic('PROVIDER_INVALID_RESPONSE');
      case 'RELAYER_REJECTED':
      case 'RELAYER_NOT_ALLOWED':
      case 'PROOF_INVALID':
      case 'RECEIPT_INVALID':
        return makeDiagnostic('PROVIDER_REJECTED');
      default:
        return makeDiagnostic('UNKNOWN_PROVIDER_ERROR');
    }
  }

  if (error instanceof VaultRestoreError) {
    if (error.code === 'RESTORE_TARGET_NOT_EMPTY' || error.code === 'RESTORE_PUBLICATION_UNKNOWN') {
      return makeDiagnostic('STATE_CONFLICT');
    }
    return makeDiagnostic('VAULT_ERROR');
  }

  // First: a refusal is final, whatever the HTTP status or the rest of the text says. Reading it as a network fault would
  // invite a second attempt.
  if (isRefusal(error)) return makeDiagnostic('PROVIDER_REJECTED');

  const status = safeReadProp(error, 'status');
  if (typeof status === 'number') {
    if (status === 429) return makeDiagnostic('PROVIDER_RATE_LIMITED');
    if (status === 408) return makeDiagnostic('PROVIDER_TIMEOUT');
    if (status === 502 || status === 503 || status === 504) return makeDiagnostic('PROVIDER_UNAVAILABLE');
    if (status >= 400 && status < 500) return makeDiagnostic('PROVIDER_REJECTED');
  }

  const rawName = safeReadProp(error, 'name');
  const rawCode = safeReadProp(error, 'code');
  const rawMessage = safeReadProp(error, 'message');
  const name = typeof rawName === 'string' ? rawName : '';
  const code = typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode) : '';
  const msg = typeof rawMessage === 'string' ? rawMessage : '';

  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ETIMEDOUT' || /timeout|timed out/i.test(msg)) {
    return makeDiagnostic('PROVIDER_TIMEOUT');
  }
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNRESET' ||
    code === 'EAI_AGAIN' ||
    code === 'NETWORK_ERROR' ||
    /fetch failed|failed to fetch|network[ _]?error|network request failed|network (?:is )?unreachable|\bsocket\b/i.test(msg)
  ) {
    return makeDiagnostic('PROVIDER_NETWORK_ERROR');
  }
  if (code === '-32005' || /rate.?limit|too many requests|\b429\b/i.test(msg)) {
    return makeDiagnostic('PROVIDER_RATE_LIMITED');
  }
  if (/unavailable|offline|\b50[234]\b/i.test(msg)) {
    return makeDiagnostic('PROVIDER_UNAVAILABLE');
  }
  if (/malformed|invalid json|unexpected token|schema|invalid response/i.test(msg)) {
    return makeDiagnostic('PROVIDER_INVALID_RESPONSE');
  }
  return makeDiagnostic('UNKNOWN_PROVIDER_ERROR');
}
