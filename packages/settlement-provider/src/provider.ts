import type { EligibilityResult } from './eligibility.js';
import { fail } from './errors.js';
import { denseArray } from './input.js';
import { FEE_KINDS, assertDisclosureComplete, type FeeDisclosure, type FeeKind } from './fees.js';
import { OPERATIONS, SUBMISSION_MODES, validateIntent, type Operation, type SettlementIntent, type SubmissionMode } from './lifecycle.js';
import { UINT256_MAX, assertChainAllowed } from './network.js';
import type { RecoveryRequirement } from './recovery.js';
import { RUNTIME_FEATURES, type RuntimeFeature } from './runtime.js';

export const CAPABILITIES = Object.freeze([...OPERATIONS, 'balance-read', 'eligibility-check', ...SUBMISSION_MODES] as const);
export type Capability = (typeof CAPABILITIES)[number];
export type CapabilityStatus = 'supported' | 'unsupported' | 'requires-external-service' | 'blocked';
const STATUSES: readonly CapabilityStatus[] = ['supported', 'unsupported', 'requires-external-service', 'blocked'];

export const EXTERNAL_PARTIES = Object.freeze(['rpc-provider', 'broadcaster', 'relayer', 'eligibility-service', 'indexer', 'p2p-network', 'artifact-host'] as const);
export type ExternalParty = (typeof EXTERNAL_PARTIES)[number];
/** Network-path observers named in {@link PrivacyGuarantees.visibleTo}. */
export type Observer = ExternalParty | 'recipient';
/**
 * Observers outside the network path (R1-INT, RG-PRIV-02), named in {@link PrivacyGuarantees.atRest}. `local-device`:
 * anyone with access to this device's storage (another user or profile on the device, malware, a lost or seized
 * device, a copy of the browser profile).
 */
export const LOCAL_OBSERVERS = Object.freeze(['local-device'] as const);
export type LocalObserver = (typeof LOCAL_OBSERVERS)[number];
/** Every observer a guarantee can name: `visibleTo` takes {@link Observer}, `atRest` takes {@link LocalObserver}. */
export const OBSERVERS = Object.freeze([...EXTERNAL_PARTIES, 'recipient', ...LOCAL_OBSERVERS] as const);
export const DATA_ITEMS = Object.freeze([
  'sender-public-address', 'recipient-public-address', 'sender-shielded-address', 'recipient-shielded-address', 'amount', 'asset',
  'timing', 'deposit-withdrawal-link', 'sender-recipient-link', 'fee-amount', 'ip-address', 'scan-range', 'balance',
] as const);
export type DataItem = (typeof DATA_ITEMS)[number];

export type ProviderFamily = 'railgun' | 'privacy-pools-v1' | 'privacy-pools-v2' | 'mock';
/** Maturity of the GhostPay integration, not of the upstream protocol. There is no "production" value. */
export type ProviderMaturity = 'test-double' | 'research' | 'testnet-candidate';
const FAMILIES: readonly ProviderFamily[] = ['railgun', 'privacy-pools-v1', 'privacy-pools-v2', 'mock'];
const MATURITIES: readonly ProviderMaturity[] = ['test-double', 'research', 'testnet-candidate'];

export interface ProviderDescriptor {
  /** `^[a-z0-9][a-z0-9-]{0,62}$`. */
  readonly id: string;
  readonly family: ProviderFamily;
  /** Provider implementation version, `x.y.z`. */
  readonly version: string;
  /** Version of this contract the provider implements. */
  readonly interfaceVersion: 1;
  readonly maturity: ProviderMaturity;
  /** Literal `false`: activation only through an owner approval record (activation.ts). */
  readonly enabledByDefault: false;
  readonly chainIds: readonly number[];
  /** Largest amount per operation in base units (RAILGUN: 2^120-1). */
  readonly maxAmount: bigint;
  /** Chains where the provider explicitly declares no eligibility requirement. Empty means required everywhere. */
  readonly eligibilityNotRequiredOn: readonly number[];
  readonly runtime: readonly RuntimeFeature[];
  /** Fee kinds each operation must disclose (in addition to network gas and the GhostPay service fee). */
  readonly requiredFeeKinds: Readonly<Record<Operation, readonly FeeKind[]>>;
  /** Upstream sources: URL plus version or commit. */
  readonly provenance: readonly string[];
}

