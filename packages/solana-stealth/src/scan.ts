import { base58 } from '@scure/base';
import { ANNOUNCEMENT_PREFIX, MAX_ANNOUNCEMENT_MEMO_LEN, parseAnnouncementMemo, type Announcement } from './announcement.js';
import type { PublicPoint } from './ed25519.js';
import { fail, SolanaStealthError } from './errors.js';
import { MEMO_PROGRAM, SCANNED_MEMO_PROGRAMS } from './programs.js';
import {
  getBlocks,
  getBlockSignatures,
  getSignaturesForAddress,
  getSlot,
  getTransaction,
  isServerBehind,
  isTemporaryRefusal,
  isUnknownSignature,
  pause,
  type RpcTransaction,
  type SignatureInfo,
  type SolanaRpc,
} from './rpc.js';
import { zeroize, type SecretScalar } from './secret.js';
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
  /**
   * Inclusive; defaults to the finalized head. A server that has not reached this slot is asked again for some seconds and
   * then reported as an error, because its list would leave out the newest payments without saying so.
   */
  readonly toSlot?: bigint;
  /** Address whose history is paged (default: the SPL memo program). */
  readonly indexAddress?: string;
  /**
   * Start the listing at `toSlot` instead of paging down to it from the head: the server is asked for a block just after
   * `toSlot`, and the listing starts below its first transaction. Without such a block the scan pages from the head.
   */
  readonly seek?: boolean;
  readonly pageLimit?: number;
  readonly maxPages?: number;
  readonly signal?: AbortSignal;
  /** Called after each page of signatures has been checked. */
  readonly onPage?: (progress: ScanProgress) => void;
  /**
   * Called for a listed transaction that can hold an announcement and that the server does not return. It is skipped;
   * {@link readAnnouncements} can ask for it again.
   */
  readonly onUnread?: (tx: { readonly signature: string; readonly slot: bigint }) => void;
}

/** How far {@link fetchAnnouncements} has come. */
export interface ScanProgress {
  readonly pages: number;
  /**
   * Slot of the oldest transaction on the last checked page, or `fromSlot` once the list went past it: everything newer
   * has been checked.
   */
  readonly oldestSlot: bigint;
}

/**
 * Whether a listed transaction has to be downloaded: `false` only when the server's own listing shows that it has no
 * GhostPay memo. `null` (no memo) counts as such only on a page that also lists memo texts, so a server that does not
 * report memos never hides a payment. A server that lies here could as well leave the signature out.
 */
function mayAnnounce(memo: string | null | undefined, pageListsMemos: boolean): boolean {
  if (memo === undefined) return true;
  if (memo === null) return !pageListsMemos;
  return memo.includes(ANNOUNCEMENT_PREFIX);
}

/** Slots after `toSlot` searched for a block. The chain skips single slots, not hundreds. */
const SEEK_SLOTS = 200n;
const SEEK_BLOCKS = 3;

/**
 * A signature from which the listing goes down to `slot` and everything before it: the first transaction of a block
 * after `slot`. `undefined` when the server shows no such block or refuses these requests, so the caller pages from the
 * head. A transport failure is thrown: paging down from the head instead could take very long.
 */
async function signatureAfter(rpc: SolanaRpc, slot: bigint, signal: AbortSignal | undefined): Promise<string | undefined> {
  const blocks = await unlessRefused(getBlocks(rpc, slot + 1n, slot + SEEK_SLOTS, signal));
  for (const block of (blocks ?? []).filter((b) => b > slot).slice(0, SEEK_BLOCKS)) {
    // A listed block can still be missing on the server that answers this request: try the next one.
    const first = (await unlessRefused(getBlockSignatures(rpc, block, signal)))?.[0];
    if (first !== undefined) return first;
  }
  return undefined;
}

