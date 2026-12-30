import { SecretBox } from '@ghostpay/secret-box';
import { isAddress } from 'viem';
import { ExternalPoolError, fail } from './errors.js';
import { assertChainAllowed } from './guard.js';
import { redactProviderError, redactSensitiveText } from './provider-boundary.js';
import type { ExitRouteId, ExternalPoolAdapter, NoteState, PoolNote, ScanContext } from './types.js';
import type { Vault } from './vault.js';

/** Result of {@link recoverNotes}. */
export interface RecoveryReport {
  /** Notes the scan found, with the state they have in the vault now. */
  readonly recovered: readonly PoolNote[];
  readonly errors: readonly { readonly routeId: ExitRouteId; readonly message: string }[];
}

/** Options of {@link recoverNotes}. */
export interface RecoveryOptions {
  /**
   * Blocks that must be on top of a deposit or an exit before a stored note moves because of it. Default and lower limit:
   * 12 on a public testnet, 1 on the local chain (the same as `@ghostpay/settlement-provider`).
   */
  readonly minConfirmations?: number;
}

const LOCAL_CHAIN_ID = 31337;
const MIN_PUBLIC_CONFIRMATIONS = 12;

/** States a rescan may move a stored note to, by its stored state. Final states and `lost-sync` are left alone. */
const FORWARD: Partial<Record<NoteState, readonly NoteState[]>> = {
  pending: ['confirmed', 'exited', 'ragequit'],
  confirmed: ['exited', 'ragequit'],
  exiting: ['exited', 'ragequit'],
};
const FINAL: readonly NoteState[] = ['exited', 'ragequit'];
/** States that need confirmations. A final state allows the key of the depositor to be purged. */
const NEEDS_DEPTH: readonly NoteState[] = ['confirmed', ...FINAL];
const CONFLICT = 'the scan contradicts a note that is already known (amount, asset, depositor or state)';
const COIN_LEFT = 'the scan shows more unspent coins of one amount than open notes; a finished note still holds money, use its emergency exit';

const sameDeposit = (a: PoolNote, b: PoolNote): boolean =>
  a.depositedAmount === b.depositedAmount && a.depositor.toLowerCase() === b.depositor.toLowerCase() && a.asset.toLowerCase() === b.asset.toLowerCase();

/**
 * Text for the report. `ExternalPoolError` texts are written in this repository. Every other text is dropped, because
 * it can quote an endpoint with a key or a wallet phrase.
 */
function scanProblem(e: unknown): string {
  if (e instanceof ExternalPoolError) {
    if (e.code === 'VAULT_LOCKED' || e.code === 'VAULT_CORRUPT') throw e;
    return redactSensitiveText(e.message) || 'scan failed';
  }
  const { code } = redactProviderError(e);
  return code === 'UNKNOWN_PROVIDER_ERROR' ? 'scan failed' : `scan failed (${code})`;
}

/** Runs one scan into `into`. Notes found before a failure stay there. Returns the problem, if any. */
async function collect(a: ExternalPoolAdapter, seed: SecretBox, scan: ScanContext, depositors: ReadonlySet<string>, into: Map<string, PoolNote>): Promise<string | undefined> {
  let problem: string | undefined;
  try {
    for await (const raw of a.recover(seed, scan)) {
      const n = typeof raw === 'object' && raw !== null ? { ...raw } : undefined;
      if (
        n?.routeId !== a.id ||
        n.chainId !== scan.chainId ||
        typeof n.depositor !== 'string' ||
        !isAddress(n.depositor, { strict: false }) ||
        !depositors.has(n.depositor.toLowerCase())
      ) {
        return fail('INVALID_INPUT', 'adapter yielded a mismatched recovered note');
      }
      const first = into.get(n.noteId);
      if (first === undefined) into.set(n.noteId, n);
      else if (first.state !== n.state || !sameDeposit(first, n)) problem = CONFLICT;
    }
  } catch (e) {
    problem = scanProblem(e);
  }
  return problem;
}

/** One scanned note next to its record in the vault. `chain` is the state on chain, counting only events with enough confirmations. */
interface Row {
  note: PoolNote;
  readonly chain: NoteState;
}

/**
 * Settles notes of a route whose wallet picks coins by amount ({@link ExternalPoolAdapter.spendsByAmount}). There, an exit
 * of one note may spend the coin of an equal note, so only the number of spent coins counts: that many equal notes become
 * `exited`, first the ones that are being exited, then the ones whose own coin is spent.
 *
 * @param full The scan ended without an error and reached the newest settled block.
 * @returns A problem when a full scan shows more unspent coins of an amount than open notes.
 */
