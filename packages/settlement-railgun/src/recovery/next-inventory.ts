import { assertChainAllowed, fail } from '@ghostpay/settlement-provider';
import { isBlock, isTime } from './codec.js';
import { recoveryFail } from './errors.js';
import {
  buildInventory, checkJournalView, effectiveFirstActivity, effectiveLastActivity, intentClass, isVerifiedInventory, type InventoryChain,
  type InventoryIntent, type JournalView, type RailgunRecoveryInventory, type VerifiedRailgunInventory,
} from './inventory.js';
import { restoreReportContext, type RestoreReport, type RestoreReportContext } from './restore.js';

/**
 * R2 (REG-4): what the integration knows now, for {@link nextInventoryFrom} and {@link acceptJournalLoss}. The fields
 * map one to one to the provider's `recoveryBindings()` (`journal`, `journalRecordCount`, `intents`, `ownActivity`).
 */
export interface InventoryUpdate {
  /** Chain the activity and scan below belong to; the previous inventory must list it. */
  readonly chainId: number;
  /** Every record of the live journal, released ones included (`recoveryBindings().journal`). */
  readonly journal: readonly JournalView[];
  /** Live journal record count, at least `journal.length` (`recoveryBindings().journalRecordCount`). */
  readonly journalRecordCount: number;
  /**
   * One inventory intent per journal record that is not final, and nothing else (`recoveryBindings().intents`); each
   * with the same state and `everSubmitted` as its journal record. Intents of every inventory chain may appear.
   */
  readonly intents: readonly InventoryIntent[];
  /** Own included activity on `chainId` (`recoveryBindings().ownActivity`). Omitted or null: none known. */
  readonly ownActivity?: { readonly firstBlock: number; readonly lastBlock: number } | null;
  /** A full scan of `chainId` the integration finished (highest block, Unix seconds). Omitted or null: keep the recorded one. */
  readonly lastFullScan?: { readonly block: number; readonly at: number } | null;
}

interface Update {
  readonly chainId: number;
  readonly journal: readonly JournalView[];
  readonly count: number;
  readonly intents: readonly InventoryIntent[];
  readonly own: { readonly first: number; readonly last: number } | null;
  readonly scan: { readonly block: number; readonly at: number } | null;
}

const invalid = (message: string): never => fail('INVALID_INPUT', message);

/** Copy of a caller value with every getter run once (R2 one-read rule). @throws SettlementError INVALID_INPUT. */
function snapshot(v: unknown, what: string): unknown {
  try {
    return structuredClone(v);
  } catch {
    return invalid(`${what} must be plain data`);
  }
}

function plainObject(v: unknown, what: string): Record<string, unknown> | null {
  if (v === undefined || v === null) return null;
  const o = snapshot(v, what);
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return invalid(`${what} must be an object or null`);
  return o as Record<string, unknown>;
}

/** Validated update against `inventory` (the chain list and wallet). Each update field is read once. */
function readUpdate(inventory: RailgunRecoveryInventory, v: unknown): Update {
  if (typeof v !== 'object' || v === null) return invalid('inventory update must be an object');
  const { chainId: chainIn, journal: journalIn, journalRecordCount: count, intents: intentsIn, ownActivity, lastFullScan } =
    v as Partial<Record<keyof InventoryUpdate, unknown>>;
  const chainId = assertChainAllowed(chainIn);
  if (!inventory.chains.some((c) => c.chainId === chainId)) invalid('inventory does not list the update chain');
  const journal = checkJournalView(journalIn);
  if (!isBlock(count) || count < journal.length) invalid('journal record count is invalid');
  const live = new Map<string, JournalView>();
  for (const j of journal) {
    if (live.has(j.intentDigest)) invalid('journal lists an intent twice');
    live.set(j.intentDigest, j);
  }
  if (!Array.isArray(intentsIn)) return invalid('update intents must be an array');
  let intents: readonly InventoryIntent[];
  try {
    intents = buildInventory({ ...body(inventory), intents: snapshot(intentsIn, 'update intents') as InventoryIntent[] }).intents;
  } catch {
    // The chains come from a verified inventory, so only the intents can be at fault.
    return invalid('update intents are invalid');
  }
  const listed = new Set<string>();
  for (const i of intents) {
    const j = live.get(i.intentDigest);
    if (j === undefined || intentClass(i) === 'final' || j.state !== i.state || (j.everSubmitted !== undefined && j.everSubmitted !== i.everSubmitted)) {
      invalid('update intents do not match the journal');
    }
    listed.add(i.intentDigest);
  }
  for (const j of journal) if (intentClass(j) !== 'final' && !listed.has(j.intentDigest)) invalid('a journal record that is not final has no update intent');
  const o = plainObject(ownActivity, 'own activity');
  if (o !== null && (!isBlock(o['firstBlock']) || !isBlock(o['lastBlock']) || o['firstBlock'] > o['lastBlock'])) invalid('own activity is invalid');
  const sc = plainObject(lastFullScan, 'last full scan');
  if (sc !== null && (!isBlock(sc['block']) || !isTime(sc['at']))) invalid('last full scan is invalid');
  return {
    chainId, journal, count: count as number, intents,
    own: o === null ? null : { first: o['firstBlock'] as number, last: o['lastBlock'] as number },
    scan: sc === null ? null : { block: sc['block'] as number, at: sc['at'] as number },
  };
}

