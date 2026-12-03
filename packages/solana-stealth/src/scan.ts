import { base58 } from '@scure/base';
import { parseAnnouncementMemo, type Announcement } from './announcement.js';
import type { PublicPoint } from './ed25519.js';
import { fail, SolanaStealthError } from './errors.js';
import { MEMO_PROGRAM, SCANNED_MEMO_PROGRAMS } from './programs.js';
import {
  getSignaturesForAddress,
  getSlot,
  getTransaction,
  RPC_ERROR_UNSUPPORTED_TX_VERSION,
  type RpcTransaction,
  type SolanaRpc,
} from './rpc.js';
import type { SecretScalar } from './secret.js';
import { checkAnnouncement } from './stealth.js';

/** An announcement found in a confirmed, successful transaction. */
export interface AnnouncementRecord {
  readonly signature: string;
  readonly slot: bigint;
  readonly announcement: Announcement;
  readonly tx: RpcTransaction;
}

/** Options of {@link fetchAnnouncements}. */
export interface FetchAnnouncementsOptions {
  readonly fromSlot: bigint;
  /** Inclusive; defaults to the finalized head. */
  readonly toSlot?: bigint;
  /** Address whose history is paged (default: the SPL memo program). */
  readonly indexAddress?: string;
  readonly pageLimit?: number;
  readonly maxPages?: number;
  readonly signal?: AbortSignal;
  /**
   * Called for each transaction the scan could not decode and skipped (see {@link SkippedTransaction}), so the
   * caller can mark the result partial and retry later. Without it such a transaction fails the scan
   * (`RPC_ERROR`) rather than being dropped silently.
   */
  readonly onSkipped?: (skipped: SkippedTransaction) => void;
}

/** A transaction a scan skipped instead of decoding. The scan is INCOMPLETE until it is retried. */
export interface SkippedTransaction {
  readonly signature: string;
  readonly slot: bigint;
  /**
   * `UNSUPPORTED_TX_VERSION`: a v1 (or later) transaction, which `getTransaction` at `maxSupportedTransactionVersion: 0`
   * rejects. `UNAVAILABLE`: the provider listed a finalized signature but returned no transaction for it (null), which
   * can hide a payment; never attribute it to the transaction version.
   */
  readonly reason: 'UNSUPPORTED_TX_VERSION' | 'UNAVAILABLE';
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted === true) fail('ABORTED');
}

/**
 * Longest base58 instruction `data` string {@link memosOf} will decode. A legacy or v0 transaction (the
 * only versions `getTransaction` requests, `maxSupportedTransactionVersion: 0`) is at most 1232 bytes
 * (PACKET_DATA_SIZE), about 1,700 base58 characters, so longer data cannot be a real memo. No GhostPay
 * announcement exceeds 394 base58 characters (MAX_MEMO_LEN 96, so at most 288 UTF-8 bytes), so the cap stays
 * safe if larger transaction versions are ever requested. `base58.decode` is quadratic, so lengths are
 * checked BEFORE decoding: a hostile RPC must not freeze the tab (R2-10).
 */
export const MAX_MEMO_B58_CHARS = 1700;

/** Most memo instructions {@link memosOf} decodes per transaction (Solana MAX_INSTRUCTION_TRACE_LENGTH). */
export const MAX_MEMO_INSTRUCTIONS_PER_TX = 64;

/**
 * Most base58 characters {@link memosOf} decodes in total per transaction. All memo data of one
 * legacy/v0 transaction (at most 1232 bytes) is at most 1,683 base58 characters, plus at most one
 * character of rounding per chunk over at most {@link MAX_MEMO_INSTRUCTIONS_PER_TX} chunks. A per-
 * instruction cap alone is bypassed by thousands of at-cap instructions in one hostile response.
 */
export const MAX_MEMO_B58_CHARS_PER_TX = MAX_MEMO_B58_CHARS + MAX_MEMO_INSTRUCTIONS_PER_TX;

