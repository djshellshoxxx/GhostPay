import type { ChainConfig } from './config/chains.js';
import { ChainAdapterError, fail } from './errors.js';
import {
  ANNOUNCEMENT_TOPIC,
  isLogLimitError,
  isLogSizeError,
  mayBeRateLimit,
  rawCallerTopic,
  routerAnnouncementTopics,
  validateAnnouncementLog,
  type ScannedAnnouncement,
} from './logs.js';
import { parseQuantity, withSignal, type BlockRef, type RpcClient, type RpcLog } from './rpc.js';
import type { Address, Hex } from './types.js';

/**
 * Receipt status shown to the seller (decided by the scanner from `verifyClaimedPayment` evidence):
 * - `verified`: transfer evidence bound to a router announcement, once the block is `finalityDepth` deep;
 * - `claimed`: announcement metadata only; the transfer could not be confirmed (anyone can announce anything);
 * - `pending`: evidence-backed, but the block is not yet `finalityDepth` deep.
 */
export type ReceiptStatus = 'verified' | 'claimed' | 'pending';

/** One disagreement between two providers. */
export interface ProviderDiscrepancy {
  readonly kind: 'missing_in_secondary' | 'missing_in_primary' | 'content_differs' | 'block_hash_differs' | 'skipped_count_differs' | 'secondary_behind' | 'secondary_error';
  /** `blockHash:logIndex` or block number; no raw payloads. */
  readonly ref: string;
}

/** Result of {@link compareProviders}. */
export interface ProviderComparison {
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  readonly discrepancies: readonly ProviderDiscrepancy[];
}

const key = (a: ScannedAnnouncement): string => [a.stealthAddress, a.ephemeralPublicKey, a.metadata, a.caller, a.blockHash].join('|').toLowerCase();

/** A transaction hash the primary supplied must be the one the secondary reports; one it left out is not compared. */
const otherTransaction = (mine: ScannedAnnouncement, theirs: ScannedAnnouncement): boolean =>
  mine.transactionHash !== undefined && theirs.transactionHash?.toLowerCase() !== mine.transactionHash.toLowerCase();

function sameAnnouncement(a: ScannedAnnouncement, b: ScannedAnnouncement): boolean {
  return (
    a.schemeId === b.schemeId &&
    a.blockNumber === b.blockNumber &&
    a.blockHash.toLowerCase() === b.blockHash.toLowerCase() &&
    a.logIndex === b.logIndex &&
    a.stealthAddress.toLowerCase() === b.stealthAddress.toLowerCase() &&
    a.ephemeralPublicKey.toLowerCase() === b.ephemeralPublicKey.toLowerCase() &&
    a.metadata.toLowerCase() === b.metadata.toLowerCase() &&
    a.caller.toLowerCase() === b.caller.toLowerCase() &&
    (a.transactionHash?.toLowerCase() ?? '') === (b.transactionHash?.toLowerCase() ?? '')
  );
}

function rawSkippedSignature(log: RpcLog): string {
  const topics = (log.topics as string[]).map((t) => t.toLowerCase()).join(',');
  const data = typeof log.data === 'string' ? log.data.toLowerCase() : '';
  const txHash = typeof log.transactionHash === 'string' ? log.transactionHash.toLowerCase() : '';
  return `${log.address.toLowerCase()}|${log.blockNumber}|${topics}|${data}|${txHash}`;
}

const MAX_EXPLICIT_COMPARE_REQUESTS = 10_000;
/**
 * Windows compared at a kept size before a larger one is tried: this many at first, twice as many after each refused try
 * (at most the second number), and this many again after a try is served.
 */
const FIRST_TRIAL_AFTER = 4;
const MAX_TRIAL_AFTER = 32;

