import { railgunAbi } from '@ghostpay/external-pools-railgun';
import {
  LOCAL_CHAIN_ID, MIN_PUBLIC_TESTNET_CONFIRMATIONS, SETTLEMENT_STATES, fail, newIntentId, type DigestPort, type JournalRecord, type RandomFill,
  type SettlementGuard, type SettlementState,
} from '@ghostpay/settlement-provider';
import { decodeAbiParameters, decodeEventLog, keccak256, toEventSelector, type AbiEvent, type Hex } from 'viem';
import { confirmationFor, deriveWalletFingerprint, type VerifiedBackupConfirmation } from './backup.js';
import {
  DIGEST_RE, boundedArray, decodeEnvelope, defaultSubtle, encodeEnvelope, exactRecord, isBlock, isTime, parseJson, rethrowAs, shapeRecord, sha256Text,
} from './codec.js';
import { recoveryFail } from './errors.js';
import {
  buildInventory, checkInventoryCompleteness, checkJournalView, deploymentTable, effectiveFirstActivity, effectiveLastActivity, intentClass, inventoryDigest, isVerifiedInventory,
  type CompletenessFlag, type InventoryIntent, type JournalCoverage, type JournalView, type RailgunRecoveryInventory, type ScanPlanEntry,
  type VerifiedRailgunInventory,
} from './inventory.js';
import { RESTORE_PHASES, checkLocalState, engineCovers, type LocalEngineState, type RestorePhase } from './state.js';

export { RESTORE_PHASES, type LocalEngineState, type RestorePhase } from './state.js';

/** One log of a transaction receipt, as an RPC returns it (`address`, `topics`, `data`; hex strings). */
export interface ReceiptLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

/**
 * Receipt of the transaction with the requested hash.
 *
 * R1 (W6-03, W1c D3, RG-REC-06): `to` (receipt `to`, null for a contract creation), `input` (the transaction's
 * calldata) and `logs` (the receipt logs) let restore check that the receipt belongs to the intent: `to` is the RAILGUN
 * proxy, keccak256(`input`) is one of the intent's recorded `txKeccak`, and a success receipt carries the intent's
 * effect (a proxy `Nullified` event covering every recorded nullifier, or a proxy `Shield` event with the recorded
 * npk). Omitted (an adapter written before R1): the receipt is never attributed to any intent.
 */
export type ReceiptEvidence =
  | { readonly status: 'success'; readonly blockNumber: number; readonly to?: string | null; readonly input?: string; readonly logs?: readonly ReceiptLog[] }
  | { readonly status: 'reverted'; readonly blockNumber: number; readonly to?: string | null; readonly input?: string; readonly logs?: readonly ReceiptLog[] }
  | { readonly status: 'not-found' };
/**
 * R1 (W6-03): `txHash` is the hash of the transaction whose `Nullified` event spent the nullifier, when the adapter
 * knows it (for example from the event log). Spent nullifiers count as this intent's inclusion only through that
 * transaction's bound receipt.
 */
export type NullifierEvidence = { readonly spent: false } | { readonly spent: true; readonly blockNumber: number; readonly txHash?: string };

/**
 * Adapter port over the upstream SDK and a chain reader. This module never sees seed words, passphrases, keys or the
 * engine encryption key: the adapter holds them (for example in a `SecretBox`).
 */
export interface RailgunRestorePort {
  /**
   * Re-derive the chain-agnostic 0zk address from the secret the user just re-entered (upstream
   * `createRailgunWallet(...).railgunAddress` with the inventory's derivation index). Offline-capable.
   */
  deriveRailgunAddress(): Promise<string>;
  readLocalState(chainId: number): Promise<LocalEngineState>;
  headBlock(chainId: number): Promise<number>;
  /**
   * Make the engine decrypt every commitment from `fromBlock` (inclusive) to the head (for example `createRailgunWallet`
   * with the creation block, then `refreshBalances`, or `rescanFullUTXOMerkletreesAndWallets`). Call `checkpoint` after
   * each durable engine progress step with the highest fully processed block; await it (it persists the session and
   * throws if this attempt lost the session). Resolve with the highest block fully scanned.
   */
  scan(chainId: number, fromBlock: number, checkpoint: (block: number) => Promise<void>): Promise<number>;
  /**
   * RAILGUN contract `nullifiers(treeNumber, nullifier)` plus the block of the `Nullified` event when spent, and (R1)
   * the hash of the transaction that emitted it when known.
   */
  nullifierStatus(chainId: number, treeNumber: number, nullifier: string): Promise<NullifierEvidence>;
  /** Receipt plus (R1) the transaction's `to`, calldata and logs; see {@link ReceiptEvidence}. */
  receipt(chainId: number, txHash: string): Promise<ReceiptEvidence>;
  /**
   * Optional (R1, RG-REC-06): hash of the RAILGUN proxy transaction whose `Shield` event carries a commitment with note
   * public key `npk` (0x + 64 lowercase hex), searching from `fromBlock` (the scan plan start), or null. Used for
   * deposits without a recorded transaction that succeeded. The answer is checked like any receipt. Without it, neither a lost
   * journal with a deposit (C2V2-05) nor a reverted deposit (R3SR-V2-03) can be settled by a restore.
   */
  findShieldTransaction?(chainId: number, npk: string, fromBlock: number): Promise<string | null>;
}

export interface RestoreSessionRecord {
  readonly key: string;
  /** Starts at 1; +1 per write. */
  readonly version: number;
  /** Session bytes (canonical, digest-checked). The port may encrypt them at rest. */
  readonly payload: Uint8Array;
}

/**
 * Atomic store for restore sessions: same contract as settlement-provider `IntentJournalPort` (one IndexedDB `readwrite`
 * transaction with `durability: 'strict'` per call, serialized across tabs with a Web Lock), in its own object store so
 * `SettlementGuard.open()` never lists it.
 */
export interface RestoreSessionPort {
  get(key: string): Promise<RestoreSessionRecord | undefined>;
  /** Resolves `false` when the key exists. */
  putIfAbsent(record: RestoreSessionRecord): Promise<boolean>;
  /** Replaces only if the stored version equals `expectedVersion`. */
  compareAndSet(key: string, expectedVersion: number, next: RestoreSessionRecord): Promise<boolean>;
}

const copyRec = (r: RestoreSessionRecord): RestoreSessionRecord => Object.freeze({ key: r.key, version: r.version, payload: new Uint8Array(r.payload) });

/** Non-durable reference store for tests. */
export class InMemoryRestoreSessionStore implements RestoreSessionPort {
  private readonly m = new Map<string, RestoreSessionRecord>();
  public get(key: string): Promise<RestoreSessionRecord | undefined> {
    const r = this.m.get(key);
    return Promise.resolve(r === undefined ? undefined : copyRec(r));
  }
  public putIfAbsent(record: RestoreSessionRecord): Promise<boolean> {
    if (this.m.has(record.key)) return Promise.resolve(false);
    this.m.set(record.key, copyRec(record));
    return Promise.resolve(true);
  }
  public compareAndSet(key: string, expectedVersion: number, next: RestoreSessionRecord): Promise<boolean> {
    const cur = this.m.get(key);
    if (cur === undefined || cur.version !== expectedVersion) return Promise.resolve(false);
    this.m.set(key, copyRec(next));
    return Promise.resolve(true);
  }
}

/**
 * `receipt-success` / `receipt-reverted`: the intent's own receipt (bound: proxy target, recorded calldata, and for a
 * success its effect). `nullifiers-spent`: every recorded nullifier is spent (with a bound spending transaction when
 * the outcome is final). `shield-event`: the deposit's own transaction, found by its Shield event (R1). `receipt-unbound`
 * (R1): receipts exist but none belongs to the intent. `journal-missing` (R1): snapshot state before submission and the
 * live journal does not hold the intent, so the write-ahead rule cannot be applied. `journal-conflict` (R1): the live
 * journal says before submission but the inventory saw the intent submitted.
 */
export type ReconciliationEvidence =
  | 'receipt-success' | 'receipt-reverted' | 'nullifiers-spent' | 'nullifiers-partially-spent' | 'not-found' | 'write-ahead-not-submitted'
  | 'receipt-unbound' | 'shield-event' | 'journal-missing' | 'journal-conflict';
/**
 * `confirmed`/`failed`: final chain evidence. `included`: on chain, fewer than `minConfirmations`. `not-sent`: the live
 * journal still holds the intent before submission (write-ahead rule: nothing left the device). `unresolved`: no
 * evidence yet. `conflict`: contradictory evidence (never resolves by itself; needs review). `abandoned-watched` (R1,
 * W6-04): abandoned after submission and no inclusion evidence; final for restore, but the intent stays watched (a
 * signed copy may still land), and a later restore or reconciliation must keep checking it.
 */
export type ReconciliationOutcome = 'confirmed' | 'included' | 'failed' | 'not-sent' | 'unresolved' | 'conflict' | 'abandoned-watched';