/** Wallet fields of an inventory, for a rebuilt one. */
function body(inv: RailgunRecoveryInventory) {
  return {
    walletFingerprint: inv.walletFingerprint, derivationIndex: inv.derivationIndex, usesMnemonicPassword: inv.usesMnemonicPassword, sequence: inv.sequence,
    journalCoverage: 'complete' as const, chains: inv.chains,
  };
}

/** Merges the update's own activity and full scan into the record of its chain; other chains are unchanged. */
function merge(c: InventoryChain, u: Update): InventoryChain {
  if (c.chainId !== u.chainId) return c;
  let last = c.lastActivityBlock;
  let first = c.firstActivityBlock ?? null;
  if (u.own !== null) {
    last = last === null ? u.own.last : Math.max(last, u.own.last);
    // RG-REC-04: own activity does not cover received notes, so an unknown first activity stays unknown.
    if (first !== null) first = Math.min(first, u.own.first);
  }
  return {
    chainId: c.chainId, creationBlock: c.creationBlock, firstActivityBlock: first, lastFullScanBlock: u.scan === null ? c.lastFullScanBlock : u.scan.block,
    lastFullScanAt: u.scan === null ? c.lastFullScanAt : u.scan.at, lastActivityBlock: last,
  };
}

/**
 * R2 (REG-4): the next inventory to encode and store after the provider journal changed, built from the previous
 * verified inventory and the provider's `recoveryBindings()`. Use it instead of building a fresh inventory from the
 * bindings alone, which forgets what the previous inventory knew.
 *
 * - Sequence: previous + 1. `journalLossAcceptedAt` is carried forward.
 * - Journal loss is sticky: the result is `lost` when the previous one was, when the live journal holds fewer records
 *   than recorded, when it misses an intent of the previous inventory that is not final, or when it went backwards (a
 *   record before submission that the previous inventory saw submitted). Those previous intents are kept (the previous
 *   copy wins), and the recorded count never goes down while lost. Only `acceptJournalLoss` clears a loss.
 * - Otherwise intents follow the journal: final ones drop out, open ones take the update's copy.
 * - Chain records keep every activity block of the dropped intents (`lastActivityBlock`, and `firstActivityBlock` when
 *   one is recorded) and merge `ownActivity` and `lastFullScan` into the update's chain. An unknown first activity
 *   stays unknown: own activity does not cover received notes (RG-REC-04).
 *
 * The result is built, not verified: encode, store and decode it before the next gate or restore.
 * @throws RailgunRecoveryError INVENTORY_UNVERIFIED; INVENTORY_MALFORMED for a malformed journal view; SettlementError
 *   INVALID_INPUT for an inconsistent update, MAINNET_REFUSED / CHAIN_NOT_ALLOWED for its chain.
 */
export function nextInventoryFrom(previous: VerifiedRailgunInventory, update: InventoryUpdate): RailgunRecoveryInventory {
  if (!isVerifiedInventory(previous)) return recoveryFail('INVENTORY_UNVERIFIED', 'previous inventory was not decoded and verified');
  const u = readUpdate(previous, update);
  const live = new Map(u.journal.map((j) => [j.intentDigest, j]));
  const recorded = previous.journalRecordCount ?? null;
  const kept: InventoryIntent[] = [];
  for (const i of previous.intents) {
    if (intentClass(i) === 'final') continue;
    const j = live.get(i.intentDigest);
    const k = j === undefined ? null : intentClass(j);
    const notSubmitted = k === 'before-submission' || (k === 'final' && j?.everSubmitted === false);
    if (j === undefined || (i.everSubmitted && notSubmitted)) kept.push(i);
  }
  const lost = previous.journalCoverage === 'lost' || (recorded !== null && u.count < recorded) || kept.length > 0;
  const intents = new Map(u.intents.map((i) => [i.intentDigest, i]));
  for (const i of kept) intents.set(i.intentDigest, i);
  const chains = previous.chains.map((c) => merge({
    ...c, lastActivityBlock: effectiveLastActivity(previous, c.chainId),
    firstActivityBlock: (c.firstActivityBlock ?? null) === null ? null : effectiveFirstActivity(previous, c.chainId),
  }, u));
  return buildInventory({
    ...body(previous), sequence: previous.sequence + 1, journalCoverage: lost ? 'lost' : 'complete',
    journalRecordCount: lost ? Math.max(recorded ?? 0, u.count, intents.size) : u.count, journalLossAcceptedAt: previous.journalLossAcceptedAt ?? null,
    chains, intents: [...intents.values()],
  });
}