export interface CapabilityReport {
  readonly capability: Capability;
  readonly status: CapabilityStatus;
  readonly reason: string;
  /** What using the capability reveals, and to whom, in plain language. */
  readonly disclosures: readonly string[];
  /** Must be non-empty for `requires-external-service`. */
  readonly externalServices: readonly ExternalParty[];
  /**
   * Operations only (empty otherwise, and empty when unsupported): the submission modes this operation accepts.
   * Example: a RAILGUN shield or a Privacy Pools deposit/ragequit is sent by the user's public address only.
   */
  readonly submissionModes: readonly SubmissionMode[];
}
export type CapabilityMatrix = Readonly<Record<Capability, CapabilityReport>>;

/** Per operation and submission mode. "Hidden" means hidden from public chain observers by the protocol's cryptography. */
export interface PrivacyGuarantees {
  readonly operation: Operation;
  readonly submission: SubmissionMode;
  readonly hiddenOnChain: readonly DataItem[];
  readonly publiclyObservable: readonly DataItem[];
  readonly visibleTo: readonly { readonly party: Observer; readonly items: readonly DataItem[] }[];
  readonly assumptions: readonly string[];
  /**
   * R1-INT (RG-PRIV-02, additive): what the operation leaves readable in storage on this device, and for whom
   * (`local-device`), at most one entry per observer, each with at least one item. Kept apart from `visibleTo` so that
   * exhaustive `Record<Observer, …>` consumers keep compiling. Omitted means the provider states nothing about local
   * storage; it never means "nothing is stored".
   */
  readonly atRest?: readonly { readonly party: LocalObserver; readonly items: readonly DataItem[] }[];
}

export interface ProviderAvailability {
  readonly status: 'available' | 'degraded' | 'unavailable';
  readonly reason: string;
  readonly checkedAt: number;
  readonly dependsOn: readonly ExternalParty[];
}

export interface PreparedStep {
  readonly kind: 'evm-transaction' | 'proof' | 'signature' | 'message';
  readonly description: string;
}

/** Result of a `prepare*` method. Signing and submission happen outside this package. */
export interface PreparedOperation {
  readonly intentDigest: string;
  readonly operation: Operation;
  readonly submission: SubmissionMode;
  readonly fees: FeeDisclosure;
  readonly guarantees: PrivacyGuarantees;
  readonly steps: readonly PreparedStep[];
  /** Opaque, secret-free provider data (like `EntryQuote.adapterData` in external-pools). */
  readonly providerData: Readonly<Record<string, string>>;
}

export interface BalanceReport {
  readonly chainId: number;
  readonly asset: string;
  readonly spendable: bigint;
  readonly pending: bigint;
  readonly blocked: bigint;
}

/**
 * Capability-gated provider. A `prepare*`/`read*`/`check*` method exists iff its capability is reported as
 * `supported`, `requires-external-service` or `blocked` (blocked methods must refuse). Unsupported operations are
 * absent, never silent no-ops. Members are plain functions (no `this`). Call them only after {@link requireCapability}.
 */
export interface SettlementProvider {
  readonly descriptor: ProviderDescriptor;
  readonly capabilities: (chainId: number) => CapabilityMatrix;
  /**
   * @param chainId R1 (W3-D2, additive): the chain the guarantees are for. A provider whose guarantees differ per chain
   *   must refuse a chain it does not serve; omitted means the provider's own (single) chain.
   */
  readonly guarantees: (operation: Operation, submission: SubmissionMode, chainId?: number) => PrivacyGuarantees;
  readonly availability: (chainId: number) => Promise<ProviderAvailability>;
  /** What a user must keep, and what must be re-read from chain or services, to recover funds. */
  readonly recoveryRequirements: () => readonly RecoveryRequirement[];
  readonly checkEligibility?: (q: { readonly chainId: number; readonly asset: string; readonly amount: bigint }) => Promise<EligibilityResult>;
  readonly readBalance?: (q: { readonly chainId: number; readonly asset: string }) => Promise<BalanceReport>;
  readonly prepareDeposit?: (intent: SettlementIntent) => Promise<PreparedOperation>;
  readonly preparePrivateTransfer?: (intent: SettlementIntent) => Promise<PreparedOperation>;
  readonly prepareWithdrawal?: (intent: SettlementIntent) => Promise<PreparedOperation>;
  readonly prepareExitToOrigin?: (intent: SettlementIntent) => Promise<PreparedOperation>;
}