/**
 * R2 (REG-1). `spender-unbindable`: one transaction spent every recorded nullifier and nothing contradicts it being the
 * intent's own, but the inputs that would prove it are missing: the inventory has no `txKeccak`, no proxy was given for
 * the chain, or the adapter returned no `to`, `input` or `logs`. Export the inventory again with `txKeccak`
 * (`recoveryBindings`) or fix the adapter, then restore again.
 * R2 (RV-C2-04). `receipt-unbindable`: the same for a transaction that succeeded and that was not found by its spent
 * notes: the recorded hash (a deposit, or a spend without recorded nullifiers), or the Shield lookup. The intent may have
 * landed, so it is neither final nor given up, abandoned or not.
 * R2 (REG-2). `journal-loss-accepted`: nothing shows that the intent landed, its journal record is gone and the user
 * accepted that: it is abandoned and stays watched.
 * R2 (REG-03). `notes-spent-elsewhere`: the intent was abandoned and another transaction spent one of its notes for
 * good (for example its confirmed retry), so it can never land.
 * R3 (AB2-R3-02). `possibly-paid-acknowledged`: a final transaction spent all of its notes, or carries its deposit, nobody can
 * tell whether it was this payment, and the user gave it up knowing that (`InventoryIntent.possiblyPaid`).
 * R3 (C2V2-05). `shield-search-missing`: the user accepted the loss, but the adapter has no `findShieldTransaction`, so nobody
 * looked for the note of this deposit. It stays unresolved. The same for a deposit whose recorded transaction reverted for good,
 * with or without a loss (R3SR-V2-03): a second transaction with its calldata may have landed.
 */
export type ReconciliationDetail = 'spender-unbindable' | 'receipt-unbindable' | 'journal-loss-accepted' | 'notes-spent-elsewhere' | 'possibly-paid-acknowledged' | 'shield-search-missing';

export interface Reconciliation {
  readonly intentDigest: string;
  readonly chainId: number;
  readonly evidence: ReconciliationEvidence;
  readonly outcome: ReconciliationOutcome;
  readonly block: number | null;
  /** Journal state to reach with {@link applyReconciliation} (`SettlementGuard.advanceTo`); null when no move is justified. */
  readonly recommendedState: SettlementState | null;
  /** R2: more on why. Omitted when there is nothing to add. */
  readonly detail?: ReconciliationDetail;
}

export interface RestoreChainStatus {
  readonly chainId: number;
  readonly startBlock: number;
  readonly source: ScanPlanEntry['source'];
  readonly checkpointBlock: number | null;
  readonly scannedToBlock: number | null;
  readonly scannedAt: number | null;
}

/** R2 (REG-2, RV-C2-03): when and with what a restore first found this journal loss. */
interface JournalLoss {
  /** Head of each chain then: the wait before accepting the loss starts there. */
  readonly heads: readonly { readonly chainId: number; readonly block: number }[];
  /**
   * {@link inventoryDigest} of the inventory that restore used and of the next one it returned. Any other inventory was
   * exported later and may list newer payments, so the wait starts again for it.
   */
  readonly inventories: readonly string[];
  /** Most journal records a restore saw since. Fewer now: the new journal was lost as well, and the wait starts again. */
  readonly journalRecords: number;
}

interface RestoreSession {
  readonly walletFingerprint: string;
  readonly inventorySequence: number;
  readonly attemptId: string;
  /** Unix seconds; 0 = not held. */
  readonly leaseExpiresAt: number;
  readonly phase: RestorePhase;
  readonly chains: readonly RestoreChainStatus[];
  readonly reconciliations: readonly Reconciliation[];
  /** Undefined while the journal is not lost, or its loss was accepted. */
  readonly journalLossSeen: JournalLoss | undefined;
  /** C2V2-03: digest of the inventory and journal that the reconciliations were made from. Undefined before that, and in older sessions. */
  readonly basis?: string | undefined;
}

export interface RestoreReport {
  readonly phase: RestorePhase;
  readonly walletFingerprint: string;
  readonly inventorySequence: number;
  /** Always false: only `assertRailgunSpendSafeguards` can allow a spend. */
  readonly canSpend: false;
  readonly journalLost: boolean;
  readonly flags: readonly CompletenessFlag[];
  readonly chains: readonly RestoreChainStatus[];
  readonly reconciliations: readonly Reconciliation[];
  /** Intents without final evidence (included below confirmations, unresolved, conflict). */
  readonly unresolved: readonly string[];
  /**
   * When `restored`: the inventory to encode and store next (sequence + 1, scan results, reconciled intent states,
   * journal coverage and record count). The caller must also apply each reconciliation to its journal record
   * ({@link applyReconciliation}).
   */
  readonly nextInventory: RailgunRecoveryInventory | null;
  /**
   * R1 (RG-REC-01): `complete` only when the inventory was complete, `journal` was given, holds every inventory intent
   * and at least the recorded number of records. Always set by {@link restoreRailgunWallet}.
   */
  readonly journalCoverage?: JournalCoverage;
  /**
   * R1 (RG-REC-03): restore re-derived the wallet from the re-entered secret, so it yields a verified seed-phrase backup
   * confirmation (`confirmedAt` = restore time) for the spend gate. Always set by {@link restoreRailgunWallet}.
   */
  readonly backupConfirmation?: VerifiedBackupConfirmation;
  /**
   * R2 (REG-2): the journal was lost and the user accepted it, in this restore or before. `nextInventory` carries the
   * acceptance. False with `journalCoverage: 'lost'` means that spending stays blocked. Always set by
   * {@link restoreRailgunWallet}.
   */
  readonly journalLossAccepted?: boolean;
}

export interface RestoreArgs {
  readonly inventory: VerifiedRailgunInventory;
  readonly port: RailgunRestorePort;
  readonly sessions: RestoreSessionPort;
  /** Unix seconds. */
  readonly now: () => number;
  /** Lease length; a crashed attempt blocks others for at most this long. Default 300, 1..86400. */
  readonly leaseSeconds?: number;
  /**
   * Confirmations before a receipt (success or reverted) is final: one number for every chain, or (R1, W6-10) the
   * deployment's value per chain id (`RailgunDeployment.minConfirmations`), which must list every inventory chain.
   * 1..10000, and at least `MIN_PUBLIC_TESTNET_CONFIRMATIONS` (12) off the local chain. Default 12.
   */
  readonly minConfirmations?: number | Readonly<Record<number, number>>;
  readonly random?: RandomFill;
  readonly deploymentBlocks?: Readonly<Record<number, number>>;
  readonly subtle?: DigestPort | null;
  /**
   * R1 (RG-REC-01): every record of the live intent journal, released ones included (`IntentJournalPort.list()` mapped
   * to `{ intentDigest, state, everSubmitted }`). Without it (lost with the browser storage) nothing is inferred from
   * the journal: no intent is reported `not-sent`, and the next inventory records the journal as lost.
   */
  readonly journal?: readonly JournalView[];
  /**
   * R1 (W6-03, RG-REC-06): RAILGUN proxy address per chain id (the deployment's `proxy`). A receipt is attributed to
   * an intent only if its `to` is this address; a chain without one never attributes receipts.
   */
  readonly railgunProxies?: Readonly<Record<number, string>>;
  /**
   * R2 (REG-2): `true` only from the user's own answer, after telling them that payments made after the last recovery
   * record are unknown, that one may still land, and that making it again can pay twice. No effect while the journal is
   * intact. Refused with SCAN_INCOMPLETE (`journal-loss-too-recent`) until every chain is `minConfirmations` blocks past
   * the restore that first found the loss under this inventory (or the one it was returned for), and with
   * INVENTORY_INCOMPLETE (`scan-start-unknown`) when a chain has no known deployment block. Then intents whose journal
   * record is gone and that nothing on chain points to become `abandoned` and watched, and `nextInventory` records the
   * acceptance and forgets the creation blocks. An intent whose notes are spent, that is included or contradictory, or
   * whose transaction succeeded but cannot be matched, still blocks (see `possiblyPaidAcknowledged`). The spend gate honours the acceptance only under
   * `SpendSafeguardPolicy.allowAcceptedJournalLoss`. Pass `journal` as well when a new journal exists.
   */
  readonly journalLossAcknowledged?: true;
  /**
   * R3 (AB2-R3-02): digests of payments that the user gives up one by one, after being told that each MAY ALREADY HAVE BEEN
   * MADE and that making it again can pay twice. For intents that an earlier restore left `conflict` or `unresolved` because a
   * final transaction spent all their notes, or carries their deposit, and nothing can tell whether it was this payment.
   * Only where the journal record is gone and its loss is accepted, now or before; a payment that the live journal holds
   * is given up there (provider `abandon`). Better evidence wins. The intent ends `abandoned-watched` with
   * `possibly-paid-acknowledged`, and no later restore asks again (`InventoryIntent.possiblyPaid`).
   */
  readonly possiblyPaidAcknowledged?: readonly string[];
}

export const SESSION_FORMAT_TAG = 'ghostpay.railgun-restore-session';
/**
 * 2 since R2 (REG-INFO-3). Version 1 sessions may hold outcomes from before receipts were bound to intents (R1), and
 * nothing in them tells the two apart, so their results are never reused: see {@link readRestorePhase}.
 */
