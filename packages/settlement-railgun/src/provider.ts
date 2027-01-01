import {
  CAPABILITIES, LOCAL_CHAIN_ID, OPERATIONS, PRE_SUBMISSION_STATES, SettlementGuard, UINT120_MAX, assertAmountInBounds, assertBoundActivation,
  assertDisclosureComplete, assertEligible, assertPreparedOperation, assertQuoteUnchanged, canonicalRecipientAddress, createNetworkPolicy, eligibilityRequirement,
  fail, feeFromBps, intentContentKey, intentDigest, isSettlementError, payloadContext, requireOperation, resolveAsset, validateDescriptor, validateIntent,
  type AbandonEvidence, type ApprovalVerifier, type AssetEntry, type BalanceReport, type Capability, type CapabilityMatrix, type CapabilityReport,
  type CapabilityStatus, type EligibilityResult, type ExternalParty, type FeeAsset, type FeeComponent, type FeeDisclosure, type FeeKind,
  type IntentJournalPort, type JournalRecord, type NetworkPolicy, type Operation, type OwnerApprovalRecord, type PossiblyPaidAbandonEvidence, type PreparedOperation, type PreparedStep,
  type PrivacyGuarantees, type ProviderAvailability, type ProviderDescriptor, type RecoveryRequirement, type RevertedReplayableAbandonEvidence, type SettlementIntent,
  type SettlementProvider, type SettlementState, type SubmissionMode, type TransitionOptions,
} from '@ghostpay/settlement-provider';
import { isAddress, keccak256 } from 'viem';
import { decodeRailgunAddressFor } from './address.js';
import type { Sha256Port } from './artifacts.js';
import { checkShieldTx, checkTransact, type TransactRules } from './calldata.js';
import {
  MAX_LOG_RANGE_BLOCKS, NULLIFIED_TOPIC, SHIELD_TOPIC, decodeNullifiedLog, decodeShieldLog, decodeTransactLog, decodeUnshieldLog, estimateGasFrom, readAllowance,
  readLogs, readNullifierSpent, readReceipt, readTokenBalance, readTokenBlocked, readTransaction, rpc, type LogRead,
} from './chain.js';
import { railgunDeploymentDigest, validateDeployment, verifyDeployment, type DeploymentCheck, type RailgunDeployment } from './deployment.js';
import { TXT, guaranteeFor, spendParties } from './disclosures.js';
import { RailgunSettlementError, isRailgunError, rgFail, type RailgunErrorReason } from './errors.js';
import {
  checkBalances, checkBroadcasterQuote, checkGas, checkPoiLists, checkProved, checkShield, checkStatus, type BroadcasterQuote, type ChainReader,
  type ChainLog, type ChainReceipt, type GasEstimate, type ProofVerifier, type RailgunBroadcasterPort, type RailgunEnginePort, type UnsignedEvmTransaction,
} from './port.js';
import { assertPoseidonVectors } from './poseidon.js';
import {
  RAILGUN_RECOVERY_REQUIREMENTS, assertRailgunSpendSafeguards, checkInventoryCompleteness, intentClass, isVerifiedInventory, railgunWalletFingerprint, type InventoryIntent,
  type JournalView, type LocalEngineState, type RestorePhase, type SpendSafeguardPolicy, type VerifiedBackupConfirmation, type VerifiedRailgunInventory,
} from './recovery/index.js';
import { address, isObj, seconds, toBytes32, type Hex } from './util.js';
import { verifyTransactChainState, verifyTransactProof } from './verify.js';
import { assertVerifierKnownAnswers } from './verifier-kat.js';

export const RAILGUN_PROVIDER_ID = 'railgun-v2';
export const RAILGUN_PROVIDER_VERSION = '0.3.0';
/** Gas bound added for the ERC-20 `approve` of a deposit (standard ERC-20 approve is far below this). */
export const APPROVAL_GAS_BOUND = 100_000n;
const QUOTE_TTL_SECONDS = 300;
/** Most transactions looked up to attribute the `Shield` logs of one deposit (R2, REG-06). */
const MAX_ATTRIBUTION_LOOKUPS = 256;
/** Search windows after the first one in which the spender of used notes is looked for (about 8 weeks at 12 s, W4-FUNDS-2). */
const MAX_LATE_WINDOWS = 4;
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
   * every journal write: a watched or pending record missing from it, or a live record count below its
   * `journalRecordCount`, blocks spends (INVENTORY_INCOMPLETE). R2 (REG-4): build it from the PREVIOUS inventory and
   * {@link RailgunSettlementProvider.recoveryBindings}, never from the bindings alone (see {@link RailgunRecoveryBindings}).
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

/**
 * R2 (REG-07): the factory reads every option once and uses only that copy. Changing the options object later has no
 * effect: to change or withdraw an option (for example the approval), build a new provider and drop the old one.
 */
export interface RailgunProviderOptions {
  /** The single deployment this instance serves. Re-validated by the factory (R1, W1c D1b / W6-05). */
  readonly deployment: RailgunDeployment;
  /** Chain and asset allowlist (settlement-provider `createNetworkPolicy`). Off 31337 assets must be owner-approved. */
  readonly policy: NetworkPolicy;
  readonly port: RailgunEnginePort;
  readonly reader: ChainReader;
  /**
   * Trusted Groth16 verifier (e.g. snarkjs `groth16.verify`). Known-answer tested by the factory; every spend proof goes
   * through it. The test catches a wrong or stubbed verifier, not one that answers honestly first and lies later.
   */
  readonly verifier: ProofVerifier;
  readonly journal: IntentJournalPort;
  /**
   * Encrypts the journal payload (nullifiers, tx digests) with `ctx` as associated data. `open` reverses it and MUST
   * refuse another `ctx`. `ctx` names the version and state the payload was sealed for, which a journal port must keep
   * (`JournalRecord.sealedFor`; R2, REG-04).
   * An error of `open` with `code` `unavailable` or `locked` says that it could not try. Any other one says that the payload does not open.
   */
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
  /**
   * R2 (REG-09): `true` when the user was told that this same payment (operation, recipient, asset, amount) is already
   * confirmed and asked to pay it again. Without it such a payment is refused with `REPEAT_PAYMENT`.
   */
  readonly repeatPayment?: boolean;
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
 * `needs-scan`: evidence cannot be attributed to this intent, or its notes were spent and the spender is not known.
 * `failed` with evidence `nullifier-spent` (R2, REG-03): another final transaction spent its notes; it can never land.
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
  /**
   * `provider.abandon` can record chain evidence for this submitted intent now. With evidence `log-range-too-large` it
   * is false: `abandon` then also needs `acknowledgeUnsearched: true` (R2, REG-08); see also `matchingDeposit`.
   */
  readonly abandonable: boolean;
  /**
   * AB2-NEW-07: present (literal true) when a shield to this deposit's note, of the same token and amount, is on chain in a
   * transaction that cannot be bound to it: a wallet that wrapped the call, or a transaction the chain reader does not
   * return. It is most likely this deposit: paying again can deposit twice. `abandon` then needs
   * `acknowledgeMatchingDeposit: true`.
   */
  readonly matchingDeposit?: true;
  /**
   * AB2-R3-02: hash of a final transaction that spent all notes of this spend, when what this device still knows of the
   * payment (after a repair) cannot tell whether that transaction is this payment. Show it: the user may be able to tell.
   * The payment can never land any more, but it MAY ALREADY HAVE BEEN MADE. `abandon` then needs
   * `acknowledgePossiblyPaid: true`. Also present on the result of that abandon, and on later ones.
   */
  readonly possiblyPaidIn?: string;
  /**
   * W5-REQUEST-4: hash of the transaction that made this payment, once it is on chain (`included`, `confirmed` or
   * `fee-discrepancy`). It can differ from the hash that the wallet named, for example after a speed-up. Show this one.
   */
  readonly transactionHash?: string;
  readonly feeCheck: FeeCheck;
}

/**
 * What the recovery module needs from this provider (R1-INT; worker C's integration notes): pass `journal`,
 * `railgunProxies` and `minConfirmations` to `restoreRailgunWallet`, and build the next inventory with `intents`,
 * `journalRecordCount` and `ownActivity`.
 *
 * R2 (REG-4): the bindings only know the journal of this device. After that journal was lost or replaced they no longer
 * name what is in flight, so an inventory built from them alone would forget it. The next inventory must keep every
 * non-final intent of the previous one that this journal does not know, must not lower `journalRecordCount`, and must
 * keep journal coverage `lost`.
 */