export type ProviderMethod = 'checkEligibility' | 'readBalance' | 'prepareDeposit' | 'preparePrivateTransfer' | 'prepareWithdrawal' | 'prepareExitToOrigin';
/** Capability to method. Submission modes have no method: they select how a prepared operation is sent. */
export const CAPABILITY_METHOD: Readonly<Record<Capability, ProviderMethod | null>> = Object.freeze({
  deposit: 'prepareDeposit', 'private-transfer': 'preparePrivateTransfer', withdrawal: 'prepareWithdrawal', 'exit-to-origin': 'prepareExitToOrigin',
  'balance-read': 'readBalance', 'eligibility-check': 'checkEligibility', 'self-submission': null, 'relayed-submission': null,
});

const FORBIDDEN = /anonym|untraceab|unlinkab|fully private|completely private|100% private|guaranteed privacy/i;
const bad = (what: string): never => fail('INVALID_INPUT', what);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Wording invariant: refuses anonymity/untraceability claims, negated phrasings included (write "does not hide X"). */
export function assertNoForbiddenClaims(text: unknown): string {
  if (typeof text !== 'string' || text.trim() === '' || text.length > 500) return bad('text must be 1..500 characters');
  if (FORBIDDEN.test(text)) bad('text contains a forbidden privacy claim');
  return text;
}

function list<T extends string>(v: unknown, allowed: readonly T[], what: string): readonly T[] {
  const a = denseArray(v, what);
  if (a.some((x) => !allowed.includes(x as T)) || new Set(a).size !== a.length) return bad(`${what} has unknown or duplicate entries`);
  return Object.freeze(a as T[]);
}

/**
 * @throws SettlementError INVALID_INPUT, ACTIVATION_REFUSED (`enabledByDefault` not literally false),
 *   MAINNET_REFUSED / CHAIN_NOT_ALLOWED (chain list).
 */
export function validateDescriptor(d: unknown): ProviderDescriptor {
  if (!isObj(d)) return bad('descriptor must be an object');
  if (d['enabledByDefault'] !== false) fail('ACTIVATION_REFUSED', 'enabledByDefault must be the literal false');
  const { id, family, version, maturity, maxAmount, chainIds, provenance } = d;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) bad('descriptor id');
  if (!FAMILIES.includes(family as ProviderFamily) || !MATURITIES.includes(maturity as ProviderMaturity)) bad('descriptor family or maturity');
  if (typeof version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version) || d['interfaceVersion'] !== 1) bad('descriptor version');
  if (typeof maxAmount !== 'bigint' || maxAmount <= 0n || maxAmount > UINT256_MAX) bad('descriptor maxAmount');
  const rawChains = denseArray(chainIds, 'descriptor chainIds');
  if (rawChains.length === 0 || new Set(rawChains).size !== rawChains.length) return bad('descriptor chainIds');
  const chains = Object.freeze(rawChains.map((c) => assertChainAllowed(c)));
  const notReq = denseArray(d['eligibilityNotRequiredOn'], 'eligibilityNotRequiredOn');
  if (notReq.some((c) => !chains.includes(c as number))) bad('eligibilityNotRequiredOn must be a subset of chainIds');
  const fees = d['requiredFeeKinds'];
  if (!isObj(fees) || Object.keys(fees).length !== OPERATIONS.length) return bad('requiredFeeKinds must cover every operation');
  const requiredFeeKinds = Object.fromEntries(OPERATIONS.map((op) => [op, list(fees[op], FEE_KINDS, `requiredFeeKinds.${op}`)]));
  const prov = denseArray(provenance, 'provenance');
  if (prov.some((p) => typeof p !== 'string' || p.trim() === '')) bad('provenance must be strings');
  return Object.freeze({
    id: id as string, family: family as ProviderFamily, version: version as string, interfaceVersion: 1, maturity: maturity as ProviderMaturity,
    enabledByDefault: false, chainIds: chains, maxAmount: maxAmount as bigint, eligibilityNotRequiredOn: Object.freeze(notReq as number[]),
    runtime: list(d['runtime'], RUNTIME_FEATURES, 'runtime'), requiredFeeKinds: Object.freeze(requiredFeeKinds) as ProviderDescriptor['requiredFeeKinds'],
    provenance: Object.freeze(prov as string[]),
  });
}

