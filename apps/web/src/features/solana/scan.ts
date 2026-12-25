import {
  fetchAnnouncements,
  getFirstAvailableBlock,
  getSlot,
  isServerBehind,
  readAnnouncements,
  scanAnnouncements,
  zeroize,
  type AnnouncementRecord,
  type SecretScalar,
  type SolanaRpc,
  SolanaStealthError,
} from '@ghostpay/solana-stealth';
import { getBalance, SolViewError } from './rpc';
import type { SolWallet } from './wallet';

/** A detected one-time address that still holds SOL. */
export interface FoundPayment {
  readonly signature: string;
  readonly slot: bigint;
  readonly stealthAddress: string;
  /** Lamports credited by the funding transaction. */
  readonly receivedLamports: bigint;
  /** Finalized balance of the one-time address when the scan read it. Signing reads it again. */
  readonly balanceLamports: bigint;
  /** SPL token credits seen in the funding transaction; this view sweeps SOL only. */
  readonly tokenReceiptCount: number;
  /** Tweak `h`: with the spend secret it gives the one-time spend key. Secret. */
  readonly tweak: SecretScalar;
}

export interface ScanResult {
  readonly fromSlot: bigint;
  readonly toSlot: bigint;
  readonly found: readonly FoundPayment[];
  /** Detected payments whose one-time address is already empty (not offered for sweeping). */
  readonly emptiedCount: number;
  /**
   * Detected payments whose funding transaction credited SPL tokens and whose one-time address holds no SOL now.
   * The rule uses only what the scan reads (the receipts of that transaction and the SOL balance): it covers token-only
   * payments and SOL-and-token payments whose SOL was swept. This view does not read token accounts, so it cannot tell
   * whether the tokens are still there and never counts such a payment as already swept.
   */
  readonly tokenCount: number;
  /** One-time addresses whose balance was read, so that a continued scan counts each only once. */
  readonly checked: ReadonlySet<string>;
  /** The scan ended early with `error`: the slots from `fromSlot` to `slot` have not (all) been checked. */
  readonly stopped?: { readonly slot: bigint; readonly error: unknown };
  /** Listed transactions that can hold an announcement but that the server did not return, with their slots. */
  readonly unread: ReadonlyMap<string, bigint>;
  /** The server keeps no blocks before this slot, which is after `fromSlot`. */
  readonly historyFrom?: bigint;
  /** The list ended at this slot, after `fromSlot`, and the server did not say whether it keeps older blocks. */
  readonly listEnd?: bigint;
}

/**
 * Signature pages per scan: each page lists up to 1000 memo transactions, and only those with a GhostPay memo are
 * fetched. Public devnet fills a page in about 6 minutes and serves about one page per second (measured 2026-12-24),
 * so this covers almost 3 days in about 12 minutes: less than the default idle lock (15 minutes), which forgets the
 * wallet and with it the scan. A stopped scan can be continued, and `lastSlot` starts one at an older slot.
 */
export const MAX_SCAN_PAGES = 700;

export interface ScanParams {
  readonly rpc: SolanaRpc;
  readonly wallet: SolWallet;
  readonly fromSlot: bigint;
  /** Newest slot to check; without it, or when it is after the finalized head, the scan starts at the head. */
  readonly lastSlot?: bigint;
  /** A stopped result to continue. Its own slots replace `fromSlot` and `lastSlot`. */
  readonly previous?: ScanResult;
  readonly signal?: AbortSignal;
  readonly onFound?: (slot: bigint) => void;
  /** Called after each page with the oldest slot checked so far (the scan runs from the head backwards). */
  readonly onProgress?: (oldestSlot: bigint) => void;
}

/** Best-effort wipe of the tweak secrets held by scan results. */
export function wipeFound(found: readonly FoundPayment[]): void {
  for (const f of found) zeroize(f.tweak);
}

/**
 * Whether the server keeps blocks back to `fromSlot`: payments before its oldest block cannot be found there. `listed` is
 * the oldest slot that its list reached.
 */
async function history(
  rpc: SolanaRpc, fromSlot: bigint, listed: bigint, signal: AbortSignal | undefined,
): Promise<Pick<ScanResult, 'historyFrom' | 'listEnd'>> {
  try {
    const first = await getFirstAvailableBlock(rpc, signal);
    // Slot 0 is the genesis block and holds no payment.
    return first > fromSlot && first > 1n ? { historyFrom: first } : {};
  } catch {
    // A server without this method still gives a valid scan, unless its list ended early: then nobody knows why.
    return listed > fromSlot ? { listEnd: listed } : {};
  }
}

/**
 * Scans finalized announcements from the finalized head, or from `lastSlot`, back to `fromSlot`. The view key stays in
 * this process; the server sees the signatures, blocks and transactions requested and the balances checked.
 *
 * A scan that fails or is cancelled returns what it has with `stopped` set, unless it has neither finished a page nor read
 * a payment: then it throws.
 * With `previous` (a stopped result) it checks the slots that are left and returns both parts as one result, which then
 * owns the secrets of `previous`. When it throws, `previous` is untouched.
 */