/** The answer, or `undefined` when the server was reached but does not serve this request. Other failures are thrown. */
async function unlessRefused<T>(answer: Promise<T>): Promise<T | undefined> {
  try {
    return await answer;
  } catch (e) {
    if (!(e instanceof SolanaStealthError) || isTemporaryRefusal(e)) throw e;
    const status = e.httpStatus ?? 0;
    // Some providers refuse a method with an HTTP status. 408 and 429 are about this moment, not about the method.
    const refusedStatus = status >= 400 && status < 500 && status !== 408 && status !== 429;
    if (e.code === 'RPC_ERROR' || e.code === 'INVALID_RESPONSE' || refusedStatus) return undefined;
    throw e;
  }
}

/** Servers behind one address are usually a few slots (0.4 s each) apart. */
const BEHIND_WAIT_MS = 2000;
const BEHIND_RETRIES = 5;

/** One page of the list from a server that has reached `minContextSlot`. */
async function listPage(
  rpc: SolanaRpc,
  address: string,
  opts: { readonly limit: number; readonly before?: string; readonly minContextSlot: bigint },
  signal: AbortSignal | undefined,
): Promise<SignatureInfo[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await getSignaturesForAddress(rpc, address, opts, signal);
    } catch (e) {
      if (attempt >= BEHIND_RETRIES || !isServerBehind(e)) throw e;
    }
    await pause(BEHIND_WAIT_MS, signal);
  }
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted === true) fail('ABORTED');
}

/** Base58 length of `MAX_ANNOUNCEMENT_MEMO_LEN` bytes: log(256) / log(58) characters for each byte. */
const MAX_MEMO_DATA_CHARS = Math.ceil(MAX_ANNOUNCEMENT_MEMO_LEN * 1.3658);
/** Solana runs at most 64 instructions per transaction. */
const MAX_MEMOS_PER_TX = 64;

/**
 * Memo texts of the transaction's top-level memo instructions (inner CPI memos are ignored). Data too long for an
 * announcement is left out before it is decoded: decoding time grows with the square of the length, and 40,000
 * characters from a bad server block a browser tab for about 15 s.
 */
export function memosOf(tx: RpcTransaction): string[] {
  const out: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let decoded = 0;
  for (const ix of tx.instructions) {
    const program = tx.accountKeys[ix.programIdIndex];
    if (program === undefined || !SCANNED_MEMO_PROGRAMS.includes(program as never)) continue;
    if (ix.data.length > MAX_MEMO_DATA_CHARS) continue;
    if (++decoded > MAX_MEMOS_PER_TX) break;
    try {
      out.push(decoder.decode(base58.decode(ix.data)));
    } catch {
      // not valid base58 / UTF-8: not an announcement
    }
  }
  return out;
}

/**
 * The well-formed GhostPay announcements of one listed transaction, none when it failed. `null`: the server does not
 * return the transaction.
 */
export async function readAnnouncements(
  rpc: SolanaRpc,
  listed: { readonly signature: string; readonly slot: bigint },
  signal?: AbortSignal,
): Promise<AnnouncementRecord[] | null> {
  const { signature, slot } = listed;
  const tx = await getTransaction(rpc, signature, 'finalized', signal);
  if (tx === null) return null;
  if (tx.failed) return [];
  if (tx.slot !== slot) fail('INVALID_RESPONSE');
  const records: AnnouncementRecord[] = [];
  for (const memo of memosOf(tx)) {
    try {
      const announcement = parseAnnouncementMemo(memo);
      if (announcement !== null) records.push({ signature, slot, announcement, tx });
    } catch (e) {
      if (!(e instanceof SolanaStealthError)) throw e;
    }
  }
  return records;
}

