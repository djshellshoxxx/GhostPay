import {
  CAPABILITIES, LOCAL_CHAIN_ID, OPERATIONS, PRE_SUBMISSION_STATES, SETTLEMENT_STATES, SettlementGuard, UINT120_MAX, assertAmountInBounds, assertBoundActivation,
  assertDisclosureComplete, assertEligible, assertPreparedOperation, assertQuoteUnchanged, canonicalRecipientAddress, eligibilityRequirement, fail,
  feeFromBps, intentContentKey, intentDigest, isSettlementError, requireOperation, resolveAsset, validateDescriptor, validateIntent,
  type AbandonEvidence, type ApprovalVerifier, type AssetEntry, type BalanceReport, type Capability, type CapabilityMatrix, type CapabilityReport,
  type CapabilityStatus, type EligibilityResult, type ExternalParty, type FeeAsset, type FeeComponent, type FeeDisclosure, type FeeKind,
  type IntentJournalPort, type JournalPayloadSource, type JournalRecord, type NetworkPolicy, type Operation, type OwnerApprovalRecord, type PreparedOperation, type PreparedStep,
  type PrivacyGuarantees, type ProviderAvailability, type ProviderDescriptor, type RecoveryRequirement, type RevertedReplayableAbandonEvidence, type SettlementIntent,
  type SettlementProvider, type SettlementState, type SubmissionMode, type TransitionOptions,
} from '@ghostpay/settlement-provider';
import { decodeEventLog, isAddress, keccak256 } from 'viem';
import { decodeRailgunAddressFor } from './address.js';
import type { Sha256Port } from './artifacts.js';
import { checkShieldTx, checkTransact, type TransactRules } from './calldata.js';
import {
  NULLIFIED_TOPIC, SHIELD_TOPIC, decodeShieldLog, decodeUnshieldLog, estimateGasFrom, railgunViewAbi, readAllowance, readLogs, readNullifierSpent, readReceipt,
  readTransaction, rpc, transactEffects,
} from './chain.js';
import { railgunDeploymentDigest, validateDeployment, verifyDeployment, type DeploymentCheck, type RailgunDeployment } from './deployment.js';
import { TXT, guaranteeFor, spendParties } from './disclosures.js';
import { RailgunSettlementError, isRailgunError, rgFail, type RailgunErrorReason } from './errors.js';
import {
  checkBalances, checkBroadcasterQuote, checkGas, checkPoiLists, checkProved, checkShield, checkStatus, type BroadcasterQuote, type ChainReader,
  type ChainReceipt, type GasEstimate, type ProofVerifier, type RailgunBroadcasterPort, type RailgunEnginePort, type UnsignedEvmTransaction,
} from './port.js';
import { assertPoseidonVectors } from './poseidon.js';
import {
  RAILGUN_RECOVERY_REQUIREMENTS, assertRailgunSpendSafeguards, checkInventoryCompleteness, intentClass, isVerifiedInventory, nextInventoryFrom, railgunWalletFingerprint,
  recoveryFail, type InventoryIntent, type JournalCoverage, type JournalView, type LocalEngineState, type RailgunRecoveryInventory, type RestorePhase,
  type SpendSafeguardPolicy, type VerifiedBackupConfirmation, type VerifiedRailgunInventory,
} from './recovery/index.js';
import { address, isObj, seconds, type Hex } from './util.js';
import { verifyTransactChainState, verifyTransactProof } from './verify.js';
import { assertVerifierKnownAnswers } from './verifier-kat.js';

export const RAILGUN_PROVIDER_ID = 'railgun-v2';
export const RAILGUN_PROVIDER_VERSION = '0.2.0';
/** Gas bound added for the ERC-20 `approve` of a deposit (standard ERC-20 approve is far below this). */
export const APPROVAL_GAS_BOUND = 100_000n;
const QUOTE_TTL_SECONDS = 300;
const NATIVE: FeeAsset = Object.freeze({ id: 'native', symbol: 'tETH', decimals: 18 });

/** Context bound to every sealed journal payload (R1, RG-INFO-01): seal it as associated data and check it on open. */
export interface SealContext {
  readonly intentDigest: string;
  /** Journal record version the payload is written with. */
  readonly version: number;
  /** Journal state the payload is written with. */
  readonly state: SettlementState;
}

/**
 * What the integration reads for the spend gate (`assertRailgunSpendSafeguards`, R1 RG-REC-02). The provider adds the
 * validated journal view of EVERY record (released ones included) and its record count (R1-INT, RG-REC-01).
 */
export interface RailgunRecoveryState {
  /**
   * From `decodeInventory` in this process. Its wallet fingerprint must equal the pinned wallet. Re-export it after
   * every journal write (intents from {@link RailgunSettlementProvider.recoveryBindings}): a watched or pending record
   * missing from it, or a live record count below its `journalRecordCount`, blocks spends (INVENTORY_INCOMPLETE).
   */
  readonly inventory: VerifiedRailgunInventory;
  /** R1-INT (RG-REC-03): a branded confirmation (`confirmRailgunBackup`, a restore report or `decodeBackupConfirmation`). */
  readonly backupConfirmation: VerifiedBackupConfirmation | null;
  /**
   * Local engine state for the deployment chain, read just now. R1-INT (RG-REC-03/04): it must carry
   * `walletFingerprint` (of the engine's loaded wallet) and `scannedFromBlock`, or the gate refuses.
   */
  readonly local: LocalEngineState;
  readonly restorePhase: RestorePhase | null;
  readonly policy?: SpendSafeguardPolicy;
  readonly deploymentBlocks?: Readonly<Record<number, number>>;
}

/** Watchdog timeouts in milliseconds for port calls (R1, W5: a prover blocked by CSP must not hang forever). */
export interface PortTimeouts {
  /** Every short engine, broadcaster and seal/open call. */
  readonly call: number;
  readonly sync: number;
  readonly prove: number;
  /** The injected proof verifier. */
  readonly verify: number;
}
export const DEFAULT_PORT_TIMEOUTS: PortTimeouts = Object.freeze({ call: 30_000, sync: 900_000, prove: 600_000, verify: 120_000 });

export interface RailgunProviderOptions {
  /** The single deployment this instance serves. Re-validated by the factory (R1, W1c D1b / W6-05). */
  readonly deployment: RailgunDeployment;
  /** Chain and asset allowlist (settlement-provider `createNetworkPolicy`). Off 31337 assets must be owner-approved. */
  readonly policy: NetworkPolicy;
  readonly port: RailgunEnginePort;
  readonly reader: ChainReader;
  /** Trusted Groth16 verifier (e.g. snarkjs `groth16.verify`). Known-answer tested by the factory; every spend proof goes through it. */
  readonly verifier: ProofVerifier;
  readonly journal: IntentJournalPort;
  /** Encrypts the journal payload (nullifiers, tx digests) with `ctx` as associated data. `open` reverses it and MUST refuse another `ctx`. */
  readonly seal: (plain: Uint8Array, ctx: SealContext) => Promise<Uint8Array>;
  readonly open: (sealed: Uint8Array, ctx: SealContext) => Promise<Uint8Array>;
  /**
   * The wallet this instance may spend from (R1, W6-CRYPTO-02 / RG-REC-03): its 127-character `0zk1…` address, or its
   * recovery fingerprint (`railgunWalletFingerprint`, `sha256:…`). Every authorize compares the engine's wallet with it.
   */
  readonly expectedWallet: string;
  /** 16..256 bytes known only to this wallet (e.g. derived from the vault key): keys the duplicate-payment guard (`intentContentKey`). */
  readonly contentKeySecret: Uint8Array;
  /** Required when a spend (private-transfer or withdrawal) is offered: the spend gate input, read before every spend. */
  readonly recoveryState?: () => Promise<RailgunRecoveryState>;
  /** Owner approval record; without one `authorize` refuses (PROVIDER_DISABLED). It must name `deploymentDigest`. */
  readonly approval?: OwnerApprovalRecord;
  /** Authenticates the approval record. REQUIRED off the local chain: without it activation is refused (fail closed). */
  readonly approvalVerifier?: ApprovalVerifier;
  /** Upstream Waku broadcaster client. Without it relayed submission is unsupported; it is never a fallback. */
  readonly broadcaster?: RailgunBroadcasterPort;
  /** Operations to offer (default deposit, private-transfer, withdrawal). */
  readonly operations?: readonly Operation[];
  /** Upper bound for a broadcaster fee, bps of the amount (EP-RG-5; default 100). */
  readonly maxBroadcasterFeeBps?: number;
  readonly eligibilityMaxAgeSeconds?: number;
  /** Largest age of the engine's Private POI refresh (default 600 s). */
  readonly poiMaxAgeSeconds?: number;
  readonly timeouts?: Partial<PortTimeouts>;
  readonly clock?: () => number;
  readonly subtle?: Sha256Port | null;
}

export interface ProgressEvent {
  readonly phase: 'sync' | 'prove';
  readonly fraction: number;
}
export interface AuthorizeContext {
  /** Public address that signs and pays gas. Required for self-submission (also the simulation and estimation origin). */
  readonly from?: string;
  /** External parties the user explicitly acknowledged (settlement-provider consent rule). Checked before any external contact. */
  readonly acknowledged?: readonly ExternalParty[];
  /**
   * The prepared operation the user reviewed (R1, W6-08). Required. Authorization refuses (QUOTE_CHANGED) when the fresh
   * quote differs in any fee term, amount, deployment or broadcaster term, or would extend the reviewed expiry.
   */
  readonly reviewed?: PreparedOperation;
  readonly signal?: AbortSignal;
  readonly onProgress?: (e: ProgressEvent) => void;
}
export interface AuthorizedSubmission {
  readonly intentDigest: string;
  readonly journalVersion: number;
  readonly operation: Operation;
  readonly submission: SubmissionMode;
  /** Unsigned. Self-submission: sign and send in order with the user's wallet. Relayed: hand to the upstream broadcaster client. */
  readonly transactions: readonly UnsignedEvmTransaction[];
  /** The authorized fee terms: covered by the reviewed ones, expiry no later than the reviewed one. */
  readonly fees: FeeDisclosure;
}
/**
 * `confirmed`: included and at the pinned depth; NOT delivered (the recipient's scan is not observed, W6-CRYPTO-01).
 * `fee-discrepancy`: final, but the on-chain fee or net amount differs from the disclosure (W6-CRYPTO-04).
 * `needs-scan`: evidence cannot be attributed to this intent, or its notes were spent elsewhere; rescan.
 */
export type ReconcileStatus = 'not-submitted' | 'pending' | 'included' | 'confirmed' | 'fee-discrepancy' | 'failed' | 'abandoned' | 'needs-scan';
export type ReconcileEvidence =
  | 'none' | 'receipt' | 'receipt-not-bound' | 'reverted-not-final' | 'reverted-replayable' | 'nullifier-spent' | 'no-receipt' | 'log-range-too-large';
export type FeeCheck = 'match' | 'discrepancy' | 'not-applicable';
export interface ReconcileResult {
  readonly intentDigest: string;
  readonly status: ReconcileStatus;
  readonly state: SettlementState;
  readonly journalVersion: number;
  readonly evidence: ReconcileEvidence;
  /** `provider.abandon` can record chain evidence for this submitted intent now. */
  readonly abandonable: boolean;
  readonly feeCheck: FeeCheck;
  /**
   * R2 (REG-08/08b): present (true) when the search for this deposit's Shield log could not finish (`log-range-too-large`:
   * range beyond the scan cap, or too dense) and the submission is `minConfirmations` deep. `abandonable` stays false;
   * `provider.abandon` with `acknowledgeIncompleteSearch: true` then records the user's acknowledgement instead of the
   * missing evidence, and the intent stays watched for late inclusion.
   */
  readonly acknowledgedAbandonable?: true;
}

/** `provider.abandon` request (R1, W6-04; R2, REG-08). */
export interface AbandonRequest {
  readonly intentDigest: string;
  readonly txHashes?: readonly string[];
  readonly userAcknowledged: true;
  /**
   * R2 (REG-08/08b): the user acknowledges that the Shield-log search for this deposit could not finish (range beyond
   * the scan cap, or too dense), so a landed shield cannot be ruled out. Recorded as `searchIncomplete` evidence.
   */
  readonly acknowledgeIncompleteSearch?: true;
}

/** `provider.release` request (R2, REG-09/04b). */
export interface ReleaseRequest {
  readonly intentDigest: string;
  /** The user acknowledges that the same payment (same recipient, asset and amount) can then be authorized again. */
  readonly userAcknowledged: true;
}

/** `provider.repairJournalPayload` request and result (R2, REG-04/04b). */
export interface JournalRepairRequest {
  readonly intentDigest: string;
  readonly userAcknowledged: true;
}
export interface JournalRepairResult {
  readonly intentDigest: string;
  readonly journalVersion: number;
  /** False when the payload was readable already (nothing written). */
  readonly repaired: boolean;
}