function report(cap: Capability, r: unknown): CapabilityReport {
  if (!isObj(r) || r['capability'] !== cap || !STATUSES.includes(r['status'] as CapabilityStatus)) return bad(`capability ${cap} report malformed`);
  const disclosures = denseArray(r['disclosures'], `capability ${cap} disclosures`);
  const externalServices = list(r['externalServices'], EXTERNAL_PARTIES, `capability ${cap} externalServices`);
  if (r['status'] === 'requires-external-service' && externalServices.length === 0) bad(`capability ${cap} must name its external services`);
  const submissionModes = list(r['submissionModes'], SUBMISSION_MODES, `capability ${cap} submissionModes`);
  const isOp = OPERATIONS.includes(cap as Operation) && r['status'] !== 'unsupported';
  if (isOp !== (submissionModes.length > 0)) bad(`capability ${cap}: submissionModes must be non-empty exactly for offered operations`);
  return Object.freeze({
    capability: cap, status: r['status'] as CapabilityStatus, reason: assertNoForbiddenClaims(r['reason']),
    disclosures: Object.freeze(disclosures.map(assertNoForbiddenClaims)), externalServices, submissionModes,
  });
}

/** Requires exactly one well-formed report per capability. @throws SettlementError INVALID_INPUT. */
export function validateCapabilityMatrix(m: unknown): CapabilityMatrix {
  if (!isObj(m) || Object.keys(m).length !== CAPABILITIES.length) return bad('capability matrix must list every capability once');
  return Object.freeze(Object.fromEntries(CAPABILITIES.map((c) => [c, report(c, m[c])]))) as CapabilityMatrix;
}

/** @throws SettlementError INVALID_INPUT (unknown items, an item both hidden and public, forbidden wording). */
export function validateGuarantees(g: unknown): PrivacyGuarantees {
  if (!isObj(g) || !OPERATIONS.includes(g['operation'] as Operation) || !SUBMISSION_MODES.includes(g['submission'] as SubmissionMode)) return bad('guarantees malformed');
  const hidden = list(g['hiddenOnChain'], DATA_ITEMS, 'hiddenOnChain');
  const pub = list(g['publiclyObservable'], DATA_ITEMS, 'publiclyObservable');
  if (hidden.some((i) => pub.includes(i))) bad('an item cannot be both hidden and publicly observable');
  const visibleTo = denseArray(g['visibleTo'], 'visibleTo');
  const assumptions = denseArray(g['assumptions'], 'assumptions');
  if (assumptions.length === 0) return bad('guarantees need assumptions');
  const parties: readonly Observer[] = [...EXTERNAL_PARTIES, 'recipient'];
  const atRest = g['atRest'];
  return Object.freeze({
    operation: g['operation'] as Operation, submission: g['submission'] as SubmissionMode, hiddenOnChain: hidden, publiclyObservable: pub,
    visibleTo: Object.freeze(visibleTo.map((v) => {
      if (!isObj(v) || !parties.includes(v['party'] as Observer)) return bad('visibleTo party');
      return Object.freeze({ party: v['party'] as Observer, items: list(v['items'], DATA_ITEMS, 'visibleTo items') });
    })),
    assumptions: Object.freeze(assumptions.map(assertNoForbiddenClaims)),
    ...(atRest === undefined ? {} : { atRest: atRestOf(atRest) }),
  });
}

function atRestOf(raw: unknown): NonNullable<PrivacyGuarantees['atRest']> {
  const seen = new Set<LocalObserver>();
  return Object.freeze(denseArray(raw, 'atRest').map((v) => {
    if (!isObj(v) || !LOCAL_OBSERVERS.includes(v['party'] as LocalObserver) || seen.has(v['party'] as LocalObserver)) return bad('atRest party');
    const party = v['party'] as LocalObserver;
    seen.add(party);
    const items = list(v['items'], DATA_ITEMS, 'atRest items');
    if (items.length === 0) bad('atRest items must not be empty');
    return Object.freeze({ party, items });
  }));
}

/**
 * The only way to reach a capability: chain checks, a valid matrix, status gate, explicit acknowledgement of every
 * external service, and method presence.
 * @param acknowledged External parties the user has been shown and accepted for this operation.
 * @throws SettlementError MAINNET_REFUSED, CHAIN_NOT_ALLOWED, PROVIDER_CHAIN_UNSUPPORTED, INVALID_INPUT,
 *   CAPABILITY_UNSUPPORTED, CAPABILITY_BLOCKED, CONSENT_REQUIRED.
 */
