import {
  fetchAnnouncements,
  getSlot,
  scanAnnouncements,
  zeroize,
  type SecretScalar,
  type SolanaRpc,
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
}

/**
 * Signature pages per scan: each page lists up to 1000 memo transactions, and only those with a GhostPay memo are
 * fetched. Public devnet fills a page in about 6 minutes and serves about one page per second (measured 2026-12-24),
 * so this reaches back almost 3 days in about 12 minutes: less than the default idle lock (15 minutes), which forgets
 * the wallet and with it the scan.
 */
export const MAX_SCAN_PAGES = 700;

export interface ScanParams {
  readonly rpc: SolanaRpc;
  readonly wallet: SolWallet;
  readonly fromSlot: bigint;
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
 * Scans finalized announcements from `fromSlot` to the finalized head. The view key stays in this
 * process; the server sees the signatures and transactions requested and the balances checked.
 */
export async function scanForPayments(p: ScanParams): Promise<ScanResult> {
  const { rpc, wallet, fromSlot, signal } = p;
  if (fromSlot < 0n) throw new SolViewError({ key: 'sol.slot.required' });
  const toSlot = await getSlot(rpc, 'finalized', signal);
  if (toSlot < fromSlot) return { fromSlot, toSlot, found: [], emptiedCount: 0, tokenCount: 0 };
  const records = fetchAnnouncements(rpc, {
    fromSlot,
    toSlot,
    maxPages: MAX_SCAN_PAGES,
    onPage: (page) => { p.onProgress?.(page.oldestSlot); },
    ...(signal === undefined ? {} : { signal }),
  });
  const found: FoundPayment[] = [];
  let emptiedCount = 0;
  let tokenCount = 0;
  const seen = new Set<string>();
  try {
    for await (const d of scanAnnouncements(records, wallet.keys.viewSecret, wallet.keys.spendPublicKey, signal)) {
      let retained = false;
      try {
        p.onFound?.(d.slot);
        if (seen.has(d.stealthAddress)) continue;
        seen.add(d.stealthAddress);
        const balance = await getBalance(rpc, d.stealthAddress, signal);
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
  } catch (e) {
    wipeFound(found);
    throw e;
  }
  return { fromSlot, toSlot, found, emptiedCount, tokenCount };
}

// i18n-use: sol.slot.required
