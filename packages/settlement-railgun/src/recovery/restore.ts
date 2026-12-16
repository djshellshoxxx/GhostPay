import { SETTLEMENT_STATES, fail, newIntentId, type DigestPort, type RandomFill, type SettlementState } from '@ghostpay/settlement-provider';
import {
  DIGEST_RE, boundedArray, decodeEnvelope, defaultSubtle, encodeEnvelope, exactRecord, isBlock, isTime, parseJson, rethrowAs,
} from './codec.js';
import { RailgunRecoveryError, recoveryFail } from './errors.js';
import {
  buildInventory, checkInventoryCompleteness, effectiveLastActivity, isVerifiedInventory, railgunWalletFingerprint,
  type CompletenessFlag, type InventoryIntent, type RailgunRecoveryInventory, type ScanPlanEntry, type VerifiedRailgunInventory,
} from './inventory.js';
import { RESTORE_PHASES, checkLocalState, type LocalEngineState, type RestorePhase } from './state.js';

export { RESTORE_PHASES, type LocalEngineState, type RestorePhase } from './state.js';

export type ReceiptEvidence =
  | { readonly status: 'success'; readonly blockNumber: number }
  | { readonly status: 'reverted'; readonly blockNumber: number }
  | { readonly status: 'not-found' };
export type NullifierEvidence = { readonly spent: false } | { readonly spent: true; readonly blockNumber: number };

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
  /** RAILGUN contract `nullifiers(treeNumber, nullifier)` plus the block of the `Nullified` event when spent. */
  nullifierStatus(chainId: number, treeNumber: number, nullifier: string): Promise<NullifierEvidence>;
  receipt(chainId: number, txHash: string): Promise<ReceiptEvidence>;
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

export type ReconciliationEvidence =
  | 'receipt-success' | 'receipt-reverted' | 'nullifiers-spent' | 'nullifiers-partially-spent' | 'not-found' | 'write-ahead-not-submitted';
/**
 * `confirmed`/`failed`: final chain evidence. `included`: on chain, fewer than `minConfirmations`. `not-sent`: write-ahead
 * rule says nothing left the device. `unresolved`: no evidence yet. `conflict`: contradictory evidence (never resolves
 * by itself; needs review).
 */
export type ReconciliationOutcome = 'confirmed' | 'included' | 'failed' | 'not-sent' | 'unresolved' | 'conflict';

export interface Reconciliation {
  readonly intentDigest: string;
  readonly chainId: number;
  readonly evidence: ReconciliationEvidence;
  readonly outcome: ReconciliationOutcome;
  readonly block: number | null;
  /** Journal state to reach with `SettlementGuard.advance(..., { reconciled: true })`; null when no move is justified. */
  readonly recommendedState: SettlementState | null;
}

export interface RestoreChainStatus {
  readonly chainId: number;
  readonly startBlock: number;
  readonly source: ScanPlanEntry['source'];
  readonly checkpointBlock: number | null;
  readonly scannedToBlock: number | null;
  readonly scannedAt: number | null;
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
   * When `restored`: the inventory to encode and store next (sequence + 1, scan results, reconciled intent states). The
   * caller must also advance the journal records to the recommended states.
   */
  readonly nextInventory: RailgunRecoveryInventory | null;
}

export interface RestoreArgs {
  readonly inventory: VerifiedRailgunInventory;
  readonly port: RailgunRestorePort;
  readonly sessions: RestoreSessionPort;
  /** Unix seconds. */
  readonly now: () => number;
  /** Lease length; a crashed attempt blocks others for at most this long. Default 300, 1..86400. */
  readonly leaseSeconds?: number;
  /** Confirmations before an inclusion is final. Default 12, 1..10000. */
  readonly minConfirmations?: number;
  readonly random?: RandomFill;
  readonly deploymentBlocks?: Readonly<Record<number, number>>;
  readonly subtle?: DigestPort | null;
}

