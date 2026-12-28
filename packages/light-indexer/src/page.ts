import type { LogStore, StoredAnnouncement, StoredHeader } from './store.js';
import { ENVELOPE_RESERVE_BYTES, MAX_BLOCK_NUMBER, WIRE_VERSION, type Hex, type LogsPage, type LogsQuery, type WireAnnouncement, type WireErrorCode, type WireHeader } from './wire.js';

/** Result of {@link buildPage}: the body to serialize, or a wire error. */
export type PageResult = { readonly ok: true; readonly page: LogsPage; readonly body: string } | { readonly ok: false; readonly code: WireErrorCode };

const HEADER_CHUNK_BLOCKS = 2048n;
const ANN_BATCH_LIMIT = 64;
const MIN_HEADER_BYTES = 128;

const wireHeader = (h: StoredHeader): WireHeader => ({ number: h.number.toString(), hash: h.hash, parentHash: h.parentHash });
const wireAnn = (a: StoredAnnouncement): WireAnnouncement => ({
  schemeId: a.schemeId.toString(),
  stealthAddress: a.stealthAddress,
  caller: a.caller,
  ephemeralPublicKey: a.ephemeralPublicKey,
  metadata: a.metadata,
  blockNumber: a.blockNumber.toString(),
  blockHash: a.blockHash,
  logIndex: a.logIndex,
  transactionHash: a.transactionHash,
});
const byteLen = (s: string): number => Buffer.byteLength(s, 'utf8');

/**
 * Builds one bounded page of a validated query. Pages end on block boundaries only: a page holds whole blocks, each
 * with every served announcement of that block, and stops before the first block that would exceed `pageSize`
 * records or `maxResponseBytes`. A cut page sets `next` to that block; its headers then stop short of the window, so a
 * client sees an incomplete header chain unless it follows `next`, as the reference client does.
 *
 * Runs synchronously against the store, so ingestion cannot interleave: a page is a consistent snapshot.
 * Before serving, the stored header chain of the page is re-checked (contiguous, parent-linked, announcements on
 * their block's hash); any defect is `STORE_INCONSISTENT`, never a silently shorter answer.
 */