/**
 * Re-fetches `[fromBlock, toBlock]` from a second, independent provider and compares it with what the primary
 * returned (G-21). Call at each checkpoint. Never throws on RPC/provider errors: failures become discrepancies,
 * except `INVALID_INPUT` (bad block range) and caller-requested `ABORTED`.
 *
 * @remarks Like `fetchAnnouncements`, a range limit or an oversized response halves the request, and the window grows
 * back or keeps its size by the same rules. Unlike a fetch, which a later fetch restarts at the full window, a kept size
 * is also tried larger again here: after 4 windows, then after twice as many each time the larger size is refused (at
 * most 32). A served larger size lets the window grow as after any success. Blocks the primary could fetch for the router lane only (`primaryRouterOnlyBlocks`) are asked the
 * same way, and a single block the secondary cannot return in one response is compared on its router lane when
 * `router` is given; announcements of other callers in such blocks are not compared, nor is the skipped count when
 * only the secondary had to narrow a block. A -32005 refusal, which can also be a rate limit, narrows a block only when
 * the whole block is refused as too large again once its router lane was read; any other failure of that second read
 * is a `secondary_error`. Without `router` an oversized block is a `secondary_error`.
 *
 * @param o `primary`/`secondary` must target the same chain; `primaryAnnouncements` and `primarySkipped` are what
 * the primary produced for exactly this range; `schemeId` defaults to 1.
 * @returns Discrepancies (empty = the providers agree).
 * @throws {ChainAdapterError} `INVALID_INPUT`, `ABORTED`.
 */