/**
 * R2 (REG-04): what `applyReconciliation` needs from a journal guard. `provider.journalGuard()` returns one that re-seals
 * this provider's own payload for every step; the `payload` argument is checked for type and otherwise ignored, so a
 * caller can neither write foreign bytes nor leave a payload sealed for another version.
 */
export interface RailgunJournalGuard {
  advanceTo(intentDigest: string, expectedVersion: number, to: SettlementState, payload: JournalPayloadSource, opts?: TransitionOptions): Promise<JournalRecord>;
}

/** Options of {@link RailgunSettlementProvider.recoveryBindings} (R2, REG-4). */
export interface RecoveryBindingsOptions {
  /**
   * The last inventory stored for this wallet (`decodeInventory`). With it the bindings carry `nextInventory`, built by
   * the recovery module's `nextInventoryFrom(previous, bindings)`: intents of `previous` that this journal lost or holds
   * in an earlier state are kept, the record count is never lowered while lost and `lost` coverage is sticky.
   */
  readonly previous?: VerifiedRailgunInventory | null;
  /**
   * R2 integration: a full scan of the deployment chain the integration finished (highest block, Unix seconds), merged
   * into `nextInventory`'s chain record. Needs `previous` (INVALID_INPUT otherwise). Omitted or null: keep the recorded one.
   */
  readonly lastFullScan?: { readonly block: number; readonly at: number } | null;
}

/**
 * What the recovery module needs from this provider (R1-INT; worker C's integration notes): pass `journal`,
 * `railgunProxies` and `minConfirmations` to `restoreRailgunWallet`. R2 integration: `chainId`, `journal`,
 * `journalRecordCount`, `intents` and `ownActivity` always describe the LIVE journal only, so the bindings are a recovery
 * `InventoryUpdate` as they are (`nextInventoryFrom(previous, bindings)`, `acceptJournalLoss({ update: bindings })`).
 * Never build the next inventory from them alone: store `nextInventory` (from `recoveryBindings({ previous })`).
 */
export interface RailgunRecoveryBindings {
  /** R2 integration: the deployment chain (`InventoryUpdate.chainId`). */
  readonly chainId: number;
  /** Every journal record, released ones included, validated: restore `journal` (RG-REC-01). */
  readonly journal: readonly JournalView[];
  /** Live record count, `journal.length`: the gate's and the update's `journalRecordCount` (RG-REC-01). */
  readonly journalRecordCount: number;
  /**
   * Inventory intents of every live record that is not final (before submission, may be on chain, or abandoned after
   * submission and watched), with the recorded `txKeccak`, the deposit `npk`, the spend nullifiers and, once a bound
   * receipt was reconciled, its `txHash` and `includedBlock` (W6-03, RG-REC-06). Final records are left out.
   */
  readonly intents: readonly InventoryIntent[];
  /** `{ [deployment.chainId]: deployment.proxy }`: restore `railgunProxies` (W6-03). */
  readonly railgunProxies: Readonly<Record<number, string>>;
  /** `{ [deployment.chainId]: deployment.minConfirmations }`: restore `minConfirmations` (W6-10). */
  readonly minConfirmations: Readonly<Record<number, number>>;
  /**
   * Lowest and highest included block of this wallet's own reconciled intents on the deployment chain, or null. Merge
   * it into the inventory chain record (`firstActivityBlock`, `lastActivityBlock`) with the wallet's other activity.
   */
  readonly ownActivity: { readonly firstBlock: number; readonly lastBlock: number } | null;
  /**
   * R2 (REG-4): `nextInventory.journalCoverage`: `lost` when `previous` was lost, lists a not-final intent this journal
   * does not hold or holds before submission after `previous` saw it submitted, or recorded more records (the journal
   * was lost, replaced or rolled back). Sticky. `complete` without `previous`.
   */
  readonly journalCoverage: JournalCoverage;
  /** R2 (REG-4): sorted digests of `previous` intents `nextInventory` keeps in their `previous` state (lost or rolled back here). */
  readonly carriedForward: readonly string[];
  /**
   * R2 integration (REG-4): `nextInventoryFrom(previous, { ...bindings, lastFullScan })`, the inventory to encode, store and
   * decode next; null without `previous`. Built, not verified.
   */
  readonly nextInventory: RailgunRecoveryInventory | null;
}

export interface RailgunSettlementProvider extends SettlementProvider {
  readonly deployment: RailgunDeployment;
  /** `railgunDeploymentDigest(deployment)`: what an owner approval record must name. */
  readonly deploymentDigest: string;
  /**
   * Checks activation and consent (before any external contact), the reviewed quote, the engine wallet pin, eligibility,
   * balance and the recovery spend gate; records `authorized`; has the port populate (and prove) the transaction;
   * validates calldata, gas, proof and chain state; re-checks activation and expiry; records `submitted` BEFORE the
   * unsigned transaction leaves this function. A second call for the same intent is DUPLICATE_AUTHORIZATION.
   */
  authorize(intent: SettlementIntent, ctx?: AuthorizeContext): Promise<AuthorizedSubmission>;
  /** Reads chain evidence bound to this intent and advances the journal. Required before any retry. */
  reconcile(q: { readonly intentDigest: string; readonly txHash?: string }): Promise<ReconcileResult>;
  /**
   * Gives up an intent (R1, W6-04). Before submission: always. After submission: only with chain evidence (no receipt
   * for `txHashes`, no Shield log for the note, nullifiers unspent, at least `minConfirmations` blocks after submission)
   * and `userAcknowledged`; the intent stays watched for late inclusion. R1-INT: a spend whose own bound transaction
   * reverted at depth with its nullifiers unspent may also be abandoned (`reverted-replayable`); a retry must then spend
   * one of the same notes (`RETRY_NOT_EXCLUSIVE`).
   */
  abandon(q: AbandonRequest): Promise<ReconcileResult>;
  /**
   * R1-INT: journal view, inventory intents, proxy and finality depth for the recovery module. R2 (REG-4, integration):
   * pass the last stored inventory as `previous` and store the returned `nextInventory`; the live fields are a recovery
   * `InventoryUpdate` as they are.
   */
  recoveryBindings(opts?: RecoveryBindingsOptions): Promise<RailgunRecoveryBindings>;
  /**
   * R2 (REG-09, REG-04b): releases a final record (confirmed, failed, expired, or abandoned before submission) with its
   * payload re-sealed for the released version, so that the same payment can be authorized again. Needs the user's
   * acknowledgement. Refuses (RECONCILIATION_REQUIRED) for a record that may be on chain or is watched.
   */
  release(q: ReleaseRequest): Promise<ReconcileResult>;
  /** R2 (REG-04): a re-sealing journal guard for `applyReconciliation` (recovery module). */
  journalGuard(): RailgunJournalGuard;
  /**
   * R2 (REG-04/04b): recovery path for a record whose payload a byte-reusing guard write left sealed for an EARLIER
   * version of the same intent (reads fail closed with INVALID_INPUT "journal payload unreadable"). Opens it with the
   * context of one of the previous versions of the same intent (never another intent's) and re-seals it in place. A
   * record that may be on chain accepts only a payload written at or after submission. Needs the user's acknowledgement.
   */
  repairJournalPayload(q: JournalRepairRequest): Promise<JournalRepairResult>;
}

// ---------------------------------------------------------------------------------------------------------------

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const DEFAULT_OPS: readonly Operation[] = ['deposit', 'private-transfer', 'withdrawal'];
/** providerData keys an authorization must not change against the reviewed quote. */
const BOUND_KEYS = ['deploymentId', 'deploymentStatus', 'proxy', 'shieldFeeBps', 'unshieldFeeBps', 'broadcaster', 'minGasPrice'] as const;
const strictChecksum = (a: string): boolean => isAddress(a, { strict: true });
const HASH = /^0x[0-9a-f]{64}$/;
const DIGITS = /^[0-9]{1,78}$/;

interface Quote {
  readonly intent: SettlementIntent;
  readonly asset: AssetEntry;
  readonly prepared: PreparedOperation;
  readonly gas: GasEstimate;
  readonly broadcaster: BroadcasterQuote | null;
  readonly check: DeploymentCheck;
}

/** Sealed journal payload, version 2 (R1). Integers are decimal strings. */
interface JournalPayload {
  readonly v: 2;
  readonly op: Operation;
  readonly tree: number;
  readonly nullifiers: readonly Hex[];
  readonly npk: Hex | null;
  /** keccak256 of the calldata of every transaction handed out (W6-03 binding). */
  readonly txKeccak: readonly Hex[];
  /** Head block when `submitted` was recorded (abandon evidence, deposit log search). */
  readonly submittedAtBlock: string | null;
  /** Self-submission: the address that must have sent the transaction. */
  readonly submitter: Hex | null;
  /** Deposit/withdrawal: the disclosed net amount and protocol fee (W6-CRYPTO-04). */
  readonly expected: { readonly net: string; readonly fee: string; readonly to: Hex | null } | null;
  readonly feeCheck: FeeCheck | null;
  /** R1-INT (RG-REC-06): hash of the bound receipt reconcile attributed to this intent (absent in older payloads). */
  readonly txHash?: Hex | null;
  /** R1-INT (RG-REC-06): its block while the intent is included or confirmed, as a decimal string. */
  readonly includedBlock?: string | null;
  /** R2 (REG-03): spends: the output commitments of the handed-out transaction (absent in older payloads). */
  readonly commitments?: readonly Hex[];
}

function validPayload(p: unknown): p is JournalPayload {
  if (!isObj(p)) return false;
  const { v, op, tree, nullifiers, npk, txKeccak, submittedAtBlock, submitter, expected, feeCheck, txHash, includedBlock, commitments } = p;
  const hashes = (x: unknown): boolean => Array.isArray(x) && x.length <= 64 && x.every((h) => typeof h === 'string' && HASH.test(h));
  const exp = expected === null || (isObj(expected) && typeof expected['net'] === 'string' && DIGITS.test(expected['net']) && typeof expected['fee'] === 'string' &&
    DIGITS.test(expected['fee']) && (expected['to'] === null || (typeof expected['to'] === 'string' && /^0x[0-9a-f]{40}$/.test(expected['to']))));
  return v === 2 && OPERATIONS.includes(op as Operation) && typeof tree === 'number' && Number.isSafeInteger(tree) && tree >= 0 && hashes(nullifiers) && hashes(txKeccak) &&
    (npk === null || (typeof npk === 'string' && HASH.test(npk))) && (submittedAtBlock === null || (typeof submittedAtBlock === 'string' && DIGITS.test(submittedAtBlock))) &&
    (submitter === null || (typeof submitter === 'string' && /^0x[0-9a-f]{40}$/.test(submitter))) && exp &&
    (feeCheck === null || feeCheck === 'match' || feeCheck === 'discrepancy' || feeCheck === 'not-applicable') &&
    (txHash === undefined || txHash === null || (typeof txHash === 'string' && HASH.test(txHash))) &&
    (includedBlock === undefined || includedBlock === null || (typeof includedBlock === 'string' && DIGITS.test(includedBlock))) &&
    (commitments === undefined || hashes(commitments));
}

/**
 * Runs one port call under a watchdog (R1, W5): the call gets an AbortSignal that fires on `parent` abort or after `ms`;
 * on timeout the call is abandoned with PORT_TIMEOUT. Any other failure becomes `reason` with a fixed message: an
 * untrusted port cannot choose the error code or message. `trusted` (integration callbacks: journal, recovery state)
 * lets their settlement errors through unchanged.
 */
async function timed<T>(f: (signal: AbortSignal) => Promise<T>, ms: number, parent: AbortSignal | undefined, reason: RailgunErrorReason, trusted = false): Promise<T> {
  const ac = new AbortController();
  const onAbort = (): void => ac.abort();
  if (parent?.aborted === true) ac.abort();
  else parent?.addEventListener('abort', onAbort, { once: true });
  const timeout = new RailgunSettlementError('PORT_TIMEOUT', 'RAILGUN port call timed out');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(timeout);
    }, ms);
  });
  try {
    return await Promise.race([f(ac.signal), watchdog]);
  } catch (e) {
    if (e === timeout || (trusted && isSettlementError(e))) throw e;
    return rgFail(reason, 'RAILGUN port call failed');
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onAbort);
  }
}

const isTimeout = (e: unknown): boolean => isRailgunError(e) && e.reason === 'PORT_TIMEOUT';

/**
 * R2 (REG-07, W6-CRYPTO-03, R1-VERIFIER-KAT): reads every option exactly once (one destructuring) and returns the frozen
 * copy the provider uses from then on. The known-answer test runs on the same verifier function every spend uses, and
 * replacing or proxying an option after construction has no effect (owner approval included: a revoked approval needs
 * a new provider instance). Policy and approval are copied one level deep. A deliberately stateful verifier (honest for
 * the known-answer test only) is not detectable by any known-answer test: the verifier remains a trusted input.
 */