async function settleEqualNotes(vault: Vault, routeId: ExitRouteId, chainId: number, rows: readonly Row[], full: boolean): Promise<string | undefined> {
  const coin = (n: PoolNote): string => `${n.asset.toLowerCase()}:${String(n.depositedAmount)}`;
  const seen = new Set(rows.map((r) => r.note.noteId));
  const missing = (await vault.listNotes()).filter((n) => n.routeId === routeId && n.chainId === chainId && !seen.has(n.noteId));
  // The coin of a missing note that is finished or being exited may be one of the coins that are spent here. Such a group
  // stays undecided until a scan returns all of these notes.
  const undecided = new Set(missing.filter((n) => n.state === 'exiting' || FINAL.includes(n.state)).map(coin));
  const partial = new Set(missing.map(coin));
  let problem: string | undefined;
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const group = groups.get(coin(r.note));
    if (group === undefined) groups.set(coin(r.note), [r]);
    else group.push(r);
  }
  for (const [key, group] of groups) {
    if (undecided.has(key)) continue;
    const having = (...states: NoteState[]): Row[] => group.filter((r) => states.includes(r.note.state));
    const spent = (r: Row): boolean => FINAL.includes(r.chain);
    const move = async (from: readonly Row[], count: number, to: NoteState): Promise<void> => {
      for (const r of from.slice(0, Math.max(count, 0))) r.note = await vault.setState(r.note.noteId, to);
    };
    const exiting = having('exiting');
    const order = [...exiting.filter(spent), ...exiting.filter((r) => !spent(r)), ...having('confirmed', 'pending').filter(spent)];
    await move(order, group.filter(spent).length - having(...FINAL).length, 'exited');
    // A waiting note whose coin went to another note now stands for the coin of that note.
    const coins = group.filter((r) => r.chain === 'confirmed').length;
    await move(having('pending').filter(spent), coins - having('confirmed', 'exiting').length, 'confirmed');
    if (full && !partial.has(key) && coins > group.length - having(...FINAL).length) problem = COIN_LEFT;
  }
  return problem;
}

/** Scans one route and merges what it finds into the vault. Returns the problem, if any. */
async function recoverRoute(
  a: ExternalPoolAdapter,
  seed: SecretBox,
  scan: ScanContext,
  vault: Vault,
  /** Newest block with enough confirmations; `undefined` when the chain head is unknown. */
  settledTo: bigint | undefined,
  recovered: PoolNote[],
): Promise<string | undefined> {
  const depositors = new Set(scan.stealthAddresses.map((s) => s.toLowerCase()));
  const found = new Map<string, PoolNote>();
  let problem = await collect(a, seed, scan, depositors, found);

  let settledView: Map<string, PoolNote> | undefined;
  /** The state without events that are too young: a young deposit or exit gives `pending`. */
  const settledState = async (n: PoolNote): Promise<NoteState> => {
    if (!NEEDS_DEPTH.includes(n.state)) return n.state;
    if (settledTo === undefined || !(n.depositBlock > 0n && n.depositBlock <= settledTo)) return 'pending';
    if (n.state === 'confirmed' || (scan.toBlock !== undefined && scan.toBlock <= settledTo)) return n.state;
    // A note does not say in which block it was spent. Look again, up to the newest settled block only.
    if (settledView === undefined) {
      settledView = new Map();
      if (settledTo >= scan.fromBlock) {
        const p = await collect(a, seed, { ...scan, toBlock: settledTo }, depositors, settledView);
        problem ??= p;
      }
    }
    return settledView.get(n.noteId)?.state === n.state ? n.state : 'pending';
  };

  const rows: Row[] = [];
  const merged: { note: PoolNote }[] = [];
  const byAmount = a.spendsByAmount === true;
  try {
    for (const n of found.values()) {
      const stored = await vault.getNote(n.noteId);
      if (stored === undefined) {
        // The local chain does not reorganise by itself, so a note that is new to the vault is stored there as found.
        const chain = scan.chainId === LOCAL_CHAIN_ID && !byAmount ? n.state : await settledState(n);
        // Its spent coin may belong to the exit of an equal note, so only the settlement below may finish it.
        const note = { ...n, state: byAmount && FINAL.includes(chain) ? 'pending' : chain };
        await vault.putNote(note);
        const row = { note, chain };
        rows.push(row);
        merged.push(row);
        continue;
      }
      if (!sameDeposit(stored, n)) {
        problem ??= CONFLICT;
        merged.push({ note: stored });
        continue;
      }
      // Only ask for a settled state that could change something: it can cost a second scan.
      const chain = byAmount || FORWARD[stored.state]?.includes(n.state) === true ? await settledState(n) : 'pending';
      const row = { note: stored, chain };
      if (FORWARD[stored.state]?.includes(chain) === true && !(byAmount && FINAL.includes(chain))) row.note = await vault.setState(stored.noteId, chain);
      rows.push(row);
      merged.push(row);
    }
    if (byAmount) {
      const full = problem === undefined && settledTo !== undefined && (scan.toBlock ?? settledTo) >= settledTo;
      problem = (await settleEqualNotes(vault, a.id, scan.chainId, rows, full)) ?? problem;
    }
  } catch (e) {
    problem = scanProblem(e);
  }
  recovered.push(...merged.map((r) => r.note));
  return problem;
}