export async function compareProviders(o: {
  readonly chain: ChainConfig;
  readonly secondary: RpcClient;
  readonly announcer: Address;
  readonly fromBlock: bigint;
  readonly toBlock: bigint;
  readonly primaryAnnouncements: readonly ScannedAnnouncement[];
  readonly primarySkipped: number;
  readonly primaryBlockHash?: Hex;
  readonly schemeId?: bigint;
  /** Router from the verified manifest: enables the router-lane comparison of oversized blocks. */
  readonly router?: Address;
  /** `FetchResult.routerOnlyBlocks` of the primary page. */
  readonly primaryRouterOnlyBlocks?: readonly bigint[];
  /** Optional cancellation signal for secondary RPC reads. */
  readonly signal?: AbortSignal;
  /**
   * Optional cap on `eth_getLogs` calls to the secondary provider, clamped to `[1, 10000]`; reaching it is a
   * `secondary_error`. No cap by default: a provider with a small range or result limit can need many calls for one
   * page, and the loop ends without one (every step moves forward or asks for a smaller range).
   */
  readonly maxRequests?: number;
}): Promise<ProviderComparison> {
  if (
    typeof o.fromBlock !== 'bigint' ||
    typeof o.toBlock !== 'bigint' ||
    o.fromBlock < 0n ||
    o.toBlock < 0n ||
    o.fromBlock > o.toBlock
  ) {
    return fail('INVALID_INPUT', 'invalid comparison range');
  }
  const checkAborted = (): void => {
    if (o.signal?.aborted === true) fail('ABORTED', 'comparison aborted');
  };
  checkAborted();
  const out: ProviderDiscrepancy[] = [];
  const base = { fromBlock: o.fromBlock, toBlock: o.toBlock };
  const schemeId = o.schemeId ?? 1n;
  const secondary = o.signal === undefined ? o.secondary : withSignal(o.secondary, o.signal);
  try {
    if (secondary.chainId !== o.chain.chainId) throw new ChainAdapterError('CHAIN_MISMATCH', 'secondary chain');
    const secHead = await secondary.blockNumber();
    checkAborted();
    if (secHead < o.toBlock) return { ...base, discrepancies: [{ kind: 'secondary_behind', ref: o.toBlock.toString() }] };
    const cap = BigInt(Math.max(1, o.chain.getLogsMaxRange));
    const router = o.router;
    const routerTopic = router === undefined ? undefined : routerAnnouncementTopics(schemeId, router)[3];
    // Blocks compared on their router lane only; an unfiltered request never spans one of them.
    const routerOnly = new Set((o.primaryRouterOnlyBlocks ?? []).filter((b) => b >= o.fromBlock && b <= o.toBlock));
    if (routerOnly.size > 0 && router === undefined) throw new ChainAdapterError('INVALID_INPUT', 'router lane needs the router');
    const maxRequests =
      o.maxRequests !== undefined && Number.isSafeInteger(o.maxRequests)
        ? Math.max(1, Math.min(MAX_EXPLICIT_COMPARE_REQUESTS, o.maxRequests))
        : Number.POSITIVE_INFINITY;
    let requests = 0;
    const takeRequest = (): void => {
      if (++requests > maxRequests) throw new ChainAdapterError('RPC_FAILURE', 'secondary comparison request budget exhausted');
    };
    let narrowedHere = false;
    const theirs = new Map<string, ScannedAnnouncement>();
    const theirsSkipped = new Map<string, string>();
    let skipped = 0;
    const topic1: Hex = `0x${schemeId.toString(16).padStart(64, "0")}`;
    const accept = (logs: readonly RpcLog[], from: bigint, to: bigint): void => {
      for (const l of logs) {
        const a = validateAnnouncementLog(l, o.announcer, schemeId, from, to);
        if (a === undefined) {
          const id = `${l.blockHash}:${String(Number(parseQuantity(l.logIndex)))}`;
          if (theirs.has(id)) throw new ChainAdapterError('INVALID_LOG', 'conflicting duplicate log');
          const sig = rawSkippedSignature(l);
          const prevSig = theirsSkipped.get(id);
          if (prevSig !== undefined && prevSig !== sig) throw new ChainAdapterError('INVALID_LOG', 'conflicting duplicate log');
          theirsSkipped.set(id, sig);
          skipped++;
        } else {
          const existing = theirs.get(a.id);
          if (existing !== undefined) {
            if (!sameAnnouncement(existing, a)) throw new ChainAdapterError('INVALID_LOG', 'conflicting duplicate log');
            continue;
          }
          if (theirsSkipped.has(a.id)) throw new ChainAdapterError('INVALID_LOG', 'conflicting duplicate log');
          theirs.set(a.id, a);
        }
      }
    };
    // The router lane of one block; the provider must honour the caller filter.
    const laneOf = async (b: bigint): Promise<readonly RpcLog[]> => {
      checkAborted();
      takeRequest();
      const logs = await secondary.getLogs({ address: o.announcer, topics: routerAnnouncementTopics(schemeId, router as Address), fromBlock: b, toBlock: b });
      checkAborted();
      if (logs.some((l) => rawCallerTopic(l) !== routerTopic)) throw new ChainAdapterError('INVALID_LOG', 'log outside the requested caller filter');
      return logs;
    };
    let window = cap;
    let regrow = true;
    let regrowAfter: bigint | undefined;
    let served = 0n;
    let kept = 0;
    let trialAfter = FIRST_TRIAL_AFTER;
    // The kept size while a larger one is being tried.
    let trialOver: bigint | undefined;
    const grow = (): void => {
      if (window < cap) served = 0n;
      window = window * 2n > cap ? cap : window * 2n;
    };
    for (let from = o.fromBlock; from <= o.toBlock;) {
      checkAborted();
      if (routerOnly.has(from)) {
        accept(await laneOf(from), from, from);
        from += 1n;
        continue;
      }
      let to = from + window - 1n > o.toBlock ? o.toBlock : from + window - 1n;
      for (const b of routerOnly) if (b > from && b <= to) to = b - 1n;
      let logs: readonly RpcLog[];
      try {
        takeRequest();
        logs = await secondary.getLogs({ address: o.announcer, topics: [ANNOUNCEMENT_TOPIC, topic1], fromBlock: from, toBlock: to });
        checkAborted();
        if (to - from + 1n > served) served = to - from + 1n;
      } catch (e) {
        checkAborted();
        if (!isLogLimitError(e)) throw e;
        if (to > from) {
          // A refused try goes back to the kept size and waits longer for the next one; any other refusal halves.
          const backTo = trialOver !== undefined && to - from + 1n > trialOver ? trialOver : undefined;
          window = backTo ?? (to - from + 1n) / 2n;
          if (backTo !== undefined) trialAfter = Math.min(trialAfter * 2, MAX_TRIAL_AFTER);
          trialOver = undefined;
          regrow = false;
          kept = 0;
          // Mirror fetchAnnouncements: keep the halved window after a fixed provider range limit instead of failing on every
          // window. A refused try needs no such guess: the kept size was served before it.
          regrowAfter = (e instanceof ChainAdapterError && e.code === 'RESPONSE_TOO_LARGE') || (backTo === undefined && (to - from + 1n <= served || window === 1n)) ? to : undefined;
          continue;
        }
        // One block over this provider's limit: compare its router lane only, as the scanner does.
        if (router === undefined || !isLogSizeError(e)) throw e;
        if (!mayBeRateLimit(e)) {
          routerOnly.add(from);
          narrowedHere = true;
          regrow = true;
          regrowAfter = undefined;
          trialOver = undefined;
          continue;
        }
        // -32005 may be a rate limit: as the scanner does, read the router lane, then ask for the whole block once more and
        // narrow it only if that is refused as too large again. Any other failure is a secondary_error (page withheld).
        const routerLogs = await laneOf(from);
        try {
          takeRequest();
          logs = await secondary.getLogs({ address: o.announcer, topics: [ANNOUNCEMENT_TOPIC, topic1], fromBlock: from, toBlock: to });
          checkAborted();
          if (to - from + 1n > served) served = to - from + 1n;
        } catch (again) {
          checkAborted();
          if (!isLogSizeError(again)) throw again;
          routerOnly.add(from);
          narrowedHere = true;
          regrow = true;
          regrowAfter = undefined;
          trialOver = undefined;
          accept(routerLogs, from, from);
          from += 1n;
          continue;
        }
      }
      accept(logs, from, to);
      // A served try shows that no fixed range limit holds the window at the kept size: grow as after any success.
      if (trialOver !== undefined && to - from + 1n > trialOver) {
        regrow = true;
        trialAfter = FIRST_TRIAL_AFTER;
      }
      from = to + 1n;
      if (regrowAfter !== undefined && from > regrowAfter) {
        regrow = true;
        regrowAfter = undefined;
      }
      if (regrow) {
        kept = 0;
        trialOver = undefined;
        grow();
      } else if (trialOver === undefined && ++kept >= trialAfter) {
        // The dense stretch that shrank the window may be long past: without a try a page can take thousands of calls.
        trialOver = window;
        kept = 0;
        grow();
      }
    }
    const lane = (a: ScannedAnnouncement): boolean => !routerOnly.has(a.blockNumber) || a.caller.toLowerCase() === router?.toLowerCase();
    // Ids are keyed by block hash, so a fork on either side shows up as missing on both.
    const mine = new Map<string, ScannedAnnouncement>();
    const conflictingPrimary = new Set<string>();
    for (const a of o.primaryAnnouncements.filter(lane)) {
      const prev = mine.get(a.id);
      if (prev !== undefined) {
        if (!sameAnnouncement(prev, a) || prev.blockTimestamp !== a.blockTimestamp) {
          conflictingPrimary.add(a.id);
        }
        continue;
      }
      mine.set(a.id, a);
    }
    const headers = new Map<bigint, BlockRef | null>();
    for (const [id, a] of mine) {
      if (conflictingPrimary.has(id)) {
        out.push({ kind: 'content_differs', ref: id });
        continue;
      }
      const t = theirs.get(id);
      if (t === undefined) out.push({ kind: 'missing_in_secondary', ref: id });
      else if (key(t) !== key(a) || otherTransaction(a, t)) out.push({ kind: 'content_differs', ref: id });
      else if (a.blockTimestamp !== undefined) {
        // A provider can return the correct hash with a forged timestamp. Bind timing evidence to the
        // independent provider's header too; missing time is disagreement, not a successful comparison.
        if (!headers.has(a.blockNumber)) {
          checkAborted();
          headers.set(a.blockNumber, await secondary.getBlock(a.blockNumber));
          checkAborted();
        }
        const block = headers.get(a.blockNumber);
        if (block == null || block.number !== a.blockNumber || block.hash.toLowerCase() !== a.blockHash.toLowerCase() ||
          block.timestamp?.toString() !== a.blockTimestamp) out.push({ kind: 'content_differs', ref: id });
      }
    }
    for (const id of theirs.keys()) if (!mine.has(id)) out.push({ kind: 'missing_in_primary', ref: id });
    if (!narrowedHere && skipped !== o.primarySkipped) out.push({ kind: 'skipped_count_differs', ref: `${String(o.primarySkipped)}/${String(skipped)}` });
    if (o.primaryBlockHash !== undefined) {
      checkAborted();
      const b = await secondary.getBlock(o.toBlock);
      checkAborted();
      if (b === null || b.hash.toLowerCase() !== o.primaryBlockHash.toLowerCase()) out.push({ kind: 'block_hash_differs', ref: o.toBlock.toString() });
    }
  } catch (e) {
    if (o.signal?.aborted === true || (e instanceof ChainAdapterError && e.code === 'ABORTED')) {
      return fail('ABORTED', 'comparison aborted');
    }
    out.push({ kind: 'secondary_error', ref: o.toBlock.toString() });
  }
  return { ...base, discrepancies: out };
}