function snapshotOptions(raw: RailgunProviderOptions): RailgunProviderOptions {
  const {
    deployment, policy, port, reader, verifier, journal, seal, open, expectedWallet, contentKeySecret, recoveryState, approval, approvalVerifier, broadcaster,
    operations, maxBroadcasterFeeBps, eligibilityMaxAgeSeconds, poiMaxAgeSeconds, timeouts, clock, subtle,
  } = raw;
  // The verifier itself is judged by the known-answer test (VERIFIER_KAT_FAILED), not by type.
  if (typeof seal !== 'function' || typeof open !== 'function') fail('INVALID_INPUT', 'seal and open must be functions');
  if (!isObj(port) || !isObj(reader) || !isObj(journal)) fail('INVALID_INPUT', 'port, reader and journal must be objects');
  if (clock !== undefined && typeof clock !== 'function') fail('INVALID_INPUT', 'clock must be a function');
  if (recoveryState !== undefined && typeof recoveryState !== 'function') fail('INVALID_INPUT', 'recoveryState must be a function');
  if (broadcaster !== undefined && !isObj(broadcaster)) fail('INVALID_INPUT', 'broadcaster must be an object');
  if (!isObj(policy)) return fail('INVALID_INPUT', 'policy must be a network policy');
  const { chainIds, assets } = policy;
  if (!Array.isArray(chainIds) || !Array.isArray(assets)) return fail('INVALID_INPUT', 'policy must be a network policy');
  const policyCopy: NetworkPolicy = Object.freeze({
    chainIds: Object.freeze([...(chainIds as number[])]), assets: Object.freeze((assets as AssetEntry[]).map((a) => (isObj(a) ? Object.freeze({ ...a }) : a))),
  });
  let approvalCopy = approval;
  if (isObj(approval)) {
    const { chainIds: ac, ...rest } = approval;
    approvalCopy = Object.freeze({ ...rest, ...(ac === undefined ? {} : { chainIds: Array.isArray(ac) ? Object.freeze([...(ac as number[])]) : ac }) }) as OwnerApprovalRecord;
  }
  return Object.freeze({
    deployment, policy: policyCopy, port, reader, verifier, journal, seal, open, expectedWallet, contentKeySecret,
    ...(recoveryState === undefined ? {} : { recoveryState }), ...(approvalCopy === undefined ? {} : { approval: approvalCopy }),
    ...(approvalVerifier === undefined ? {} : { approvalVerifier }), ...(broadcaster === undefined ? {} : { broadcaster }),
    ...(operations === undefined ? {} : { operations: Array.isArray(operations) ? Object.freeze([...(operations as Operation[])]) : operations }),
    ...(maxBroadcasterFeeBps === undefined ? {} : { maxBroadcasterFeeBps }), ...(eligibilityMaxAgeSeconds === undefined ? {} : { eligibilityMaxAgeSeconds }),
    ...(poiMaxAgeSeconds === undefined ? {} : { poiMaxAgeSeconds }), ...(timeouts === undefined ? {} : { timeouts: isObj(timeouts) ? Object.freeze({ ...timeouts }) : timeouts }),
    ...(clock === undefined ? {} : { clock }), ...(subtle === undefined ? {} : { subtle }),
  });
}

/** Most candidate transactions one log search reads before it reports the evidence unavailable (R2, REG-06/REG-03). */
const MAX_LOG_CANDIDATES = 32;
/** Previous versions `repairJournalPayload` tries (R2, REG-04/04b): a reconciliation path plus a release stays below it. */
const REPAIR_WINDOW = 8;

/**
 * R2 (REG-02): the payment content behind the duplicate-payment key (`intentContentKey`). The recipient is reduced to
 * its identity (a 0zk address to its master public key, whatever network encoding or viewing key it carries; a 0x
 * address to lowercase, EIP-55 checked when mixed case) and the submission mode is fixed, so re-encoding the payee or
 * switching between self- and relayed submission is the same payment. Keyed on the master public key only: stricter
 * than (master, viewing) key, so a payee cannot escape the retry rule with another viewing key.
 * @throws SettlementError {@link validateIntent} codes; RailgunSettlementError RECIPIENT_INVALID, ADDRESS_INVALID.
 */
export function railgunContentIntent(intent: SettlementIntent): SettlementIntent {
  const i = validateIntent(intent);
  let recipient: string;
  if (i.operation === 'withdrawal') {
    try {
      recipient = canonicalRecipientAddress(i.recipient, strictChecksum);
    } catch {
      return rgFail('RECIPIENT_INVALID', 'withdrawal recipient must be a lowercase or correctly checksummed 0x address, not zero');
    }
  } else {
    recipient = `railgun-mpk:${decodeRailgunAddressFor(i.recipient, i.chainId).masterPublicKey.toString(16).padStart(64, '0')}`;
  }
  return Object.freeze({ ...i, submission: 'self-submission', recipient });
}

/**
 * Builds the RAILGUN settlement provider for one pinned deployment. Disabled by default: `authorize` needs a bound,
 * authenticated owner approval record; quotes (`prepare*`) are read-only. R1 (breaking): async, because it re-validates
 * the deployment, runs the verifier known-answer test and computes the deployment digest before returning.
 * @throws SettlementError INVALID_INPUT, MAINNET_REFUSED, CHAIN_NOT_ALLOWED, RUNTIME_UNSUPPORTED; RailgunSettlementError
 *   DEPLOYMENT_INVALID, VERIFIER_KAT_FAILED, POSEIDON_VECTOR_MISMATCH.
 */