export const SESSION_FORMAT_TAG = 'ghostpay.railgun-restore-session';
const SESSION_VERSION = 1;
const SESSION_REASONS = { malformed: 'SESSION_CORRUPT', integrity: 'SESSION_CORRUPT', version: 'SESSION_CORRUPT' } as const;
const MAY_BE_ON_CHAIN: readonly SettlementState[] = ['submitted', 'included'];
const NEVER_SENT: readonly SettlementState[] = ['draft', 'quoted', 'authorized', 'proving', 'proved'];
const FINAL: readonly ReconciliationOutcome[] = ['confirmed', 'failed', 'not-sent'];
const EVIDENCE: readonly ReconciliationEvidence[] = ['receipt-success', 'receipt-reverted', 'nullifiers-spent', 'nullifiers-partially-spent', 'not-found', 'write-ahead-not-submitted'];
const OUTCOMES: readonly ReconciliationOutcome[] = ['confirmed', 'included', 'failed', 'not-sent', 'unresolved', 'conflict'];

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
    })),
  });
}

const nb = (v: unknown): v is number | null => v === null || isBlock(v);

function parseSession(body: string): RestoreSession {
  const o = exactRecord(parseJson(body, 'SESSION_CORRUPT'), ['walletFingerprint', 'inventorySequence', 'attemptId', 'leaseExpiresAt', 'phase', 'chains', 'reconciliations'], 'SESSION_CORRUPT', 'session');
  if (typeof o['walletFingerprint'] !== 'string' || !DIGEST_RE.test(o['walletFingerprint']) || !isTime(o['inventorySequence']) || typeof o['attemptId'] !== 'string' ||
    !/^[0-9a-f]{32}$/.test(o['attemptId']) || !isBlock(o['leaseExpiresAt']) || !RESTORE_PHASES.includes(o['phase'] as RestorePhase)) {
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
    const r = exactRecord(v, ['intentDigest', 'chainId', 'evidence', 'outcome', 'block', 'recommendedState'], 'SESSION_CORRUPT', 'reconciliation');
    if (typeof r['intentDigest'] !== 'string' || !DIGEST_RE.test(r['intentDigest']) || !isTime(r['chainId']) || !EVIDENCE.includes(r['evidence'] as ReconciliationEvidence) ||
      !OUTCOMES.includes(r['outcome'] as ReconciliationOutcome) || !nb(r['block']) || !(r['recommendedState'] === null || SETTLEMENT_STATES.includes(r['recommendedState'] as SettlementState))) {
      return corrupt('reconciliation is invalid');
    }
    return Object.freeze(r as unknown as Reconciliation);
  });
  const s: RestoreSession = Object.freeze({ ...(o as unknown as RestoreSession), chains: Object.freeze(chains), reconciliations: Object.freeze(reconciliations) });
  if (sessionBody(s) !== body) corrupt('session is not in canonical form');
  return s;
}