export function requireCapability(provider: SettlementProvider, chainId: number, capability: Capability, acknowledged: readonly ExternalParty[] = []): CapabilityReport {
  assertChainAllowed(chainId);
  denseArray(acknowledged, 'acknowledged');
  if (!validateDescriptor(provider.descriptor).chainIds.includes(chainId)) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider does not support chain ${String(chainId)}`);
  if (!CAPABILITIES.includes(capability)) bad('unknown capability');
  const r = validateCapabilityMatrix(provider.capabilities(chainId))[capability];
  if (r.status === 'unsupported') fail('CAPABILITY_UNSUPPORTED', `${capability} is not supported by this provider`);
  if (r.status === 'blocked') fail('CAPABILITY_BLOCKED', `${capability} is blocked`);
  const missing = r.externalServices.filter((s) => !acknowledged.includes(s));
  if (r.status === 'requires-external-service' && missing.length > 0) fail('CONSENT_REQUIRED', `${capability} needs acknowledgement of: ${missing.join(', ')}`);
  const method = CAPABILITY_METHOD[capability];
  if (method !== null && typeof provider[method] !== 'function') fail('CAPABILITY_UNSUPPORTED', `${capability} is reported but not implemented`);
  return r;
}

/**
 * {@link requireCapability} for the operation and for the submission mode, plus the operation's own mode list.
 * @throws SettlementError as requireCapability; CAPABILITY_UNSUPPORTED when the operation does not accept `submission`.
 */
export function requireOperation(provider: SettlementProvider, chainId: number, operation: Operation, submission: SubmissionMode, acknowledged: readonly ExternalParty[] = []): CapabilityReport {
  if (!OPERATIONS.includes(operation)) bad('not an operation');
  const r = requireCapability(provider, chainId, operation, acknowledged);
  if (!r.submissionModes.includes(submission)) fail('CAPABILITY_UNSUPPORTED', `${operation} does not accept ${String(submission)}`);
  requireCapability(provider, chainId, submission, acknowledged);
  return r;
}

const STEP_KINDS: readonly PreparedStep['kind'][] = ['evm-transaction', 'proof', 'signature', 'message'];

/**
 * Binds a provider's prepared operation to the intent the user reviewed: digest, operation, submission mode, fee
 * asset and gross amount, a complete conserving fee disclosure (plus a `broadcaster` component when relayed),
 * consistent guarantees and described steps. The intent itself must be valid and unexpired.
 * @throws SettlementError INVALID_INPUT, AMOUNT_*, FEE_DISCLOSURE_INCOMPLETE, FEE_CONSERVATION, QUOTE_EXPIRED.
 */
export function assertPreparedOperation(p: unknown, raw: SettlementIntent, digest: string, descriptor: ProviderDescriptor, nowSeconds: number): PreparedOperation {
  const intent = validateIntent(raw);
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds >= intent.expiresAt) fail('QUOTE_EXPIRED', 'intent has expired');
  if (!isObj(p) || p['intentDigest'] !== digest || p['operation'] !== intent.operation || p['submission'] !== intent.submission) {
    return bad('prepared operation is not bound to the intent');
  }
  const required: FeeKind[] = [...descriptor.requiredFeeKinds[intent.operation], ...(intent.submission === 'relayed-submission' ? (['broadcaster'] as const) : [])];
  const fees = assertDisclosureComplete(p['fees'] as FeeDisclosure, required, nowSeconds);
  if (fees.asset.id !== intent.asset || fees.grossAmount !== intent.amount) fail('FEE_CONSERVATION', 'fee disclosure does not match the intent asset and amount');
  const guarantees = validateGuarantees(p['guarantees']);
  if (guarantees.operation !== intent.operation || guarantees.submission !== intent.submission) bad('guarantees do not match the operation');
  const steps = denseArray(p['steps'], 'steps');
  if (steps.length === 0) return bad('prepared operation has no steps');
  const data = p['providerData'];
  if (!isObj(data) || Object.values(data).some((v) => typeof v !== 'string')) bad('providerData must map strings to strings');
  return Object.freeze({
    intentDigest: digest, operation: intent.operation, submission: intent.submission, fees, guarantees,
    steps: Object.freeze(steps.map((s) => {
      if (!isObj(s) || !STEP_KINDS.includes(s['kind'] as PreparedStep['kind'])) return bad('step kind');
      return Object.freeze({ kind: s['kind'] as PreparedStep['kind'], description: assertNoForbiddenClaims(s['description']) });
    })),
    providerData: Object.freeze({ ...(data as Record<string, string>) }),
  });
}