/**
 * Memo texts of the transaction's top-level memo instructions (inner CPI memos are ignored). Decode work
 * is bounded per instruction and per transaction; anything over budget is skipped, never thrown, so one
 * hostile transaction cannot abort the scan.
 */
export function memosOf(tx: RpcTransaction): string[] {
  const out: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let charsLeft = MAX_MEMO_B58_CHARS_PER_TX;
  let decodesLeft = MAX_MEMO_INSTRUCTIONS_PER_TX;
  for (const ix of tx.instructions) {
    const program = tx.accountKeys[ix.programIdIndex];
    if (program === undefined || !SCANNED_MEMO_PROGRAMS.includes(program as never)) continue;
    if (ix.data.length > MAX_MEMO_B58_CHARS) continue;
    if (decodesLeft === 0 || ix.data.length > charsLeft) break;
    decodesLeft--;
    charsLeft -= ix.data.length;
    try {
      out.push(decoder.decode(base58.decode(ix.data)));
    } catch {
      // not valid base58 / UTF-8: not an announcement
    }
  }
  return out;
}

/**
 * Pages `getSignaturesForAddress(indexAddress)` from the head back to `fromSlot` and yields every
 * well-formed GhostPay announcement in successful transactions, newest first.
 *
 * @remarks PoC indexing strategy: paging the global memo program is O(all memos) and leaks the
 * scanner's interest only as "a GhostPay scanner", but it is slow on mainnet. ADR-0017 specifies
 * a dedicated announcer program (out of scope) whose id would be passed as `indexAddress`.
 * Malformed announcements are skipped, never thrown, so one bad memo cannot stop a scan.
 */
export async function* fetchAnnouncements(
  rpc: SolanaRpc,
  opts: FetchAnnouncementsOptions,
): AsyncGenerator<AnnouncementRecord> {
  const { signal } = opts;
  const indexAddress: string = opts.indexAddress ?? MEMO_PROGRAM;
  const limit = opts.pageLimit ?? 1000;
  const maxPages = opts.maxPages ?? 10_000;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) fail('INVALID_INPUT');
  if (opts.fromSlot < 0n) fail('INVALID_INPUT');
  const toSlot = opts.toSlot ?? (await getSlot(rpc, 'finalized', signal));
  if (toSlot < opts.fromSlot) fail('INVALID_INPUT');
  let before: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    checkAbort(signal);
    const sigs = await getSignaturesForAddress(
      rpc,
      indexAddress,
      before === undefined ? { limit } : { limit, before },
      signal,
    );
    for (const s of sigs) {
      checkAbort(signal);
      if (s.slot > toSlot || s.failed) continue;
      if (s.slot < opts.fromSlot) return;
      let tx: RpcTransaction | null;
      try {
        tx = await getTransaction(rpc, s.signature, 'finalized', signal);
      } catch (e) {
        // Only the numeric -32015 (transaction version unsupported) is skippable, and only when the caller
        // asked to be told; every other RPC error keeps failing the scan closed.
        if (
          opts.onSkipped !== undefined &&
          e instanceof SolanaStealthError &&
          e.code === 'RPC_ERROR' &&
          e.rpcCode === RPC_ERROR_UNSUPPORTED_TX_VERSION
        ) {
          opts.onSkipped({ signature: s.signature, slot: s.slot, reason: 'UNSUPPORTED_TX_VERSION' });
          continue;
        }
        throw e;
      }
      if (tx === null) {
        // A listed finalized signature with no transaction: report it when the caller asked to be told, so the scan
        // shows as incomplete. Without onSkipped it is ignored as before.
        opts.onSkipped?.({ signature: s.signature, slot: s.slot, reason: 'UNAVAILABLE' });
        continue;
      }
      if (tx.failed) continue;
      if (tx.slot !== s.slot) fail('INVALID_RESPONSE');
      for (const memo of memosOf(tx)) {
        let announcement: Announcement | null;
        try {
          announcement = parseAnnouncementMemo(memo);
        } catch (e) {
          if (e instanceof SolanaStealthError) continue;
          throw e;
        }
        if (announcement !== null) yield { signature: s.signature, slot: s.slot, announcement, tx };
      }
    }
    if (sigs.length < limit) return;
    before = sigs[sigs.length - 1]?.signature;
  }
  fail('UNSUPPORTED'); // page cap reached: refuse to report a silently truncated scan
}

