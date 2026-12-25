import {
  fetchAnnouncements,
  getFirstAvailableBlock,
  getSlot,
  scanAnnouncements,
  zeroize,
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
  /** Current finalized balance of the one-time address. */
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
  /** The server keeps no blocks before this slot, which is after `fromSlot`. */
  readonly historyFrom?: bigint;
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

/** The oldest slot the server keeps, when that is after `fromSlot`: payments before it cannot be found there. */
async function historyStart(rpc: SolanaRpc, fromSlot: bigint, signal: AbortSignal | undefined): Promise<bigint | undefined> {
  try {
    const first = await getFirstAvailableBlock(rpc, signal);
    // Slot 0 is the genesis block and holds no payment.
    return first > fromSlot && first > 1n ? first : undefined;
  } catch {
    return undefined; // Optional information: a server without this method still gives a valid scan.
  }
}

/**
 * Scans finalized announcements from the finalized head, or from `lastSlot`, back to `fromSlot`. The view key stays in
 * this process; the server sees the signatures, blocks and transactions requested and the balances checked.
 *
 * A scan that fails or is cancelled after its first page returns what it found with `stopped` set; before that it throws.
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
  const seek = lastSlot !== undefined && lastSlot < head;
  const start = seek ? lastSlot : head;
  const toSlot = previous?.toSlot ?? start;
  const found: FoundPayment[] = [];
  const checked = new Set<string>(previous?.checked);
  let emptiedCount = previous?.emptiedCount ?? 0;
  let tokenCount = previous?.tokenCount ?? 0;
  const result = (end: Pick<ScanResult, 'stopped' | 'historyFrom'>): ScanResult => ({
    fromSlot, toSlot, found: [...(previous?.found ?? []), ...found], emptiedCount, tokenCount, checked, ...end,
  });
  if (start < fromSlot) return result({});
  let reached: bigint | undefined;
  const records = fetchAnnouncements(rpc, {
    fromSlot,
    toSlot: start,
    seek,
    maxPages: MAX_SCAN_PAGES,
    onPage: (page) => {
      reached = page.oldestSlot;
      p.onProgress?.(page.oldestSlot);
    },
    ...(signal === undefined ? {} : { signal }),
  });
  try {
    for await (const d of scanAnnouncements(records, wallet.keys.viewSecret, wallet.keys.spendPublicKey, signal)) {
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
  } catch (error) {
    if (reached !== undefined && reached <= start) return result({ stopped: { slot: reached, error } });
    wipeFound(found);
    if (reached !== undefined && error instanceof SolanaStealthError && error.code === 'UNSUPPORTED')
      // Without a usable block lookup the pages started at the head and ran out before the last slot.
      throw new SolViewError({ key: 'sol.lastSlot.unreached', values: { slot: String(start) } });
    throw error;
  }
  const historyFrom = await historyStart(rpc, fromSlot, signal);
  return result(historyFrom === undefined ? {} : { historyFrom });
}

// i18n-use: sol.slot.required sol.lastSlot.invalid sol.lastSlot.unreached sol.continue.behind