export interface RailgunRecoveryBindings {
  /** Every journal record, released ones included, validated: restore `journal` (RG-REC-01). */
  readonly journal: readonly JournalView[];
  /** `journal.length`: the inventory's and the gate's `journalRecordCount` (RG-REC-01). */
  readonly journalRecordCount: number;
  /**
   * Inventory intents of every record that is not final (before submission, may be on chain, or abandoned after
   * submission and watched), with the recorded `txKeccak`, the deposit `npk`, the spend nullifiers and, once a bound
   * receipt was reconciled, its `txHash` and `includedBlock` (W6-03, RG-REC-06). Final records are left out. A record
   * whose payload cannot be opened takes its evidence from `previous`, or has none, which keeps the spend gate closed
   * (R2, REG-04).
   */
  readonly intents: readonly InventoryIntent[];
  /**
   * R2 (REG-04): digests of the records above, and of confirmed ones, whose sealed payload could not be opened (another
   * key, damaged storage). The way on for one that may be on chain is `reconcile` with the last verified inventory as
   * `previous` (AB2-NEW-03), so keep that inventory until then. A sealer that does not work now is WALLET_UNAVAILABLE.
   */
  readonly unreadable: readonly string[];
  /** `{ [deployment.chainId]: deployment.proxy }`: restore `railgunProxies` (W6-03). */
  readonly railgunProxies: Readonly<Record<number, string>>;
  /** `{ [deployment.chainId]: deployment.minConfirmations }`: restore `minConfirmations` (W6-10). */
  readonly minConfirmations: Readonly<Record<number, number>>;
  /**
   * Lowest and highest included block of this wallet's own reconciled intents on the deployment chain, or null. Merge
   * it into the inventory chain record (`firstActivityBlock`, `lastActivityBlock`) with the wallet's other activity.
   */
  readonly ownActivity: { readonly firstBlock: number; readonly lastBlock: number } | null;
}

export interface ReconcileQuery {
  readonly intentDigest: string;
  readonly txHash?: string;
  readonly searchFromBlock?: number;
  readonly previous?: VerifiedRailgunInventory;
}
export interface AbandonQuery {
  readonly intentDigest: string;
  readonly txHashes?: readonly string[];
  readonly userAcknowledged: true;
  readonly acknowledgeUnsearched?: true;
  readonly acknowledgeMatchingDeposit?: true;
  readonly acknowledgePossiblyPaid?: true;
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
  /**
   * Reads chain evidence bound to this intent and advances the journal. Required before any retry. R2: without a usable
   * `txHash` it reads the recorded one, then searches the logs from the submission block, or from `searchFromBlock`, over
   * at most `MAX_LOG_RANGE_BLOCKS` (a deposit's own `Shield`, a spent note's `Nullified`). W4-FUNDS-2: unless `searchFromBlock` is
   * above the submission block, the `minConfirmations` blocks below that block are searched too. For a spent note without
   * `searchFromBlock`, so are the blocks after that range, in a few more windows of the same size.
   *
   * AB2-NEW-03: with `previous` (the last verified inventory of this wallet), a record that may be on chain and whose journal
   * payload does not open any more gets its evidence back from there, and is then reconciled as usual. The submission
   * block is not in the inventory: the depth for `abandon` counts from this repair, and logs are searched from the wallet
   * creation block. Without an intent with evidence in `previous`: RECONCILIATION_REQUIRED. The inventory does not hold the
   * amounts or outputs, so a spend whose notes another transaction spent may end as `possiblyPaidIn` (AB2-R3-02).
   */
  reconcile(q: ReconcileQuery): Promise<ReconcileResult>;
  /**
   * Gives up an intent (R1, W6-04). Before submission: always. After submission: only with chain evidence (no receipt
   * for `txHashes`, no Shield log for the note, nullifiers unspent, at least `minConfirmations` blocks after submission)
   * and `userAcknowledged`; the intent stays watched for late inclusion. R1-INT: a spend whose own bound transaction
   * reverted at depth with its nullifiers unspent may also be abandoned (`reverted-replayable`); a retry must then spend
   * one of the same notes (`RETRY_NOT_EXCLUSIVE`). R2 (REG-08): a deposit whose log search could not cover the whole range
   * also needs `acknowledgeUnsearched: true`: the user was told that the deposit may already be on chain, and that paying
   * again can shield twice. AB2-NEW-07: when the search found a matching deposit (`ReconcileResult.matchingDeposit`), only
   * `acknowledgeMatchingDeposit: true` does: the user was told that the deposit is most likely on chain already.
   * AB2-R3-02: `acknowledgePossiblyPaid: true` ends a spend with a `ReconcileResult.possiblyPaidIn`, also one that is already
   * watched: the user was told that the payment may already have been made. Name that hash in `txHashes` when the search
   * would not reach it. The same payment again then needs `repeatPayment: true`.
   */
  abandon(q: AbandonQuery): Promise<ReconcileResult>;
  /**
   * R1-INT: journal view, inventory intents, proxy and finality depth for the recovery module. R2 (REG-04): pass the last
   * verified inventory as `previous`, so an intent whose journal payload cannot be opened keeps its evidence. C2V2-04: a
   * confirmed payment is listed too while it spent a note of a payment that is still watched, here or in `previous`. That
   * proves to a restore that the watched one can never land.
   */
  recoveryBindings(q?: { readonly previous?: VerifiedRailgunInventory }): Promise<RailgunRecoveryBindings>;
}

// ---------------------------------------------------------------------------------------------------------------

const enc = (v: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const DEFAULT_OPS: readonly Operation[] = ['deposit', 'private-transfer', 'withdrawal'];
/** providerData keys an authorization must not change against the reviewed quote. */
const BOUND_KEYS = ['deploymentId', 'deploymentStatus', 'proxy', 'shieldFeeBps', 'unshieldFeeBps', 'broadcaster', 'minGasPrice'] as const;
const strictChecksum = (a: string): boolean => isAddress(a, { strict: true });
const HASH = /^0x[0-9a-f]{64}$/;
const DIGITS = /^[0-9]{1,78}$/;

/** Duplicate-payment options of every `acquire` (W6-09; R2, REG-09). */
interface Duplicates {
  readonly contentKey: string;
  readonly exclusive: true;
  readonly repeatAcknowledged: boolean;
}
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
  /** R2 (REG-03): commitments of the spend's output notes, as its `Transact` event would list them (absent in older payloads). */
  readonly commitments?: readonly Hex[];
  /** AB2-NEW-07: a deposit's token (absent in older payloads). */
  readonly token?: Hex;
  /**
   * AB2-NEW-03: only in a payload rebuilt from the inventory: the first block the transaction can be in, as a decimal
   * string, or null when it is not known. `submittedAtBlock` is then the head at the rebuild.
   */
  readonly searchFrom?: string | null;
  /** AB2-R3-02: only in a rebuilt payload: the hash that the inventory held with its block, so already judged to be this payment. */
  readonly landedHash?: Hex;
  /** AB2-R3-02: the user gave it up knowing that it may already have been paid. */
  readonly possiblyPaid?: true;
}

/** Whether a transaction is the one handed out for an intent (W6-03). `copy` (R3SR-V2-05): its calldata, from another sender. */
type Binding = 'bound' | 'copy' | 'foreign' | 'unknown';
/** What the transaction that spent a spend's notes did to it (R2, REG-03; `indistinct`: AB2-R3-02). */
type Verdict = 'landed' | 'superseded' | 'indistinct';
interface Spender {
  readonly rc: ChainReceipt;
  readonly verdict: Verdict;
}
/** Result of a deposit's log search: its bound transaction, else what the logs allow to say. */
interface ShieldSearch {
  readonly own: Hex | null;
  readonly matching: boolean;
  readonly complete: boolean;
}
const UNREADABLE = 'journal payload unreadable: reconcile with the last inventory as `previous`';