export function buildPage(store: LogStore, q: LogsQuery, o: { readonly announcer: Hex; readonly maxResponseBytes: number }): PageResult {
  if (typeof o.announcer !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(o.announcer)) {
    throw new RangeError('invalid announcer');
  }
  if (!Number.isSafeInteger(o.maxResponseBytes) || o.maxResponseBytes < ENVELOPE_RESERVE_BYTES + 256) {
    throw new RangeError('maxResponseBytes out of range');
  }
  const fail = (code: WireErrorCode): PageResult => ({ ok: false, code });
  if (q.from < 0n || q.to < q.from || q.to > MAX_BLOCK_NUMBER) return fail('BAD_REQUEST');
  if (!Number.isSafeInteger(q.pageSize) || q.pageSize < 1) return fail('PAGE_SIZE_OUT_OF_RANGE');
  if (q.cursor !== undefined && (q.cursor <= q.from || q.cursor > q.to)) return fail('BAD_REQUEST');
  if (store.halted) return fail('HALTED');
  const tip = store.tip();
  if (tip === undefined) return fail('NOT_READY');
  if (q.from < store.indexedFrom) return fail('BEFORE_INDEXED_RANGE');
  const start = q.cursor ?? q.from;
  if (start > tip.number) return fail('NOT_YET_INDEXED');
  const end = q.to < tip.number ? q.to : tip.number;

  const budget = o.maxResponseBytes - ENVELOPE_RESERVE_BYTES;
  const maxCandidateHeaders = Math.floor(budget / MIN_HEADER_BYTES) + 2;
  const candidateHeaders: StoredHeader[] = [];
  const parentOfStart = start > store.indexedFrom ? store.header(start - 1n) : undefined;
  let expectedNumber = start;
  let prevHash: Hex | undefined = start > store.indexedFrom ? parentOfStart?.hash : undefined;
  if (start > store.indexedFrom && prevHash === undefined) return fail('STORE_INCONSISTENT');

  for (let pos = start; pos <= end && candidateHeaders.length < maxCandidateHeaders; pos += HEADER_CHUNK_BLOCKS) {
    const remaining = BigInt(maxCandidateHeaders - candidateHeaders.length);
    const maxChunk = remaining < HEADER_CHUNK_BLOCKS ? remaining : HEADER_CHUNK_BLOCKS;
    const hi = pos + maxChunk - 1n <= end ? pos + maxChunk - 1n : end;
    const chunk = store.headers(pos, hi);
    if (chunk.length !== Number(hi - pos + 1n)) return fail('STORE_INCONSISTENT');
    for (const h of chunk) {
      if (h.number !== expectedNumber || (prevHash !== undefined && h.parentHash !== prevHash)) {
        return fail('STORE_INCONSISTENT');
      }
      prevHash = h.hash;
      expectedNumber++;
      candidateHeaders.push(h);
      if (candidateHeaders.length >= maxCandidateHeaders) break;
    }
  }

  const annEndBlock = candidateHeaders[candidateHeaders.length - 1]!.number;
  const outHeaders: WireHeader[] = [];
  const outAnns: WireAnnouncement[] = [];
  let bytes = 0;
  let omitted = 0;
  let next: bigint | undefined;
  let buf: StoredAnnouncement[] = [];
  let bufIdx = 0;
  let fetchedThrough: bigint = start - 1n;
  let exhausted = false;

  const refill = (fromBlock: bigint): void => {
    const remaining = q.pageSize - outAnns.length + 1;
    const lim = Math.min(remaining, ANN_BATCH_LIMIT);
    buf = store.announcements(fromBlock, annEndBlock, lim);
    bufIdx = 0;
    exhausted = buf.length < lim;
    fetchedThrough = exhausted ? annEndBlock : buf[buf.length - 1]!.blockNumber;
  };

  for (const h of candidateHeaders) {
    const wh = wireHeader(h);
    const headerBytes = byteLen(JSON.stringify(wh)) + 1;
    if (bytes + headerBytes > budget) {
      if (outHeaders.length === 0) return fail('BLOCK_EXCEEDS_PAGE_LIMIT');
      next = h.number;
      break;
    }

    if (!exhausted && bufIdx >= buf.length && fetchedThrough < h.number) {
      refill(h.number);
    }

    const was: WireAnnouncement[] = [];
    let blockBytes = headerBytes;
    let cut = false;

    const addRow = (a: StoredAnnouncement): 'ok' | 'inconsistent' | 'limit' => {
      if (a.blockHash !== h.hash) return 'inconsistent';
      if (outAnns.length + was.length + 1 > q.pageSize) return 'limit';
      const wa = wireAnn(a);
      const b = byteLen(JSON.stringify(wa)) + 1;
      if (bytes + blockBytes + b > budget) return 'limit';
      was.push(wa);
      blockBytes += b;
      return 'ok';
    };

    while (bufIdx < buf.length && buf[bufIdx]!.blockNumber < h.number) bufIdx++;
    while (bufIdx < buf.length && buf[bufIdx]!.blockNumber === h.number) {
      const status = addRow(buf[bufIdx]!);
      bufIdx++;
      if (status === 'inconsistent') return fail('STORE_INCONSISTENT');
      if (status === 'limit') {
        cut = true;
        break;
      }
    }

    // If this block reached the end of a non-exhausted buffer on the exact block, continue cursoring ONLY this block.
    if (!cut && !exhausted && bufIdx >= buf.length && fetchedThrough === h.number) {
      let lastLogIndex = buf[buf.length - 1]!.logIndex;
      for (;;) {
        const remaining = q.pageSize - outAnns.length - was.length + 1;
        const lim = Math.min(remaining, ANN_BATCH_LIMIT);
        const more = store.blockAnnouncementsAfter(h.number, lastLogIndex, lim);
        for (const a of more) {
          const status = addRow(a);
          if (status === 'inconsistent') return fail('STORE_INCONSISTENT');
          if (status === 'limit') {
            cut = true;
            break;
          }
          lastLogIndex = a.logIndex;
        }
        if (cut || more.length < lim) break;
      }
    }

    if (cut) {
      if (outHeaders.length === 0) return fail('BLOCK_EXCEEDS_PAGE_LIMIT');
      next = h.number;
      break;
    }

    outHeaders.push(wh);
    outAnns.push(...was);
    bytes += blockBytes;
    omitted += h.omitted;
  }

  const last = outHeaders[outHeaders.length - 1]!;
  const page: LogsPage = {
    version: WIRE_VERSION,
    chainId: q.chainId,
    announcer: o.announcer.toLowerCase() as Hex,
    coverage: { fromBlock: start.toString(), toBlock: last.number },
    next: next === undefined ? null : next.toString(),
    head: { number: tip.number.toString(), hash: tip.hash },
    headers: outHeaders,
    announcements: outAnns,
    omitted,
  };
  return { ok: true, page, body: JSON.stringify(page) };
}
