import { isBlock, isTime, shapeRecord } from './codec.js';
import { recoveryFail } from './errors.js';
import {
  buildInventory, checkJournalView, deploymentTable, intentClass, isVerifiedInventory, type InventoryChain, type InventoryIntent, type JournalView,
  type RailgunRecoveryInventory, type VerifiedRailgunInventory,
} from './inventory.js';
import { RAILGUN_DEPLOYMENT_BLOCKS } from './requirements.js';

/** Lowest and highest block of a set of wallet transactions. */
export interface ActivityRange {
  readonly firstBlock: number;
  readonly lastBlock: number;
}

/**
 * Input of {@link nextInventoryFrom}. The first four fields are what `recoveryBindings()` returns, read after the
 * journal write: `nextInventoryFrom(previous, { chainId, ...(await provider.recoveryBindings()) })`.
 */
export interface NextInventoryInput {
  /** Chain of `ownActivity`, `receivedActivity` and `fullScan`. */
  readonly chainId: number;
  /** EVERY record of the live journal, released ones included. */
  readonly journal: readonly JournalView[];
  /** Number of records in that journal. Must equal `journal.length`, so a partial list is refused, not recorded. */
  readonly journalRecordCount: number;
  /** Intents of every journal record that is not final. */
  readonly intents: readonly InventoryIntent[];
  /** Blocks of the wallet's own reconciled intents, or null. */
  readonly ownActivity: ActivityRange | null;
  /**
   * Blocks of the notes this wallet received, as the engine found them, and the block that scan started from. The first
   * block counts only when the scan started at or below the deployment block: a scan from the creation block cannot show
   * that the creation block is early enough (RG-REC-04).
   */
  readonly receivedActivity?: (ActivityRange & { readonly scannedFromBlock: number }) | null;
  /** Newest full scan of this wallet on the chain: highest block and Unix seconds. An older one is ignored. */
  readonly fullScan?: { readonly block: number; readonly at: number } | null;
  /** Overrides `RAILGUN_DEPLOYMENT_BLOCKS`. */
  readonly deploymentBlocks?: Readonly<Record<number, number>>;
}

function bad(message: string): never {
  return recoveryFail('INVENTORY_MALFORMED', message);
}

function range(v: unknown, extra: readonly string[] = []): (ActivityRange & { readonly scannedFromBlock?: number }) | null {
  if (v === undefined || v === null) return null;
  const { firstBlock, lastBlock, scannedFromBlock } = shapeRecord(v, ['firstBlock', 'lastBlock', ...extra], [], 'INVENTORY_MALFORMED', 'activity range');
  if (!isBlock(firstBlock) || !isBlock(lastBlock) || firstBlock > lastBlock) return bad('activity range is invalid');
  if (scannedFromBlock === undefined) return { firstBlock, lastBlock };
  if (!isBlock(scannedFromBlock) || scannedFromBlock > firstBlock) return bad('activity range is invalid');
  return { firstBlock, lastBlock, scannedFromBlock };
}

function fullScanOf(v: unknown): { readonly lastFullScanBlock: number; readonly lastFullScanAt: number } | null {
  if (v === undefined || v === null) return null;
  const { block, at } = shapeRecord(v, ['block', 'at'], [], 'INVENTORY_MALFORMED', 'full scan');
  return isBlock(block) && isTime(at) ? { lastFullScanBlock: block, lastFullScanAt: at } : bad('full scan is invalid');
}

/**
 * The inventory that follows `previous` (R2, REG-4). Use it for every export after a journal write. Building one from the
 * bindings alone forgets what the previous inventory knew: after a lost or replaced journal it would look complete.
 *
 * - `sequence` is one higher.
 * - Intents that are not final come from the bindings. A previous intent leaves only when the live journal shows it
 *   final. One the journal does not hold, or holds as never submitted although it was, is kept as it was.
 * - `journalCoverage` becomes `lost`, and stays so, when the journal holds fewer records than recorded, lacks a previous
 *   intent, or shows a submitted one as never submitted. `journalRecordCount` never goes down. A loss the user accepted
 *   stays accepted only while none of this happens again.
 * - A final intent is kept while it shares a nullifier with an intent that is still watched, so a restore can tell who
 *   spent the note.
 * - Activity blocks only widen.
 *
 * The result still has to be encoded, stored and decoded before the gate or a restore accepts it.
 * @throws RailgunRecoveryError INVENTORY_UNVERIFIED, INVENTORY_INCOMPLETE (`chain-not-covered`) or INVENTORY_MALFORMED
 *   (journal, count and intents that do not describe the same journal). Nothing is recorded then: keep `previous`.
 */