const SESSION_VERSION = 2;
const V1_HEADER = new TextEncoder().encode(`${SESSION_FORMAT_TAG}/v1\n`);
const SESSION_REASONS = { malformed: 'SESSION_CORRUPT', integrity: 'SESSION_CORRUPT', version: 'SESSION_CORRUPT' } as const;
const FINAL: readonly ReconciliationOutcome[] = ['confirmed', 'failed', 'not-sent', 'abandoned-watched'];
const EVIDENCE: readonly ReconciliationEvidence[] = [
  'receipt-success', 'receipt-reverted', 'nullifiers-spent', 'nullifiers-partially-spent', 'not-found', 'write-ahead-not-submitted',
  'receipt-unbound', 'shield-event', 'journal-missing', 'journal-conflict',
];
const DETAILS: readonly ReconciliationDetail[] = ['spender-unbindable', 'receipt-unbindable', 'journal-loss-accepted', 'notes-spent-elsewhere', 'possibly-paid-acknowledged', 'shield-search-missing'];
const OUTCOMES: readonly ReconciliationOutcome[] = ['confirmed', 'included', 'failed', 'not-sent', 'unresolved', 'conflict', 'abandoned-watched'];
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const TOPIC_RE = /^0x[0-9a-fA-F]{64}$/;
const CHAIN_KEY_RE = /^[1-9][0-9]{0,15}$/;
/** Largest calldata or log data accepted from the port, in hex characters (bounds work on hostile input). */
const MAX_HEX_CHARS = 2 * (1 << 20);
const MAX_RECEIPT_LOGS = 1024;
const SHIELD_EVENT = railgunAbi.find((x) => x.type === 'event' && x.name === 'Shield') as AbiEvent;
const SHIELD_TOPIC = toEventSelector(SHIELD_EVENT);
/** `Nullified(uint16 treeNumber, bytes32[] nullifier)` of the RAILGUN proxy (not indexed). */
const NULLIFIED_TOPIC = toEventSelector('Nullified(uint16,bytes32[])');
const NULLIFIED_DATA = [{ type: 'uint16' }, { type: 'bytes32[]' }] as const;

/** Session key for a wallet fingerprint. @throws SettlementError INVALID_INPUT. */
export function restoreSessionKey(walletFingerprint: string): string {
  if (typeof walletFingerprint !== 'string' || !DIGEST_RE.test(walletFingerprint)) fail('INVALID_INPUT', 'wallet fingerprint is invalid');
  return `railgun-restore:${walletFingerprint.slice(7)}`;
}

function corrupt(message: string): never {
  return recoveryFail('SESSION_CORRUPT', message);
}

function sessionBody(s: RestoreSession): string {
  return JSON.stringify({
    walletFingerprint: s.walletFingerprint, inventorySequence: s.inventorySequence, attemptId: s.attemptId, leaseExpiresAt: s.leaseExpiresAt, phase: s.phase,
    chains: s.chains.map((c) => ({ chainId: c.chainId, startBlock: c.startBlock, source: c.source, checkpointBlock: c.checkpointBlock, scannedToBlock: c.scannedToBlock, scannedAt: c.scannedAt })),
    reconciliations: s.reconciliations.map((r) => ({
      intentDigest: r.intentDigest, chainId: r.chainId, evidence: r.evidence, outcome: r.outcome, block: r.block, recommendedState: r.recommendedState,
      ...(r.detail === undefined ? {} : { detail: r.detail }),
    })),
    ...(s.journalLossSeen === undefined ? {} : {
      journalLossSeen: { heads: s.journalLossSeen.heads.map((x) => ({ chainId: x.chainId, block: x.block })), inventories: s.journalLossSeen.inventories, journalRecords: s.journalLossSeen.journalRecords },
    }),
    ...(s.basis === undefined ? {} : { basis: s.basis }),
  });
}

const nb = (v: unknown): v is number | null => v === null || isBlock(v);

function parseLoss(v: unknown): JournalLoss {
  const what = 'session loss record';
  const { heads, inventories, journalRecords } = exactRecord(v, ['heads', 'inventories', 'journalRecords'], 'SESSION_CORRUPT', what);
  const digests = boundedArray(inventories, 2, 'SESSION_CORRUPT', what);
  if (digests.length === 0 || !digests.every((x): x is string => typeof x === 'string' && DIGEST_RE.test(x)) || !isBlock(journalRecords)) return corrupt('session loss record is invalid');
  return Object.freeze({
    heads: Object.freeze(boundedArray(heads, 8, 'SESSION_CORRUPT', what).map((h) => {
      const { chainId, block } = exactRecord(h, ['chainId', 'block'], 'SESSION_CORRUPT', what);
      return isTime(chainId) && isBlock(block) ? Object.freeze({ chainId, block }) : corrupt('session loss record is invalid');
    })),
    inventories: Object.freeze(digests), journalRecords,
  });
}

function parseSession(body: string): RestoreSession {
  const keys = ['walletFingerprint', 'inventorySequence', 'attemptId', 'leaseExpiresAt', 'phase', 'chains', 'reconciliations'];
  const o = shapeRecord(parseJson(body, 'SESSION_CORRUPT'), keys, ['journalLossSeen', 'basis'], 'SESSION_CORRUPT', 'session');
  if (typeof o['walletFingerprint'] !== 'string' || !DIGEST_RE.test(o['walletFingerprint']) || !isTime(o['inventorySequence']) || typeof o['attemptId'] !== 'string' ||
    !/^[0-9a-f]{32}$/.test(o['attemptId']) || !isBlock(o['leaseExpiresAt']) || !RESTORE_PHASES.includes(o['phase'] as RestorePhase) ||
    !(o['basis'] === undefined || (typeof o['basis'] === 'string' && DIGEST_RE.test(o['basis'])))) {
    return corrupt('session fields are invalid');
  }
  const chains = boundedArray(o['chains'], 8, 'SESSION_CORRUPT', 'session chains').map((v): RestoreChainStatus => {
    const c = exactRecord(v, ['chainId', 'startBlock', 'source', 'checkpointBlock', 'scannedToBlock', 'scannedAt'], 'SESSION_CORRUPT', 'session chain');
    if (!isTime(c['chainId']) || !isBlock(c['startBlock']) || (c['source'] !== 'creation-block' && c['source'] !== 'deployment-block') || !nb(c['checkpointBlock']) ||
      !nb(c['scannedToBlock']) || !(c['scannedAt'] === null || isTime(c['scannedAt']))) {
      return corrupt('session chain is invalid');
    }
    return Object.freeze(c as unknown as RestoreChainStatus);
  });
  const reconciliations = boundedArray(o['reconciliations'], 512, 'SESSION_CORRUPT', 'session reconciliations').map((v): Reconciliation => {
    const r = shapeRecord(v, ['intentDigest', 'chainId', 'evidence', 'outcome', 'block', 'recommendedState'], ['detail'], 'SESSION_CORRUPT', 'reconciliation');
    if (typeof r['intentDigest'] !== 'string' || !DIGEST_RE.test(r['intentDigest']) || !isTime(r['chainId']) || !EVIDENCE.includes(r['evidence'] as ReconciliationEvidence) ||
      !OUTCOMES.includes(r['outcome'] as ReconciliationOutcome) || !nb(r['block']) || !(r['recommendedState'] === null || SETTLEMENT_STATES.includes(r['recommendedState'] as SettlementState)) ||
      !(r['detail'] === undefined || DETAILS.includes(r['detail'] as ReconciliationDetail))) {
      return corrupt('reconciliation is invalid');
    }
    return Object.freeze(r as unknown as Reconciliation);
  });
  const journalLossSeen = o['journalLossSeen'] === undefined ? undefined : parseLoss(o['journalLossSeen']);
  const s: RestoreSession = Object.freeze({ ...(o as unknown as RestoreSession), chains: Object.freeze(chains), reconciliations: Object.freeze(reconciliations), journalLossSeen });
  if (sessionBody(s) !== body) corrupt('session is not in canonical form');
  return s;
}

/** `reusable` is false for a valid version 1 session: only its sequence and lease still count. */
async function decodeSession(rec: unknown, key: string, subtle: DigestPort | null): Promise<{ session: RestoreSession; version: number; reusable: boolean }> {
  const r = rec as Partial<RestoreSessionRecord> | null;
  if (typeof r !== 'object' || r === null || r.key !== key || !isTime(r.version) || !(r.payload instanceof Uint8Array)) return corrupt('session record is malformed');
  const payload = r.payload;
  const v1 = V1_HEADER.every((b, k) => payload[k] === b);
  const session = parseSession(await decodeEnvelope(payload, SESSION_FORMAT_TAG, v1 ? 1 : SESSION_VERSION, subtle, SESSION_REASONS));
  return { session, version: r.version, reusable: !v1 };
}

async function store<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    return rethrowAs(e, 'SESSION_STORE_UNAVAILABLE', 'restore session store unavailable; do not proceed');
  }
}

async function chainRead<T>(f: () => Promise<T>, check: (v: unknown) => v is T): Promise<T> {
  let v: T;
  try {
    v = await f();
  } catch (e) {
    return rethrowAs(e, 'CHAIN_READ_FAILED', 'chain read failed');
  }
  if (!check(v)) recoveryFail('CHAIN_READ_FAILED', 'chain read returned malformed evidence');
  return v;
}