/** Token amount credited to accounts owned by the stealth address in one transaction. */
export interface TokenReceipt {
  readonly mint: string;
  readonly tokenAccount: string;
  readonly amount: bigint;
}

/** A payment that matches the view key. */
export interface DetectedSolanaPayment {
  readonly family: 'solana';
  readonly signature: string;
  readonly slot: bigint;
  readonly stealthAddress: string;
  readonly ephemeralPublicKey: PublicPoint;
  readonly viewTag: number;
  /** Net lamports credited to the stealth address in this transaction. */
  readonly lamportsReceived: bigint;
  readonly tokenReceipts: readonly TokenReceipt[];
  /** Add the spend secret to get the spend key (`deriveSpendKey`). Secret. */
  readonly tweak: SecretScalar;
}

/** Credits observed for `owner` in `tx`. */
export function creditsFor(tx: RpcTransaction, owner: string): { lamports: bigint; tokens: TokenReceipt[] } {
  let lamports = 0n;
  const i = tx.accountKeys.indexOf(owner);
  if (i >= 0) {
    const pre = tx.preBalances[i] ?? 0n;
    const post = tx.postBalances[i] ?? 0n;
    if (post > pre) lamports = post - pre;
  }
  const tokens: TokenReceipt[] = [];
  for (const post of tx.postTokenBalances) {
    if (post.owner !== owner) continue;
    const pre = tx.preTokenBalances.find((p) => p.accountIndex === post.accountIndex);
    const delta = post.amount - (pre?.amount ?? 0n);
    const account = tx.accountKeys[post.accountIndex];
    if (delta > 0n && account !== undefined) {
      tokens.push({ mint: post.mint, tokenAccount: account, amount: delta });
    }
  }
  return { lamports, tokens };
}

/**
 * Filters announcements down to payments for `(v, S)`.
 *
 * @remarks Announcements whose derived stealth address received nothing in the same
 * transaction are dropped: anyone who knows `V` can publish a matching memo without paying.
 * Detections are deduplicated by `(signature, stealthAddress)` across the whole scan.
 */
export async function* scanAnnouncements(
  records: AsyncIterable<AnnouncementRecord>,
  viewSecret: SecretScalar,
  spendPublicKey: Uint8Array,
  signal?: AbortSignal,
): AsyncGenerator<DetectedSolanaPayment> {
  // Repeated memos in one tx re-derive the same P and the same whole-tx credit: report once.
  // The set spans the whole scan (not just contiguous records): an RPC that re-serves a signature
  // across pages must not produce a second payment record. Bounded by the number of detections.
  const seen = new Set<string>();
  for await (const rec of records) {
    checkAbort(signal);
    const { ephemeralPublicKey, viewTag } = rec.announcement;
    const m = checkAnnouncement(viewSecret, spendPublicKey, ephemeralPublicKey, viewTag);
    if (m === null) continue;
    const key = `${rec.signature}:${m.stealthAddress}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const credits = creditsFor(rec.tx, m.stealthAddress);
    if (credits.lamports === 0n && credits.tokens.length === 0) continue;
    yield {
      family: 'solana',
      signature: rec.signature,
      slot: rec.slot,
      stealthAddress: m.stealthAddress,
      ephemeralPublicKey,
      viewTag,
      lamportsReceived: credits.lamports,
      tokenReceipts: credits.tokens,
      tweak: m.tweak,
    };
  }
}