export function nextInventoryFrom(previous: VerifiedRailgunInventory, input: NextInventoryInput): RailgunRecoveryInventory {
  if (!isVerifiedInventory(previous)) return recoveryFail('INVENTORY_UNVERIFIED', 'inventory was not decoded and verified');
  if (typeof input !== 'object' || input === null) return bad('next inventory input must be an object');
  const { chainId, journalRecordCount: count } = input;
  if (!previous.chains.some((c) => c.chainId === chainId)) return recoveryFail('INVENTORY_INCOMPLETE', 'inventory does not cover this chain', 'chain-not-covered');
  const journal = checkJournalView(input.journal);
  const live = new Map(journal.map((j) => [j.intentDigest, j]));
  if (count !== journal.length || live.size !== count) return bad('journal view must hold every journal record once');
  // Validates and copies the caller's intents before anything is compared.
  const base = {
    walletFingerprint: previous.walletFingerprint, derivationIndex: previous.derivationIndex, usesMnemonicPassword: previous.usesMnemonicPassword,
    sequence: previous.sequence + 1, chains: previous.chains,
  };
  const open = buildInventory({ ...base, journalCoverage: 'complete', journalRecordCount: null, intents: input.intents }).intents;
  const openDigests = new Set(open.map((i) => i.intentDigest));
  for (const i of open) {
    const j = live.get(i.intentDigest);
    if (j === undefined || j.state !== i.state || (j.everSubmitted ?? i.everSubmitted) !== i.everSubmitted) return bad('an intent does not match its journal record');
  }
  if (journal.some((j) => intentClass(j) !== 'final' && !openDigests.has(j.intentDigest))) return bad('a pending journal record has no intent');

  // Intents that only a journal whose loss the user accepted held: the live journal is not expected to list them.
  const accepted = new Set(previous.journalLossAcceptance?.intents);
  let lost = count < (previous.journalRecordCount ?? 0);
  const kept = new Map(open.map((i) => [i.intentDigest, i]));
  const finals: InventoryIntent[] = [];
  for (const p of previous.intents) {
    const j = live.get(p.intentDigest);
    if (j === undefined || (p.everSubmitted && j.everSubmitted === false)) {
      if (j !== undefined || !accepted.has(p.intentDigest)) lost = true;
      if (intentClass(p) === 'final') finals.push(p);
      else kept.set(p.intentDigest, p);
    } else if (intentClass(j) === 'final') finals.push({ ...p, state: j.state, everSubmitted: j.everSubmitted ?? p.everSubmitted });
  }
  const watchedNotes = new Set([...kept.values()].filter((i) => intentClass(i) === 'watched').flatMap(noteKeys));
  for (const f of finals) if (noteKeys(f).some((k) => watchedNotes.has(k))) kept.set(f.intentDigest, f);

  const own = range(input.ownActivity);
  const received = range(input.receivedActivity, ['scannedFromBlock']);
  const deployment = deploymentTable(input.deploymentBlocks ?? RAILGUN_DEPLOYMENT_BLOCKS)[chainId];
  const scanned = fullScanOf(input.fullScan);
  const chain = (c: InventoryChain): InventoryChain => {
    const receivedFirst = received !== null && deployment !== undefined && received.scannedFromBlock! <= deployment ? received.firstBlock : null;
    const first = lowest([c.firstActivityBlock ?? null, own?.firstBlock ?? null, receivedFirst]);
    // Earlier activity with an unknown first block stays unknown until a first block at or below it is found.
    const unexplained = (c.firstActivityBlock ?? null) === null && c.lastActivityBlock !== null && first !== null && first > c.lastActivityBlock;
    return {
      ...c, firstActivityBlock: unexplained ? null : first, lastActivityBlock: highest([c.lastActivityBlock, own?.lastBlock ?? null, received?.lastBlock ?? null]),
      ...(scanned === null || scanned.lastFullScanBlock < (c.lastFullScanBlock ?? 0) ? {} : scanned),
    };
  };
  const acceptance = lost ? null : previous.journalLossAcceptance ?? null;
  const stillAccepted = acceptance === null ? [] : acceptance.intents.filter((x) => kept.has(x));
  return buildInventory({
    ...base, journalCoverage: lost ? 'lost' : previous.journalCoverage,
    journalRecordCount: Math.max(count, previous.journalRecordCount ?? 0, kept.size - stillAccepted.length),
    journalLossAcceptance: acceptance === null ? null : { acceptedAt: acceptance.acceptedAt, intents: stillAccepted },
    chains: previous.chains.map((c) => (c.chainId === chainId ? chain(c) : c)), intents: [...kept.values()],
  });
}

const noteKeys = (i: InventoryIntent): string[] => i.nullifiers.map((n) => `${String(i.chainId)}:${String(n.treeNumber)}:${n.nullifier}`);
const known = (v: readonly (number | null)[]): number[] => v.filter((x): x is number => x !== null);
const lowest = (v: readonly (number | null)[]): number | null => (known(v).length === 0 ? null : Math.min(...known(v)));
const highest = (v: readonly (number | null)[]): number | null => (known(v).length === 0 ? null : Math.max(...known(v)));