const isHex = (v: unknown): v is string => typeof v === 'string' && v.length <= MAX_HEX_CHARS && HEX_RE.test(v);
const isLog = (v: unknown): boolean => {
  const l = v as Partial<ReceiptLog> | null;
  return typeof l === 'object' && l !== null && typeof l.address === 'string' && ADDRESS_RE.test(l.address) && Array.isArray(l.topics) && l.topics.length <= 4 &&
    l.topics.every((t) => typeof t === 'string' && TOPIC_RE.test(t)) && isHex(l.data);
};
const isReceipt = (v: unknown): v is ReceiptEvidence => {
  const r = v as { status?: unknown; blockNumber?: unknown; to?: unknown; input?: unknown; logs?: unknown } | null;
  if (typeof r !== 'object' || r === null) return false;
  if (r.status === 'not-found') return true;
  return (r.status === 'success' || r.status === 'reverted') && isBlock(r.blockNumber) &&
    (r.to === undefined || r.to === null || (typeof r.to === 'string' && ADDRESS_RE.test(r.to))) && (r.input === undefined || isHex(r.input)) &&
    (r.logs === undefined || (Array.isArray(r.logs) && r.logs.length <= MAX_RECEIPT_LOGS && r.logs.every(isLog)));
};
const isNullifier = (v: unknown): v is NullifierEvidence => {
  const r = v as { spent?: unknown; blockNumber?: unknown; txHash?: unknown } | null;
  return typeof r === 'object' && r !== null &&
    (r.spent === false || (r.spent === true && isBlock(r.blockNumber) && (r.txHash === undefined || (typeof r.txHash === 'string' && TOPIC_RE.test(r.txHash)))));
};
const isHashOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && TOPIC_RE.test(v));
const isLocal = (v: unknown): v is LocalEngineState => {
  try {
    checkLocalState(v);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether the engine still holds this wallet and covers every scanned range of the session, from the plan start (R1,
 * RG-REC-03 and RG-REC-04). Stale, re-created or foreign local state never counts.
 */
async function enginesHold(port: RailgunRestorePort, chains: readonly RestoreChainStatus[], fingerprint: string): Promise<boolean> {
  for (const c of chains) {
    const local = await chainRead(() => port.readLocalState(c.chainId), isLocal);
    if (c.scannedToBlock === null || !engineCovers(local, fingerprint, c.startBlock) || local.scannedToBlock === null || local.scannedToBlock < c.scannedToBlock) return false;
  }
  return true;
}

/**
 * @returns The restore phase stored for this wallet, or null when no session exists. A session written before R2 reads
 *   as `restore-required` whatever its phase (REG-INFO-3): run {@link restoreRailgunWallet} once more to clear it.
 */
export async function readRestorePhase(sessions: RestoreSessionPort, walletFingerprint: string, subtle: DigestPort | null = defaultSubtle()): Promise<RestorePhase | null> {
  const key = restoreSessionKey(walletFingerprint);
  const rec = await store(() => sessions.get(key));
  if (rec === undefined) return null;
  const { session, reusable } = await decodeSession(rec, key, subtle);
  if (session.walletFingerprint !== walletFingerprint) corrupt('session belongs to another wallet');
  return reusable ? session.phase : 'restore-required';
}

/**
 * Per-chain view of local engine state against the inventory: `restore-required` (wallet missing: storage loss, the
 * chain was not reported, or (R1, RG-REC-03) the engine does not name the inventory's wallet), `sync-required` (scanned
 * below the last known activity, or (R1, RG-REC-04) the scan lower bound is unknown or above the scan plan start),
 * `consistent`.
 * @throws SettlementError INVALID_INPUT.
 */
export function assessLocalState(
  inventory: RailgunRecoveryInventory, local: readonly { readonly chainId: number; readonly state: LocalEngineState }[],
): readonly { readonly chainId: number; readonly status: 'restore-required' | 'sync-required' | 'consistent' }[] {
  const list: unknown = local;
  if (typeof inventory !== 'object' || inventory === null || !Array.isArray(list)) fail('INVALID_INPUT', 'inventory and local state list are required');
  const states = new Map(local.map((e) => [e.chainId, checkLocalState(e.state)] as const));
  const plan = checkInventoryCompleteness(inventory, { journal: [] }).scanPlan;
  return Object.freeze(inventory.chains.map((c) => {
    const s = states.get(c.chainId);
    const activity = effectiveLastActivity(inventory, c.chainId);
    const start = plan.find((p) => p.chainId === c.chainId)?.startBlock;
    const status = s === undefined || !s.walletLoaded || s.walletFingerprint !== inventory.walletFingerprint ? 'restore-required'
      : s.scannedToBlock === null || start === undefined || !engineCovers(s, inventory.walletFingerprint, start) || (activity !== null && s.scannedToBlock < activity)
        ? 'sync-required' : 'consistent';
    return Object.freeze({ chainId: c.chainId, status });
  }));
}

/**
 * Applies a restore {@link Reconciliation} to its journal record through `SettlementGuard.advanceTo` (R1, RG-REC-05):
 * every step is a legal lifecycle transition and a compare-and-set, for example `submitted -> included -> confirmed`.
 * Chain outcomes (`confirmed`, `included`, `failed`) are applied with `reconciled: true`; `not-sent` without it (the
 * write-ahead rule). A `submitted` record is never abandoned this way (that needs abandon evidence and user consent).
 * Already at the recommended state, or no recommendation: the record is returned unchanged (no write).
 * @throws SettlementError INVALID_INPUT (malformed arguments or a reconciliation for another intent), plus
 *   `advanceTo` codes (ILLEGAL_TRANSITION, RECONCILIATION_REQUIRED, JOURNAL_CONFLICT, ...).
 */
export async function applyReconciliation(
  guard: Pick<SettlementGuard, 'advanceTo'>, record: JournalRecord, reconciliation: Reconciliation,
): Promise<JournalRecord> {
  const r = reconciliation as Partial<Reconciliation> | null;
  if (typeof guard !== 'object' || guard === null || typeof guard.advanceTo !== 'function' || typeof record !== 'object' || record === null ||
    typeof record.intentDigest !== 'string' || !(record.payload instanceof Uint8Array) || typeof r !== 'object' || r === null ||
    !OUTCOMES.includes(r.outcome as ReconciliationOutcome) || !(r.recommendedState === null || SETTLEMENT_STATES.includes(r.recommendedState as SettlementState))) {
    return fail('INVALID_INPUT', 'applyReconciliation needs a guard, a journal record and a reconciliation');
  }
  if (r.intentDigest !== record.intentDigest) fail('INVALID_INPUT', 'reconciliation is for another intent');
  if (r.recommendedState === null || r.recommendedState === undefined) return record;
  const chain = r.outcome === 'confirmed' || r.outcome === 'included' || r.outcome === 'failed';
  return guard.advanceTo(record.intentDigest, record.version, r.recommendedState, record.payload, chain ? { reconciled: true } : {});
}

interface Options {
  readonly lease: number;
  readonly minConf: unknown;
  readonly subtle: DigestPort | null;
  readonly clock: () => number;
  readonly proxies: ReadonlyMap<number, string>;
  readonly journal: readonly JournalView[] | null;
  readonly acknowledged: boolean;
  readonly possiblyPaid: ReadonlySet<string>;
}

function chainTable(v: unknown, what: string): [number, unknown][] {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return fail('INVALID_INPUT', `${what} must be an object keyed by chain id`);
  const out: [number, unknown][] = [];
  for (const [k, x] of Object.entries(v)) {
    if (!CHAIN_KEY_RE.test(k)) fail('INVALID_INPUT', `${what} has an invalid chain id`);
    out.push([Number(k), x]);
  }
  return out;
}

/** Finality depth per inventory chain (R1, W6-10). @throws SettlementError INVALID_INPUT. */
function confirmationDepths(v: unknown, chainIds: readonly number[]): ReadonlyMap<number, number> {
  const ok = (chainId: number, n: unknown): n is number =>
    isTime(n) && n <= 10_000 && (chainId === LOCAL_CHAIN_ID || n >= MIN_PUBLIC_TESTNET_CONFIRMATIONS);
  const out = new Map<number, number>();
  if (v === undefined || typeof v === 'number') {
    const n = v ?? MIN_PUBLIC_TESTNET_CONFIRMATIONS;
    for (const id of chainIds) if (ok(id, n)) out.set(id, n);
  } else {
    const table = new Map(chainTable(v, 'confirmation depths'));
    for (const id of chainIds) if (ok(id, table.get(id))) out.set(id, table.get(id) as number);
  }
  if (out.size !== chainIds.length) fail('INVALID_INPUT', 'confirmation depth is missing or below the floor for a chain');
  return out;
}

function options(a: RestoreArgs): Options {
  const p = a.port as Partial<RailgunRestorePort> | null;
  const s = a.sessions as Partial<RestoreSessionPort> | null;
  if (typeof p !== 'object' || p === null || typeof s !== 'object' || s === null || typeof a.now !== 'function') fail('INVALID_INPUT', 'restore needs a port, a session store and a clock');
  for (const m of ['deriveRailgunAddress', 'readLocalState', 'headBlock', 'scan', 'nullifierStatus', 'receipt'] as const) if (typeof p?.[m] !== 'function') fail('INVALID_INPUT', 'restore port is incomplete');
  for (const m of ['get', 'putIfAbsent', 'compareAndSet'] as const) if (typeof s?.[m] !== 'function') fail('INVALID_INPUT', 'session store is incomplete');
  if (typeof p?.findShieldTransaction !== 'undefined' && typeof p.findShieldTransaction !== 'function') fail('INVALID_INPUT', 'restore port is incomplete');
  const lease = a.leaseSeconds ?? 300;
  if (!isTime(lease) || lease > 86_400) fail('INVALID_INPUT', 'lease bound out of range');
  const proxies = new Map<number, string>();
  for (const [id, addr] of a.railgunProxies === undefined ? [] : chainTable(a.railgunProxies, 'proxy table')) {
    if (typeof addr !== 'string' || !ADDRESS_RE.test(addr)) fail('INVALID_INPUT', 'proxy table has an invalid address');
    proxies.set(id, addr.toLowerCase());
  }
  const journal = a.journal === undefined ? null : checkJournalView(a.journal);
  const acknowledged: unknown = a.journalLossAcknowledged;
  if (acknowledged !== undefined && acknowledged !== true) fail('INVALID_INPUT', 'the journal loss acknowledgement must be true or omitted');
  const paid: unknown = a.possiblyPaidAcknowledged ?? [];
  if (!Array.isArray(paid) || paid.length > 512 || !paid.every((x): x is string => typeof x === 'string' && DIGEST_RE.test(x))) return fail('INVALID_INPUT', 'possiblyPaidAcknowledged must list intent digests');
  const now = a.now;
  return {
    possiblyPaid: new Set(paid), acknowledged: acknowledged === true, lease, minConf: a.minConfirmations, proxies, journal, subtle: a.subtle === undefined ? defaultSubtle() : a.subtle,
    clock: () => {
      const t = now();
      if (!isTime(t)) fail('INVALID_INPUT', 'clock returned an invalid time');
      return t;
    },
  };
}

type Read = { readonly kind: 'not-found' | 'unbound' | 'unbindable' | 'success' | 'mismatch' | 'reverted'; readonly block: number | null; readonly ownNote?: true };
const NOT_READ: Read = Object.freeze({ kind: 'not-found', block: null });

/** Note public keys of the commitments in a proxy `Shield` log (empty when the log is not one). */
function shieldNpks(l: ReceiptLog): readonly string[] {
  if (l.topics[0]?.toLowerCase() !== SHIELD_TOPIC) return [];
  try {
    const ev = decodeEventLog({ abi: [SHIELD_EVENT], topics: l.topics as [Hex, ...Hex[]], data: l.data as Hex, strict: true }) as unknown as { args: { commitments: readonly { npk: string }[] } };
    return ev.args.commitments.map((c) => c.npk.toLowerCase());
  } catch {
    return [];
  }
}

/** `tree:nullifier` pairs of a proxy `Nullified` log (empty when the log is not one). */
function nullifiedPairs(l: ReceiptLog): readonly string[] {
  if (l.topics.length !== 1 || l.topics[0]!.toLowerCase() !== NULLIFIED_TOPIC) return [];
  try {
    const [tree, list] = decodeAbiParameters(NULLIFIED_DATA, l.data as Hex);
    return list.map((n) => `${String(tree)}:${n.toLowerCase()}`);
  } catch {
    return [];
  }
}

/**
 * Whether a bound success receipt carries the intent's effect: a deposit (npk) needs a proxy `Shield` commitment with
 * that npk; a spend needs proxy `Nullified` events covering every recorded nullifier. `null`: no effect to check.
 */
function effectMatches(logs: readonly ReceiptLog[], i: InventoryIntent, proxy: string): boolean | null {
  const own = logs.filter((l) => l.address.toLowerCase() === proxy);
  const npk = i.npk ?? null;
  if (npk !== null) return own.some((l) => shieldNpks(l).includes(npk));
  if (i.nullifiers.length === 0) return null;
  const pairs = new Set(own.flatMap(nullifiedPairs));
  return i.nullifiers.every((n) => pairs.has(`${String(n.treeNumber)}:${n.nullifier}`));
}

/**
 * Reads a receipt and binds it to the intent (R1, W6-03): target is the chain's proxy, keccak256(calldata) is one of
 * the intent's `txKeccak`, and a success carries the intent's effect (else `mismatch`). `unbound`: a binding input is
 * known and differs. `unbindable` (R2, REG-1, RV-C2-04): a success where none differs but at least one is missing, the
 * effect to look for included. Neither is ever attributed. `ownNote` (C2V2-05): an `unbound` success carries the deposit's note
 * all the same. R3SR-V2-06: a recorded hash that the inventory holds with its block was judged to be this payment before (by its
 * outputs, for example inside a wrapper contract). It still is, as long as its success carries the effect. A record without
 * `txKeccak` stays `unbindable`.
 */
async function readBound(port: RailgunRestorePort, i: InventoryIntent, hash: string, proxy: string | undefined): Promise<Read> {
  const r = await chainRead(() => port.receipt(i.chainId, hash), isReceipt);
  if (r.status === 'not-found') return NOT_READ;
  const { blockNumber: block, to, input, logs } = r;
  const npk = i.npk ?? null;
  const ownNote = r.status === 'success' && npk !== null && logs?.some((l) => (proxy === undefined || l.address.toLowerCase() === proxy) && shieldNpks(l).includes(npk)) === true;
  const unbound: Read = { kind: 'unbound', block, ...(ownNote ? { ownNote } : {}) };
  const digests = i.txKeccak ?? [];
  const seenIncluded = hash === i.txHash && i.includedBlock !== null && digests.length > 0;
  if (seenIncluded && r.status === 'success' && proxy !== undefined && logs !== undefined && effectMatches(logs, i, proxy) === true) return { kind: 'success', block };
  if (to === null || (to !== undefined && proxy !== undefined && to.toLowerCase() !== proxy)) return unbound;
  if (input !== undefined && digests.length > 0 && !digests.includes(keccak256(input.toLowerCase() as Hex))) return unbound;
  if (proxy === undefined || to === undefined || input === undefined || logs === undefined || digests.length === 0) {
    return { kind: r.status === 'success' ? 'unbindable' : 'unbound', block };
  }
  if (r.status === 'reverted') return { kind: 'reverted', block };
  const effect = effectMatches(logs, i, proxy);
  return { kind: effect === null ? 'unbindable' : effect ? 'success' : 'mismatch', block };
}

interface IntentContext {
  readonly head: number;
  readonly minConf: number;
  readonly proxy: string | undefined;
  readonly live: JournalView | undefined;
  readonly scanStart: number;
  /** Other inventory intents on this chain that share a nullifier with this one. */
  readonly sharing: readonly InventoryIntent[];
  /** The user accepted that this intent's journal record is gone (R2, REG-2). */
  readonly lossAccepted: boolean;
  /** The user gave up this intent, whose journal record is gone, knowing that it may already be paid (AB2-R3-02). */
  readonly possiblyPaid: boolean;
}

/**
 * Reconciles one intent (R1: W6-03, RG-REC-01, RG-REC-06, W6-04). Rules, in order:
 * 1. The live journal still holds the intent before submission (or final without submission): `not-sent` (write-ahead
 *    rule), unless the inventory saw it submitted (`conflict`). One that only an accepted journal loss turned into a
 *    submitted one was never seen (`neverSeenSubmitted`, C2V2-01). The snapshot state alone is never evidence.
 * 2. Chain evidence through bound transactions only: the recorded hash (also in a wrapper once it was seen included,
 *    R3SR-V2-06), the single transaction that spent every recorded nullifier, and (deposits) the optional Shield lookup.
 *    Bound success: `included`/`confirmed` by depth.
 * 3. Contradictions (bound tx with another effect, partially spent nullifiers, nullifiers spent by an unbound or by
 *    several transactions): `conflict`. Nullifiers spent by an unknown transaction: `unresolved`. Nullifiers spent by
 *    one transaction that cannot be bound for lack of inputs (R2, REG-1): `unresolved` with `spender-unbindable`,
 *    unless the inventory recorded another hash (`conflict`). For an abandoned intent, a note that another transaction
 *    provably spent for good ends it (R2, REG-03): `abandoned-watched` with `notes-spent-elsewhere`. So does the user's word
 *    that it may already be paid, once all notes are spent, or its deposit made, for good (AB2-R3-02):
 *    `possibly-paid-acknowledged`.
 * 4. Own reverted spend: `unresolved` (the proof is replayable while its nullifiers are unspent). Own reverted deposit:
 *    `failed` at the finality depth, unless the Shield lookup names another transaction with its note (RV-C2-04) or the
 *    adapter has no lookup and the journal does not say `failed` itself (`shield-search-missing`, R3SR-V2-03).
 * 5. Nothing bound: `unresolved` (`receipt-unbound`, `not-found`, or `journal-missing` for a pre-submission snapshot);
 *    for an intent abandoned after submission, `abandoned-watched`. The same for an intent whose journal loss the user
 *    accepted, with `abandoned` recommended (R2, REG-2). Not when a success that may be the intent's own cannot be bound:
 *    `unresolved` with `receipt-unbindable`; and a loss never covers a deposit whose note was found (RV-C2-04), or was not
 *    looked for because the adapter has no lookup (`shield-search-missing`, C2V2-05).
 */
async function reconcileIntent(port: RailgunRestorePort, i: InventoryIntent, ctx: IntentContext): Promise<Reconciliation> {
  const make = (evidence: ReconciliationEvidence, outcome: ReconciliationOutcome, block: number | null, recommendedState: SettlementState | null): Reconciliation =>
    Object.freeze({ intentDigest: i.intentDigest, chainId: i.chainId, evidence, outcome, block, recommendedState });
  const { live } = ctx;
  if (live !== undefined) {
    const liveClass = intentClass(live);
    const notSubmitted = liveClass === 'before-submission' || (liveClass === 'final' && live.everSubmitted === false);
    if (notSubmitted && i.everSubmitted && i.neverSeenSubmitted !== true) return make('journal-conflict', 'conflict', null, null);
    if (notSubmitted) return make('write-ahead-not-submitted', 'not-sent', null, liveClass === 'final' ? live.state : 'abandoned');
  }
  const final = (block: number): boolean => ctx.head >= block && ctx.head - block + 1 >= ctx.minConf;
  const included = (evidence: ReconciliationEvidence, block: number): Reconciliation =>
    final(block) ? make(evidence, 'confirmed', block, 'confirmed') : make(evidence, 'included', block, 'included');

  const recorded = i.txHash === null ? NOT_READ : await readBound(port, i, i.txHash, ctx.proxy);
  const spent: NullifierEvidence[] = [];
  for (const n of i.nullifiers) spent.push(await chainRead(() => port.nullifierStatus(i.chainId, n.treeNumber, n.nullifier), isNullifier));
  const allSpent = spent.length > 0 && spent.every((x) => x.spent);
  const noneSpent = spent.every((x) => !x.spent);
  const spenders = new Set(spent.flatMap((x) => (x.spent && x.txHash !== undefined ? [x.txHash.toLowerCase()] : [])));
  const spender = allSpent && spenders.size === 1 ? [...spenders][0]! : null;
  const byNullifier = spender === null ? NOT_READ : spender === i.txHash ? recorded : await readBound(port, i, spender, ctx.proxy);
  let byShield = NOT_READ;
  let named = false;
  const npk = i.npk ?? null;
  if (npk !== null && recorded.kind !== 'success' && port.findShieldTransaction !== undefined) {
    const found = await chainRead(() => port.findShieldTransaction!(i.chainId, npk, ctx.scanStart), isHashOrNull);
    const h = found?.toLowerCase() ?? null;
    named = h !== null;
    if (h !== null) byShield = h === i.txHash ? recorded : await readBound(port, i, h, ctx.proxy);
  }
  /** This deposit's note is on chain, in a transaction that cannot be matched with the intent (C2V2-05: also the recorded one) or read now. */
  const noteFound = byShield.kind === 'unbindable' || byShield.kind === 'unbound' || (named && byShield.kind === 'not-found') || recorded.ownNote === true;
  const spentAt = spent.flatMap((x) => (x.spent ? [x.blockNumber] : []));
  /**
   * R2 (REG-03): whether another transaction spent one of this intent's notes for good, so this intent can never land. A
   * spend takes all its notes in one transaction, so a note left over, or two spenders, prove it. One transaction that
   * took them all may still be this payment, unless it is bound to another intent of the inventory.
   */
  const spentElsewhere = async (): Promise<boolean> => {
    if (!final(Math.min(...spentAt)) || recorded.kind === 'unbindable' || (i.txHash !== null && spenders.has(i.txHash))) return false;
    if (!allSpent || spenders.size > 1) return true;
    for (const o of spender === null ? [] : ctx.sharing) if ((await readBound(port, o, spender!, ctx.proxy)).kind === 'success') return true;
    return false;
  };
  const sources: readonly [Read, ReconciliationEvidence][] = [[recorded, 'receipt-success'], [byNullifier, 'nullifiers-spent'], [byShield, 'shield-event']];

  // C2V2-03: not while a journal that is back holds it as open. It is then given up there, with evidence.
  const watched = intentClass(i) === 'watched' && (live === undefined || intentClass(live) !== 'may-be-on-chain');
  const told = (watched && i.possiblyPaid === true) || ((watched || ctx.lossAccepted) && ctx.possiblyPaid);
  const abandoned = (r: Reconciliation, detail?: ReconciliationDetail): Reconciliation =>
    Object.freeze({ ...r, outcome: 'abandoned-watched' as const, recommendedState: watched ? null : 'abandoned' as const, ...(detail === undefined ? {} : { detail }) });
  let out: Reconciliation;
  const mismatch = sources.find(([r]) => r.kind === 'mismatch');
  const success = sources.find(([r]) => r.kind === 'success');
  if (mismatch !== undefined) out = make(mismatch[1], 'conflict', mismatch[0].block, null);
  else if (success !== undefined) out = spent.length > 0 && !allSpent ? make(success[1], 'conflict', success[0].block, null) : included(success[1], success[0].block!);
  else if (!noneSpent && (watched || ctx.lossAccepted) && (await spentElsewhere())) {
    return abandoned(make(allSpent ? 'nullifiers-spent' : 'nullifiers-partially-spent', 'abandoned-watched', Math.max(...spentAt), null), 'notes-spent-elsewhere');
  } else if (told && allSpent && final(Math.max(...spentAt))) {
    return abandoned(make('nullifiers-spent', 'abandoned-watched', Math.max(...spentAt), null), 'possibly-paid-acknowledged');
  } else if (!noneSpent && !allSpent) out = make('nullifiers-partially-spent', 'conflict', null, null);
  else if (allSpent) {
    const block = Math.max(...spentAt);
    if (byNullifier.kind === 'unbindable' && (i.txHash === null || i.txHash === spender)) {
      return Object.freeze({ ...make('nullifiers-spent', 'unresolved', block, null), detail: 'spender-unbindable' as const });
    }
    out = spenders.size > 1 || byNullifier.kind !== 'not-found' ? make('nullifiers-spent', 'conflict', block, null) : make('nullifiers-spent', 'unresolved', block, null);
  } else if (recorded.kind === 'reverted' && !noteFound) {
    const over = npk !== null && i.nullifiers.length === 0 && final(recorded.block!);
    // R3SR-V2-03: the same calldata may have landed in a second transaction. The provider looks for one before it says `failed`.
    if (over && port.findShieldTransaction === undefined && live?.state !== 'failed') {
      return Object.freeze({ ...make('receipt-reverted', 'unresolved', recorded.block, null), detail: 'shield-search-missing' as const });
    }
    out = over ? make('receipt-reverted', 'failed', recorded.block, 'failed') : make('receipt-reverted', 'unresolved', recorded.block, null);
  } else if (sources.some(([r]) => r.kind !== 'not-found')) out = make('receipt-unbound', 'unresolved', null, null);
  else out = make(live === undefined && intentClass(i) === 'before-submission' ? 'journal-missing' : 'not-found', 'unresolved', null, null);

  if (out.outcome !== 'unresolved' || out.evidence === 'nullifiers-spent') return out;
  const carrier = i.nullifiers.length > 0 ? undefined : [byShield, recorded].find((r) => (r.kind === 'unbindable' || (r.kind === 'unbound' && (r === byShield || r.ownNote === true))) && final(r.block!));
  if (told && carrier !== undefined) return abandoned({ ...out, block: carrier.block }, 'possibly-paid-acknowledged');
  if (sources.some(([r]) => r.kind === 'unbindable')) return Object.freeze({ ...out, detail: 'receipt-unbindable' as const });
  // W6-04: abandoned after submission and nothing points to an inclusion: final for restore, still watched.
  if (watched) return abandoned(out);
  if (!ctx.lossAccepted || noteFound) return out;
  if (npk !== null && port.findShieldTransaction === undefined) return Object.freeze({ ...out, detail: 'shield-search-missing' as const });
  return abandoned(out, 'journal-loss-accepted');
}

interface ReportContext {
  readonly flags: readonly CompletenessFlag[];
  readonly journalLost: boolean;
  readonly coverage: JournalCoverage;
  readonly journalRecordCount: number | null;
  readonly missingIntents: readonly string[];
  readonly confirmation: VerifiedBackupConfirmation;
  /** Acceptance the next inventory carries, or null (R2, REG-2). */
  readonly acceptance: { readonly acceptedAt: number; readonly intents: readonly string[] } | null;
  /** This restore accepts the loss: the next scan plan must start at the deployment blocks. */
  readonly accepting: boolean;
  /** Intents that the live journal shows as submitted: `neverSeenSubmitted` ends (C2V2-01). */
  readonly seenSubmitted: ReadonlySet<string>;
}

function report(inv: RailgunRecoveryInventory, s: RestoreSession, ctx: ReportContext): RestoreReport {
  const unresolved = [...s.reconciliations.filter((r) => !FINAL.includes(r.outcome)).map((r) => r.intentDigest), ...ctx.missingIntents];
  let nextInventory: RailgunRecoveryInventory | null = null;
  if (s.phase === 'restored') {
    const recs = new Map(s.reconciliations.map((r) => [r.intentDigest, r]));
    const afterActivity = new Set(ctx.flags.filter((f) => f.flag === 'creation-block-after-activity').map((f) => f.chainId));
    nextInventory = buildInventory({
      walletFingerprint: inv.walletFingerprint, derivationIndex: inv.derivationIndex, usesMnemonicPassword: inv.usesMnemonicPassword,
      sequence: inv.sequence + 1, journalCoverage: ctx.coverage, journalRecordCount: ctx.journalRecordCount, journalLossAcceptance: ctx.acceptance,
      chains: inv.chains.map((c) => {
        const sc = s.chains.find((x) => x.chainId === c.chainId)!;
        let activity = effectiveLastActivity(inv, c.chainId);
        for (const r of s.reconciliations) if (r.chainId === c.chainId && r.outcome === 'confirmed' && r.block !== null && (activity === null || r.block > activity)) activity = r.block;
        // C2V2-02: the last activity moves up here. One below the creation block has to be remembered as the first.
        const late = [effectiveFirstActivity(inv, c.chainId), c.lastActivityBlock].filter((b): b is number => b !== null && c.creationBlock !== null && b < c.creationBlock);
        return {
          chainId: c.chainId, creationBlock: ctx.accepting || afterActivity.has(c.chainId) ? null : c.creationBlock,
          firstActivityBlock: c.firstActivityBlock ?? (late.length === 0 ? null : Math.min(...late)),
          lastFullScanBlock: sc.scannedToBlock, lastFullScanAt: sc.scannedAt, lastActivityBlock: activity,
        };
      }),
      intents: inv.intents.map((i) => {
        const r = recs.get(i.intentDigest);
        const n: { -readonly [K in keyof InventoryIntent]: InventoryIntent[K] } = { ...i };
        if (ctx.seenSubmitted.has(i.intentDigest)) delete n.neverSeenSubmitted;
        if (r?.detail === 'possibly-paid-acknowledged') n.possiblyPaid = true;
        if (r === undefined || r.recommendedState === null) return n;
        // `not-sent` is the only final outcome of an intent that was never submitted.
        const sent = r.outcome !== 'not-sent';
        if (sent && !i.everSubmitted) n.neverSeenSubmitted = true;
        return { ...n, state: r.recommendedState, everSubmitted: sent, includedBlock: r.outcome === 'confirmed' ? r.block : i.includedBlock };
      }),
    });
  }
  return Object.freeze({
    phase: s.phase, walletFingerprint: s.walletFingerprint, inventorySequence: s.inventorySequence, canSpend: false as const, journalLost: ctx.journalLost, flags: ctx.flags,
    chains: s.chains, reconciliations: s.reconciliations, unresolved: Object.freeze(unresolved), nextInventory, journalCoverage: ctx.coverage,
    backupConfirmation: ctx.confirmation, journalLossAccepted: s.phase === 'restored' && ctx.acceptance !== null,
  });
}

/**
 * Storage-loss restore state machine: restore-required → balances-unverified (checkpointed rescan from the creation
 * block, or the deployment block when unknown or inconsistent) → reconciling (journaled intents against bound receipts
 * and nullifiers) → restored. Re-run it to resume; it is idempotent once restored for the same inventory sequence.
 *
 * Guarantees: wrong credentials (re-derived fingerprint ≠ inventory) are refused before any scan or session write; a
 * second concurrent attempt is refused by the session lease (RESTORE_IN_PROGRESS); every session write is a
 * compare-and-set, so an attempt that lost its lease aborts (SESSION_CONFLICT); an interrupted scan keeps its
 * checkpoint, and resumption never starts beyond what the engine still holds; a scan must reach the head seen at its
 * start and the last known activity, and the engine must confirm it for this wallet from the plan start (R1); receipts
 * count only when bound to the intent (R1); `canSpend` is always false.
 *
 * @throws RailgunRecoveryError (see `RECOVERY_REASON_CODES`) or SettlementError INVALID_INPUT for bad arguments.
 */
export async function restoreRailgunWallet(input: RestoreArgs): Promise<RestoreReport> {
  if (typeof input !== 'object' || input === null) return fail('INVALID_INPUT', 'restore arguments must be an object');
  // One read of the caller's object: a field cannot change between its check and its use.
  const args: RestoreArgs = { ...input };
  const o = options(args);
  const { port, sessions } = args;
  const inv = args.inventory;
  if (!isVerifiedInventory(inv)) return recoveryFail('INVENTORY_UNVERIFIED', 'inventory was not decoded and verified');
  const depths = confirmationDepths(o.minConf, inv.chains.map((c) => c.chainId));
  const journal = o.journal ?? [];
  const deploymentBlocks = deploymentTable(args.deploymentBlocks);
  const completeness = checkInventoryCompleteness(inv, { journal, deploymentBlocks });
  // R1 (RG-REC-06): an intent without reconcilable evidence no longer blocks the (view-only) restore; it stays
  // unresolved and the spend gate keeps refusing. Only a missing scan start refuses.
  if (completeness.scanPlan.length !== inv.chains.length) recoveryFail('INVENTORY_INCOMPLETE', 'inventory lacks a scan start for a chain', 'scan-start-unknown');
  const live = new Map(journal.map((j) => [j.intentDigest, j]));
  const earlier = inv.journalLossAcceptance ?? null;
  const covered = o.journal !== null && (inv.journalCoverage === 'complete' || earlier !== null) &&
    inv.intents.every((i) => live.has(i.intentDigest) || earlier?.intents.includes(i.intentDigest) === true) && journal.length >= (inv.journalRecordCount ?? 0);
  const coverage: JournalCoverage = covered ? inv.journalCoverage : 'lost';
  // R2 (REG-2): only a loss that is not accepted yet can be accepted.
  const accepting = !covered && o.acknowledged;
  // RV-C2-07: an acceptance forgets the creation blocks. Without a deployment block no later restore could start a scan.
  if (accepting && inv.chains.some((c) => !Object.hasOwn(deploymentBlocks, c.chainId))) {
    recoveryFail('INVENTORY_INCOMPLETE', 'accepting a lost journal needs the deployment block of every chain', 'scan-start-unknown');
  }
  // RV-C2-01: a lost inventory records at least its own intents, so an ended acceptance must not leave a lower count behind.
  const recordedCount = inv.journalRecordCount ?? null;
  const journalRecordCount = covered || accepting ? journal.length : recordedCount === null ? null : Math.max(recordedCount, inv.intents.length);

  const fingerprint = await deriveWalletFingerprint(port, o.subtle);
  if (fingerprint !== inv.walletFingerprint) recoveryFail('WRONG_CREDENTIALS', 'recovery credentials derive a different wallet; refusing');
  const ctx = (): ReportContext => ({
    flags: completeness.flags, journalLost: completeness.journalLost, coverage, journalRecordCount,
    acceptance: covered ? (earlier === null ? null : { ...earlier, intents: earlier.intents.filter((x) => !live.has(x)) }) : accepting ? { acceptedAt: o.clock(), intents: inv.intents.filter((i) => !live.has(i.intentDigest)).map((i) => i.intentDigest) } : null, accepting,
    missingIntents: completeness.missingIntents, confirmation: confirmationFor(fingerprint, o.clock()),
    seenSubmitted: new Set(journal.flatMap((j) => (j.everSubmitted === true ? [j.intentDigest] : []))),
  });

  const key = restoreSessionKey(fingerprint);
  const digest = await inventoryDigest(inv, o.subtle);
  /** The recorded loss, while it is still this one: same inventory (or the next one returned for it), no record gone since (RV-C2-03). */
  const sameLoss = (x: RestoreSession['journalLossSeen']): RestoreSession['journalLossSeen'] =>
    (!covered && x?.inventories.includes(digest) === true && journal.length >= x.journalRecords ? x : undefined);
  const views = o.journal === null ? null : journal.map((j) => [j.intentDigest, String(j.state), j.everSubmitted ?? null] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const basis = await sha256Text(`${digest}\n${JSON.stringify(views)}`, o.subtle);
  const heads = new Map<number, number>();
  const headOf = async (chainId: number): Promise<number> => {
    if (!heads.has(chainId)) heads.set(chainId, await chainRead(() => port.headBlock(chainId), isBlock));
    return heads.get(chainId)!;
  };
  /** Accepting a loss needs `depth` blocks on every chain after the restore that recorded it (R2, REG-2). */
  const assertLossIsOld = async (seen: RestoreSession['journalLossSeen']): Promise<void> => {
    for (const { chainId } of inv.chains) {
      const at = seen?.heads.find((x) => x.chainId === chainId)?.block;
      if (at === undefined || (await headOf(chainId)) < at + depths.get(chainId)!) {
        recoveryFail('SCAN_INCOMPLETE', 'accepting a lost journal needs more blocks after the restore that found the loss', 'journal-loss-too-recent');
      }
    }
  };
  const fresh = (attemptId: string, now: number, seen: RestoreSession['journalLossSeen']): RestoreSession => Object.freeze({
    walletFingerprint: fingerprint, inventorySequence: inv.sequence, attemptId, leaseExpiresAt: now + o.lease, phase: 'restore-required',
    chains: Object.freeze(completeness.scanPlan.map((p) => Object.freeze({ chainId: p.chainId, startBlock: p.startBlock, source: p.source, checkpointBlock: null, scannedToBlock: null, scannedAt: null }))),
    reconciliations: Object.freeze([]), journalLossSeen: seen,
  });
  const encode = async (s: RestoreSession): Promise<Uint8Array> => encodeEnvelope(SESSION_FORMAT_TAG, SESSION_VERSION, sessionBody(s), o.subtle);

  // Acquire the session lease.
  let s: RestoreSession;
  let version: number;
  const existing = await store(() => sessions.get(key));
  const now0 = o.clock();
  if (existing === undefined) {
    if (accepting) await assertLossIsOld(undefined);
    s = fresh(newIntentId(args.random), now0, undefined);
    const payload = await encode(s);
    if (!(await store(() => sessions.putIfAbsent({ key, version: 1, payload })))) recoveryFail('RESTORE_IN_PROGRESS', 'another restore attempt started first');
    version = 1;
  } else {
    const cur = await decodeSession(existing, key, o.subtle);
    if (cur.session.walletFingerprint !== fingerprint) corrupt('session belongs to another wallet');
    if (cur.session.inventorySequence > inv.sequence) recoveryFail('INVENTORY_ROLLBACK', 'inventory is older than the one a previous restore used');
    const lossSeen = cur.reusable ? sameLoss(cur.session.journalLossSeen) : undefined;
    if (cur.reusable && cur.session.inventorySequence === inv.sequence) {
      // Same sequence must mean same content: the scan plan has to match, or the caller reused a sequence number.
      const plan = completeness.scanPlan;
      if (cur.session.chains.length !== plan.length || cur.session.chains.some((c, k) => c.chainId !== plan[k]!.chainId || c.startBlock !== plan[k]!.startBlock || c.source !== plan[k]!.source)) {
        corrupt('session does not match this inventory');
      }
      // Idempotent only while the engine still holds this wallet over every scanned range (a later storage loss, a
      // re-created or foreign engine wallet must rescan) and the journal names nothing the inventory lacks.
      // R2 (REG-2, RV-C2-03, RV-C2-11): a loss found, changed, gone or accepted now must be recorded, so none of these is
      // answered from an older run. C2V2-03: nor is a journal that says anything else than the one the result came from.
      const current = cur.session.basis === basis && (cur.session.journalLossSeen === undefined) === covered;
      if (cur.session.phase === 'restored' && !accepting && current && completeness.missingIntents.length === 0 && (await enginesHold(port, cur.session.chains, fingerprint))) {
        return report(inv, cur.session, ctx());
      }
    }
    if (cur.session.leaseExpiresAt > now0) recoveryFail('RESTORE_IN_PROGRESS', 'another restore attempt holds the session');
    if (accepting) await assertLossIsOld(lossSeen);
    const attemptId = newIntentId(args.random);
    s = !cur.reusable || cur.session.inventorySequence < inv.sequence ? fresh(attemptId, now0, lossSeen) : Object.freeze({ ...cur.session, attemptId, leaseExpiresAt: now0 + o.lease, journalLossSeen: lossSeen });
    const payload = await encode(s);
    if (!(await store(() => sessions.compareAndSet(key, cur.version, { key, version: cur.version + 1, payload })))) recoveryFail('RESTORE_IN_PROGRESS', 'another restore attempt took the session');
    version = cur.version + 1;
  }

  let held = true;
  const write = async (next: Omit<RestoreSession, 'leaseExpiresAt'>, release = false): Promise<void> => {
    const n: RestoreSession = Object.freeze({ ...next, leaseExpiresAt: release ? 0 : o.clock() + o.lease });
    const payload = await encode(n);
    if (!(await store(() => sessions.compareAndSet(key, version, { key, version: version + 1, payload })))) {
      held = false;
      recoveryFail('SESSION_CONFLICT', 'restore session changed; this attempt lost its lease');
    }
    version += 1;
    s = n;
    if (release) held = false;
  };
  const setChain = (c: RestoreChainStatus): readonly RestoreChainStatus[] => Object.freeze(s.chains.map((x) => (x.chainId === c.chainId ? Object.freeze(c) : x)));

  try {
    // Phase: balances-unverified (checkpointed rescan).
    for (const planned of [...s.chains]) {
      const chain = s.chains.find((c) => c.chainId === planned.chainId)!;
      const local = await chainRead(() => port.readLocalState(chain.chainId), isLocal);
      const holds = engineCovers(local, fingerprint, chain.startBlock) && local.scannedToBlock !== null;
      if (chain.scannedToBlock !== null && holds && local.scannedToBlock >= chain.scannedToBlock) continue;
      const reset: RestoreChainStatus = chain.scannedToBlock === null ? chain : { ...chain, checkpointBlock: null, scannedToBlock: null, scannedAt: null };
      await write({ ...s, phase: 'balances-unverified', chains: setChain(reset), reconciliations: Object.freeze([]) });
      const head = await chainRead(() => port.headBlock(chain.chainId), isBlock);
      const from = reset.checkpointBlock !== null && holds ? Math.max(reset.startBlock, Math.min(reset.checkpointBlock, local.scannedToBlock)) : reset.startBlock;
      let last = from;
      let abort: unknown;
      const checkpoint = async (b: number): Promise<void> => {
        if (abort !== undefined) throw abort as Error;
        try {
          if (!isBlock(b) || b < last) recoveryFail('SCAN_INCOMPLETE', 'scan checkpoint went backwards or is invalid');
          await write({ ...s, chains: setChain({ ...reset, checkpointBlock: b }) });
          last = b;
        } catch (e) {
          abort = e;
          throw e;
        }
      };
      let scannedTo: unknown;
      try {
        scannedTo = await port.scan(chain.chainId, from, checkpoint);
      } catch (e) {
        if (abort !== undefined) throw abort as Error;
        return rethrowAs(e, 'SCAN_INTERRUPTED', 'scan interrupted; resume from the last checkpoint');
      }
      if (abort !== undefined) throw abort as Error;
      const activity = effectiveLastActivity(inv, chain.chainId) ?? 0;
      const after = await chainRead(() => port.readLocalState(chain.chainId), isLocal);
      if (after.walletLoaded && after.walletFingerprint !== fingerprint) recoveryFail('ENGINE_WALLET_MISMATCH', 'local engine does not hold this wallet');
      if (!isBlock(scannedTo) || scannedTo < from || scannedTo < head || scannedTo < activity || !engineCovers(after, fingerprint, reset.startBlock) ||
        after.scannedToBlock === null || after.scannedToBlock < scannedTo) {
        recoveryFail('SCAN_INCOMPLETE', 'scan did not cover the required block range');
      }
      await write({ ...s, chains: setChain({ ...reset, checkpointBlock: scannedTo, scannedToBlock: scannedTo, scannedAt: o.clock() }) });
    }

    // Phase: reconciling.
    await write({ ...s, phase: 'reconciling' });
    heads.clear();
    const recs: Reconciliation[] = [];
    for (const i of inv.intents) {
      if (intentClass(i) === 'final') continue;
      recs.push(await reconcileIntent(port, i, {
        head: await headOf(i.chainId), minConf: depths.get(i.chainId)!, proxy: o.proxies.get(i.chainId), live: o.journal === null ? undefined : live.get(i.intentDigest),
        scanStart: s.chains.find((c) => c.chainId === i.chainId)!.startBlock, lossAccepted: accepting && !live.has(i.intentDigest),
        possiblyPaid: o.possiblyPaid.has(i.intentDigest) && !live.has(i.intentDigest),
        sharing: inv.intents.filter((x) => x !== i && x.chainId === i.chainId && x.nullifiers.some((n) => i.nullifiers.some((m) => m.treeNumber === n.treeNumber && m.nullifier === n.nullifier))),
      }));
    }
    const done = recs.every((r) => FINAL.includes(r.outcome)) && completeness.missingIntents.length === 0;
    // The report comes first: a session never says `restored` for a result the caller could not be given (RV-C2-01).
    const end: RestoreSession = { ...s, phase: done ? 'restored' : 'reconciling', reconciliations: Object.freeze(recs), journalLossSeen: undefined, basis };
    const result = report(inv, end, ctx());
    const seen = s.journalLossSeen;
    const journalLossSeen: JournalLoss | undefined = covered || (accepting && done) ? undefined : Object.freeze({
      heads: seen?.heads ?? Object.freeze(await Promise.all(inv.chains.map(async ({ chainId }) => Object.freeze({ chainId, block: await headOf(chainId) })))),
      inventories: Object.freeze([digest, ...(result.nextInventory === null ? [] : [await inventoryDigest(result.nextInventory, o.subtle)])]), journalRecords: journal.length,
    });
    await write({ ...end, journalLossSeen }, true);
    return result;
  } finally {
    if (held) {
      try {
        const payload = await encode({ ...s, leaseExpiresAt: 0 });
        await sessions.compareAndSet(key, version, { key, version: version + 1, payload });
      } catch {
        // Best effort: an unreleased lease expires after `leaseSeconds`.
      }
    }
  }
}