/**
 * R2 (REG-2): how a recorded journal loss can be accepted. Every intent of the restored inventory that is not final
 * and that the live journal does not hold falls in one list:
 * - `untracked`: its own transaction cannot execute again, or no chain evidence is known for it: no receipt (it may
 *   still land from a signed copy), an unbound receipt, a snapshot before submission, every or some of its nullifiers
 *   spent (the contract refuses its proof), a bound receipt of its own calldata with an unexpected effect at the
 *   finality depth, or a reverted deposit at the finality depth (the signed transaction is mined and cannot run again).
 * - `replayable`: a spend whose own transaction reverted at the finality depth with its nullifiers unspent: the public
 *   proof can still be sent by anyone (R1-INT-W6-04). Accepted only with `acknowledgeReplayable`.
 * - `blocking`: evidence that is not settled yet (included or reverted below the finality depth, a finality depth this
 *   report did not read, which a replayed session never does), contradictory evidence (`journal-conflict`, a live
 *   intent the update no longer holds), or no reconciliation. Wait for depth and restore again (with the report's
 *   `nextInventory` when restored), or reconcile.
 * Lists are sorted. `acceptable`: the journal was lost and nothing blocks.
 */
export interface JournalLossPlan {
  readonly acceptable: boolean;
  readonly untracked: readonly string[];
  readonly replayable: readonly string[];
  readonly blocking: readonly string[];
}

function contextOf(report: unknown): RestoreReportContext {
  const ctx = restoreReportContext(report);
  if (ctx === undefined) return recoveryFail('RESTORE_REQUIRED', 'journal loss acceptance needs a report from restoreRailgunWallet');
  return ctx;
}

const SPENT: readonly string[] = ['nullifiers-spent', 'nullifiers-partially-spent'];
const NO_EVIDENCE: readonly string[] = ['not-found', 'journal-missing', 'receipt-unbound'];

function classify(ctx: RestoreReportContext, journal: readonly JournalView[]): JournalLossPlan {
  const empty = Object.freeze([]) as readonly string[];
  if (ctx.coverage !== 'lost') return Object.freeze({ acceptable: false, untracked: empty, replayable: empty, blocking: empty });
  const held = new Set(journal.map((j) => j.intentDigest));
  const recs = new Map(ctx.reconciliations.map((r) => [r.intentDigest, r]));
  const untracked: string[] = [];
  const replayable: string[] = [];
  const blocking: string[] = [];
  for (const i of ctx.source.intents) {
    if (intentClass(i) === 'final') continue;
    const d = i.intentDigest;
    const r = recs.get(d);
    if (held.has(d)) {
      // The live journal keeps tracking it; a journal that went backwards needs review first.
      if (r?.evidence === 'journal-conflict') blocking.push(d);
      continue;
    }
    if (r === undefined) blocking.push(d);
    else if (r.outcome === 'confirmed' || r.outcome === 'failed') continue;
    else if (SPENT.includes(r.evidence)) untracked.push(d);
    else if (r.outcome === 'included' || r.outcome === 'not-sent') blocking.push(d);
    else if (r.evidence === 'receipt-success' || r.evidence === 'shield-event') (ctx.settled.has(d) ? untracked : blocking).push(d);
    else if (r.evidence === 'receipt-reverted') (!ctx.settled.has(d) ? blocking : i.nullifiers.length > 0 ? replayable : untracked).push(d);
    else if (NO_EVIDENCE.includes(r.evidence)) untracked.push(d);
    else blocking.push(d);
  }
  const sorted = (xs: string[]): readonly string[] => Object.freeze(xs.sort());
  return Object.freeze({ acceptable: blocking.length === 0, untracked: sorted(untracked), replayable: sorted(replayable), blocking: sorted(blocking) });
}