/**
 * Pages `getSignaturesForAddress(indexAddress)` from the head back to `fromSlot` and yields every
 * well-formed GhostPay announcement in successful transactions, newest first.
 *
 * @remarks PoC indexing strategy: paging the global memo program is O(all memos) and leaks the
 * scanner's interest only as "a GhostPay scanner", but it is slow on mainnet. ADR-0017 specifies
 * a dedicated announcer program (out of scope) whose id would be passed as `indexAddress`.
 * Only transactions that can carry a GhostPay memo are downloaded (see `mayAnnounce`): public devnet lists about 1000
 * memo transactions in 6 minutes and allows 10 downloads in 10 s. The server therefore sees requests for GhostPay
 * announcements only, but for all of them, not just for the scanner's own payments.
 * Malformed announcements are skipped, never thrown, so one bad memo cannot stop a scan.
 */
export async function* fetchAnnouncements(
  rpc: SolanaRpc,
  opts: FetchAnnouncementsOptions,
): AsyncGenerator<AnnouncementRecord> {
  const { signal, onPage } = opts;
  const indexAddress: string = opts.indexAddress ?? MEMO_PROGRAM;
  const limit = opts.pageLimit ?? 1000;
  const maxPages = opts.maxPages ?? 10_000;
  const fromSlot = opts.fromSlot;
  const rawToSlot = opts.toSlot;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) fail('INVALID_INPUT');
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) fail('INVALID_INPUT');
  if (typeof fromSlot !== 'bigint' || fromSlot < 0n) fail('INVALID_INPUT');
  if (rawToSlot !== undefined && (typeof rawToSlot !== 'bigint' || rawToSlot < 0n)) fail('INVALID_INPUT');
  const toSlot = rawToSlot ?? (await getSlot(rpc, 'finalized', signal));
  if (toSlot < fromSlot) fail('INVALID_INPUT');
  let before = opts.seek === true ? await signatureAfter(rpc, toSlot, signal) : undefined;
  let sought = before !== undefined;
  for (let page = 0; page < maxPages; page++) {
    checkAbort(signal);
    let sigs: SignatureInfo[];
    try {
      const at = before === undefined ? {} : { before };
      sigs = await listPage(rpc, indexAddress, { limit, minContextSlot: toSlot, ...at }, signal);
    } catch (e) {
      // Public servers answer a signature that they do not know with an error, others with an empty list. Any other error
      // ends the scan: paging down from the head because of one failed request could take very long.
      if (!sought || !isUnknownSignature(e)) throw e;
      sigs = [];
    }
    if (sought && sigs.length === 0) {
      // Nothing below the start: the listing may not know that signature, so do not take it as the end of the history.
      sought = false;
      before = undefined;
      continue;
    }
    sought = false;
    const pageListsMemos = sigs.some((s) => typeof s.memo === 'string');
    for (const s of sigs) {
      checkAbort(signal);
      if (s.slot > toSlot) continue;
      if (s.slot < fromSlot) {
        onPage?.({ pages: page + 1, oldestSlot: fromSlot });
        return;
      }
      if (s.failed) continue;
      if (!mayAnnounce(s.memo, pageListsMemos)) continue;
      const records = await readAnnouncements(rpc, s, signal);
      if (records === null) opts.onUnread?.({ signature: s.signature, slot: s.slot });
      else yield* records;
    }
    const oldest = sigs[sigs.length - 1];
    if (oldest !== undefined) onPage?.({ pages: page + 1, oldestSlot: oldest.slot });
    if (sigs.length < limit) return;
    before = oldest?.signature;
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
    const pre = tx.preTokenBalances.find(
      (p) => p.accountIndex === post.accountIndex && p.owner === owner && p.mint === post.mint,
    );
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
    // Until a match is handed to the caller, its secret is wiped on every way out, a thrown error included.
    let handedOff = false;
    try {
      const key = `${rec.signature}:${m.stealthAddress}`;
      const credits = creditsFor(rec.tx, m.stealthAddress);
      if (seen.has(key) || (credits.lamports === 0n && credits.tokens.length === 0)) continue;
      seen.add(key);
      const payment: DetectedSolanaPayment = {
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
      handedOff = true;
      yield payment;
    } finally {
      if (!handedOff) zeroize(m.tweak);
    }
  }
}