async function decodeSession(rec: unknown, key: string, subtle: DigestPort | null): Promise<{ session: RestoreSession; version: number }> {
  const r = rec as Partial<RestoreSessionRecord> | null;
  if (typeof r !== 'object' || r === null || r.key !== key || !isTime(r.version) || !(r.payload instanceof Uint8Array)) return corrupt('session record is malformed');
  return { session: parseSession(await decodeEnvelope(r.payload, SESSION_FORMAT_TAG, SESSION_VERSION, subtle, SESSION_REASONS)), version: r.version };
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

const isReceipt = (v: unknown): v is ReceiptEvidence => {
  const r = v as { status?: unknown; blockNumber?: unknown } | null;
  return typeof r === 'object' && r !== null && (r.status === 'not-found' || ((r.status === 'success' || r.status === 'reverted') && isBlock(r.blockNumber)));
};
const isNullifier = (v: unknown): v is NullifierEvidence => {
  const r = v as { spent?: unknown; blockNumber?: unknown } | null;
  return typeof r === 'object' && r !== null && (r.spent === false || (r.spent === true && isBlock(r.blockNumber)));
};
const isLocal = (v: unknown): v is LocalEngineState => {
  try {
    checkLocalState(v);
    return true;
  } catch {
    return false;
  }
};

/** Whether the engine still covers every scanned range of the session (stale local state never counts). */
async function enginesHold(port: RailgunRestorePort, chains: readonly RestoreChainStatus[]): Promise<boolean> {
  for (const c of chains) {
    const local = await chainRead(() => port.readLocalState(c.chainId), isLocal);
    if (c.scannedToBlock === null || !local.walletLoaded || local.scannedToBlock === null || local.scannedToBlock < c.scannedToBlock) return false;
  }
  return true;
}

/** @returns The restore phase stored for this wallet, or null when no session exists. */
export async function readRestorePhase(sessions: RestoreSessionPort, walletFingerprint: string, subtle: DigestPort | null = defaultSubtle()): Promise<RestorePhase | null> {
  const key = restoreSessionKey(walletFingerprint);
  const rec = await store(() => sessions.get(key));
  if (rec === undefined) return null;
  const { session } = await decodeSession(rec, key, subtle);
  if (session.walletFingerprint !== walletFingerprint) corrupt('session belongs to another wallet');
  return session.phase;
}

/**
 * Per-chain view of local engine state against the inventory: `restore-required` (wallet missing: storage loss, or the
 * chain was not reported), `sync-required` (wallet present but scanned below the last known activity), `consistent`.
 * @throws SettlementError INVALID_INPUT.
 */
export function assessLocalState(
  inventory: RailgunRecoveryInventory, local: readonly { readonly chainId: number; readonly state: LocalEngineState }[],
): readonly { readonly chainId: number; readonly status: 'restore-required' | 'sync-required' | 'consistent' }[] {
  const list: unknown = local;
  if (typeof inventory !== 'object' || inventory === null || !Array.isArray(list)) fail('INVALID_INPUT', 'inventory and local state list are required');
  const states = new Map(local.map((e) => [e.chainId, checkLocalState(e.state)] as const));
  return Object.freeze(inventory.chains.map((c) => {
    const s = states.get(c.chainId);
    const activity = effectiveLastActivity(inventory, c.chainId);
    const status = s === undefined || !s.walletLoaded ? 'restore-required'
      : s.scannedToBlock === null || (activity !== null && s.scannedToBlock < activity) ? 'sync-required' : 'consistent';
    return Object.freeze({ chainId: c.chainId, status });
  }));
}

interface Options {
  readonly lease: number;
  readonly minConf: number;
  readonly subtle: DigestPort | null;
  readonly clock: () => number;
}

function options(a: RestoreArgs): Options {
  if (typeof a !== 'object' || a === null) return fail('INVALID_INPUT', 'restore arguments must be an object');
  const p = a.port as Partial<RailgunRestorePort> | null;
  const s = a.sessions as Partial<RestoreSessionPort> | null;
  if (typeof p !== 'object' || p === null || typeof s !== 'object' || s === null || typeof a.now !== 'function') fail('INVALID_INPUT', 'restore needs a port, a session store and a clock');
  for (const m of ['deriveRailgunAddress', 'readLocalState', 'headBlock', 'scan', 'nullifierStatus', 'receipt'] as const) if (typeof p?.[m] !== 'function') fail('INVALID_INPUT', 'restore port is incomplete');
  for (const m of ['get', 'putIfAbsent', 'compareAndSet'] as const) if (typeof s?.[m] !== 'function') fail('INVALID_INPUT', 'session store is incomplete');
  const lease = a.leaseSeconds ?? 300;
  const minConf = a.minConfirmations ?? 12;
  if (!isTime(lease) || lease > 86_400 || !isTime(minConf) || minConf > 10_000) fail('INVALID_INPUT', 'lease or confirmation bound out of range');
  const now = a.now;
  return {
    lease, minConf, subtle: a.subtle === undefined ? defaultSubtle() : a.subtle,
    clock: () => {
      const t = now();
      if (!isTime(t)) fail('INVALID_INPUT', 'clock returned an invalid time');
      return t;
    },
  };
}

/** Reconciles one intent against receipts and nullifiers. */
async function reconcileIntent(port: RailgunRestorePort, i: InventoryIntent, head: number, minConf: number): Promise<Reconciliation> {
  const base = { intentDigest: i.intentDigest, chainId: i.chainId };
  const make = (evidence: ReconciliationEvidence, outcome: ReconciliationOutcome, block: number | null, recommendedState: SettlementState | null): Reconciliation =>
    Object.freeze({ ...base, evidence, outcome, block, recommendedState });
  if (NEVER_SENT.includes(i.state)) return make('write-ahead-not-submitted', 'not-sent', null, 'abandoned');
  const receipt = i.txHash === null ? null : await chainRead(() => port.receipt(i.chainId, i.txHash!), isReceipt);
  const spent: NullifierEvidence[] = [];
  for (const n of i.nullifiers) spent.push(await chainRead(() => port.nullifierStatus(i.chainId, n.treeNumber, n.nullifier), isNullifier));
  const allSpent = spent.length > 0 && spent.every((s) => s.spent);
  const noneSpent = spent.every((s) => !s.spent);
  const final = (block: number): boolean => head >= block && head - block + 1 >= minConf;
  const included = (evidence: ReconciliationEvidence, block: number): Reconciliation =>
    final(block) ? make(evidence, 'confirmed', block, 'confirmed') : make(evidence, 'included', block, 'included');
  if (receipt?.status === 'success') return spent.length > 0 && !allSpent ? make('receipt-success', 'conflict', receipt.blockNumber, null) : included('receipt-success', receipt.blockNumber);
  if (receipt?.status === 'reverted') {
    if (!noneSpent) return make('receipt-reverted', 'conflict', receipt.blockNumber, null);
    return final(receipt.blockNumber) ? make('receipt-reverted', 'failed', receipt.blockNumber, 'failed') : make('receipt-reverted', 'unresolved', receipt.blockNumber, null);
  }
  if (allSpent) return included('nullifiers-spent', Math.max(...spent.map((s) => (s.spent ? s.blockNumber : 0))));
  if (!noneSpent) return make('nullifiers-partially-spent', 'conflict', null, null);
  return make('not-found', 'unresolved', null, null);
}

function report(inv: RailgunRecoveryInventory, s: RestoreSession, flags: readonly CompletenessFlag[], journalLost: boolean): RestoreReport {
  const unresolved = s.reconciliations.filter((r) => !FINAL.includes(r.outcome)).map((r) => r.intentDigest);
  let nextInventory: RailgunRecoveryInventory | null = null;
  if (s.phase === 'restored') {
    const recs = new Map(s.reconciliations.map((r) => [r.intentDigest, r]));
    nextInventory = buildInventory({
      walletFingerprint: inv.walletFingerprint, derivationIndex: inv.derivationIndex, usesMnemonicPassword: inv.usesMnemonicPassword,
      sequence: inv.sequence + 1, journalCoverage: inv.journalCoverage,
      chains: inv.chains.map((c) => {
        const sc = s.chains.find((x) => x.chainId === c.chainId)!;
        let activity = effectiveLastActivity(inv, c.chainId);
        for (const r of s.reconciliations) if (r.chainId === c.chainId && r.outcome === 'confirmed' && r.block !== null && (activity === null || r.block > activity)) activity = r.block;
        return { chainId: c.chainId, creationBlock: sc.source === 'creation-block' ? c.creationBlock : null, lastFullScanBlock: sc.scannedToBlock, lastFullScanAt: sc.scannedAt, lastActivityBlock: activity };
      }),
      intents: inv.intents.map((i) => {
        const r = recs.get(i.intentDigest);
        if (r === undefined || r.recommendedState === null) return i;
        return { ...i, state: r.recommendedState, includedBlock: r.outcome === 'confirmed' ? r.block : i.includedBlock };
      }),
    });
  }
  return Object.freeze({
    phase: s.phase, walletFingerprint: s.walletFingerprint, inventorySequence: s.inventorySequence, canSpend: false as const, journalLost, flags,
    chains: s.chains, reconciliations: s.reconciliations, unresolved: Object.freeze(unresolved), nextInventory,
  });
}

/**
 * Storage-loss restore state machine: restore-required → balances-unverified (checkpointed rescan from the creation
 * block, or the deployment block when unknown or inconsistent) → reconciling (journaled intents against receipts and
 * nullifiers) → restored. Re-run it to resume; it is idempotent once restored for the same inventory sequence.
 *
 * Guarantees: wrong credentials (re-derived fingerprint ≠ inventory) are refused before any scan or session write; a
 * second concurrent attempt is refused by the session lease (RESTORE_IN_PROGRESS); every session write is a
 * compare-and-set, so an attempt that lost its lease aborts (SESSION_CONFLICT); an interrupted scan keeps its
 * checkpoint, and resumption never starts beyond what the engine still holds; a scan must reach the head seen at its
 * start and the last known activity, and the engine must confirm it; `canSpend` is always false.
 *
 * @throws RailgunRecoveryError (see `RECOVERY_REASON_CODES`) or SettlementError INVALID_INPUT for bad arguments.
 */
export async function restoreRailgunWallet(args: RestoreArgs): Promise<RestoreReport> {
  const o = options(args);
  const { port, sessions } = args;
  const inv = args.inventory;
  if (!isVerifiedInventory(inv)) return recoveryFail('INVENTORY_UNVERIFIED', 'inventory was not decoded and verified');
  const completeness = checkInventoryCompleteness(inv, { journal: [], ...(args.deploymentBlocks === undefined ? {} : { deploymentBlocks: args.deploymentBlocks }) });
  if (completeness.unreconcilable.length > 0 || completeness.scanPlan.length !== inv.chains.length) recoveryFail('INVENTORY_INCOMPLETE', 'inventory lacks a scan start or reconcilable evidence');

  let address: unknown;
  try {
    address = await port.deriveRailgunAddress();
  } catch {
    return recoveryFail('DERIVATION_FAILED', 'could not re-derive the wallet address');
  }
  let fingerprint: string;
  try {
    fingerprint = await railgunWalletFingerprint(address as string, o.subtle);
  } catch (e) {
    if (e instanceof RailgunRecoveryError && e.reason === 'DIGEST_UNAVAILABLE') throw e;
    return recoveryFail('DERIVATION_FAILED', 're-derived wallet address is malformed');
  }
  if (fingerprint !== inv.walletFingerprint) recoveryFail('WRONG_CREDENTIALS', 'recovery credentials derive a different wallet; refusing');

  const key = restoreSessionKey(fingerprint);
  const fresh = (attemptId: string, now: number): RestoreSession => Object.freeze({
    walletFingerprint: fingerprint, inventorySequence: inv.sequence, attemptId, leaseExpiresAt: now + o.lease, phase: 'restore-required',
    chains: Object.freeze(completeness.scanPlan.map((p) => Object.freeze({ chainId: p.chainId, startBlock: p.startBlock, source: p.source, checkpointBlock: null, scannedToBlock: null, scannedAt: null }))),
    reconciliations: Object.freeze([]),
  });
  const encode = async (s: RestoreSession): Promise<Uint8Array> => encodeEnvelope(SESSION_FORMAT_TAG, SESSION_VERSION, sessionBody(s), o.subtle);

  // Acquire the session lease.
  let s: RestoreSession;
  let version: number;
  const existing = await store(() => sessions.get(key));
  const now0 = o.clock();
  if (existing === undefined) {
    s = fresh(newIntentId(args.random), now0);
    const payload = await encode(s);
    if (!(await store(() => sessions.putIfAbsent({ key, version: 1, payload })))) recoveryFail('RESTORE_IN_PROGRESS', 'another restore attempt started first');
    version = 1;
  } else {
    const cur = await decodeSession(existing, key, o.subtle);
    if (cur.session.walletFingerprint !== fingerprint) corrupt('session belongs to another wallet');
    if (cur.session.inventorySequence > inv.sequence) recoveryFail('INVENTORY_ROLLBACK', 'inventory is older than the one a previous restore used');
    if (cur.session.inventorySequence === inv.sequence) {
      // Same sequence must mean same content: the scan plan has to match, or the caller reused a sequence number.
      const plan = completeness.scanPlan;
      if (cur.session.chains.length !== plan.length || cur.session.chains.some((c, k) => c.chainId !== plan[k]!.chainId || c.startBlock !== plan[k]!.startBlock || c.source !== plan[k]!.source)) {
        corrupt('session does not match this inventory');
      }
      // Idempotent only while the engine still holds every scanned range; a later storage loss must rescan.
      if (cur.session.phase === 'restored' && (await enginesHold(port, cur.session.chains))) return report(inv, cur.session, completeness.flags, completeness.journalLost);
    }
    if (cur.session.leaseExpiresAt > now0) recoveryFail('RESTORE_IN_PROGRESS', 'another restore attempt holds the session');
    const attemptId = newIntentId(args.random);
    s = cur.session.inventorySequence < inv.sequence ? fresh(attemptId, now0) : Object.freeze({ ...cur.session, attemptId, leaseExpiresAt: now0 + o.lease });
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
      if (chain.scannedToBlock !== null && local.walletLoaded && local.scannedToBlock !== null && local.scannedToBlock >= chain.scannedToBlock) continue;
      const reset: RestoreChainStatus = chain.scannedToBlock === null ? chain : { ...chain, checkpointBlock: null, scannedToBlock: null, scannedAt: null };
      await write({ ...s, phase: 'balances-unverified', chains: setChain(reset), reconciliations: Object.freeze([]) });
      const head = await chainRead(() => port.headBlock(chain.chainId), isBlock);
      const from = reset.checkpointBlock !== null && local.walletLoaded && local.scannedToBlock !== null
        ? Math.max(reset.startBlock, Math.min(reset.checkpointBlock, local.scannedToBlock)) : reset.startBlock;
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
        return rethrowAs(e, 'SCAN_INTERRUPTED', `scan interrupted; resume from checkpoint ${String(last)}`);
      }
      if (abort !== undefined) throw abort as Error;
      const activity = effectiveLastActivity(inv, chain.chainId) ?? 0;
      const after = await chainRead(() => port.readLocalState(chain.chainId), isLocal);
      if (!isBlock(scannedTo) || scannedTo < from || scannedTo < head || scannedTo < activity || !after.walletLoaded || after.scannedToBlock === null || after.scannedToBlock < scannedTo) {
        recoveryFail('SCAN_INCOMPLETE', `scan of chain ${String(chain.chainId)} did not reach the required block`);
      }
      await write({ ...s, chains: setChain({ ...reset, checkpointBlock: scannedTo, scannedToBlock: scannedTo, scannedAt: o.clock() }) });
    }

    // Phase: reconciling.
    await write({ ...s, phase: 'reconciling' });
    const heads = new Map<number, number>();
    const recs: Reconciliation[] = [];
    for (const i of inv.intents) {
      if (!MAY_BE_ON_CHAIN.includes(i.state) && !NEVER_SENT.includes(i.state)) continue;
      if (!heads.has(i.chainId)) heads.set(i.chainId, await chainRead(() => port.headBlock(i.chainId), isBlock));
      recs.push(await reconcileIntent(port, i, heads.get(i.chainId)!, o.minConf));
    }
    const done = recs.every((r) => FINAL.includes(r.outcome));
    await write({ ...s, phase: done ? 'restored' : 'reconciling', reconciliations: Object.freeze(recs) }, true);
    return report(inv, s, completeness.flags, completeness.journalLost);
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