/**
 * R2 (REG-2): what {@link acceptJournalLoss} would do with this report and live journal (no write, no chain read).
 * @param report Exactly the object `restoreRailgunWallet` returned in this process.
 * @param journal The live journal (`recoveryBindings().journal`).
 * @throws RailgunRecoveryError RESTORE_REQUIRED (not such a report), INVENTORY_MALFORMED (journal view).
 */
export function planJournalLossAcceptance(report: RestoreReport, journal: readonly JournalView[]): JournalLossPlan {
  const ctx = contextOf(report);
  return classify(ctx, checkJournalView(journal));
}

export interface JournalLossAcceptance {
  /** The inventory to encode and store (built, not verified): coverage `complete`, `journalLossAcceptedAt` = `now`. */
  readonly inventory: RailgunRecoveryInventory;
  /** Intents no longer tracked anywhere (see {@link JournalLossPlan}); show them to the user. */
  readonly untracked: readonly string[];
  /** Spends whose public proof can still be replayed, accepted with `acknowledgeReplayable`; show them to the user. */
  readonly replayable: readonly string[];
}

/**
 * R2 (REG-2): the acknowledged way out of a recorded journal loss (a loss is otherwise sticky, so the spend gate would
 * refuse forever). Starts from a restore report of this process whose journal coverage is `lost`, after the restore
 * scanned and reconciled every intent. The live journal (`update`) keeps tracking what it holds; the intents it lost
 * are dropped from the inventory when chain evidence shows they cannot execute again or none is known
 * (`untracked`), or, with `acknowledgeReplayable`, when only their public proof can still be replayed
 * (`replayable`). Anything with unsettled or contradictory evidence refuses (UNRECONCILED_INTENTS, detail
 * `unsettled-evidence`).
 *
 * @security The user must be told before acknowledging, and the caller must show `untracked` and `replayable`: an
 *   untracked intent with no receipt may still land from a signed copy, and a replayable spend can be sent by anyone,
 *   so paying the same recipient again can pay twice. Nothing watches those intents afterwards (the lost journal held
 *   the retry rule `RETRY_NOT_EXCLUSIVE` for them). Owner decision R2-REG-2.
 *
 * Result: sequence = report sequence + 2 (newer than the report's `nextInventory`), coverage `complete`, intents and
 * record count from `update`, chain records with the restore's scan, every known activity block and the update's own
 * activity and scan, `journalLossAcceptedAt` = `now`. Encode, store and decode it, then restore with it.
 * @throws SettlementError INVALID_INPUT (no `userAcknowledged: true`, bad `now` or `acknowledgeReplayable`, coverage
 *   not lost, inconsistent update); RailgunRecoveryError RESTORE_REQUIRED (not a report of this process),
 *   UNRECONCILED_INTENTS (`unsettled-evidence`, or `replayable-unacknowledged`).
 */
export function acceptJournalLoss(args: {
  readonly report: RestoreReport;
  readonly update: InventoryUpdate;
  readonly userAcknowledged: true;
  readonly acknowledgeReplayable?: true;
  /** Unix seconds. */
  readonly now: number;
}): JournalLossAcceptance {
  if (typeof args !== 'object' || args === null) return invalid('acceptJournalLoss arguments must be an object');
  const { report, update, userAcknowledged, acknowledgeReplayable, now } = args as Partial<Record<string, unknown>>;
  if (userAcknowledged !== true) invalid('a journal loss is accepted only with the user acknowledgment');
  if (!(acknowledgeReplayable === undefined || acknowledgeReplayable === true)) invalid('acknowledgeReplayable must be true or omitted');
  if (!isTime(now)) return invalid('time is invalid');
  const ctx = contextOf(report);
  if (ctx.coverage !== 'lost') invalid('the journal was not lost');
  const u = readUpdate(ctx.source, update);
  const plan = classify(ctx, u.journal);
  if (plan.blocking.length > 0) recoveryFail('UNRECONCILED_INTENTS', 'an earlier intent has unsettled chain evidence', 'unsettled-evidence');
  if (plan.replayable.length > 0 && acknowledgeReplayable !== true) {
    recoveryFail('UNRECONCILED_INTENTS', 'an earlier spend can still be replayed', 'replayable-unacknowledged');
  }
  const inventory = buildInventory({
    ...body(ctx.source), sequence: ctx.source.sequence + 2, journalCoverage: 'complete', journalRecordCount: u.count, journalLossAcceptedAt: now,
    chains: ctx.chains.map((c) => merge(c, u)), intents: u.intents,
  });
  return Object.freeze({ inventory, untracked: plan.untracked, replayable: plan.replayable });
}