export async function createRailgunSettlementProvider(options: RailgunProviderOptions): Promise<RailgunSettlementProvider> {
  assertPoseidonVectors();
  if (!isObj(options)) return fail('INVALID_INPUT', 'options must be an object');
  const o = snapshotOptions(options);
  const d = validateDeployment(o.deployment);
  const local = d.chainId === LOCAL_CHAIN_ID;
  const ops: readonly Operation[] = o.operations ?? DEFAULT_OPS;
  if (!Array.isArray(ops) || ops.some((x: Operation) => !DEFAULT_OPS.includes(x)) || new Set(ops).size !== ops.length || ops.length === 0) fail('INVALID_INPUT', 'operations must be a non-empty subset of deposit, private-transfer, withdrawal');
  if (!o.policy.chainIds.includes(d.chainId)) fail('INVALID_INPUT', 'network policy does not allow the deployment chain');
  const maxBrBps = o.maxBroadcasterFeeBps ?? 100;
  if (!Number.isInteger(maxBrBps) || maxBrBps < 0 || maxBrBps > 10_000) fail('INVALID_INPUT', 'maxBroadcasterFeeBps must be 0..10000');
  const maxAge = o.eligibilityMaxAgeSeconds ?? 300;
  const poiMaxAge = o.poiMaxAgeSeconds ?? 600;
  if (!Number.isSafeInteger(poiMaxAge) || poiMaxAge < 1 || poiMaxAge > 86_400) fail('INVALID_INPUT', 'poiMaxAgeSeconds must be 1..86400');
  const T: PortTimeouts = Object.freeze({ ...DEFAULT_PORT_TIMEOUTS, ...(o.timeouts ?? {}) });
  if (Object.values(T).some((ms) => !Number.isSafeInteger(ms) || ms < 1 || ms > 3_600_000)) fail('INVALID_INPUT', 'timeouts must be 1..3600000 ms');
  const spends = ops.includes('private-transfer') || ops.includes('withdrawal');
  if (spends && typeof o.recoveryState !== 'function') fail('INVALID_INPUT', 'recoveryState is required when spends are offered');
  if (o.approvalVerifier !== undefined && typeof o.approvalVerifier !== 'function') fail('INVALID_INPUT', 'approvalVerifier must be a function');
  const secret = o.contentKeySecret;
  if (!(secret instanceof Uint8Array) || secret.length < 16 || secret.length > 256) fail('INVALID_INPUT', 'contentKeySecret must be 16..256 bytes');
  const contentSecret = new Uint8Array(secret);
  let walletPin: string;
  const expectedWallet: unknown = o.expectedWallet;
  try {
    walletPin = typeof expectedWallet === 'string' && /^sha256:[0-9a-f]{64}$/.test(expectedWallet) ? expectedWallet : await railgunWalletFingerprint(expectedWallet as string);
  } catch {
    return fail('INVALID_INPUT', 'expectedWallet must be a 127-character 0zk address or its sha256 fingerprint');
  }
  if (!(expectedWallet as string).startsWith('sha256:')) decodeRailgunAddressFor(expectedWallet, d.chainId);
  // The known-answer test runs under the same watchdog as every spend verification (W5): a hanging verifier fails it.
  await assertVerifierKnownAnswers((vk, s, p) => timed(() => o.verifier(vk, s, p), T.verify, undefined, 'PROOF_INVALID'));
  const deploymentDigest = await railgunDeploymentDigest(d);
  const now = (): number => seconds((o.clock ?? Date.now)());
  const guard = new SettlementGuard(o.journal);
  const relayOffered = !local && o.broadcaster !== undefined;

  const descriptor: ProviderDescriptor = validateDescriptor({
    id: RAILGUN_PROVIDER_ID, family: 'railgun', version: RAILGUN_PROVIDER_VERSION, interfaceVersion: 1, maturity: 'research', enabledByDefault: false,
    chainIds: [d.chainId], maxAmount: UINT120_MAX, eligibilityNotRequiredOn: d.poiRequired ? [] : [d.chainId],
    runtime: ['bigint', 'crypto-random', 'crypto-subtle', 'webassembly'],
    requiredFeeKinds: { deposit: ['protocol-shield'], 'private-transfer': ['protocol-transfer'], withdrawal: ['protocol-unshield'], 'exit-to-origin': [] },
    // R2 (docs item 1): @36bcf5ed is the source the adapter's ABI, selectors and checks were transcribed from (W1 harness
    // pin); the deployed implementation is named by the deployment provenance (Sepolia candidate: upstream @4beb117f).
    provenance: [
      `deployment ${d.id} (${d.status})`, ...d.provenance, 'adapter ABI, selectors and checks transcribed from Railgun-Privacy/contract @36bcf5ed (W1 harness pin)',
      '@railgun-community/wallet 11.3.5, engine 9.9.1 (W1 harness)',
    ],
  });

  const rep = (capability: Capability, status: CapabilityStatus, reason: string, disclosures: string[] = [], externalServices: ExternalParty[] = [], submissionModes: SubmissionMode[] = []): CapabilityReport =>
    ({ capability, status, reason, disclosures, externalServices, submissionModes });
  const spendModes: SubmissionMode[] = relayOffered ? ['self-submission', 'relayed-submission'] : ['self-submission'];
  const spendServices: ExternalParty[] = spendParties(local);
  const spendStatus: CapabilityStatus = local ? 'supported' : 'requires-external-service';
  const spendDisclosures = [...(local ? [TXT.local] : [TXT.poi, TXT.poiAsserted, TXT.poiPending, TXT.indexer, TXT.artifactHost]), TXT.rpcPreSubmit, TXT.confirmed, TXT.atRest];

  const ownMatrix: CapabilityMatrix = Object.freeze({
    deposit: ops.includes('deposit') ? rep('deposit', 'supported', 'Shield an ERC-20 test token into RAILGUN from your public wallet.', [TXT.shield, TXT.shieldFee, TXT.governance, TXT.selfSubmit, TXT.rpcPreSubmit, TXT.confirmed], [], ['self-submission'])
      : rep('deposit', 'unsupported', 'Not offered by this instance.'),
    'private-transfer': ops.includes('private-transfer') ? rep('private-transfer', spendStatus, 'Private transfer to a 0zk address with a locally generated proof.', [...spendDisclosures, TXT.noTransferFee, TXT.recipientSeesSender], spendServices, spendModes)
      : rep('private-transfer', 'unsupported', 'Not offered by this instance.'),
    withdrawal: ops.includes('withdrawal') ? rep('withdrawal', spendStatus, 'Unshield to a public 0x address with a locally generated proof.', [...spendDisclosures, TXT.unshield, TXT.governance], spendServices, spendModes)
      : rep('withdrawal', 'unsupported', 'Not offered by this instance.'),
    'exit-to-origin': rep('exit-to-origin', 'unsupported', 'Unshield-to-origin is not implemented by this adapter.'),
    'balance-read': local ? rep('balance-read', 'supported', 'Balances per POI bucket from the local RAILGUN engine after a scan.', [TXT.rpc, TXT.atRest])
      : rep('balance-read', 'requires-external-service', 'Balances per POI bucket from the local RAILGUN engine after a scan.', [TXT.rpc, TXT.indexer, TXT.poi, TXT.atRest], ['indexer', 'eligibility-service']),
    'eligibility-check': local ? rep('eligibility-check', 'supported', 'No Private POI requirement on the local chain: reports not-required.', [TXT.local])
      : rep('eligibility-check', 'requires-external-service', 'Private POI status from a POI node you configure.', [TXT.poi, TXT.poiAsserted], ['eligibility-service']),
    'self-submission': rep('self-submission', 'supported', 'Your own wallet signs and sends the unsigned transaction.', [TXT.selfSubmit]),
    'relayed-submission': relayOffered ? rep('relayed-submission', 'requires-external-service', 'Upstream Waku broadcaster submits and pays gas for a fee note.', [TXT.broadcaster, TXT.broadcasterQuote], ['broadcaster', 'p2p-network'])
      : rep('relayed-submission', 'unsupported', local ? 'No broadcaster network on the local chain.' : 'No broadcaster client configured.'),
  } satisfies Record<Capability, CapabilityReport>);
  const noneMatrix = Object.freeze(Object.fromEntries(CAPABILITIES.map((c) => [c, rep(c, 'unsupported', 'Chain not served by this provider instance.')]))) as CapabilityMatrix;
  const capabilities = (chainId: number): CapabilityMatrix => (chainId === d.chainId ? ownMatrix : noneMatrix);
  const offered = (op: Operation, mode: SubmissionMode): boolean => {
    const r = ownMatrix[op];
    return r.status !== 'unsupported' && r.status !== 'blocked' && r.submissionModes.includes(mode);
  };
  const guarantees = (op: Operation, mode: SubmissionMode, chainId?: number): PrivacyGuarantees => {
    if (chainId !== undefined && chainId !== d.chainId) return fail('PROVIDER_CHAIN_UNSUPPORTED', `provider instance does not serve chain ${String(chainId)}`);
    if (!OPERATIONS.includes(op) || !offered(op, mode)) return fail('CAPABILITY_UNSUPPORTED', `${String(op)} with ${String(mode)} is not offered`);
    return guaranteeFor(op, mode, local);
  };

  const assetFor = (chainId: number, a: string): AssetEntry => {
    if (chainId !== d.chainId) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider instance does not serve chain ${String(chainId)}`);
    const asset = resolveAsset(o.policy, descriptor, chainId, a);
    if (asset.address === 'native') rgFail('UNSUPPORTED_ASSET_TYPE', 'only ERC-20 assets are supported');
    return asset;
  };
  /** Withdrawal: canonical 0x address, EIP-55 checked when mixed case (R1, W6-06). Others: the 0zk master public key. */
  const recipientOf = (intent: SettlementIntent): bigint | Hex => {
    if (intent.operation === 'withdrawal') {
      let to: string;
      try {
        to = canonicalRecipientAddress(intent.recipient, strictChecksum);
      } catch {
        return rgFail('RECIPIENT_INVALID', 'withdrawal recipient must be a lowercase or correctly checksummed 0x address, not zero');
      }
      if (to === d.proxy) rgFail('RECIPIENT_INVALID', 'withdrawal recipient must not be the RAILGUN proxy');
      return to as Hex;
    }
    return decodeRailgunAddressFor(intent.recipient, intent.chainId).masterPublicKey;
  };
  const tokenRef = (a: AssetEntry): { readonly address: Hex; readonly decimals: number } => ({ address: a.address as Hex, decimals: a.decimals });

  async function quote(op: Operation, raw: SettlementIntent, signal?: AbortSignal): Promise<Quote> {
    const intent = validateIntent(raw);
    if (intent.providerId !== descriptor.id) fail('INVALID_INPUT', 'intent is for another provider');
    if (intent.operation !== op) fail('INVALID_INPUT', 'intent operation does not match the call');
    const asset = assetFor(intent.chainId, intent.asset);
    assertAmountInBounds(intent.amount, descriptor.maxAmount);
    const t = now();
    if (t >= intent.expiresAt) fail('QUOTE_EXPIRED', 'intent has expired');
    if (!offered(op, intent.submission)) fail('CAPABILITY_UNSUPPORTED', `${op} with ${intent.submission} is not offered`);
    recipientOf(intent);
    // R2 (docs item 2): the fee reads must fall in one block, so feeAsOfBlock names the block the fees were read at.
    let check = await verifyDeployment(o.reader, d, tokenRef(asset));
    for (let i = 0; i < 2 && check.feeFromBlock !== check.blockNumber; i++) check = await verifyDeployment(o.reader, d, tokenRef(asset));
    if (check.feeFromBlock !== check.blockNumber) rgFail('RPC_UNAVAILABLE', 'the chain head moved during every fee read; try again');
    const relayed = intent.submission === 'relayed-submission';
    const gas = checkGas(await timed(() => o.port.estimateGas({
      operation: op === 'deposit' ? 'shield' : op === 'withdrawal' ? 'unshield' : 'transfer', chainId: d.chainId, token: asset.address as Hex,
      amount: intent.amount, recipient: intent.recipient, sendWithPublicWallet: !relayed,
    }), T.call, signal, 'WALLET_UNAVAILABLE'));
    let br: BroadcasterQuote | null = null;
    if (relayed) {
      // PORT CONTRACT: the upstream client answers from its local fee cache (waku-broadcaster-client 10.0.1
      // BroadcasterSearch.findBroadcastersForToken); a port that contacts a broadcaster here breaks the consent order.
      const b = o.broadcaster ?? rgFail('BROADCASTER_UNAVAILABLE', 'no broadcaster client');
      br = checkBroadcasterQuote(await timed(() => b.quote({ chainId: d.chainId, token: asset.address as Hex, gasLimit: gas.gasLimit }), T.call, signal, 'BROADCASTER_UNAVAILABLE'));
      if (br.expiresAt <= t) rgFail('QUOTE_EXPIRED', 'broadcaster quote expired');
      if (br.feeAmount * 10_000n > BigInt(maxBrBps) * intent.amount) rgFail('BROADCASTER_FEE_TOO_HIGH', 'broadcaster fee above the configured limit');
      decodeRailgunAddressFor(br.railgunAddress, d.chainId);
    }
    const token: FeeAsset = { id: asset.address, symbol: asset.symbol, decimals: asset.decimals };
    const comp = (kind: FeeComponent['kind'], amount: FeeComponent['amount'], extra: Partial<FeeComponent> = {}): FeeComponent =>
      ({ kind, payer: 'sender', asset: token, amount, deductedFromAmount: false, source: 'quote', ...extra });
    const components: FeeComponent[] = [];
    let deducted = 0n;
    if (op === 'deposit' || op === 'withdrawal') {
      const bps = op === 'deposit' ? check.shieldFeeBps : check.unshieldFeeBps;
      const fee = feeFromBps(intent.amount, bps, 'floor');
      deducted = fee;
      components.push(comp(op === 'deposit' ? 'protocol-shield' : 'protocol-unshield', { kind: 'exact', value: fee }, { bps, deductedFromAmount: true, source: 'on-chain-read' }));
    } else {
      components.push(comp('protocol-transfer', { kind: 'exact', value: 0n }, { bps: 0, deductedFromAmount: true }));
    }
    const gasMax = (gas.gasLimit + (op === 'deposit' ? APPROVAL_GAS_BOUND : 0n)) * gas.maxFeePerGas;
    components.push(comp('network-gas', relayed ? { kind: 'exact', value: 0n } : { kind: 'bounded', min: 0n, max: gasMax }, { asset: NATIVE, source: 'estimate' }));
    if (br !== null) components.push(comp('broadcaster', { kind: 'exact', value: br.feeAmount }));
    components.push(comp('ghostpay-service', { kind: 'exact', value: 0n }));
    const fees: FeeDisclosure = {
      asset: token, grossAmount: intent.amount, netAmount: intent.amount - deducted, components,
      expiresAt: Math.min(intent.expiresAt, t + QUOTE_TTL_SECONDS, br === null ? Number.MAX_SAFE_INTEGER : br.expiresAt),
    };
    const steps: PreparedStep[] = op === 'deposit'
      ? [
          { kind: 'evm-transaction', description: 'ERC-20 approve(pinned RAILGUN proxy, exact amount) from your public wallet, when the allowance is short.' },
          { kind: 'signature', description: 'Shield key signature by your public wallet, requested by the RAILGUN engine.' },
          { kind: 'evm-transaction', description: 'RAILGUN shield() sent from your public wallet.' },
        ]
      : [
          { kind: 'proof', description: 'Groth16 proof generated on this device by the RAILGUN engine, then verified against the pinned key.' },
          { kind: 'evm-transaction', description: relayed ? 'transact() handed to the upstream broadcaster you chose.' : 'transact() signed and sent by your public wallet.' },
        ];
    const prepared: PreparedOperation = {
      intentDigest: await intentDigest(intent), operation: op, submission: intent.submission, fees, guarantees: guaranteeFor(op, intent.submission, local), steps,
      providerData: {
        deploymentId: d.id, deploymentStatus: d.status, proxy: d.proxy, blockNumber: check.blockNumber.toString(), feeAsOfBlock: check.blockNumber.toString(),
        shieldFeeBps: String(check.shieldFeeBps), unshieldFeeBps: String(check.unshieldFeeBps),
        feeGovernance: 'on-chain fees as of feeAsOfBlock; the contract owner can change them up to 50% before inclusion',
        ghostpayServiceFee: 'not applied (D5 open)',
        ...(br === null ? {} : { broadcaster: br.railgunAddress, minGasPrice: br.minGasPrice.toString() }),
      },
    };
    return { intent, asset, prepared, gas, broadcaster: br, check };
  }

  async function checkEligibility(q: { readonly chainId: number; readonly asset: string; readonly amount: bigint }): Promise<EligibilityResult> {
    const asset = assetFor(q.chainId, q.asset);
    assertAmountInBounds(q.amount, descriptor.maxAmount);
    const t = now();
    const r = (status: EligibilityResult['status'], reason: string, source: string): EligibilityResult => ({ status, reason, source, checkedAt: t });
    if (!d.poiRequired) return r('not-required', 'This deployment has no Private POI requirement.', `deployment:${d.id}`);
    let node: unknown;
    try {
      node = await timed(() => o.port.poiNodeStatus(d.chainId), T.call, undefined, 'WALLET_UNAVAILABLE');
    } catch {
      node = 'unreachable';
    }
    if (node !== 'reachable') return r('unavailable', 'No reachable Private POI node is configured.', 'poi-node');
    // R1 (W1c D1, W6-05): the engine must enforce exactly the pinned POI lists, with a recent refresh.
    if (typeof o.port.poiLists !== 'function') return r('unavailable', 'The RAILGUN engine does not report its Private POI lists.', 'poi-lists');
    let pl;
    try {
      pl = checkPoiLists(await timed(() => o.port.poiLists?.(d.chainId) ?? Promise.reject(new Error('no POI lists')), T.call, undefined, 'WALLET_UNAVAILABLE'));
    } catch {
      return r('unavailable', 'The RAILGUN engine Private POI lists are unavailable.', 'poi-lists');
    }
    if (pl.listKeys.length !== d.poiListKeys.length || pl.listKeys.some((k) => !d.poiListKeys.includes(k))) return r('unavailable', 'The RAILGUN engine enforces other Private POI lists than the pinned ones.', 'poi-lists');
    if (pl.refreshedAt > t || t - pl.refreshedAt > poiMaxAge) return r('unavailable', 'The RAILGUN engine Private POI status is stale.', 'poi-lists');
    let b;
    try {
      b = checkBalances(await timed(() => o.port.balances({ chainId: d.chainId, token: asset.address as Hex }), T.call, undefined, 'WALLET_UNAVAILABLE'));
    } catch {
      return r('unavailable', 'RAILGUN engine balances are unavailable.', 'railgun-engine');
    }
    const pending = b.ShieldPending + b.ProofSubmitted + b.MissingInternalPOI + b.MissingExternalPOI;
    if (b.Spendable >= q.amount) return r('verified', 'Enough balance has a valid POI status, as asserted by the RAILGUN engine.', 'railgun-engine:poi-buckets');
    if (b.Spendable + pending >= q.amount) return r('pending', 'Part of the balance is still waiting for POI verification.', 'railgun-engine:poi-buckets');
    if (b.ShieldBlocked > 0n) return r('blocked', 'Part of the balance is blocked by the POI list.', 'railgun-engine:poi-buckets');
    return r('unavailable', 'Not enough private balance in any POI state.', 'railgun-engine:poi-buckets');
  }

  async function readBalance(q: { readonly chainId: number; readonly asset: string }): Promise<BalanceReport> {
    const asset = assetFor(q.chainId, q.asset);
    const b = checkBalances(await timed(() => o.port.balances({ chainId: d.chainId, token: asset.address as Hex }), T.call, undefined, 'WALLET_UNAVAILABLE'));
    return {
      chainId: d.chainId, asset: asset.address, spendable: b.Spendable, blocked: b.ShieldBlocked,
      pending: b.ShieldPending + b.ProofSubmitted + b.MissingInternalPOI + b.MissingExternalPOI,
    };
  }

  /** Read-only probe (RPC, engine, POI node status): runs without consent, documented as R1-W6-02. */
  async function availability(chainId: number): Promise<ProviderAvailability> {
    const t = now();
    const dependsOn: ExternalParty[] = ['rpc-provider', 'artifact-host', ...(local ? [] : (['eligibility-service', 'indexer'] as ExternalParty[])), ...(relayOffered ? (['broadcaster', 'p2p-network'] as ExternalParty[]) : [])];
    const out = (status: ProviderAvailability['status'], reason: string): ProviderAvailability => ({ status, reason, checkedAt: t, dependsOn });
    if (chainId !== d.chainId) return out('unavailable', 'This provider instance does not serve that chain.');
    try {
      await verifyDeployment(o.reader, d);
    } catch (e) {
      return out('unavailable', `Pinned deployment check failed (${isRailgunError(e) ? e.reason : 'error'}).`);
    }
    try {
      if (!checkStatus(await timed(() => o.port.status(), T.call, undefined, 'WALLET_UNAVAILABLE')).ready) return out('unavailable', 'RAILGUN engine is not ready.');
    } catch {
      return out('unavailable', 'RAILGUN engine is unavailable.');
    }
    if (!local) {
      const node = await timed(() => o.port.poiNodeStatus(d.chainId), T.call, undefined, 'WALLET_UNAVAILABLE').catch(() => 'unreachable');
      if (node !== 'reachable') return out('degraded', 'No reachable Private POI node: spends wait until POI status can be read.');
    }
    return out('available', 'Pinned deployment verified and engine ready.');
  }

  /** R1 (RG-REC-02): the same list the spend gate (`assertRailgunSpendSafeguards`) enforces. */
  const recoveryRequirements = (): readonly RecoveryRequirement[] => RAILGUN_RECOVERY_REQUIREMENTS;

  // ------------------------------------------------------------------------------------------------- journal payloads

  /** Journal reads: the journal's own settlement errors pass through; anything else is JOURNAL_UNAVAILABLE. */
  const journalGet = (digest: string): Promise<JournalRecord | undefined> =>
    o.journal.get(digest).catch((e: unknown) => (isSettlementError(e) ? Promise.reject(e) : fail('JOURNAL_UNAVAILABLE', 'journal read failed')));
  const ctxOf = (intentDigestValue: string, version: number, state: SettlementState): SealContext => Object.freeze({ intentDigest: intentDigestValue, version, state });
  const viewOf = (r: JournalRecord): JournalView => Object.freeze({ intentDigest: r.intentDigest, state: r.state, everSubmitted: r.everSubmitted });
  const seal = async (p: JournalPayload, c: SealContext): Promise<Uint8Array> => {
    const s = await timed(() => o.seal(enc(p), c), T.call, undefined, 'WALLET_UNAVAILABLE');
    if (!(s instanceof Uint8Array)) rgFail('PORT_OUTPUT_INVALID', 'sealed payload must be bytes');
    return s;
  };
  const stub = (op: Operation): JournalPayload => ({ v: 2, op, tree: 0, nullifiers: [], npk: null, txKeccak: [], submittedAtBlock: null, submitter: null, expected: null, feeCheck: null });

  /** Opens `r.payload` with `c`; null when it does not open or is not a valid payload. */
  async function tryOpen(r: JournalRecord, c: SealContext): Promise<JournalPayload | null> {
    try {
      const p: unknown = JSON.parse(new TextDecoder().decode(await timed(() => o.open(r.payload, c), T.call, undefined, 'WALLET_UNAVAILABLE')));
      return validPayload(p) ? p : null;
    } catch {
      return null;
    }
  }

  /** Fails closed (INVALID_INPUT) unless the payload opens with the record's own context (RG-INFO-01). See {@link repairJournalPayload}. */
  async function openPayload(r: JournalRecord): Promise<JournalPayload> {
    return (await tryOpen(r, ctxOf(r.intentDigest, r.version, r.state))) ?? fail('INVALID_INPUT', 'journal payload unreadable');
  }

  /** Payload source for a guard write: re-seals `p` for the context the guard writes (R2, REG-04/04b). */
  const resealing = (p: JournalPayload): JournalPayloadSource => (c) => seal(p, ctxOf(c.intentDigest, c.version, c.state));

  /** Writes `to` with the payload re-sealed for the new version and state (RG-INFO-01). */
  async function step(r: JournalRecord, to: SettlementState, p: JournalPayload, opts: TransitionOptions = {}): Promise<JournalRecord> {
    return guard.advance(r.intentDigest, r.version, to, await seal(p, ctxOf(r.intentDigest, r.version + 1, to)), opts);
  }

  /** Best-effort terminal write after a refusal; never masks the original error (R1, W6-04). */
  async function markQuietly(r: JournalRecord, to: SettlementState, op: Operation): Promise<void> {
    try {
      await step(r, to, stub(op));
    } catch {
      /* the original refusal is what the caller needs; `abandon` can clean up a stuck pre-submission record */
    }
  }

  // ------------------------------------------------------------------------------------------------- authorize

  async function activation(): Promise<void> {
    await assertBoundActivation(descriptor, d.chainId, o.approval, now(), {
      deploymentDigest, deploymentStatus: d.status, ...(o.approvalVerifier === undefined ? {} : { verifier: o.approvalVerifier }),
    });
  }

  /** Engine readiness, deployment match and the wallet pin (R1, W6-CRYPTO-02 / RG-REC-03). @returns sender master public key. */
  async function engineReady(signal: AbortSignal): Promise<bigint> {
    if (signal.aborted) rgFail('ABORTED', 'aborted');
    const s = checkStatus(await timed(() => o.port.status(), T.call, signal, 'WALLET_UNAVAILABLE'));
    if (!s.ready) rgFail('WALLET_UNAVAILABLE', 'RAILGUN engine is not ready');
    if (s.chainId !== d.chainId || s.proxy !== d.proxy || s.poiRequired !== d.poiRequired) rgFail('ENGINE_MISMATCH', 'RAILGUN engine is configured for another deployment');
    const w = await timed(() => o.port.walletAddress(), T.call, signal, 'WALLET_UNAVAILABLE');
    const mpk = decodeRailgunAddressFor(w, d.chainId).masterPublicKey;
    let fp: string;
    try {
      fp = await railgunWalletFingerprint(w);
    } catch {
      return rgFail('ENGINE_MISMATCH', 'RAILGUN engine wallet address is not in canonical form');
    }
    if (fp !== walletPin) rgFail('ENGINE_MISMATCH', 'RAILGUN engine wallet differs from the pinned wallet');
    return mpk;
  }

  /** Quote binding (R1, W6-08): fresh terms must be covered by the reviewed ones; checked before any journal write. */
  function bindQuote(reviewed: PreparedOperation, q: Quote): FeeDisclosure {
    const current: FeeDisclosure = { ...q.prepared.fees, expiresAt: Math.min(q.prepared.fees.expiresAt, reviewed.fees.expiresAt) };
    const fees = assertQuoteUnchanged(reviewed.fees, current, now());
    for (const k of BOUND_KEYS) if (reviewed.providerData[k] !== q.prepared.providerData[k]) rgFail('QUOTE_CHANGED', `quote term ${k} changed since review`);
    return fees;
  }

  /** Re-checks activation and every expiry right before `submitted` is written (R1, W6-01). */
  async function recheck(q: Quote, fees: FeeDisclosure): Promise<void> {
    await activation();
    const t = now();
    if (t >= q.intent.expiresAt) fail('QUOTE_EXPIRED', 'intent has expired');
    const required: FeeKind[] = [...descriptor.requiredFeeKinds[q.intent.operation], ...(q.broadcaster === null ? [] : (['broadcaster'] as FeeKind[]))];
    assertDisclosureComplete(fees, required, t);
  }

  /** Gas must cover the chain's own estimate (R1, W1c INFO): a short gas limit would burn the fee on a revert. */
  async function assertGasFloor(tx: UnsignedEvmTransaction, portEstimate: bigint | null, from: Hex | undefined): Promise<void> {
    if (portEstimate !== null && tx.gasLimit < portEstimate) rgFail('GAS_BELOW_ESTIMATE', 'populated gas limit is below the engine estimate');
    if (from === undefined) return;
    const chain = await estimateGasFrom(o.reader, tx.to, tx.data, from);
    if (chain === null) rgFail('CALLDATA_INVALID', 'the chain rejects this transaction in gas estimation');
    if (tx.gasLimit < chain) rgFail('GAS_BELOW_ESTIMATE', 'populated gas limit is below the chain estimate');
  }

  /** The populated gas must stay inside the disclosed network-gas upper bound. */
  function assertGasCeiling(txs: readonly UnsignedEvmTransaction[], fees: FeeDisclosure): void {
    const c = fees.components.find((x) => x.kind === 'network-gas');
    const max = c?.amount.kind === 'bounded' ? c.amount.max : 0n;
    if (txs.reduce((s, x) => s + x.gasLimit * x.maxFeePerGas, 0n) > max) rgFail('AMOUNT_MISMATCH', 'populated gas exceeds the disclosed upper bound');
  }

  /**
   * Recovery spend gate (R1, RG-REC-02), before the write-ahead record; exclusive `acquire` covers races. R1-INT: the gate
   * gets the validated view of EVERY journal record (released ones included, with `everSubmitted`) and the live record
   * count, as worker C's hardened gate requires (RG-REC-01).
   */
  async function readRecoveryState(): Promise<Record<string, unknown>> {
    const getState = o.recoveryState as () => Promise<RailgunRecoveryState>;
    let st: unknown;
    try {
      st = await timed(() => getState(), T.call, undefined, 'WALLET_UNAVAILABLE', true);
    } catch (e) {
      if (isSettlementError(e) && !isRailgunError(e)) throw e;
      return fail('RECOVERY_SAFEGUARD_UNMET', 'recovery state is unavailable');
    }
    if (!isObj(st)) return fail('RECOVERY_SAFEGUARD_UNMET', 'recovery state is malformed');
    return st;
  }

  /**
   * R2 (REG-4): a deposit cannot double-spend, but while the recovery inventory shows a lost or replaced journal (an
   * intent it lists is unknown to the journal, or the journal holds fewer records than it recorded) a new deposit
   * record would let a rebuilt inventory hide that evidence: refused (INVENTORY_INCOMPLETE) until the wallet is restored.
   * Only when recovery state is configured (spends offered).
   */
  async function depositGate(): Promise<void> {
    if (o.recoveryState === undefined) return;
    const { inventory, deploymentBlocks } = await readRecoveryState();
    if (!isVerifiedInventory(inventory)) return fail('RECOVERY_SAFEGUARD_UNMET', 'recovery inventory is not verified');
    if (inventory.walletFingerprint !== walletPin) rgFail('ENGINE_MISMATCH', 'recovery inventory is for another wallet');
    const records = await guard.records();
    const c = checkInventoryCompleteness(inventory, {
      journal: records.map(viewOf), journalRecordCount: records.length, ...(deploymentBlocks === undefined ? {} : { deploymentBlocks: deploymentBlocks as Readonly<Record<number, number>> }),
    });
    if (c.journalBehind || c.unknownToJournal.length > 0) {
      // R2 integration (REG-2): the same detail the spend gate gives, so the caller can offer restore + acceptJournalLoss.
      recoveryFail('INVENTORY_INCOMPLETE', 'the recovery inventory shows a lost or replaced journal: restore the wallet first', c.journalLost ? 'journal-lost' : 'journal-behind');
    }
  }

  async function spendGate(head: bigint): Promise<void> {
    const { inventory, backupConfirmation, local: localState, restorePhase, policy, deploymentBlocks } = await readRecoveryState();
    const records = await guard.records();
    const r = assertRailgunSpendSafeguards({
      inventory: inventory as VerifiedRailgunInventory, chainId: d.chainId, backupConfirmation: backupConfirmation as VerifiedBackupConfirmation | null,
      openJournal: records.map(viewOf), journalRecordCount: records.length, local: localState as LocalEngineState, headBlock: Number(head), now: now(),
      restorePhase: (restorePhase ?? null) as RestorePhase | null,
      ...(policy === undefined ? {} : { policy: policy as SpendSafeguardPolicy }), ...(deploymentBlocks === undefined ? {} : { deploymentBlocks: deploymentBlocks as Readonly<Record<number, number>> }),
    });
    if (r.walletFingerprint !== walletPin) rgFail('ENGINE_MISMATCH', 'recovery inventory is for another wallet');
  }

  /**
   * Retries of a payment abandoned after submission (same content key, R1 W6-04): its signed transaction may still land.
   * Refuses when its nullifiers are already spent (reconcile it first); otherwise returns their tree and nullifier sets,
   * and the new proof must share a nullifier IN THE SAME TREE with each, so that at most one of them can ever be
   * included. R1-INT: the tree matters: the contract keys spent nullifiers per tree (`Commitments.sol` `nullifiers[tree]`)
   * and the value is poseidon(nullifyingKey, leafIndex) (engine 9.9.1 `TransactNote.getNullifier`), so equal values in
   * two trees are two different notes.
   */
  async function watchedRetries(contentKey: string): Promise<readonly { readonly tree: number; readonly nullifiers: readonly Hex[] }[]> {
    const out: { readonly tree: number; readonly nullifiers: readonly Hex[] }[] = [];
    for (const { record } of await guard.open()) {
      if (record.state !== 'abandoned' || !record.everSubmitted || record.contentKey !== contentKey) continue;
      const p = await openPayload(record);
      if (p.op === 'deposit') continue;
      if (await anySpent(p)) {
        // R2 (REG-03): spent by another confirmed record of this journal: that attempt can never land; skip it.
        if (await spentByOwnRecord(record, p)) continue;
        rgFail('NULLIFIER_SPENT', 'an abandoned earlier attempt of this payment may have landed: reconcile it first');
      }
      out.push({ tree: p.tree, nullifiers: p.nullifiers });
    }
    return out;
  }

  async function anySpent(p: JournalPayload): Promise<boolean> {
    for (const n of p.nullifiers) if (await readNullifierSpent(o.reader, d.proxy, BigInt(p.tree), n)) return true;
    return false;
  }

  /**
   * R1 (W6-09, W6-06) and R2 (REG-02): the duplicate-payment key is computed from the canonical payment content
   * ({@link railgunContentIntent}): decoded recipient identity, fixed submission mode.
   */
  const contentKeyOf = (i: SettlementIntent): Promise<string> => intentContentKey(railgunContentIntent(i), contentSecret);

  async function authorize(raw: SettlementIntent, ctx: AuthorizeContext = {}): Promise<AuthorizedSubmission> {
    // R2 (REG-01, FV2-01, W6-12): the intent and the context are each read exactly once; the review, the journal digest,
    // the quote and the transaction all come from the same frozen snapshot `pre`.
    if (!isObj(ctx)) return fail('INVALID_INPUT', 'authorize context must be an object');
    const { from: rawFrom, acknowledged, reviewed: rawReviewed, signal: rawSignal, onProgress } = ctx as AuthorizeContext;
    // Activation, consent and the reviewed quote come first: no port, RPC or broadcaster call before them (R1, W6-02).
    const pre = validateIntent(raw);
    if (pre.chainId !== d.chainId) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider instance does not serve chain ${String(pre.chainId)}`);
    await activation();
    requireOperation(provider, pre.chainId, pre.operation, pre.submission, acknowledged ?? []);
    const digest = await intentDigest(pre);
    if (rawReviewed === undefined) fail('CONSENT_REQUIRED', 'authorize needs the prepared operation the user reviewed');
    const reviewed = assertPreparedOperation(rawReviewed, pre, digest, descriptor, now());
    if ((await journalGet(digest)) !== undefined) fail('DUPLICATE_AUTHORIZATION', 'this intent was already authorized');
    const op = pre.operation;
    const signal = rawSignal ?? new AbortController().signal;
    const self = pre.submission === 'self-submission';
    const from = self ? address(rawFrom, 'ADDRESS_INVALID', 'submitting address') : undefined;
    if (signal.aborted) rgFail('ABORTED', 'aborted');
    const q = await quote(op, pre, signal);
    if (q.prepared.intentDigest !== digest) fail('INVALID_INPUT', 'the intent changed during authorization');
    const fees = bindQuote(reviewed, q);
    const senderMpk = await engineReady(signal);
    const contentKey = await contentKeyOf(q.intent);
    if (op === 'deposit') return authorizeDeposit(q, digest, contentKey, from as Hex, fees, signal);
    return authorizeSpend(q, digest, contentKey, from, fees, senderMpk, signal, typeof onProgress === 'function' ? onProgress : () => undefined);
  }

  async function authorizeDeposit(q: Quote, digest: string, contentKey: string, from: Hex, fees: FeeDisclosure, signal: AbortSignal): Promise<AuthorizedSubmission> {
    const { intent } = q;
    const op = intent.operation;
    const token = q.asset.address as Hex;
    const recipientMpk = recipientOf(intent) as bigint;
    await depositGate();
    const rec = await guard.acquire(digest, await seal(stub(op), ctxOf(digest, 1, 'authorized')), { contentKey, exclusive: true });
    let attempted = false;
    try {
      const pop = checkShield(await timed(() => o.port.populateShield({ chainId: d.chainId, token, amount: intent.amount, recipient: intent.recipient, from }), T.call, signal, 'WALLET_UNAVAILABLE'), d.chainId);
      const req = checkShieldTx(pop.shield, pop.approval, pop.random, { chainId: d.chainId, proxy: d.proxy, token, amount: intent.amount, recipientMasterPublicKey: recipientMpk });
      const txs = pop.approval === null ? [pop.shield] : [pop.approval, pop.shield];
      assertGasCeiling(txs, fees);
      if (pop.approval === null) {
        if ((await readAllowance(o.reader, token, from, d.proxy)) < intent.amount) rgFail('CALLDATA_INVALID', 'allowance is short and no approval was populated');
        await assertGasFloor(pop.shield, q.gas.gasLimit, from);
      } else {
        // The shield cannot be estimated on chain before the approval executes: the engine estimate is its floor.
        await assertGasFloor(pop.approval, null, from);
        await assertGasFloor(pop.shield, q.gas.gasLimit, undefined);
      }
      const check = await verifyDeployment(o.reader, d, tokenRef(q.asset));
      const fee = feeFromBps(intent.amount, check.shieldFeeBps, 'floor');
      if (intent.amount - fee !== fees.netAmount) rgFail('QUOTE_CHANGED', 'shield fee changed since review');
      await recheck(q, fees);
      const payload: JournalPayload = {
        ...stub(op), npk: req.preimage.npk.toLowerCase() as Hex, txKeccak: txs.map((x) => keccak256(x.data)), submittedAtBlock: check.blockNumber.toString(), submitter: from,
        expected: { net: (intent.amount - fee).toString(), fee: fee.toString(), to: null },
      };
      attempted = true;
      const sub = await step(rec, 'submitted', payload);
      return Object.freeze({ intentDigest: digest, journalVersion: sub.version, operation: op, submission: intent.submission, transactions: Object.freeze(txs), fees });
    } catch (e) {
      // Only a record whose `submitted` write was never attempted may be marked failed; a failed write leaves it for
      // `reconcile`/`abandon` (R1, W6-04).
      if (!attempted) await markQuietly(rec, 'failed', op);
      throw e;
    }
  }

  async function authorizeSpend(
    q: Quote, digest: string, contentKey: string, from: Hex | undefined, fees: FeeDisclosure, senderMpk: bigint, signal: AbortSignal, progress: (e: ProgressEvent) => void,
  ): Promise<AuthorizedSubmission> {
    const { intent } = q;
    const op = intent.operation;
    const token = q.asset.address as Hex;
    const self = from !== undefined;
    try {
      await timed((s) => o.port.sync({ chainId: d.chainId, signal: s, onProgress: (f) => progress({ phase: 'sync', fraction: f }) }), T.sync, signal, 'SYNC_FAILED');
    } catch (e) {
      if (isTimeout(e)) throw e;
      return rgFail(signal.aborted ? 'ABORTED' : 'SYNC_FAILED', signal.aborted ? 'aborted' : 'RAILGUN scan failed');
    }
    if (signal.aborted) rgFail('ABORTED', 'aborted');
    const elig = await checkEligibility({ chainId: intent.chainId, asset: intent.asset, amount: intent.amount });
    assertEligible(elig, eligibilityRequirement(descriptor, intent.chainId), now(), maxAge);
    const bal = checkBalances(await timed(() => o.port.balances({ chainId: d.chainId, token }), T.call, signal, 'WALLET_UNAVAILABLE'));
    const br = q.broadcaster;
    if (bal.Spendable < intent.amount + (br?.feeAmount ?? 0n)) rgFail('INSUFFICIENT_BALANCE', 'spendable private balance is below the amount plus fees');
    await spendGate(await rpc(() => o.reader.getBlockNumber()));
    const watched = await watchedRetries(contentKey);

    let rec: JournalRecord = await guard.acquire(digest, await seal(stub(op), ctxOf(digest, 1, 'authorized')), { contentKey, exclusive: true });
    rec = await step(rec, 'proving', stub(op));
    const common = {
      chainId: d.chainId, token, amount: intent.amount, sendWithPublicWallet: self, gas: { maxFeePerGas: q.gas.maxFeePerGas, maxPriorityFeePerGas: q.gas.maxPriorityFeePerGas },
      onProgress: (p: number) => progress({ phase: 'prove', fraction: Math.min(1, Math.max(0, p / 100)) }),
      ...(br === null ? {} : { broadcasterFee: { token, amount: br.feeAmount, recipient: br.railgunAddress }, minGasPrice: br.minGasPrice }),
    };
    let raw2: unknown;
    try {
      raw2 = await timed(
        (s) => (op === 'private-transfer' ? o.port.proveTransfer({ ...common, signal: s, recipient: intent.recipient }) : o.port.proveUnshield({ ...common, signal: s, recipient: recipientOf(intent) as Hex })),
        T.prove, signal, 'PROOF_GENERATION_FAILED',
      );
      if (signal.aborted) throw new Error('aborted');
    } catch (e) {
      const aborted = signal.aborted;
      await markQuietly(rec, aborted ? 'abandoned' : 'failed', op);
      if (isTimeout(e)) throw e;
      return rgFail(aborted ? 'ABORTED' : 'PROOF_GENERATION_FAILED', aborted ? 'aborted' : 'proof generation failed');
    }
    // Still `proving` until every check passed: a refused proof moves proving -> failed.
    let attempted = false;
    try {
      const proved = checkProved(raw2, d.chainId);
      const rules: TransactRules = {
        kind: op === 'private-transfer' ? 'transfer' : 'unshield', chainId: d.chainId, proxy: d.proxy, token, amount: intent.amount,
        minGasPrice: br?.minGasPrice ?? 0n, shapes: Object.keys(d.artifacts), senderMasterPublicKey: senderMpk,
        ...(op === 'private-transfer' ? { recipientMasterPublicKey: recipientOf(intent) as bigint } : { unshieldTo: recipientOf(intent) as Hex }),
        ...(br === null ? {} : { broadcasterFee: { masterPublicKey: decodeRailgunAddressFor(br.railgunAddress, d.chainId).masterPublicKey, amount: br.feeAmount } }),
      };
      const checked = checkTransact(proved.transaction, proved, rules);
      if (self) {
        assertGasCeiling([proved.transaction], fees);
        await assertGasFloor(proved.transaction, q.gas.gasLimit, from);
      }
      const port: Pick<RailgunEnginePort, 'artifacts'> = { artifacts: (shape) => timed(() => o.port.artifacts(shape), T.call, signal, 'WALLET_UNAVAILABLE') };
      const verifier: ProofVerifier = (vk, sig, proof) => timed(() => o.verifier(vk, sig, proof), T.verify, signal, 'PROOF_INVALID');
      await verifyTransactProof({ port, reader: o.reader, verifier, ...(o.subtle === undefined ? {} : { subtle: o.subtle }) }, d, checked);
      const check = await verifyDeployment(o.reader, d, tokenRef(q.asset));
      if (op === 'withdrawal' && intent.amount - feeFromBps(intent.amount, check.unshieldFeeBps, 'floor') !== fees.netAmount) rgFail('QUOTE_CHANGED', 'unshield fee changed since review');
      await verifyTransactChainState(o.reader, d.proxy, checked, from, proved.transaction.data);
      const tree = checked.transaction.boundParams.treeNumber;
      for (const w of watched) if (w.tree !== tree || !checked.nullifiers.some((n) => w.nullifiers.includes(n))) rgFail('RETRY_NOT_EXCLUSIVE', 'the retry does not spend the same notes as the abandoned attempt');
      await recheck(q, fees);
      rec = await step(rec, 'proved', stub(op));
      const unshieldFee = feeFromBps(intent.amount, check.unshieldFeeBps, 'floor');
      const payload: JournalPayload = {
        ...stub(op), tree: checked.transaction.boundParams.treeNumber, nullifiers: checked.nullifiers, txKeccak: [keccak256(proved.transaction.data)], commitments: checked.commitments,
        submittedAtBlock: check.blockNumber.toString(), submitter: from ?? null,
        expected: op === 'withdrawal' ? { net: (intent.amount - unshieldFee).toString(), fee: unshieldFee.toString(), to: recipientOf(intent) as Hex } : null,
      };
      attempted = true;
      const sub = await step(rec, 'submitted', payload);
      return Object.freeze({ intentDigest: digest, journalVersion: sub.version, operation: op, submission: intent.submission, transactions: Object.freeze([proved.transaction]), fees });
    } catch (e) {
      if (!attempted && rec.state === 'proving') await markQuietly(rec, 'failed', op);
      throw e;
    }
  }

  // ------------------------------------------------------------------------------------------------- reconcile

  /**
   * Transaction binding (R1, W6-03): a receipt belongs to this intent only if its transaction went to the proxy with
   * exactly the calldata handed out (keccak recorded before signing) and, for self-submission, from the submitter.
   */
  async function attributed(rc: ChainReceipt, p: JournalPayload): Promise<boolean> {
    if (rc.to !== d.proxy) return false;
    const tx = await readTransaction(o.reader, rc.transactionHash);
    if (tx === null || tx.hash !== rc.transactionHash || tx.to !== d.proxy || !p.txKeccak.includes(keccak256(tx.input))) return false;
    return p.submitter === null || tx.from === p.submitter;
  }

  /** Whether the receipt carries this intent's effect: our nullifiers (transact) or our note (shield) from the proxy. */
  function receiptMatches(rc: ChainReceipt, p: JournalPayload): boolean {
    const mine = rc.logs.filter((l) => l.address === d.proxy);
    if (p.op === 'deposit') return mine.some((l) => decodeShieldLog(l)?.some((c) => c.npk === p.npk) === true);
    const seen = new Set<string>();
    for (const l of mine) {
      try {
        const ev = decodeEventLog({ abi: railgunViewAbi, eventName: 'Nullified', data: l.data, topics: l.topics as [Hex] });
        const a = ev.args as { readonly treeNumber: number | bigint; readonly nullifier: readonly Hex[] };
        if (BigInt(a.treeNumber) === BigInt(p.tree)) a.nullifier.forEach((n) => seen.add(n.toLowerCase()));
      } catch {
        /* other events */
      }
    }
    return p.nullifiers.length > 0 && p.nullifiers.every((n) => seen.has(n));
  }

  /** On-chain net amount and fee against the disclosure (R1, W6-CRYPTO-04). */
  function feeCheckOf(rc: ChainReceipt, p: JournalPayload): FeeCheck {
    if (p.expected === null) return 'not-applicable';
    const exp = p.expected;
    const mine = rc.logs.filter((l) => l.address === d.proxy);
    if (p.op === 'deposit') {
      const notes = mine.flatMap((l) => decodeShieldLog(l) ?? []).filter((c) => c.npk === p.npk);
      return notes.length === 1 && notes[0]?.value.toString() === exp.net && notes[0].fee.toString() === exp.fee ? 'match' : 'discrepancy';
    }
    const outs = mine.map((l) => decodeUnshieldLog(l)).filter((u) => u !== null && u.to === exp.to);
    return outs.length === 1 && outs[0]?.amount.toString() === exp.net && outs[0].fee.toString() === exp.fee ? 'match' : 'discrepancy';
  }

  /**
   * Deposit without a usable hash (R1, RG-REC-06): the Shield logs carrying our note public key, from submission to
   * `head`. R2 (REG-06): the matching transactions are tried in block order and only one bound to this intent
   * (`attributed`) counts; anyone can shield to a public npk. R2 (REG-08b): a range beyond the scan cap, a too dense
   * range, or more than {@link MAX_LOG_CANDIDATES} unbound candidates before a bound one is `'range'` (unavailable).
   */
  async function findShieldTx(p: JournalPayload, head: bigint): Promise<ChainReceipt | null | 'range'> {
    if (p.op !== 'deposit' || p.npk === null || p.submittedAtBlock === null) return null;
    const logs = await readLogs(o.reader, d.proxy, BigInt(p.submittedAtBlock), head, SHIELD_TOPIC);
    if (logs === null) return 'range';
    const hashes = [...new Set(logs.filter((l) => decodeShieldLog(l)?.some((c) => c.npk === p.npk) === true).map((l) => l.transactionHash))];
    for (const [k, h] of hashes.entries()) {
      if (k >= MAX_LOG_CANDIDATES) return 'range';
      const rc = await receiptOf(h);
      if (rc !== null && (await attributed(rc, p))) return rc;
    }
    return null;
  }

  async function receiptOf(h: Hex): Promise<ChainReceipt | null> {
    const rc = await readReceipt(o.reader, h);
    if (rc !== null && rc.transactionHash !== h) rgFail('RECEIPT_INVALID', 'receipt is for another transaction');
    return rc;
  }

  /**
   * R2 (REG-03): receipts of the transactions that spent one of this spend's nullifiers (same tree), found through the
   * proxy `Nullified` logs from submission to `head`. Null when the search cannot finish (as {@link findShieldTx}).
   */
  async function findSpenders(p: JournalPayload, head: bigint): Promise<readonly ChainReceipt[] | null> {
    if (p.op === 'deposit' || p.submittedAtBlock === null) return [];
    const logs = await readLogs(o.reader, d.proxy, BigInt(p.submittedAtBlock), head, NULLIFIED_TOPIC);
    if (logs === null) return null;
    const mine = new Set(p.nullifiers.map((n) => `${String(p.tree)}:${n}`));
    const hashes = [...new Set(logs.filter((l) => [...transactEffects([l], d.proxy).nullified].some((k) => mine.has(k))).map((l) => l.transactionHash))];
    if (hashes.length > MAX_LOG_CANDIDATES) return null;
    const out: ChainReceipt[] = [];
    for (const h of hashes) {
      const rc = await receiptOf(h);
      if (rc !== null) out.push(rc);
    }
    return out;
  }

  /**
   * R2 (REG-03, chain evidence E2): a successful receipt at the pinned depth that spent one of this spend's nullifiers
   * (same tree) and carries none of its output commitments (nor, for an unshield, an unshield to its recipient). A
   * nullifier is spent once, so this spend can never land and its payment did not happen. Older payloads without
   * recorded commitments never match.
   */
  function spentByOther(rc: ChainReceipt, p: JournalPayload, head: bigint): boolean {
    if (p.op === 'deposit' || p.commitments === undefined || rc.status !== 'success' || depthOf(head, rc.blockNumber) < BigInt(d.minConfirmations)) return false;
    const fx = transactEffects(rc.logs, d.proxy);
    if (!p.nullifiers.some((n) => fx.nullified.has(`${String(p.tree)}:${n}`))) return false;
    if (p.commitments.some((c) => fx.commitments.has(c))) return false;
    return p.op !== 'withdrawal' || p.expected === null || p.expected.to === null || !fx.unshieldTo.has(p.expected.to);
  }

  /**
   * R2 (REG-03, journal evidence E1): another CONFIRMED record of this journal (released or not; its own bound receipt
   * at depth, with all its nullifiers) spent one of this spend's nullifiers in the same tree with other calldata.
   * Unreadable records are not used as evidence.
   */
  async function spentByOwnRecord(self: JournalRecord, p: JournalPayload): Promise<boolean> {
    const mine = new Set(p.nullifiers);
    const myTx = new Set(p.txKeccak);
    for (const r of await guard.records()) {
      if (r.intentDigest === self.intentDigest || r.state !== 'confirmed') continue;
      const other = await tryOpen(r, ctxOf(r.intentDigest, r.version, r.state));
      if (other === null || other.op === 'deposit' || other.tree !== p.tree || other.txKeccak.some((k) => myTx.has(k))) continue;
      if (other.nullifiers.some((n) => mine.has(n))) return true;
    }
    return false;
  }

  /**
   * R2 (REG-03): who spent this spend's notes: our own bound landing (its receipt), another payment ('other'), or
   * 'unknown' (search unfinished, or a receipt that carries our outputs without being bound to us: W6-03 keeps such a
   * receipt unattributed, so the record stays needs-scan).
   */
  async function whoSpent(r: JournalRecord, p: JournalPayload, head: bigint): Promise<ChainReceipt | 'other' | 'unknown'> {
    if (await spentByOwnRecord(r, p)) return 'other';
    const found = await findSpenders(p, head);
    if (found === null) return 'unknown';
    for (const rc of found) if (rc.status === 'success' && (await attributed(rc, p))) return rc;
    return found.some((rc) => spentByOther(rc, p, head)) ? 'other' : 'unknown';
  }

  const result = (
    intentDigestValue: string, status: ReconcileStatus, r: JournalRecord, evidence: ReconcileEvidence = 'none', abandonable = false, feeCheck: FeeCheck = 'not-applicable',
    acknowledgedAbandonable = false,
  ): ReconcileResult => Object.freeze({
    intentDigest: intentDigestValue, status, state: r.state, journalVersion: r.version, evidence, abandonable, feeCheck, ...(acknowledgedAbandonable ? { acknowledgedAbandonable: true as const } : {}),
  });

  const depthOf = (head: bigint, block: bigint): bigint => head - block + 1n;
  const watchedState = (r: JournalRecord): boolean => r.state === 'submitted' || r.state === 'included' || (r.state === 'abandoned' && r.everSubmitted);

  /** Result for a record that is not watched (final or before submission). */
  async function settledResult(id: string, r: JournalRecord): Promise<ReconcileResult> {
    if (r.state === 'confirmed') {
      const fc = (await openPayload(r)).feeCheck ?? 'not-applicable';
      return result(id, fc === 'discrepancy' ? 'fee-discrepancy' : 'confirmed', r, 'receipt', false, fc);
    }
    return result(id, r.state === 'failed' ? 'failed' : r.state === 'abandoned' ? 'abandoned' : 'not-submitted', r);
  }

  const digestArg = (q: unknown, what: string): Record<string, unknown> & { readonly intentDigest: string } => {
    if (!isObj(q) || typeof q['intentDigest'] !== 'string') return fail('INVALID_INPUT', `${what} needs an intent digest`);
    return q as Record<string, unknown> & { readonly intentDigest: string };
  };

  async function reconcile(q: { readonly intentDigest: string; readonly txHash?: string }): Promise<ReconcileResult> {
    if (!isObj(q)) return fail('INVALID_INPUT', 'reconcile needs an intent digest');
    const { intentDigest: id, txHash: rawHash } = q;
    if (typeof id !== 'string') return fail('INVALID_INPUT', 'reconcile needs an intent digest');
    let cur = await journalGet(id);
    if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    if (!watchedState(cur)) return settledResult(id, cur);
    const p = await openPayload(cur);
    const head = (await verifyDeployment(o.reader, d)).blockNumber;
    if (rawHash !== undefined && (typeof rawHash !== 'string' || !HASH.test(rawHash.toLowerCase()))) fail('INVALID_INPUT', 'transaction hash');
    const hash = rawHash === undefined ? undefined : (rawHash.toLowerCase() as Hex);
    const advanceTo = async (to: SettlementState, payload: JournalPayload = p): Promise<JournalRecord> => (cur = await step(cur as JournalRecord, to, payload, { reconciled: true }));
    const pendingStatus = (r: JournalRecord): ReconcileStatus => (r.state === 'abandoned' ? 'abandoned' : 'pending');
    const failedBySpend = async (): Promise<ReconcileResult> => result(id, 'failed', await advanceTo('failed'), 'nullifier-spent');

    /** A receipt bound to this intent (`attributed`). */
    const settle = async (rc: ChainReceipt): Promise<ReconcileResult> => {
      const final = depthOf(head, rc.blockNumber) >= BigInt(d.minConfirmations);
      if (rc.status === 'success') {
        if (!receiptMatches(rc, p)) rgFail('RECEIPT_INVALID', 'receipt does not carry this intent\'s nullifiers or note');
        const fc = feeCheckOf(rc, p);
        // R1-INT (RG-REC-06): the bound hash and block go to the inventory export (restore re-reads this receipt).
        const withFee: JournalPayload = { ...p, feeCheck: fc, txHash: rc.transactionHash, includedBlock: rc.blockNumber.toString() };
        if ((cur as JournalRecord).state !== 'included') await advanceTo('included', withFee);
        const flagged = fc === 'discrepancy';
        if (final) return result(id, flagged ? 'fee-discrepancy' : 'confirmed', await advanceTo('confirmed', withFee), 'receipt', false, fc);
        return result(id, flagged ? 'fee-discrepancy' : 'included', cur as JournalRecord, 'receipt', false, fc);
      }
      // Reverted and bound: final only at the pinned depth (W6-10).
      if (!final) return result(id, pendingStatus(cur as JournalRecord), cur as JournalRecord, 'reverted-not-final');
      if (p.op === 'deposit') return result(id, 'failed', await advanceTo('failed'), 'receipt');
      if (await anySpent(p)) {
        const w = await whoSpent(cur as JournalRecord, p, head);
        if (w === 'other') return failedBySpend();
        if (w !== 'unknown') return settle(w);
        return result(id, 'needs-scan', cur as JournalRecord, 'nullifier-spent');
      }
      // The proof stays valid while its nullifiers are unspent: anyone holding the calldata can resend it. Never `failed`.
      // R2 (FV2-03): a receipt that read success (included) and now reads reverted at depth (reorg): back to submitted.
      if ((cur as JournalRecord).state === 'included') await advanceTo('submitted', { ...p, txHash: rc.transactionHash, includedBlock: null });
      const c = cur as JournalRecord;
      return result(id, pendingStatus(c), c, 'reverted-replayable', c.state === 'submitted' && submittedDeep(p, head));
    };

    // R2 (REG-05): the caller's hash first, then the bound hash an earlier reconcile recorded.
    let rc: ChainReceipt | null = null;
    for (const h of [hash, p.txHash ?? undefined]) if (rc === null && h !== undefined) rc = await receiptOf(h);
    if (rc !== null) {
      if (await attributed(rc, p)) return settle(rc);
      // R2 (REG-03, E2): the caller named a final transaction that spent one of our notes without carrying our outputs.
      if (spentByOther(rc, p, head) && (await anySpent(p))) return failedBySpend();
      return result(id, 'needs-scan', cur, 'receipt-not-bound');
    }
    let searchIncomplete = false;
    if (p.op === 'deposit') {
      const found = await findShieldTx(p, head);
      if (found === 'range') searchIncomplete = true;
      else if (found !== null) return settle(found);
    } else if (await anySpent(p)) {
      // No receipt of ours, but a nullifier is spent: our own landing (another hash), another payment, or unknown.
      const w = await whoSpent(cur, p, head);
      if (w === 'other') return failedBySpend();
      if (w !== 'unknown') return settle(w);
      return result(id, 'needs-scan', cur, 'nullifier-spent');
    }
    // No receipt, nothing spent. R2 (REG-05): `included` falls back to `submitted` only on evidence, never on a search
    // that could not finish.
    // A recorded bound hash whose receipt is gone (reorg) is evidence too, even when the log search could not finish.
    if (cur.state === 'included' && (!searchIncomplete || typeof p.txHash === 'string')) await advanceTo('submitted', { ...p, includedBlock: null });
    const deep = cur.state === 'submitted' && submittedDeep(p, head);
    if (searchIncomplete) return result(id, pendingStatus(cur), cur, 'log-range-too-large', false, 'not-applicable', deep);
    return result(id, pendingStatus(cur), cur, 'no-receipt', deep);
  }

  /** At least `minConfirmations` blocks since `submitted` was recorded (the abandon evidence floor). */
  const submittedDeep = (p: JournalPayload, head: bigint): boolean => p.submittedAtBlock !== null && head - BigInt(p.submittedAtBlock) >= BigInt(d.minConfirmations);

  async function abandon(q: AbandonRequest): Promise<ReconcileResult> {
    const { intentDigest: id, txHashes, userAcknowledged, acknowledgeIncompleteSearch } = digestArg(q, 'abandon');
    if (userAcknowledged !== true) fail('CONSENT_REQUIRED', 'the user must acknowledge that a signed transaction may still land');
    if (acknowledgeIncompleteSearch !== undefined && acknowledgeIncompleteSearch !== true) fail('INVALID_INPUT', 'acknowledgeIncompleteSearch must be true when given');
    const rawHashes: unknown = txHashes ?? [];
    if (!Array.isArray(rawHashes) || rawHashes.length > 16) return fail('INVALID_INPUT', 'transaction hashes');
    const hashes = (rawHashes as readonly unknown[]).map((h): Hex => (typeof h === 'string' && HASH.test(h.toLowerCase()) ? (h.toLowerCase() as Hex) : fail('INVALID_INPUT', 'transaction hashes')));
    const cur = await journalGet(id);
    if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    if (PRE_SUBMISSION_STATES.includes(cur.state)) {
      const p = await openPayload(cur);
      return result(id, 'abandoned', await step(cur, 'abandoned', stub(p.op)));
    }
    if (cur.state !== 'submitted') return fail('RECONCILIATION_REQUIRED', `cannot abandon an intent in state ${cur.state}: reconcile it`);
    const p = await openPayload(cur);
    if (p.submittedAtBlock === null) return fail('RECONCILIATION_REQUIRED', 'no submission block recorded: reconcile it');
    const head = (await verifyDeployment(o.reader, d)).blockNumber;
    // R1-INT (W6-04): the only receipt that does not refuse is this spend's own (bound) transaction, reverted at the
    // pinned depth. Its proof stays valid and its calldata is public; the record stays watched, and `watchedRetries`
    // refuses any retry of the same payment that does not spend one of the same notes.
    let revertedAt: bigint | null = null;
    for (const h of hashes) {
      const rc = await receiptOf(h);
      if (rc === null) continue;
      const replayable = p.op !== 'deposit' && rc.status === 'reverted' && depthOf(head, rc.blockNumber) >= BigInt(d.minConfirmations) && (await attributed(rc, p));
      if (!replayable) fail('RECONCILIATION_REQUIRED', 'a receipt exists: reconcile it instead');
      if (revertedAt === null || rc.blockNumber > revertedAt) revertedAt = rc.blockNumber;
    }
    let incomplete = false;
    if (p.op === 'deposit') {
      // R2 (REG-06): only a shield bound to this intent refuses; third-party shields to the same npk are ignored.
      const found = await findShieldTx(p, head);
      if (found === 'range') {
        // R2 (REG-08/08b): the search cannot finish (range beyond the cap, or too dense): no inference, but the user may
        // acknowledge the incomplete search; the record stays watched for late inclusion.
        if (acknowledgeIncompleteSearch !== true) fail('RECONCILIATION_REQUIRED', 'the shield search could not finish: abandon needs acknowledgeIncompleteSearch');
        incomplete = true;
      } else if (found !== null) {
        fail('RECONCILIATION_REQUIRED', 'the shield is on chain: reconcile it instead');
      }
    } else if (await anySpent(p)) {
      fail('RECONCILIATION_REQUIRED', 'a nullifier is spent: reconcile and rescan instead');
    }
    const common = { chainId: d.chainId, operation: p.op, submittedAtBlock: Number(p.submittedAtBlock), checkedAtBlock: Number(head), minConfirmations: d.minConfirmations };
    const evidence: AbandonEvidence | RevertedReplayableAbandonEvidence = revertedAt === null
      ? { ...common, receiptFound: false, nullifiersUnspent: p.op === 'deposit' ? null : true, userAcknowledged: true, ...(incomplete ? { searchIncomplete: true as const } : {}) }
      : { ...common, receiptFound: 'reverted-bound', revertedAtBlock: Number(revertedAt), nullifiersUnspent: true, userAcknowledged: true };
    const rec = await step(cur, 'abandoned', p, { reconciled: true, abandonEvidence: evidence });
    return result(id, 'abandoned', rec, revertedAt === null ? (incomplete ? 'log-range-too-large' : 'no-receipt') : 'reverted-replayable');
  }

  // ------------------------------------------------------------------------------------------------- release and repair

  async function release(q: ReleaseRequest): Promise<ReconcileResult> {
    const { intentDigest: id, userAcknowledged } = digestArg(q, 'release');
    if (userAcknowledged !== true) fail('CONSENT_REQUIRED', 'the user must acknowledge that the same payment can then be made again');
    const cur = await journalGet(id);
    if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    // The guard checks the state first; the payload is opened (fail closed) and re-sealed only for a releasable record.
    const rec = await guard.release(id, cur.version, async (c) => seal(await openPayload(cur), ctxOf(c.intentDigest, c.version, c.state)));
    return settledResult(id, rec);
  }

  const journalGuard = (): RailgunJournalGuard => Object.freeze({
    advanceTo: async (intentDigest: string, expectedVersion: number, to: SettlementState, payload: JournalPayloadSource, opts: TransitionOptions = {}): Promise<JournalRecord> => {
      if (!(payload instanceof Uint8Array) && typeof payload !== 'function') return fail('INVALID_INPUT', 'payload must be bytes or a payload function');
      if (typeof intentDigest !== 'string') return fail('INVALID_INPUT', 'no authorization recorded for this intent');
      const cur = await journalGet(intentDigest);
      if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
      if (cur.version !== expectedVersion) return fail('JOURNAL_CONFLICT', 'journal record changed; reload before writing');
      return guard.advanceTo(intentDigest, expectedVersion, to, resealing(await openPayload(cur)), opts);
    },
  });

  async function repairJournalPayload(q: JournalRepairRequest): Promise<JournalRepairResult> {
    const { intentDigest: id, userAcknowledged } = digestArg(q, 'repair');
    if (userAcknowledged !== true) fail('CONSENT_REQUIRED', 'the user must acknowledge the journal repair');
    const cur = await journalGet(id);
    if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    const out = (r: JournalRecord, repaired: boolean): JournalRepairResult => Object.freeze({ intentDigest: id, journalVersion: r.version, repaired });
    if ((await tryOpen(cur, ctxOf(id, cur.version, cur.state))) !== null) return out(cur, false);
    for (let v = cur.version - 1; v >= Math.max(1, cur.version - REPAIR_WINDOW); v--) {
      for (const st of SETTLEMENT_STATES) {
        const p = await tryOpen(cur, ctxOf(id, v, st));
        // A record written at or after submission needs a payload written at or after submission (its nullifiers, npk
        // and calldata digests); an earlier pre-submission stub of the same intent cannot stand in for it.
        if (p === null || (cur.everSubmitted && p.txKeccak.length === 0)) continue;
        return out(await guard.reseal(id, cur.version, resealing(p)), true);
      }
    }
    return fail('INVALID_INPUT', 'journal payload unrecoverable: restore the wallet from its recovery inventory');
  }

  // ------------------------------------------------------------------------------------------------- recovery bindings

  async function recoveryBindings(opts: RecoveryBindingsOptions = {}): Promise<RailgunRecoveryBindings> {
    if (!isObj(opts)) return fail('INVALID_INPUT', 'recovery bindings options must be an object');
    const { previous, lastFullScan } = opts as RecoveryBindingsOptions;
    const prev = previous ?? null;
    if (prev !== null) {
      if (!isVerifiedInventory(prev)) fail('INVALID_INPUT', 'previous inventory must come from decodeInventory');
      if (prev.walletFingerprint !== walletPin) rgFail('ENGINE_MISMATCH', 'previous inventory is for another wallet');
    } else if (lastFullScan !== undefined && lastFullScan !== null) fail('INVALID_INPUT', 'lastFullScan needs the previous inventory');
    const records = await guard.records();
    const intents: InventoryIntent[] = [];
    let first: number | null = null;
    let last: number | null = null;
    for (const r of records) {
      const open = intentClass(r) !== 'final';
      if (!open && r.state !== 'confirmed') continue;
      const p = await openPayload(r);
      const onChain = r.state === 'included' || r.state === 'confirmed';
      const block = onChain && typeof p.includedBlock === 'string' ? Number(p.includedBlock) : null;
      if (block !== null) {
        first = first === null || block < first ? block : first;
        last = last === null || block > last ? block : last;
      }
      if (!open) continue;
      intents.push(Object.freeze({
        intentDigest: r.intentDigest, chainId: d.chainId, state: r.state, everSubmitted: r.everSubmitted, txHash: p.txHash ?? null,
        nullifiers: Object.freeze(p.nullifiers.map((n) => Object.freeze({ treeNumber: p.tree, nullifier: n }))), includedBlock: block,
        txKeccak: Object.freeze([...p.txKeccak]), npk: p.op === 'deposit' ? p.npk : null,
      }));
    }
    const live = Object.freeze({
      chainId: d.chainId, journal: Object.freeze(records.map(viewOf)), journalRecordCount: records.length, intents: Object.freeze(intents),
      ownActivity: first === null || last === null ? null : Object.freeze({ firstBlock: first, lastBlock: last }),
    });
    // R2 (REG-4, integration): never drop what the previous inventory knew and this journal does not. One builder for the
    // next inventory, the recovery module's: a lost, replaced or rolled-back journal stays visible (kept intents,
    // record count, sticky `lost`) to the spend gate, the deposit gate and restore.
    let next: RailgunRecoveryInventory | null = null;
    let carried: string[] = [];
    if (prev !== null) {
      next = nextInventoryFrom(prev, { ...live, lastFullScan: lastFullScan ?? null });
      const byDigest = new Map(intents.map((i) => [i.intentDigest, i]));
      carried = next.intents.filter((i) => {
        const l = byDigest.get(i.intentDigest);
        return l === undefined || l.state !== i.state || l.everSubmitted !== i.everSubmitted;
      }).map((i) => i.intentDigest).sort();
    }
    return Object.freeze({
      ...live, railgunProxies: Object.freeze({ [d.chainId]: d.proxy }), minConfirmations: Object.freeze({ [d.chainId]: d.minConfirmations }),
      journalCoverage: next?.journalCoverage ?? 'complete', carriedForward: Object.freeze(carried), nextInventory: next,
    });
  }

  const provider: RailgunSettlementProvider = {
    descriptor, deployment: d, deploymentDigest, capabilities, guarantees, availability, recoveryRequirements, checkEligibility, readBalance, authorize, reconcile, abandon,
    recoveryBindings, release, journalGuard, repairJournalPayload,
    ...(ops.includes('deposit') ? { prepareDeposit: async (i: SettlementIntent) => (await quote('deposit', i)).prepared } : {}),
    ...(ops.includes('private-transfer') ? { preparePrivateTransfer: async (i: SettlementIntent) => (await quote('private-transfer', i)).prepared } : {}),
    ...(ops.includes('withdrawal') ? { prepareWithdrawal: async (i: SettlementIntent) => (await quote('withdrawal', i)).prepared } : {}),
  };
  return Object.freeze(provider);
}
