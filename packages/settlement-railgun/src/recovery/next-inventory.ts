import { isBlock, isTime, shapeRecord } from './codec.js';
import { recoveryFail } from './errors.js';
import {
  buildInventory, checkJournalView, deploymentTable, effectiveFirstActivity, effectiveLastActivity, intentClass, isVerifiedInventory, type InventoryChain,
  type InventoryIntent, type JournalView, type RailgunRecoveryInventory, type VerifiedRailgunInventory,
} from './inventory.js';

/** Lowest and highest block of a set of wallet transactions. */
export interface ActivityRange {
  readonly firstBlock: number;
  readonly lastBlock: number;
}

/**
 * Input of {@link nextInventoryFrom}. `journal`, `journalRecordCount`, `intents` and `ownActivity` are what the provider's
 * `recoveryBindings()` returns, read after the journal write:
 * `nextInventoryFrom(previous, { chainId, ...(await provider.recoveryBindings({ previous })) })`. A provider whose
 * `recoveryBindings` takes no argument ignores `previous`; {@link nextInventoryFrom} keeps the known evidence either way.
 */
export interface NextInventoryInput {
  /** Chain of `ownActivity`, `receivedActivity` and `fullScan`. */
  readonly chainId: number;
  /** EVERY record of the live journal, released ones included, each with `everSubmitted` (RV-C2-09). */
  readonly journal: readonly JournalView[];
  /** Number of records in that journal. Must equal `journal.length`, so a partial list is refused, not recorded. */
  readonly journalRecordCount: number;
  /**
   * Intents of every journal record that is not final. Final ones may be passed too, and are kept. Pass the confirmed
   * payment that spent a note of an intent still watched (its retry): when it was submitted and confirmed between two
   * exports, no earlier inventory lists it, and a restore cannot tell who spent the note (RV-C2-06).
   */
  readonly intents: readonly InventoryIntent[];
  /** Blocks of the wallet's own reconciled intents, or null. */
  readonly ownActivity: ActivityRange | null;
  /**
   * Blocks of the notes this wallet received, as the engine found them, and the block that scan started from. The first
   * block always lowers a first activity that is already recorded. While none is recorded it counts only when the scan
   * started at or below the deployment block: a scan from the creation block cannot show that the creation block is early
   * enough (RG-REC-04).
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
 * The live record of an intent plus what only the previous inventory knows (R2, RV-C2-02): a record whose payload cannot
 * be opened names no evidence. The live hash and block win, because a payment can be mined again elsewhere. Once
 * submitted, an intent keeps its notes and its note key, and every calldata digest it ever had.
 */
function withKnownEvidence(p: InventoryIntent, i: InventoryIntent): InventoryIntent {
  const [before, npk] = [p.npk ?? null, i.npk ?? null];
  const differ = i.nullifiers.length > 0 && p.nullifiers.length > 0 && noteKeys(i).join() !== noteKeys(p).join();
  if (i.chainId !== p.chainId || (p.everSubmitted && (differ || (npk !== null && before !== null && npk !== before)))) {
    return bad('an intent contradicts what the previous inventory knows of it');
  }
  const digests = i.txKeccak ?? [];
  return {
    ...i, txHash: i.txHash ?? p.txHash, nullifiers: i.nullifiers.length > 0 ? i.nullifiers : p.nullifiers, includedBlock: i.includedBlock ?? p.includedBlock,
    txKeccak: digests.length > 0 && !p.everSubmitted ? digests : [...new Set([...digests, ...(p.txKeccak ?? [])])], npk: npk ?? before,
    ...(p.possiblyPaid === true ? { possiblyPaid: true as const } : {}), // dropped again with the state `abandoned`
  };
}

/**
 * The inventory that follows `previous` (R2, REG-4). Use it for every export after a journal write. Building one from the
 * bindings alone forgets what the previous inventory knew: after a lost or replaced journal it would look complete.
 *
 * - `sequence` is one higher.
 * - Intents that are not final come from the bindings. A previous intent leaves only when the live journal shows it
 *   final. One the journal does not hold, or holds as never submitted although it was, is kept as it was.
 * - Evidence only the previous inventory has (hash, block, notes, note key, calldata digests) is kept (RV-C2-02).
 * - `journalCoverage` becomes `lost`, and stays so, when the journal holds fewer records than recorded, lacks a previous
 *   intent, or shows a submitted one as never submitted. `journalRecordCount` never goes down. A loss the user accepted
 *   stays accepted only while none of this happens again; an accepted intent the live journal lists is the journal's
 *   again (RV-C2-10), also when it says "never submitted" and no inventory knew better (`neverSeenSubmitted`, C2V2-01).
 * - A final intent is kept while it shares a nullifier with an intent that is still watched, so a restore can tell who
 *   spent the note.
 * - Activity blocks only widen, on every chain. The blocks of an intent that leaves are kept in the chain record (RV-C2-08).
 *   Activity below the creation block is recorded as the first block even when an earlier one is possible (C2V2-02).
 *
 * The result still has to be encoded, stored and decoded before the gate or a restore accepts it.
 * @throws RailgunRecoveryError INVENTORY_UNVERIFIED, INVENTORY_INCOMPLETE (`chain-not-covered`) or INVENTORY_MALFORMED
 *   (journal, count and intents that do not describe the same journal, a record that does not say whether it was ever
 *   submitted, or an intent that contradicts `previous`). Nothing is recorded then: keep `previous`.
 */
export function nextInventoryFrom(previous: VerifiedRailgunInventory, input: NextInventoryInput): RailgunRecoveryInventory {
  if (!isVerifiedInventory(previous)) return recoveryFail('INVENTORY_UNVERIFIED', 'inventory was not decoded and verified');
  if (typeof input !== 'object' || input === null) return bad('next inventory input must be an object');
  const { chainId, journalRecordCount: count } = input;
  if (!previous.chains.some((c) => c.chainId === chainId)) return recoveryFail('INVENTORY_INCOMPLETE', 'inventory does not cover this chain', 'chain-not-covered');
  const journal = checkJournalView(input.journal);
  const live = new Map(journal.map((j) => [j.intentDigest, j]));
  if (count !== journal.length || live.size !== count) return bad('journal view must hold every journal record once');
  if (journal.some((j) => j.everSubmitted === undefined)) return bad('journal view must say whether each record was ever submitted');
  // Validates and copies the caller's intents before anything is compared.
  const base = {
    walletFingerprint: previous.walletFingerprint, derivationIndex: previous.derivationIndex, usesMnemonicPassword: previous.usesMnemonicPassword,
    sequence: previous.sequence + 1, chains: previous.chains,
  };
  const open = buildInventory({ ...base, journalCoverage: 'complete', journalRecordCount: null, intents: input.intents }).intents;
  const openDigests = new Set(open.map((i) => i.intentDigest));
  for (const i of open) {
    const j = live.get(i.intentDigest);
    if (j === undefined || j.state !== i.state || j.everSubmitted !== i.everSubmitted) return bad('an intent does not match its journal record');
  }
  if (journal.some((j) => intentClass(j) !== 'final' && !openDigests.has(j.intentDigest))) return bad('a pending journal record has no intent');

  // Intents that only a journal whose loss the user accepted held: the live journal is not expected to list them.
  const accepted = new Set(previous.journalLossAcceptance?.intents);
  let lost = count < (previous.journalRecordCount ?? 0);
  const kept = new Map(open.map((i) => [i.intentDigest, i]));
  const finals: InventoryIntent[] = [];
  for (const p of previous.intents) {
    const j = live.get(p.intentDigest);
    const i = kept.get(p.intentDigest);
    // C2V2-01: given up with a lost journal, and never submitted as far as anybody knows: that journal is back and says so.
    if (p.neverSeenSubmitted === true && j?.everSubmitted === false) continue;
    if (j === undefined || (p.everSubmitted && j.everSubmitted === false)) {
      if (j !== undefined || !accepted.has(p.intentDigest)) lost = true;
      if (intentClass(p) === 'final' && i === undefined) finals.push(p);
      else kept.set(p.intentDigest, p);
    } else if (i !== undefined) kept.set(p.intentDigest, withKnownEvidence(p, i));
    else finals.push({ ...p, state: j.state, everSubmitted: j.everSubmitted === true });
  }
  const watchedNotes = new Set([...kept.values()].filter((i) => intentClass(i) === 'watched').flatMap(noteKeys));
  for (const f of finals) if (noteKeys(f).some((k) => watchedNotes.has(k))) kept.set(f.intentDigest, f);

  const own = range(input.ownActivity);
  const received = range(input.receivedActivity, ['scannedFromBlock']);
  const deployment = deploymentTable(input.deploymentBlocks)[chainId];
  const scanned = fullScanOf(input.fullScan);
  const chain = (c: InventoryChain): InventoryChain => {
    const here = c.chainId === chainId;
    const [ownHere, receivedHere] = here ? [own, received] : [null, null];
    const recorded = c.firstActivityBlock ?? null;
    // The intents that leave take their included blocks with them, so those go into the chain record.
    const [known, last] = [effectiveFirstActivity(previous, c.chainId), effectiveLastActivity(previous, c.chainId)];
    const fromDeployment = receivedHere !== null && deployment !== undefined && receivedHere.scannedFromBlock! <= deployment;
    const found = lowest([ownHere?.firstBlock ?? null, fromDeployment ? receivedHere.firstBlock : null]);
    // Without a recorded first block, activity below the first block found says that the true one is still unknown.
    const seen = lowest([known, c.lastActivityBlock, receivedHere?.firstBlock ?? null]);
    // C2V2-02: one below the creation block is recorded all the same. It says that the creation block is too late, and a
    // later export would not know it any more.
    const late = seen !== null && c.creationBlock !== null && seen < c.creationBlock;
    const first = recorded !== null ? lowest([known, found, receivedHere?.firstBlock ?? null])
      : late ? lowest([seen, found]) : found !== null && seen !== null && seen < found ? null : found;
    return {
      ...c, firstActivityBlock: first, lastActivityBlock: highest([last, ownHere?.lastBlock ?? null, receivedHere?.lastBlock ?? null]),
      ...(!here || scanned === null || scanned.lastFullScanBlock < (c.lastFullScanBlock ?? 0) ? {} : scanned),
    };
  };
  const acceptance = lost ? null : previous.journalLossAcceptance ?? null;
  const stillAccepted = acceptance === null ? [] : acceptance.intents.filter((x) => kept.has(x) && !live.has(x));
  return buildInventory({
    ...base, journalCoverage: lost ? 'lost' : previous.journalCoverage,
    journalRecordCount: Math.max(count, previous.journalRecordCount ?? 0, kept.size - stillAccepted.length),
    journalLossAcceptance: acceptance === null ? null : { acceptedAt: acceptance.acceptedAt, intents: stillAccepted },
    chains: previous.chains.map(chain), intents: [...kept.values()],
  });
}

const noteKeys = (i: InventoryIntent): string[] => i.nullifiers.map((n) => `${String(i.chainId)}:${String(n.treeNumber)}:${n.nullifier}`);
const blocks = (v: readonly (number | null)[]): number[] => v.filter((x): x is number => x !== null);
const lowest = (v: readonly (number | null)[]): number | null => (blocks(v).length === 0 ? null : Math.min(...blocks(v)));
const highest = (v: readonly (number | null)[]): number | null => (blocks(v).length === 0 ? null : Math.max(...blocks(v)));