function validPayload(p: unknown): p is JournalPayload {
  if (!isObj(p)) return false;
  const { v, op, tree, nullifiers, npk, txKeccak, submittedAtBlock, submitter, expected, feeCheck, txHash, includedBlock, commitments, token, searchFrom, landedHash, possiblyPaid } = p;
  const hashes = (x: unknown): boolean => Array.isArray(x) && x.length <= 64 && x.every((h) => typeof h === 'string' && HASH.test(h));
  const exp = expected === null || (isObj(expected) && typeof expected['net'] === 'string' && DIGITS.test(expected['net']) && typeof expected['fee'] === 'string' &&
    DIGITS.test(expected['fee']) && (expected['to'] === null || (typeof expected['to'] === 'string' && /^0x[0-9a-f]{40}$/.test(expected['to']))));
  return v === 2 && OPERATIONS.includes(op as Operation) && typeof tree === 'number' && Number.isSafeInteger(tree) && tree >= 0 && hashes(nullifiers) && hashes(txKeccak) &&
    (npk === null || (typeof npk === 'string' && HASH.test(npk))) && (submittedAtBlock === null || (typeof submittedAtBlock === 'string' && DIGITS.test(submittedAtBlock))) &&
    (submitter === null || (typeof submitter === 'string' && /^0x[0-9a-f]{40}$/.test(submitter))) && exp &&
    (feeCheck === null || feeCheck === 'match' || feeCheck === 'discrepancy' || feeCheck === 'not-applicable') &&
    (txHash === undefined || txHash === null || (typeof txHash === 'string' && HASH.test(txHash))) &&
    (includedBlock === undefined || includedBlock === null || (typeof includedBlock === 'string' && DIGITS.test(includedBlock))) &&
    (commitments === undefined || hashes(commitments)) && (token === undefined || (typeof token === 'string' && /^0x[0-9a-f]{40}$/.test(token))) &&
    (searchFrom === undefined || searchFrom === null || (typeof searchFrom === 'string' && DIGITS.test(searchFrom))) &&
    (landedHash === undefined || (typeof landedHash === 'string' && HASH.test(landedHash))) && (possiblyPaid === undefined || possiblyPaid === true);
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

/**
 * One read of every option (R2, REG-07): the known-answer test, the checks and every later use see the same values.
 * Mutable plain data (operations, timeouts, content key, approval, policy) is copied.
 */
function snapshotOptions(raw: RailgunProviderOptions): RailgunProviderOptions {
  const {
    deployment, policy, port, reader, verifier, journal, seal, open, expectedWallet, contentKeySecret, recoveryState, approval, approvalVerifier, broadcaster, operations,
    maxBroadcasterFeeBps, eligibilityMaxAgeSeconds, poiMaxAgeSeconds, timeouts, clock, subtle,
  } = raw;
  for (const f of [seal, open]) if (typeof f !== 'function') fail('INVALID_INPUT', 'seal and open must be functions');
  for (const f of [approvalVerifier, clock, recoveryState]) if (f !== undefined && typeof f !== 'function') fail('INVALID_INPUT', 'approvalVerifier, clock and recoveryState must be functions');
  for (const p of [port, reader, journal]) if (!isObj(p)) fail('INVALID_INPUT', 'port, reader and journal must be objects');
  if (!(contentKeySecret instanceof Uint8Array) || contentKeySecret.length < 16 || contentKeySecret.length > 256) fail('INVALID_INPUT', 'contentKeySecret must be 16..256 bytes');
  if (operations !== undefined && !Array.isArray(operations)) fail('INVALID_INPUT', 'operations must be an array');
  let own: OwnerApprovalRecord | undefined = approval;
  if (isObj(approval)) {
    const copy = { ...approval };
    own = Object.freeze({ ...copy, ...(Array.isArray(copy.chainIds) ? { chainIds: Object.freeze([...(copy.chainIds as readonly number[])]) } : {}) });
  }
  return Object.freeze({
    deployment, policy: createNetworkPolicy(policy), port, reader, verifier, journal, seal, open, expectedWallet, contentKeySecret: new Uint8Array(contentKeySecret),
    ...(recoveryState === undefined ? {} : { recoveryState }), ...(own === undefined ? {} : { approval: own }), ...(approvalVerifier === undefined ? {} : { approvalVerifier }),
    ...(broadcaster === undefined ? {} : { broadcaster }), ...(operations === undefined ? {} : { operations: Object.freeze([...(operations as readonly Operation[])]) }),
    ...(maxBroadcasterFeeBps === undefined ? {} : { maxBroadcasterFeeBps }), ...(eligibilityMaxAgeSeconds === undefined ? {} : { eligibilityMaxAgeSeconds }),
    ...(poiMaxAgeSeconds === undefined ? {} : { poiMaxAgeSeconds }), ...(timeouts === undefined ? {} : { timeouts: Object.freeze({ ...timeouts }) }),
    ...(clock === undefined ? {} : { clock }), ...(subtle === undefined ? {} : { subtle }),
  });
}

const isTimeout = (e: unknown): boolean => isRailgunError(e) && e.reason === 'PORT_TIMEOUT';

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
  let walletPin: string;
  try {
    walletPin = typeof o.expectedWallet === 'string' && /^sha256:[0-9a-f]{64}$/.test(o.expectedWallet) ? o.expectedWallet : await railgunWalletFingerprint(o.expectedWallet);
  } catch {
    return fail('INVALID_INPUT', 'expectedWallet must be a 127-character 0zk address or its sha256 fingerprint');
  }
  if (!o.expectedWallet.startsWith('sha256:')) decodeRailgunAddressFor(o.expectedWallet, d.chainId);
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
    provenance: [`deployment ${d.id} (${d.status})`, ...d.provenance,
      'adapter ABI and checks transcribed from Railgun-Privacy/contract @36bcf5ed; the deployed implementation is named by the deployment entries above',
      '@railgun-community/wallet 11.3.5, engine 9.9.1 (W1 harness)'],
  });

  const rep = (capability: Capability, status: CapabilityStatus, reason: string, disclosures: string[] = [], externalServices: ExternalParty[] = [], submissionModes: SubmissionMode[] = []): CapabilityReport =>
    ({ capability, status, reason, disclosures, externalServices, submissionModes });
  const spendModes: SubmissionMode[] = relayOffered ? ['self-submission', 'relayed-submission'] : ['self-submission'];
  const spendServices: ExternalParty[] = spendParties(local);
  const spendStatus: CapabilityStatus = local ? 'supported' : 'requires-external-service';
  const spendDisclosures = [...(local ? [TXT.local] : [TXT.poi, TXT.poiAsserted, TXT.poiPending, TXT.indexer, TXT.artifactHost]), TXT.confirmed, TXT.atRest];

  const ownMatrix: CapabilityMatrix = Object.freeze({
    deposit: ops.includes('deposit') ? rep('deposit', 'supported', 'Shield an ERC-20 test token into RAILGUN from your public wallet.', [TXT.shield, TXT.shieldFee, TXT.governance, TXT.selfSubmit, TXT.confirmed], [], ['self-submission'])
      : rep('deposit', 'unsupported', 'Not offered by this instance.'),
    'private-transfer': ops.includes('private-transfer') ? rep('private-transfer', spendStatus, 'Private transfer to a 0zk address with a locally generated proof.', [...spendDisclosures, TXT.noTransferFee], spendServices, spendModes)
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
  /**
   * Withdrawal: canonical 0x address, EIP-55 checked when mixed case (R1, W6-06). Not a token of the policy: its contract would
   * keep the tokens for ever (W4-FUNDS-1). Others: the 0zk master public key.
   */
  const recipientOf = (intent: SettlementIntent): bigint | Hex => {
    if (intent.operation === 'withdrawal') {
      let to: string;
      try {
        to = canonicalRecipientAddress(intent.recipient, strictChecksum);
      } catch {
        return rgFail('RECIPIENT_INVALID', 'withdrawal recipient must be a lowercase or correctly checksummed 0x address, not zero');
      }
      if (to === d.proxy) rgFail('RECIPIENT_INVALID', 'withdrawal recipient must not be the RAILGUN proxy');
      if (o.policy.assets.some((a) => a.chainId === d.chainId && a.address.toLowerCase() === to)) rgFail('RECIPIENT_INVALID', 'withdrawal recipient must not be a token contract');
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
    const check = await verifyDeployment(o.reader, d, tokenRef(asset));
    // W5-LEADS-2: a shield behind an approval is not estimated on chain, so without this the user pays for an approval in vain.
    if (op === 'deposit' && (await readTokenBlocked(o.reader, d.proxy, asset.address as Hex))) rgFail('TOKEN_BLOCKED', 'the RAILGUN contract refuses new shields of this token');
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
    const { chainId, asset: rawAsset, amount } = q;
    const asset = assetFor(chainId, rawAsset);
    assertAmountInBounds(amount, descriptor.maxAmount);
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
    if (b.Spendable >= amount) return r('verified', 'Enough balance has a valid POI status, as asserted by the RAILGUN engine.', 'railgun-engine:poi-buckets');
    if (b.Spendable + pending >= amount) return r('pending', 'Part of the balance is still waiting for POI verification.', 'railgun-engine:poi-buckets');
    if (b.ShieldBlocked > 0n) return r('blocked', 'Part of the balance is blocked by the POI list.', 'railgun-engine:poi-buckets');
    return r('unavailable', 'Not enough private balance in any POI state.', 'railgun-engine:poi-buckets');
  }

  async function readBalance(q: { readonly chainId: number; readonly asset: string }): Promise<BalanceReport> {
    const { chainId, asset: rawAsset } = q;
    const asset = assetFor(chainId, rawAsset);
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

  /**
   * Contexts a payload may have been sealed for (R2, REG-04). `sealedFor` names it when a journal move kept the payload.
   * R1 code moved records (`advanceTo`, `release`) without recording it: such a record is still opened with the context
   * of one of up to three versions before the named one, after submission. AB2-NEW-04: also when a later R2 move recorded the
   * context R1 code left behind, and for a watched record. The intent digest is always this record's own.
   */
  function contextsOf(r: JournalRecord): readonly SealContext[] {
    const own = payloadContext(r);
    if (r.everSubmitted && PRE_SUBMISSION_STATES.includes(own.state)) return []; // sealed before anything was sent: stale
    if (!r.everSubmitted) return [own];
    const earlier = [1, 2, 3].filter((k) => own.version > k).flatMap((k) => (['submitted', 'included', 'confirmed', 'abandoned'] as const).map((state) => ctxOf(r.intentDigest, own.version - k, state)));
    return [own, ...earlier];
  }

  /** @throws WALLET_UNAVAILABLE when `open` could not try or gave no answer, INVALID_INPUT when the payload does not open. */
  async function openPayload(r: JournalRecord): Promise<JournalPayload> {
    let untried = false;
    const open = async (c: SealContext): Promise<Uint8Array> => {
      try {
        return await o.open(r.payload, c);
      } catch (e) {
        untried ||= ['unavailable', 'locked'].includes(String((Object(e) as { readonly code?: unknown }).code)); // `timed` drops the cause
        throw e;
      }
    };
    for (const c of contextsOf(r)) {
      try {
        const p: unknown = JSON.parse(new TextDecoder().decode(await timed(() => open(c), T.call, undefined, 'WALLET_UNAVAILABLE')));
        if (validPayload(p)) return p;
      } catch (e) {
        if (!isTimeout(e)) continue;
        untried = true;
        break; // a hanging `open` is not asked again for the other contexts
      }
    }
    return untried ? rgFail('WALLET_UNAVAILABLE', 'journal payloads cannot be opened now') : fail('INVALID_INPUT', 'journal payload unreadable');
  }
  /**
   * The payload, or null when it does not open: for reads that must not stop at one bad record (R2, REG-04).
   * @throws WALLET_UNAVAILABLE when it could not be opened now, which says nothing about the record (LCO-1, LCO-2).
   */
  const tryPayload = (r: JournalRecord): Promise<JournalPayload | null> =>
    openPayload(r).catch((e: unknown) => (isRailgunError(e) && e.reason === 'WALLET_UNAVAILABLE' ? Promise.reject(e) : null));

  /**
   * Tells one damaged record from a sealer that does not work now (locked vault): a probe must survive seal and open.
   * Without it a locked vault would export every intent without its evidence. @throws WALLET_UNAVAILABLE.
   */
  async function assertSealerWorks(r: JournalRecord): Promise<void> {
    const c = ctxOf(r.intentDigest, r.version, r.state);
    const sealed = await seal(stub('deposit'), c);
    const back = await timed(() => o.open(sealed, c), T.call, undefined, 'WALLET_UNAVAILABLE');
    if (!(back instanceof Uint8Array) || new TextDecoder().decode(back) !== JSON.stringify(stub('deposit'))) rgFail('WALLET_UNAVAILABLE', 'journal payloads cannot be opened now');
  }

  /** Writes `p` without a state change, for a record that may still be on chain (AB2-NEW-03). */
  const rewrite = async (r: JournalRecord, p: JournalPayload): Promise<JournalRecord> =>
    guard.replacePayload(r.intentDigest, r.version, await seal(p, ctxOf(r.intentDigest, r.version + 1, r.state)));

  /**
   * AB2-NEW-03: gives a record whose payload does not open any more its evidence back from the previous inventory. A digest is
   * authorized once, so that evidence is this attempt's own. The amounts are not in the inventory: there is no fee check,
   * and any unbound shield to the note counts as a possible landing.
   * @throws WALLET_UNAVAILABLE when the sealer does not work now, also for this one payload (SWP-3): the old bytes are lost with the write.
   *   RECONCILIATION_REQUIRED without evidence.
   */
  async function repairPayload(r: JournalRecord, previous: VerifiedRailgunInventory, head: bigint): Promise<{ readonly rec: JournalRecord; readonly p: JournalPayload }> {
    await assertSealerWorks(r);
    const again = await tryPayload(r); // the sealer may have been locked a moment ago
    if (again !== null) return { rec: r, p: again };
    const known = previous.intents.find((i) => i.intentDigest === r.intentDigest && i.chainId === d.chainId);
    const npk = known?.npk ?? null;
    const tree = known?.nullifiers[0]?.treeNumber ?? 0;
    if (known === undefined || (npk === null && known.nullifiers.length === 0) || known.nullifiers.some((n) => n.treeNumber !== tree)) {
      return fail('RECONCILIATION_REQUIRED', 'the previous inventory has no evidence for this intent');
    }
    // AB2-R3-01, R3SR-V2-01: the creation block bounds the search only where the recovery scan plan starts from it. One above the
    // first activity, or without a recorded first activity (an included payment is none), may be too late.
    const plan = checkInventoryCompleteness(previous, { journal: [] }).scanPlan.find((c) => c.chainId === d.chainId);
    const searchFrom = plan?.source === 'creation-block' ? plan.startBlock.toString() : null;
    const p: JournalPayload = {
      // The inventory does not say which spend it was; both are reconciled by their nullifiers.
      ...stub(npk === null ? 'private-transfer' : 'deposit'), tree, nullifiers: known.nullifiers.map((n) => n.nullifier as Hex), npk: npk as Hex | null,
      txKeccak: [...(known.txKeccak ?? [])] as Hex[], submittedAtBlock: head.toString(), txHash: known.txHash as Hex | null,
      includedBlock: r.state === 'included' && known.includedBlock !== null ? known.includedBlock.toString() : null, searchFrom,
      ...(known.txHash !== null && known.includedBlock !== null ? { landedHash: known.txHash as Hex } : {}), ...(known.possiblyPaid === true ? { possiblyPaid: true as const } : {}),
    };
    return { rec: await rewrite(r, p), p };
  }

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
  async function spendGate(head: bigint): Promise<void> {
    const getState = o.recoveryState as () => Promise<RailgunRecoveryState>;
    let st: unknown;
    try {
      st = await timed(() => getState(), T.call, undefined, 'WALLET_UNAVAILABLE', true);
    } catch (e) {
      if (isSettlementError(e) && !isRailgunError(e)) throw e;
      return fail('RECOVERY_SAFEGUARD_UNMET', 'recovery state is unavailable');
    }
    if (!isObj(st)) return fail('RECOVERY_SAFEGUARD_UNMET', 'recovery state is malformed');
    const { inventory, backupConfirmation, local: localState, restorePhase, policy, deploymentBlocks } = st;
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
   * two trees are two different notes. AB2-R3-02: an attempt the user gave up as possibly paid can never land, but the payment
   * then needs the same question as a confirmed one (`REPEAT_PAYMENT`).
   */
  async function watchedRetries({ contentKey, repeatAcknowledged }: Duplicates): Promise<readonly { readonly tree: number; readonly nullifiers: readonly Hex[] }[]> {
    const out: { readonly tree: number; readonly nullifiers: readonly Hex[] }[] = [];
    for (const { record } of await guard.open()) {
      if (record.state !== 'abandoned' || !record.everSubmitted || record.contentKey !== contentKey) continue;
      const p = await openPayload(record);
      if (p.op === 'deposit') continue;
      if (await anySpent(p)) {
        if (p.possiblyPaid !== true) rgFail('NULLIFIER_SPENT', 'an abandoned earlier attempt of this payment may have landed: reconcile it first');
        if (!repeatAcknowledged) rgFail('REPEAT_PAYMENT', 'this same payment may already have been made: ask the user before paying it again');
        continue;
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
   * Content-key copy of the intent with the canonical recipient, so another spelling of it is the same payment (W6-09,
   * W6-06). R2 (REG-02): a 0zk recipient is its two decoded keys; the network prefix only selects an encoding.
   */
  function contentIntent(i: SettlementIntent): SettlementIntent {
    if (i.operation === 'withdrawal') return { ...i, recipient: recipientOf(i) as string };
    const { masterPublicKey, viewingPublicKey } = decodeRailgunAddressFor(i.recipient, i.chainId);
    return { ...i, recipient: `0zk:${toBytes32(masterPublicKey)}:${viewingPublicKey}` };
  }

  /** R2 (REG-09): names the one duplicate the user may choose to repeat. `acquire` enforces the same rule atomically. */
  async function refuseRepeat(contentKey: string): Promise<void> {
    if ((await guard.records()).some((r) => r.contentKey === contentKey && r.state === 'confirmed' && !r.released)) {
      rgFail('REPEAT_PAYMENT', 'this same payment is already confirmed: ask the user before paying it again');
    }
  }

  async function authorize(raw: SettlementIntent, ctx: AuthorizeContext = {}): Promise<AuthorizedSubmission> {
    // R2 (REG-01, FV2-01): one read of the caller's objects, before the first await. Only these copies are used below.
    const pre = validateIntent(raw);
    if (typeof ctx !== 'object' || (ctx as object | null) === null) return fail('INVALID_INPUT', 'authorize context must be an object');
    const { from: rawFrom, acknowledged: rawAcknowledged, reviewed: rawReviewed, repeatPayment, signal: rawSignal, onProgress } = ctx;
    const acknowledged = Array.isArray(rawAcknowledged) ? [...(rawAcknowledged as readonly ExternalParty[])] : (rawAcknowledged ?? []);
    if (repeatPayment !== undefined && typeof repeatPayment !== 'boolean') fail('INVALID_INPUT', 'repeatPayment must be a boolean');
    // Activation, consent and the reviewed quote come first: no port, RPC or broadcaster call before them (R1, W6-02).
    if (pre.chainId !== d.chainId) fail('PROVIDER_CHAIN_UNSUPPORTED', `provider instance does not serve chain ${String(pre.chainId)}`);
    await activation();
    requireOperation(provider, pre.chainId, pre.operation, pre.submission, acknowledged);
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
    // The reviewed, the journaled and the paid intent are one and the same.
    if (q.prepared.intentDigest !== digest) return rgFail('QUOTE_CHANGED', 'the quoted intent is not the reviewed one');
    const fees = bindQuote(reviewed, q);
    const senderMpk = await engineReady(signal);
    const dup: Duplicates = { contentKey: await intentContentKey(contentIntent(q.intent), o.contentKeySecret), exclusive: true, repeatAcknowledged: repeatPayment === true };
    if (!dup.repeatAcknowledged) await refuseRepeat(dup.contentKey);
    if (op === 'deposit') return authorizeDeposit(q, digest, dup, from as Hex, fees, signal);
    return authorizeSpend(q, digest, dup, from, fees, senderMpk, signal, onProgress ?? (() => undefined));
  }

  async function authorizeDeposit(q: Quote, digest: string, dup: Duplicates, from: Hex, fees: FeeDisclosure, signal: AbortSignal): Promise<AuthorizedSubmission> {
    const { intent } = q;
    const op = intent.operation;
    const token = q.asset.address as Hex;
    const recipientMpk = recipientOf(intent) as bigint;
    // W4-FUNDS-3: a shield behind an approval is not estimated on chain, so without this the user pays for an approval in vain.
    if ((await readTokenBalance(o.reader, token, from)) < intent.amount) rgFail('INSUFFICIENT_BALANCE', 'the public wallet holds fewer tokens than the amount');
    const rec = await guard.acquire(digest, await seal(stub(op), ctxOf(digest, 1, 'authorized')), dup);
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
        expected: { net: (intent.amount - fee).toString(), fee: fee.toString(), to: null }, token: token.toLowerCase() as Hex,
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
    q: Quote, digest: string, dup: Duplicates, from: Hex | undefined, fees: FeeDisclosure, senderMpk: bigint, signal: AbortSignal, progress: (e: ProgressEvent) => void,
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
    const watched = await watchedRetries(dup);

    let rec: JournalRecord = await guard.acquire(digest, await seal(stub(op), ctxOf(digest, 1, 'authorized')), dup);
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
        ...stub(op), tree: checked.transaction.boundParams.treeNumber, nullifiers: checked.nullifiers, txKeccak: [keccak256(proved.transaction.data)],
        submittedAtBlock: check.blockNumber.toString(), submitter: from ?? null,
        expected: op === 'withdrawal' ? { net: (intent.amount - unshieldFee).toString(), fee: unshieldFee.toString(), to: recipientOf(intent) as Hex } : null,
        // The last commitment of an unshield is its preimage hash, which the contract does not insert.
        commitments: op === 'withdrawal' ? checked.commitments.slice(0, -1) : checked.commitments,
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
  const attributed = async (rc: ChainReceipt, p: JournalPayload): Promise<Binding> => {
    // AB2-R3-02: the richer payload that was lost had attributed this transaction already, whoever sent it.
    if (rc.transactionHash === p.landedHash && rc.status === 'success' && receiptMatches(rc, p)) return 'bound';
    return rc.to === d.proxy ? bindingOf(rc.transactionHash, p) : 'foreign';
  };
  /** AB2-NEW-01: `unknown` when the chain reader does not return that transaction. That is no evidence that it is another's. */
  async function bindingOf(h: Hex, p: JournalPayload): Promise<Binding> {
    const tx = await readTransaction(o.reader, h);
    if (tx === null || tx.hash !== h || p.txKeccak.length === 0) return 'unknown';
    if (tx.to !== d.proxy || !p.txKeccak.includes(keccak256(tx.input))) return 'foreign';
    return p.submitter === null || tx.from === p.submitter ? 'bound' : 'copy';
  }

  /** Whether the receipt carries this intent's effect: our nullifiers (transact) or our note (shield) from the proxy. */
  function receiptMatches(rc: ChainReceipt, p: JournalPayload): boolean {
    const mine = rc.logs.filter((l) => l.address === d.proxy);
    if (p.op === 'deposit') return mine.some((l) => hasNote(l, p));
    const seen = new Set(mine.map((l) => decodeNullifiedLog(l)).flatMap((e) => (e !== null && e.tree === p.tree ? e.nullifiers : [])));
    return p.nullifiers.length > 0 && p.nullifiers.every((n) => seen.has(n));
  }
  const hasNote = (l: ChainReceipt['logs'][number], p: JournalPayload): boolean => decodeShieldLog(l)?.some((c) => c.npk === p.npk) === true;
  /**
   * AB2-NEW-07: a shield to our note with our token and gross amount (the fee may have changed since). What the payload does not
   * know counts as equal: the token in older payloads, everything in one rebuilt from the inventory.
   */
  const matchesDeposit = (l: ChainReceipt['logs'][number], p: JournalPayload): boolean => decodeShieldLog(l)?.some((c) => c.npk === p.npk &&
    (p.token === undefined || c.token === p.token) && (p.expected === null || c.value + c.fee === BigInt(p.expected.net) + BigInt(p.expected.fee))) === true;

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
   * Proxy logs from `from` over at most one search window (R2, REG-08). `complete` is false when the window ends before
   * `head` or the logs could not all be read: then "not in these logs" says nothing about the chain. AB2-R3-06: a payload
   * rebuilt from the inventory is searched from the newest block back, unless the caller named the first one.
   */
  async function searchLogs(p: JournalPayload, head: bigint, from: bigint | undefined, topic: Hex, keep: (l: ChainLog) => boolean): Promise<LogRead & { readonly whole: boolean }> {
    const { first, start, whole } = searchStart(p, head, from);
    const last = start + MAX_LOG_RANGE_BLOCKS - 1n;
    const read = (a: bigint, b: bigint): Promise<LogRead> => readLogs(o.reader, d.proxy, a, b < head ? b : head, topic, keep, from === undefined && p.searchFrom !== undefined);
    const main = await read(start, last);
    // Read on their own, so that the window keeps its length and its end (V4P-1).
    const below = whole ? await read(first, start - 1n).catch(nothingRead) : { logs: [], complete: true };
    return { logs: [...below.logs, ...main.logs], complete: main.complete && below.complete && last >= head, whole };
  }

  /**
   * Where the log search of `p` starts: at `from`, else at the submission block. A payload rebuilt from the inventory does not know
   * that block (AB2-NEW-03): the newest window is searched, back to the wallet creation block at most. `whole` is false when the
   * transaction may be in an earlier block. When it is true, the blocks from `first` up to `start` are searched too: a
   * reorganisation can put the transaction up to `minConfirmations` blocks below the submission block (W4-FUNDS-2).
   */
  function searchStart(p: JournalPayload, head: bigint, from?: bigint): { readonly first: bigint; readonly start: bigint; readonly whole: boolean } {
    const known = p.searchFrom === undefined ? p.submittedAtBlock : p.searchFrom;
    const block = known === null ? 0n : BigInt(known);
    const margin = p.searchFrom === undefined ? BigInt(d.minConfirmations) : 0n;
    const newest = head >= MAX_LOG_RANGE_BLOCKS ? head - MAX_LOG_RANGE_BLOCKS + 1n : 0n;
    const start = from ?? (p.searchFrom === undefined || block > newest ? block : newest);
    return { first: block > margin ? block - margin : 0n, start, whole: start <= block };
  }

  /**
   * Deposit without a usable hash (R1, RG-REC-06): the transaction whose `Shield` log carries our note public key AND
   * that is bound to this intent. R2 (REG-06): anyone can shield to a public note key, so a shield of another amount in
   * somebody else's transaction is skipped. AB2-NEW-01, AB2-NEW-07: an unbound shield of exactly this deposit is `matching`. Any
   * other one whose transaction cannot be read, and a search that ends early, leave `complete` false.
   */
  async function findShieldTx(p: JournalPayload, head: bigint, from?: bigint): Promise<ShieldSearch> {
    if (p.op !== 'deposit') return { own: null, matching: false, complete: true };
    const { logs, complete, whole } = await searchLogs(p, head, from, SHIELD_TOPIC, (l) => hasNote(l, p));
    const exact = logs.filter((l) => matchesDeposit(l, p));
    const hashes = [...new Set([...exact, ...logs].map((l) => l.transactionHash))];
    let unknown = hashes.length > MAX_ATTRIBUTION_LOOKUPS;
    for (const h of hashes.slice(0, MAX_ATTRIBUTION_LOOKUPS)) {
      const b = await bindingOf(h, p).catch((e: unknown) => (isRailgunError(e) && e.reason === 'RPC_UNAVAILABLE' ? ('unknown' as const) : Promise.reject(e as Error)));
      if (b === 'bound') return { own: h, matching: false, complete: true };
      unknown ||= b === 'unknown';
    }
    return { own: null, matching: exact.length > 0, complete: complete && whole && !unknown };
  }

  /** For `readLogs(..).catch`: an RPC that serves no logs has read nothing. Any other failure stays one. */
  function nothingRead(e: unknown): LogRead {
    if (isRailgunError(e) && e.reason === 'RPC_UNAVAILABLE') return { logs: [], complete: false };
    throw e;
  }

  /** For `findShieldTx(..).catch`: an RPC that serves no logs has searched nothing. Any other failure stays one. */
  function notSearched(e: unknown): ShieldSearch {
    return { own: null, matching: false, complete: nothingRead(e).complete };
  }

  /** Payloads of the other submitted records of this journal (unreadable ones are skipped). */
  async function otherPayloads(id: string): Promise<readonly JournalPayload[]> {
    const out: JournalPayload[] = [];
    for (const r of await guard.records()) {
      const p = r.intentDigest === id || !r.everSubmitted ? null : await tryPayload(r);
      if (p !== null) out.push(p);
    }
    return out;
  }

  /**
   * R2 (REG-03): what a successful transaction did to a spend whose notes are used up. The contract emits one
   * `Nullified` event per RAILGUN transaction with all of its nullifiers (`RailgunLogic.sol` @36bcf5ed L513), refuses a
   * nullifier twice (L503), and lists the inserted output notes in `Transact`. So:
   * - another nullifier list over one of our notes is another proof: ours can never be included (`superseded`);
   * - the same list with our recorded output notes is our proof, whoever sent it (`landed`); with none of them, it is not;
   * - an unshield without change has no output note: its `Unshield` event tells.
   * - AB2-R3-02: the same list, but the payload knows no outputs (rebuilt from the inventory, or older): `indistinct`. The
   *   attempt is over, and only the user can tell whether it was paid.
   * Everything else is `unknown`, which changes nothing.
   */
  async function classifySpender(rc: ChainReceipt, p: JournalPayload, others: readonly JournalPayload[]): Promise<Verdict | 'unknown'> {
    if (rc.status !== 'success') return 'unknown';
    const mine = rc.logs.filter((l) => l.address === d.proxy);
    const lists = mine.map((l) => decodeNullifiedLog(l)).filter((e) => e !== null && usesNotesOf(e, p)).map((e) => e?.nullifiers ?? []);
    const used = lists.flat().find((n) => p.nullifiers.includes(n));
    if (used === undefined || !(await readNullifierSpent(o.reader, d.proxy, BigInt(p.tree), used))) return 'unknown';
    // The inventory sorts nullifiers, so a payload rebuilt from it (AB2-NEW-03) does not know their order.
    const sorted = p.searchFrom !== undefined;
    if (lists.some((n) => n.length !== p.nullifiers.length || n.some((x, i) => (sorted ? !p.nullifiers.includes(x) : x !== p.nullifiers[i])))) return 'superseded';
    const tx = await readTransaction(o.reader, rc.transactionHash);
    const calldata = tx !== null && tx.hash === rc.transactionHash && tx.to === d.proxy ? keccak256(tx.input) : null;
    if (calldata !== null && p.txKeccak.includes(calldata)) return 'landed';
    if (calldata !== null && others.some((x) => x.txKeccak.includes(calldata))) return 'superseded';
    if (p.commitments !== undefined && p.commitments.length > 0) {
      const inserted = new Set(mine.flatMap((l) => decodeTransactLog(l) ?? []));
      const n = p.commitments.filter((c) => inserted.has(c)).length;
      return n === p.commitments.length ? 'landed' : n === 0 ? 'superseded' : 'unknown';
    }
    const exp = p.expected;
    if (p.op !== 'withdrawal' || exp === null) return 'indistinct';
    const paid = mine.map((l) => decodeUnshieldLog(l)).some((u) => u !== null && u.to === exp.to && u.amount + u.fee === BigInt(exp.net) + BigInt(exp.fee));
    return paid ? 'landed' : 'superseded';
  }
  const usesNotesOf = (e: { readonly tree: number; readonly nullifiers: readonly Hex[] } | null, p: JournalPayload): boolean =>
    e !== null && e.tree === p.tree && e.nullifiers.some((n) => p.nullifiers.includes(n));

  /**
   * R2 (REG-03): the transaction that spent the notes of `p`, from the given or recorded hash, from the other payments in this
   * journal, or from the proxy's `Nullified` logs. Null when none of them can be classified. W4-FUNDS-2: a wallet can send the
   * transaction long after the first search window. The notes are spent, so the event is on the chain: the blocks after that window
   * are searched too, the newest first, in at most {@link MAX_LATE_WINDOWS} windows.
   */
  async function findSpender(id: string, p: JournalPayload, head: bigint, named: readonly Hex[], from: bigint | undefined): Promise<Spender | null> {
    const others = await otherPayloads(id);
    const seen = new Set<Hex>();
    const judge = async (hashes: readonly Hex[]): Promise<Spender | null> => {
      for (const h of hashes) {
        if (seen.has(h)) continue;
        seen.add(h);
        const rc = await receiptFor(h);
        const verdict = rc === null ? 'unknown' : await classifySpender(rc, p, others);
        if (rc !== null && verdict !== 'unknown') return { rc, verdict };
      }
      return null;
    };
    const own = others.filter((x) => usesNotesOf(x, p)).flatMap((x) => (x.txHash === undefined || x.txHash === null ? [] : [x.txHash]));
    const known = await judge([...named, ...own]);
    if (known !== null) return known;
    const keep = (l: ChainLog): boolean => usesNotesOf(decodeNullifiedLog(l), p);
    const first = await judge((await searchLogs(p, head, from, NULLIFIED_TOPIC, keep).catch(nothingRead)).logs.map((l) => l.transactionHash));
    if (first !== null || from !== undefined) return first;
    // A payload rebuilt from the inventory has no late window: its first one ends at the head.
    const low = searchStart(p, head).start + MAX_LOG_RANGE_BLOCKS;
    for (let end = head, i = 0; end >= low && i < MAX_LATE_WINDOWS; i++) {
      const begin = end - low >= MAX_LOG_RANGE_BLOCKS ? end - MAX_LOG_RANGE_BLOCKS + 1n : low;
      const { logs, complete } = await readLogs(o.reader, d.proxy, begin, end, NULLIFIED_TOPIC, keep, true).catch(nothingRead);
      const late = await judge(logs.map((l) => l.transactionHash));
      if (late !== null || !complete) return late; // an RPC that does not serve one window is not asked for the next
      end = begin - 1n;
    }
    return null;
  }

  /** A receipt, refused when the RPC answers with another transaction's. */
  async function receiptFor(h: Hex): Promise<ChainReceipt | null> {
    const rc = await readReceipt(o.reader, h);
    if (rc !== null && rc.transactionHash !== h) rgFail('RECEIPT_INVALID', 'receipt is for another transaction');
    return rc;
  }

  const result = (intentDigestValue: string, status: ReconcileStatus, r: JournalRecord, evidence: ReconcileEvidence = 'none', abandonable = false, feeCheck: FeeCheck = 'not-applicable', matching = false): ReconcileResult =>
    Object.freeze({ intentDigest: intentDigestValue, status, state: r.state, journalVersion: r.version, evidence, abandonable, feeCheck, ...(matching ? { matchingDeposit: true as const } : {}) });

  const named = (r: ReconcileResult, hash: Hex | null | undefined): ReconcileResult => (typeof hash === 'string' ? Object.freeze({ ...r, transactionHash: hash }) : r);

  const depthOf = (head: bigint, block: bigint): bigint => head - block + 1n;
  const watchedState = (r: JournalRecord): boolean => r.state === 'submitted' || r.state === 'included' || (r.state === 'abandoned' && r.everSubmitted);

  function checkPrevious(previous: VerifiedRailgunInventory | undefined): void {
    if (previous !== undefined && (!isVerifiedInventory(previous) || previous.walletFingerprint !== walletPin)) fail('INVALID_INPUT', 'previous must be a verified inventory of this wallet');
  }

  async function reconcile(q: ReconcileQuery): Promise<ReconcileResult> {
    if (!isObj(q)) return fail('INVALID_INPUT', 'reconcile needs an intent digest');
    const { intentDigest: id, txHash: rawHash, searchFromBlock, previous } = q;
    checkPrevious(previous);
    if (searchFromBlock !== undefined && !(typeof searchFromBlock === 'number' && Number.isSafeInteger(searchFromBlock) && searchFromBlock >= 0)) fail('INVALID_INPUT', 'searchFromBlock must be a block number');
    const from = searchFromBlock === undefined ? undefined : BigInt(searchFromBlock);
    const found = await journalGet(id);
    if (found === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    let cur: JournalRecord = found;
    if (!watchedState(cur)) {
      if (cur.state === 'confirmed') {
        const { feeCheck, txHash } = await openPayload(cur);
        const fc = feeCheck ?? 'not-applicable';
        return named(result(id, fc === 'discrepancy' ? 'fee-discrepancy' : 'confirmed', cur, 'receipt', false, fc), txHash);
      }
      return result(id, cur.state === 'failed' ? 'failed' : cur.state === 'abandoned' ? 'abandoned' : 'not-submitted', cur);
    }
    const opened = await tryPayload(cur);
    if (opened === null && previous === undefined) return fail('INVALID_INPUT', UNREADABLE);
    const head = (await verifyDeployment(o.reader, d)).blockNumber;
    const usable = opened === null ? await repairPayload(cur, previous as VerifiedRailgunInventory, head) : { rec: cur, p: opened };
    cur = usable.rec;
    let p = usable.p;
    const given = rawHash === undefined ? undefined : typeof rawHash === 'string' && HASH.test(rawHash.toLowerCase()) ? (rawHash.toLowerCase() as Hex) : fail('INVALID_INPUT', 'transaction hash');
    const advanceTo = async (to: SettlementState, payload: JournalPayload = p): Promise<JournalRecord> => (cur = await step(cur, to, payload, { reconciled: true }));
    const pendingStatus = (r: JournalRecord): ReconcileStatus => (r.state === 'abandoned' ? 'abandoned' : 'pending');
    const isFinal = (block: bigint): boolean => depthOf(head, block) >= BigInt(d.minConfirmations);

    /** The payment is in `rc`: `included`, then `confirmed` at the pinned depth. */
    const landed = async (rc: ChainReceipt): Promise<ReconcileResult> => {
      const fc = feeCheckOf(rc, p);
      // R1-INT (RG-REC-06): the bound hash and block go to the inventory export (restore re-reads this receipt).
      const withFee: JournalPayload = { ...p, feeCheck: fc, txHash: rc.transactionHash, includedBlock: rc.blockNumber.toString() };
      if (cur.state !== 'included') await advanceTo('included', withFee);
      else if (p.txHash !== withFee.txHash || p.includedBlock !== withFee.includedBlock) cur = await rewrite(cur, withFee); // mined again elsewhere (REG-05)
      const flagged = fc === 'discrepancy';
      if (isFinal(rc.blockNumber)) return named(result(id, flagged ? 'fee-discrepancy' : 'confirmed', await advanceTo('confirmed', withFee), 'receipt', false, fc), rc.transactionHash);
      return named(result(id, flagged ? 'fee-discrepancy' : 'included', cur, 'receipt', false, fc), rc.transactionHash);
    };
    /** A note of this spend is used up and its own transaction did not do it (R2, REG-03). */
    const spentElsewhere = async (): Promise<ReconcileResult> => {
      const s = await findSpender(id, p, head, [given, p.txHash].filter((h) => typeof h === 'string'), from);
      if (s?.verdict === 'landed' && receiptMatches(s.rc, p)) return landed(s.rc);
      if (s?.verdict === 'superseded' && isFinal(s.rc.blockNumber)) return result(id, 'failed', await advanceTo('failed', { ...p, includedBlock: null }), 'nullifier-spent');
      // AB2-R3-02: nobody can tell whether that was this payment. It ends as `abandoned` when the user says so. An `included`
      // record steps back first: `abandon` only takes a submitted one.
      const paidIn = s?.verdict === 'indistinct' && isFinal(s.rc.blockNumber) ? s.rc.transactionHash : null;
      if (paidIn !== null && cur.state === 'included') await advanceTo('submitted', (p = { ...p, includedBlock: null }));
      const out = result(id, p.possiblyPaid === true && cur.state === 'abandoned' ? 'abandoned' : 'needs-scan', cur, 'nullifier-spent');
      return paidIn === null ? out : Object.freeze({ ...out, possiblyPaidIn: paidIn });
    };

    // This intent's own transaction: the given hash, then the recorded one (R2, REG-05), then a deposit's Shield log.
    let own: ChainReceipt | null = null;
    let unbound = false; // a receipt that is not this intent's, or that cannot be told
    let misnamed = false; // the hash the caller gave has one: answered as such, without a search (W6-03)
    let matching = false; // an unbound shield of exactly this deposit (AB2-NEW-07)
    let recorded = p.txHash ?? null; // the hash this record keeps
    let recordedGone = false;
    let incomplete = false;
    let settling = false; // another sender's copy reverts, not final yet: `abandon` still refuses because of its hash
    /**
     * Another sender's transaction with this payment reverts. It moved nothing. AB2-R3-03: `abandon` reads the stored hash, so a
     * recorded one is dropped. R3SR-V2-05: only at the pinned depth, because until then it may be mined again with success.
     */
    const copyReverted = async (rc: ChainReceipt): Promise<void> => {
      const kept = rc.transactionHash === recorded;
      recordedGone ||= kept;
      if (!isFinal(rc.blockNumber)) settling = true;
      else if (kept) {
        recorded = null;
        if (cur.state !== 'included') cur = await rewrite(cur, (p = { ...p, txHash: null }));
      }
    };
    if (given !== undefined) {
      const rc = await receiptFor(given);
      const b = rc === null ? null : await attributed(rc, p);
      if (rc === null) recordedGone = given === recorded;
      else if (b === 'bound') own = rc;
      else if (rc.status === 'reverted' && (b === 'copy' || (b === 'foreign' && given === recorded))) await copyReverted(rc);
      else {
        misnamed = unbound = true;
        matching = p.op === 'deposit' && rc.logs.some((l) => l.address === d.proxy && matchesDeposit(l, p));
      }
    }
    if ((own === null || own.status === 'reverted') && recorded !== null && recorded !== given) {
      const rc = await receiptFor(recorded);
      const b = rc === null ? null : await attributed(rc, p);
      if (rc?.status === 'reverted' && (b === 'copy' || b === 'foreign')) await copyReverted(rc);
      else if (own === null) {
        if (rc === null) recordedGone = true; // AB2-NEW-05: the hash is kept, one node without the receipt proves nothing
        else if (b === 'bound') own = rc;
        else unbound = true;
      }
    }
    if (own === null && !misnamed) {
      const s = await findShieldTx(p, head, from);
      if (s.own !== null) own = await receiptFor(s.own);
      incomplete = own === null && (s.own !== null || !s.complete); // not searched to the end, or a log without its receipt
      matching = s.matching;
    } else if (own?.status === 'reverted' && p.op === 'deposit' && isFinal(own.blockNumber)) {
      // AB2-NEW-09: the same calldata may have been sent twice; a copy that landed is the deposit.
      const s = await findShieldTx(p, head, from).catch(notSearched); // AB2-R3-04
      const copy = s.own === null ? null : await receiptFor(s.own);
      if (copy !== null) own = copy;
      incomplete = copy === null && (s.own !== null || !s.complete);
      matching = s.matching;
    }

    /** No own transaction in the logs, but not proven absent either. An `included` record steps back first (FV2-03). */
    const undecided = async (): Promise<ReconcileResult> => {
      if (cur.state === 'included') await advanceTo('submitted', { ...p, txHash: recorded, includedBlock: null });
      if (matching) return result(id, 'needs-scan', cur, 'receipt-not-bound', false, 'not-applicable', true);
      return result(id, pendingStatus(cur), cur, 'log-range-too-large');
    };
    if (own !== null) {
      if (own.status === 'success') {
        if (!receiptMatches(own, p)) rgFail('RECEIPT_INVALID', 'receipt does not carry this intent\'s nullifiers or note');
        return landed(own);
      }
      // Reverted and bound: final only at the pinned depth (W6-10).
      if (!isFinal(own.blockNumber)) return result(id, pendingStatus(cur), cur, 'reverted-not-final');
      if (p.op === 'deposit') return matching || incomplete ? undecided() : result(id, 'failed', await advanceTo('failed'), 'receipt');
      if (await anySpent(p)) return spentElsewhere();
      // The proof stays valid while its nullifiers are unspent: anyone holding the calldata can resend it. Never `failed`.
      // R1-INT (W6-04): `abandon` can record the reverted-bound evidence; the intent then stays watched.
      // R2 (FV2-03): after a reorg the record may still say `included`; it no longer is.
      if (cur.state === 'included') await advanceTo('submitted', { ...p, txHash: recorded, includedBlock: null });
      return result(id, pendingStatus(cur), cur, 'reverted-replayable', cur.state === 'submitted' && !settling && submittedDeep(p, head));
    }
    // No receipt (unknown hash, not mined, or dropped): nullifier state decides whether a retry could double-spend.
    if (p.op !== 'deposit' && (await anySpent(p))) return spentElsewhere();
    if (unbound) return result(id, 'needs-scan', cur, 'receipt-not-bound', false, 'not-applicable', matching);
    // R2 (REG-05): an incomplete search is no evidence that an included record left the chain.
    if (cur.state === 'included' && incomplete && !recordedGone) return result(id, 'needs-scan', cur, matching ? 'receipt-not-bound' : 'log-range-too-large', false, 'not-applicable', matching);
    if (matching || incomplete) return undecided();
    if (cur.state === 'included') await advanceTo('submitted', { ...p, txHash: recorded, includedBlock: null });
    return result(id, pendingStatus(cur), cur, 'no-receipt', cur.state === 'submitted' && !settling && submittedDeep(p, head));
  }

  /** At least `minConfirmations` blocks since `submitted` was recorded (the abandon evidence floor). */
  const submittedDeep = (p: JournalPayload, head: bigint): boolean => p.submittedAtBlock !== null && head - BigInt(p.submittedAtBlock) >= BigInt(d.minConfirmations);

  async function abandon(q: AbandonQuery): Promise<ReconcileResult> {
    if (!isObj(q)) return fail('INVALID_INPUT', 'abandon needs an intent digest');
    const { intentDigest: id, txHashes, userAcknowledged, acknowledgeUnsearched, acknowledgeMatchingDeposit, acknowledgePossiblyPaid } = q as unknown as Record<string, unknown>;
    if (typeof id !== 'string') return fail('INVALID_INPUT', 'abandon needs an intent digest');
    if (userAcknowledged !== true) fail('CONSENT_REQUIRED', 'the user must acknowledge that a signed transaction may still land');
    for (const a of [acknowledgeUnsearched, acknowledgeMatchingDeposit, acknowledgePossiblyPaid]) if (a !== undefined && a !== true) fail('INVALID_INPUT', 'an acknowledgement must be true when given');
    const rawHashes: unknown = txHashes ?? [];
    if (!Array.isArray(rawHashes) || rawHashes.length > 16) return fail('INVALID_INPUT', 'transaction hashes');
    const hashes = [...(rawHashes as readonly unknown[])].map((h): Hex => (typeof h === 'string' && HASH.test(h.toLowerCase()) ? (h.toLowerCase() as Hex) : fail('INVALID_INPUT', 'transaction hashes')));
    const cur = await journalGet(id);
    if (cur === undefined) return fail('INVALID_INPUT', 'no authorization recorded for this intent');
    if (PRE_SUBMISSION_STATES.includes(cur.state)) {
      // Nothing was sent, so an unreadable payload does not matter (R2, REG-04).
      const op = (await openPayload(cur).catch(() => null))?.op ?? 'deposit';
      return result(id, 'abandoned', await step(cur, 'abandoned', stub(op)));
    }
    const watched = cur.state === 'abandoned' && cur.everSubmitted && acknowledgePossiblyPaid === true; // AB2-R3-02
    if (cur.state !== 'submitted' && !watched) return fail('RECONCILIATION_REQUIRED', `cannot abandon an intent in state ${cur.state}: reconcile it`);
    const p = (await tryPayload(cur)) ?? fail('INVALID_INPUT', UNREADABLE);
    if (p.submittedAtBlock === null) return fail('RECONCILIATION_REQUIRED', 'no submission block recorded: reconcile it');
    const head = (await verifyDeployment(o.reader, d)).blockNumber;
    const common = { chainId: d.chainId, operation: p.op, submittedAtBlock: Number(p.submittedAtBlock), checkedAtBlock: Number(head), minConfirmations: d.minConfirmations };
    if (acknowledgePossiblyPaid === true && p.op !== 'deposit' && (await anySpent(p))) {
      // AB2-R3-02: a final transaction spent the notes and nothing left on this device tells whether it was this payment.
      const s = await findSpender(id, p, head, [...hashes, ...(typeof p.txHash === 'string' ? [p.txHash] : [])], undefined);
      if (s?.verdict !== 'indistinct' || depthOf(head, s.rc.blockNumber) < BigInt(d.minConfirmations)) return fail('RECONCILIATION_REQUIRED', 'the transaction that spent the notes is not final, not found, or can be told apart: reconcile it');
      const marked: JournalPayload = { ...p, possiblyPaid: true };
      const abandonEvidence: PossiblyPaidAbandonEvidence = {
        ...common, receiptFound: 'spender-unattributed', spentAtBlock: Number(s.rc.blockNumber), nullifiersUnspent: false, possiblyPaid: true, userAcknowledged: true,
      };
      const rec = watched ? await rewrite(cur, marked) : await step(cur, 'abandoned', marked, { reconciled: true, abandonEvidence });
      return Object.freeze({ ...result(id, 'abandoned', rec, 'nullifier-spent'), possiblyPaidIn: s.rc.transactionHash });
    }
    if (watched) return fail('RECONCILIATION_REQUIRED', 'cannot abandon an intent in state abandoned: reconcile it');
    // R1-INT (W6-04): the only receipt that does not refuse is this spend's own (bound) transaction, reverted at the
    // pinned depth. Its proof stays valid and its calldata is public; the record stays watched, and `watchedRetries`
    // refuses any retry of the same payment that does not spend one of the same notes.
    // AB2-NEW-09: so may a deposit's, which moved nothing, but only while a second copy of it cannot be ruled out.
    let revertedAt: bigint | null = null;
    let revertedDeposit = false;
    for (const h of new Set([...hashes, ...(typeof p.txHash === 'string' ? [p.txHash] : [])])) {
      const rc = await receiptFor(h);
      if (rc === null) continue;
      const reverted = rc.status === 'reverted' && depthOf(head, rc.blockNumber) >= BigInt(d.minConfirmations) && (await attributed(rc, p)) === 'bound';
      if (!reverted) fail('RECONCILIATION_REQUIRED', 'a receipt exists: reconcile it instead');
      if (p.op === 'deposit') revertedDeposit = true;
      else if (revertedAt === null || rc.blockNumber > revertedAt) revertedAt = rc.blockNumber;
    }
    let searchIncomplete = false;
    let matching = false;
    if (p.op === 'deposit') {
      // R2 (REG-08): an incomplete search is never read as "not on chain". The user may stop waiting all the same, after
      // being told that the deposit may be on chain already; the record stays watched.
      const search = findShieldTx(p, head);
      const s = await (acknowledgeUnsearched === true ? search.catch(notSearched) : search);
      if (s.own !== null) fail('RECONCILIATION_REQUIRED', 'the shield is on chain: reconcile it instead');
      if (s.matching && acknowledgeMatchingDeposit !== true) fail('RECONCILIATION_REQUIRED', 'a deposit of this amount to this note is on chain: it is most likely this one. Reconcile it, or acknowledge the match');
      if (!s.matching && !s.complete && acknowledgeUnsearched !== true) fail('RECONCILIATION_REQUIRED', 'the search could not cover the whole range: reconcile with the transaction hash, or acknowledge the unsearched part');
      if (revertedDeposit && !s.matching && s.complete) fail('RECONCILIATION_REQUIRED', 'the deposit reverted and no other copy is on chain: reconcile it instead');
      searchIncomplete = !s.complete;
      matching = s.matching;
    } else if (await anySpent(p)) {
      fail('RECONCILIATION_REQUIRED', 'a nullifier is spent: reconcile and rescan instead');
    }
    const evidence: AbandonEvidence | RevertedReplayableAbandonEvidence = revertedAt === null
      ? { ...common, receiptFound: false, nullifiersUnspent: p.op === 'deposit' ? null : true, userAcknowledged: true, ...(searchIncomplete ? { searchIncomplete: true as const } : {}), ...(matching ? { matchingDeposit: true as const } : {}) }
      : { ...common, receiptFound: 'reverted-bound', revertedAtBlock: Number(revertedAt), nullifiersUnspent: true, userAcknowledged: true };
    const rec = await step(cur, 'abandoned', p, { reconciled: true, abandonEvidence: evidence });
    const seen: ReconcileEvidence = matching ? 'receipt-not-bound' : searchIncomplete ? 'log-range-too-large' : revertedAt === null ? 'no-receipt' : 'reverted-replayable';
    return result(id, 'abandoned', rec, seen, false, 'not-applicable', matching);
  }

  // ------------------------------------------------------------------------------------------------- recovery bindings

  async function recoveryBindings(q: { readonly previous?: VerifiedRailgunInventory } = {}): Promise<RailgunRecoveryBindings> {
    const { previous } = q;
    checkPrevious(previous);
    const records = await guard.records();
    const intents: InventoryIntent[] = [];
    const confirmed: InventoryIntent[] = [];
    const unreadable: string[] = [];
    let first: number | null = null;
    let last: number | null = null;
    for (const r of records) {
      const open = intentClass(r) !== 'final';
      if (!open && r.state !== 'confirmed') continue;
      const p = await tryPayload(r);
      if (p === null) {
        if (unreadable.length === 0) await assertSealerWorks(r);
        unreadable.push(r.intentDigest);
        // The journal names the state, the previous inventory the evidence. Without any evidence the gate treats a pending
        // intent as unreconcilable (fail closed).
        const known = previous?.intents.find((i) => i.intentDigest === r.intentDigest && i.chainId === d.chainId);
        const evidence = known ?? { txHash: null, nullifiers: Object.freeze([]), includedBlock: null, txKeccak: Object.freeze([]), npk: null };
        if (open) intents.push(Object.freeze({ ...evidence, intentDigest: r.intentDigest, chainId: d.chainId, state: r.state, everSubmitted: r.everSubmitted, includedBlock: r.everSubmitted ? evidence.includedBlock : null }));
        continue;
      }
      const onChain = r.state === 'included' || r.state === 'confirmed';
      const block = onChain && typeof p.includedBlock === 'string' ? Number(p.includedBlock) : null;
      if (block !== null) {
        first = first === null || block < first ? block : first;
        last = last === null || block > last ? block : last;
      }
      (open ? intents : confirmed).push(Object.freeze({
        intentDigest: r.intentDigest, chainId: d.chainId, state: r.state, everSubmitted: r.everSubmitted, txHash: p.txHash ?? null,
        nullifiers: Object.freeze(p.nullifiers.map((n) => Object.freeze({ treeNumber: p.tree, nullifier: n }))), includedBlock: block,
        txKeccak: Object.freeze([...p.txKeccak]), npk: p.op === 'deposit' ? p.npk : null, ...(p.possiblyPaid === true ? { possiblyPaid: true as const } : {}),
      }));
    }
    const notesOf = (i: InventoryIntent): string[] => i.nullifiers.map((n) => `${String(n.treeNumber)}:${n.nullifier}`);
    const watched = [...intents, ...(previous?.intents ?? [])].filter((i) => i.chainId === d.chainId && intentClass(i) === 'watched');
    const watchedNotes = new Set(watched.flatMap(notesOf));
    intents.push(...confirmed.filter((i) => notesOf(i).some((n) => watchedNotes.has(n))));
    return Object.freeze({
      journal: Object.freeze(records.map(viewOf)), journalRecordCount: records.length, intents: Object.freeze(intents), unreadable: Object.freeze(unreadable),
      railgunProxies: Object.freeze({ [d.chainId]: d.proxy }), minConfirmations: Object.freeze({ [d.chainId]: d.minConfirmations }),
      ownActivity: first === null || last === null ? null : Object.freeze({ firstBlock: first, lastBlock: last }),
    });
  }

  const provider: RailgunSettlementProvider = {
    descriptor, deployment: d, deploymentDigest, capabilities, guarantees, availability, recoveryRequirements, checkEligibility, readBalance, authorize, reconcile, abandon,
    recoveryBindings,
    ...(ops.includes('deposit') ? { prepareDeposit: async (i: SettlementIntent) => (await quote('deposit', i)).prepared } : {}),
    ...(ops.includes('private-transfer') ? { preparePrivateTransfer: async (i: SettlementIntent) => (await quote('private-transfer', i)).prepared } : {}),
    ...(ops.includes('withdrawal') ? { prepareWithdrawal: async (i: SettlementIntent) => (await quote('withdrawal', i)).prepared } : {}),
  };
  return Object.freeze(provider);
}