export async function scanForPayments(p: ScanParams): Promise<ScanResult> {
  const { rpc, wallet, signal, previous } = p;
  const fromSlot = previous?.fromSlot ?? p.fromSlot;
  const lastSlot = previous?.stopped?.slot ?? p.lastSlot;
  if (fromSlot < 0n) throw new SolViewError({ key: 'sol.slot.required' });
  if (lastSlot !== undefined && lastSlot < fromSlot) throw new SolViewError({ key: 'sol.lastSlot.invalid' });
  const head = await getSlot(rpc, 'finalized', signal);
  // A server that is behind cannot list the newest of the slots that are left: do not count those as checked.
  if (previous?.stopped !== undefined && head < previous.stopped.slot)
    throw new SolViewError({ key: 'sol.continue.behind', values: { head: String(head), slot: String(previous.stopped.slot) } });
  // The list is read again from the stopped slot down. Transactions above it that were not returned are asked for one by one.
  const unread = new Map([...(previous?.unread ?? [])].filter(([, slot]) => slot > (lastSlot ?? head)));
  const seek = lastSlot !== undefined && lastSlot < head;
  const start = seek ? lastSlot : head;
  const toSlot = previous?.toSlot ?? start;
  const found: FoundPayment[] = [];
  const checked = new Set<string>(previous?.checked);
  let emptiedCount = previous?.emptiedCount ?? 0;
  let tokenCount = previous?.tokenCount ?? 0;
  const result = (end: Pick<ScanResult, 'stopped' | 'historyFrom' | 'listEnd'>): ScanResult => ({
    fromSlot, toSlot, found: [...(previous?.found ?? []), ...found], emptiedCount, tokenCount, checked, unread, ...end,
  });
  if (start < fromSlot) return result({});
  let reached: bigint | undefined;
  const listed = fetchAnnouncements(rpc, {
    fromSlot,
    toSlot: start,
    seek,
    maxPages: MAX_SCAN_PAGES,
    onPage: (page) => {
      reached = page.oldestSlot;
      // Pages above the start are only passed on the way to it, not checked.
      if (page.oldestSlot <= start) p.onProgress?.(page.oldestSlot);
    },
    onUnread: (tx) => { unread.set(tx.signature, tx.slot); },
    ...(signal === undefined ? {} : { signal }),
  });
  async function* records(): AsyncGenerator<AnnouncementRecord> {
    for (const [signature, slot] of [...unread]) {
      const again = await readAnnouncements(rpc, { signature, slot }, signal).catch((e: unknown) => {
        // An error for this transaction alone says nothing about the slots that are left: it stays unread.
        if (e instanceof SolanaStealthError && (e.code === 'RPC_ERROR' || e.code === 'INVALID_RESPONSE')) return null;
        throw e;
      });
      if (again === null) continue;
      yield* again;
      // Only now: when the scan stops before the balance is known, the next one asks again.
      unread.delete(signature);
    }
    yield* listed;
  }
  try {
    for await (const d of scanAnnouncements(records(), wallet.keys.viewSecret, wallet.keys.spendPublicKey, signal)) {
      let retained = false;
      try {
        p.onFound?.(d.slot);
        if (checked.has(d.stealthAddress)) continue;
        const balance = await getBalance(rpc, d.stealthAddress, signal);
        // Only now: an address whose balance request failed is checked again when the scan continues.
        checked.add(d.stealthAddress);
        if (balance === 0n) {
          // No SOL does not mean swept when the payment also carried tokens (see ScanResult.tokenCount).
          if (d.tokenReceipts.length > 0) tokenCount++;
          else emptiedCount++;
          continue;
        }
        found.push({
          signature: d.signature,
          slot: d.slot,
          stealthAddress: d.stealthAddress,
          receivedLamports: d.lamportsReceived,
          balanceLamports: balance,
          tokenReceiptCount: d.tokenReceipts.length,
          tweak: d.tweak,
        });
        retained = true;
      } finally {
        // Until ownership transfers to found, every exit (including callbacks and RPC failure) owns this secret.
        if (!retained) zeroize(d.tweak);
      }
    }
    // The stopped scan had listed a transaction at or before its slot. A list without any does not cover what is left.
    if (previous !== undefined && (reached === undefined || reached > start))
      throw new SolViewError({ key: 'sol.continue.noHistory', values: { slot: String(start) } });
  } catch (e) {
    let error = e;
    if (isServerBehind(e)) error = new SolViewError({ key: 'sol.error.behind', values: { slot: String(start) } });
    else if (reached !== undefined && reached > start && e instanceof SolanaStealthError && e.code === 'UNSUPPORTED')
      // Without a usable block lookup the pages started at the head and ran out before the last slot.
      error = new SolViewError({ key: 'sol.lastSlot.unreached', values: { slot: String(start) } });
    if (reached !== undefined && reached <= start) return result({ stopped: { slot: reached, error } });
    // Stopped within the first page: keep what was read, but the whole range is still to be checked.
    if (checked.size > (previous?.checked.size ?? 0)) return result({ stopped: { slot: start, error } });
    wipeFound(found);
    throw error;
  }
  return result(await history(rpc, fromSlot, reached ?? start + 1n, signal));
}

// i18n-use: sol.slot.required sol.lastSlot.invalid sol.lastSlot.unreached sol.continue.behind sol.continue.noHistory sol.error.behind