/**
 * EP-VAULT-2 / EP-VAULT-4: rebuilds notes from chain data only (no GhostPay server) and stores them in the vault.
 *
 * Each adapter is scanned independently. When a scan throws or contradicts the vault, the scope `<route>:<chainId>` is
 * marked `incomplete` (blocking deposits) and the error is reported; notes found before the error are kept. A successful
 * scan marks the scope `complete`.
 *
 * @param adapters Adapters to scan.
 * @param seed Root seed (same one used at entry).
 * @param scan Scan context (chain reader, S1 addresses, block range). Pass the addresses of finished notes too: on a
 *   `spendsByAmount` route, equal notes are only settled when the scan returns all of them.
 * @param vault Destination vault.
 * @param options Confirmation depth.
 * @returns Notes found and per-route errors.
 * @throws ExternalPoolError CHAIN_NOT_ALLOWED, VAULT_LOCKED, VAULT_CORRUPT, or INVALID_INPUT on bad preconditions.
 * @security A stored note is only moved forward (for example `pending` to `confirmed`), only because of an event with
 *   enough confirmations, and never out of a final state or on a different amount. Without a known chain head nothing
 *   moves. A final state needs a second scan that ends at the newest settled block. Foreign error text is never stored
 *   or returned.
 */
export async function recoverNotes(
  adapters: readonly ExternalPoolAdapter[],
  seed: SecretBox,
  scan: ScanContext,
  vault: Vault,
  options: RecoveryOptions = {},
): Promise<RecoveryReport> {
  if (typeof scan !== 'object' || scan === null) fail('INVALID_INPUT', 'scan context must be an object');
  assertChainAllowed(scan.chainId);
  if (typeof vault !== 'object' || vault === null || !vault.unlocked) fail('VAULT_LOCKED', 'vault is locked');
  if (!SecretBox.isSecretBox(seed) || seed.disposed) fail('INVALID_INPUT', 'root seed is unavailable');
  if (typeof scan.fromBlock !== 'bigint' || scan.fromBlock < 0n) fail('INVALID_INPUT', 'invalid scan fromBlock');
  if (scan.toBlock !== undefined && (typeof scan.toBlock !== 'bigint' || scan.toBlock < scan.fromBlock)) {
    fail('INVALID_INPUT', 'invalid scan toBlock');
  }
  const rawAddrs: unknown = scan.stealthAddresses;
  if (!Array.isArray(rawAddrs)) fail('INVALID_INPUT', 'stealthAddresses must be an array');
  for (let i = 0; i < scan.stealthAddresses.length; i++) {
    const addr: unknown = scan.stealthAddresses[i];
    if (!Object.hasOwn(scan.stealthAddresses, i) || typeof addr !== 'string' || !isAddress(addr, { strict: false })) {
      fail('INVALID_INPUT', 'stealthAddresses contains an invalid address');
    }
  }
  const rawAdapters: unknown = adapters;
  if (!Array.isArray(rawAdapters)) fail('INVALID_INPUT', 'adapters must be an array');
  const lowest = scan.chainId === LOCAL_CHAIN_ID ? 1 : MIN_PUBLIC_CONFIRMATIONS;
  const depth: unknown = options.minConfirmations ?? lowest;
  if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < lowest) {
    return fail('INVALID_INPUT', `minConfirmations must be an integer of at least ${String(lowest)} on this chain`);
  }
  let settledTo: bigint | undefined;
  try {
    const head: unknown = await scan.chain.getBlockNumber(scan.chainId);
    if (typeof head === 'bigint' && head >= 0n) settledTo = head - BigInt(depth);
  } catch {
    // The head stays unknown: notes are still found, but no stored note moves.
  }

  const recovered: PoolNote[] = [];
  const errors: { routeId: ExitRouteId; message: string }[] = [];
  for (let idx = 0; idx < adapters.length; idx++) {
    if (!Object.hasOwn(adapters, idx)) fail('INVALID_INPUT', 'adapters array is sparse');
    const a = adapters[idx];
    if (typeof a !== 'object' || a === null) return fail('INVALID_INPUT', 'invalid adapter');
    const message = await recoverRoute(a, seed, scan, vault, settledTo, recovered);
    if (message !== undefined) errors.push({ routeId: a.id, message });
    await vault.setScope(`${a.id}:${String(scan.chainId)}`, message === undefined ? 'complete' : 'incomplete', message ?? '');
  }
  return { recovered, errors };
}
