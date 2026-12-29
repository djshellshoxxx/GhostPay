import { ScanSourceError, requireArg } from './errors.js';
import { assertTestnetChainId } from './guard.js';
import type { FetchRequest, FetchResult, Head, HeadSource, Hex, HttpTransport, PublicLogSource } from './types.js';
import { claimedPlace, normalizeSet, parseAnnouncement, postedRecord, setHash } from './validate.js';
import { padWindow } from './window.js';

/** Options for {@link createIndexerSource}. */
export interface IndexerSourceOptions {
  readonly chainId: number;
  /** Indexer base URL. Reach it through a non-direct transport profile to hide your IP; this module cannot check that. */
  readonly baseUrl: string;
  readonly transport: HttpTransport;
  /** Independent source of block hashes (the user's RPC): the indexer is never the only witness (NP-S-7). */
  readonly secondSource: HeadSource;
  readonly windowBlocks?: number;
  readonly align?: number;
  readonly minSpan?: number;
  readonly pageSize?: number;
  readonly timeoutMs?: number;
  /** Size cap in bytes for one fetch, all pages together (default 16 MiB). */
  readonly maxBytes?: number;
  /** Cap on cross-checked announcement blocks per fetch (default 200); more throws `TRUNCATED`. */
  readonly maxCrossChecks?: number;
  readonly schemeId?: bigint;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const DEC = /^(?:0|[1-9][0-9]{0,19})$/;
const MAX_PAGES = 64;

interface Header {
  readonly number: bigint;
  readonly hash: Hex;
  readonly parentHash: Hex;
}

function bad(): never {
  throw new ScanSourceError('BAD_RESPONSE', 'malformed indexer response');
}

function parseHeaders(raw: unknown): Header[] {
  if (!Array.isArray(raw) || raw.length === 0) return bad();
  return (raw as unknown[]).map((h) => {
    if (typeof h !== 'object' || h === null) return bad();
    const r = h as Record<string, unknown>;
    const n = r['number'];
    const hash = r['hash'];
    const parent = r['parentHash'];
    if (typeof n !== 'string' || !DEC.test(n) || typeof hash !== 'string' || !HEX32.test(hash) || typeof parent !== 'string' || !HEX32.test(parent)) return bad();
    return { number: BigInt(n), hash: hash.toLowerCase() as Hex, parentHash: parent.toLowerCase() as Hex };
  });
}

/** The head may advance from one page to the next; it may not move back or change in place. */
function headFollows(prev: unknown, next: unknown): boolean {
  const read = (h: unknown): { number: bigint; hash: string } | undefined => {
    const r = (typeof h === 'object' && h !== null ? h : {}) as Record<string, unknown>;
    const n = r['number'];
    const hash = r['hash'];
    return typeof n === 'string' && DEC.test(n) && typeof hash === 'string' && HEX32.test(hash) ? { number: BigInt(n), hash: hash.toLowerCase() } : undefined;
  };
  if (prev === undefined && next === undefined) return true;
  const a = read(prev);
  const b = read(next);
  return a !== undefined && b !== undefined && (b.number > a.number || (b.number === a.number && b.hash === a.hash));
}

/**
 * Indexer source (`scanMode = indexer-tor`, roadmap Feature 5 stage 1). `GET /v1/logs?chainId&from&to&pageSize`
 * returns raw public announcements plus the block headers of the window. The client revalidates every record,
 * checks the parent-hash chain is contiguous and complete, and cross-checks the window's first and last block
 * hash and every announcement block hash against `secondSource` (NP-S-7, AT-NP-15). A gap, or a block
 * hash the second source does not confirm, is an error. A record that fails validation or contradicts its header is
 * skipped. It is also counted in `rejected` when it may belong to the requested range, unless it is something anyone can
 * post to the announcer: another scheme, or (under its header's hash) key or metadata bytes of a length not accepted.
 * The latter are also returned apart in `posted`, once per log, so a caller's own on-chain check can count them.
 *
 * A response with `next` is continued with `&cursor=<next>`, at most 64 pages, and every check above runs once on the
 * joined window. `next` is followed only if it is a canonical decimal above the previous page's start and not above the
 * last block asked for. Pages must agree on `version`, `chainId` and `announcer`, and `head` may only stay or advance.
 *
 * @security The first request carries only chain id, padded window and page size: no key, view tag, address or meta
 * address (NP-S-2). A continuation also carries a block number the server chose. Following it or not tells the server
 * whether that block is at or below the second source's head (within the window), and the value can link the requests
 * of one fetch to each other, for example across Tor circuits. It does not depend on which announcements are yours.
 * Hides: which announcements are yours (matching is local). Does NOT hide: your IP unless the supplied transport is a
 * non-direct profile; the (padded) range and timing; that you use this indexer. The indexer can still withhold records
 * inside blocks it reports (header contents are not hash-recomputed): integrity is `quorum`-like only for block
 * identity, hence reported as `unverified`.
 * @throws ScanSourceError `TESTNET_ONLY`, `TRANSPORT`, `BAD_RESPONSE`, `CONTINUITY`, `HEAD_MISMATCH`, `TRUNCATED`.
 */
export function createIndexerSource(o: IndexerSourceOptions): PublicLogSource {
  assertTestnetChainId(o.chainId);
  let base: URL;
  try {
    base = new URL(o.baseUrl);
  } catch {
    throw new ScanSourceError('INVALID_ARGUMENT', 'malformed indexer url');
  }
  requireArg(base.protocol === 'https:' || base.protocol === 'http:', 'unsupported url scheme');
  const host = base.hostname.toLowerCase().replace(/\.+$/, '');
  requireArg(host !== 'i2p' && !host.endsWith('.i2p'), 'unsupported indexer destination');
  let pathname = base.pathname;
  while (pathname.endsWith('/')) pathname = pathname.slice(0, -1);
  const origin = base.origin + pathname;
  const windowBlocks = o.windowBlocks ?? 1000;
  const align = o.align ?? windowBlocks;
  const minSpan = o.minSpan ?? windowBlocks;
  const pageSize = o.pageSize ?? 1000;
  const maxCross = o.maxCrossChecks ?? 200;
  const maxBytes = o.maxBytes ?? 16 * 1024 * 1024;
  const timeoutMs = o.timeoutMs ?? 30_000;
  const scheme = o.schemeId ?? 1n;
  requireArg(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 100_000, 'pageSize out of range');
  requireArg(Number.isSafeInteger(maxBytes) && maxBytes >= 1, 'maxBytes out of range');
  requireArg(Number.isSafeInteger(maxCross) && maxCross >= 1, 'maxCrossChecks out of range');
  requireArg(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1, 'timeoutMs out of range');
  padWindow(0n, 0n, align, minSpan);

  return {
    kind: 'indexer',
    integrity: 'unverified',
    async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchResult> {
      assertTestnetChainId(req.chainId);
      if (req.chainId !== o.chainId) throw new ScanSourceError('INVALID_ARGUMENT', 'chain id mismatch');
      const padded = padWindow(req.fromBlock, req.toBlock, align, minSpan);
      const second: Head = await o.secondSource.head(signal);
      if (padded.from > second.number) throw new ScanSourceError('OUT_OF_RANGE', 'window starts beyond the head');
      const expectedTo = padded.to < second.number ? padded.to : second.number;

      const url = `${origin}/v1/logs?chainId=${String(o.chainId)}&from=${padded.from.toString()}&to=${padded.to.toString()}&pageSize=${String(pageSize)}`;
      const allHeaders: unknown[] = [];
      const allAnnouncements: unknown[] = [];
      let budget = maxBytes;
      let pageStart = padded.from;
      let pageUrl = url;
      let previous: Record<string, unknown> | undefined;
      for (let pages = 1; ; pages++) {
        let body: Uint8Array;
        try {
          const r = await o.transport.request({ method: 'GET', url: pageUrl, timeoutMs, maxBytes: budget, signal });
          if (r.status !== 200) throw new ScanSourceError('TRANSPORT', 'indexer request failed');
          body = r.body;
        } catch (e) {
          if (e instanceof ScanSourceError) throw e;
          throw new ScanSourceError('TRANSPORT', 'indexer request failed'); // fixed text: never echo the URL
        }
        // The transport is told the cap but is not trusted to enforce it.
        if (body.byteLength > budget) return bad();
        budget -= body.byteLength;
        let json: unknown;
        try {
          json = JSON.parse(new TextDecoder().decode(body));
        } catch {
          return bad();
        }
        if (typeof json !== 'object' || json === null) return bad();
        const page = json as Record<string, unknown>;
        if (previous === undefined) {
          if (
            (page['version'] !== undefined && page['version'] !== 1) ||
            (page['chainId'] !== undefined && page['chainId'] !== o.chainId) ||
            (page['announcer'] !== undefined && (typeof page['announcer'] !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(page['announcer'])))
          ) {
            return bad();
          }
        } else if (
          page['version'] !== previous['version'] || page['chainId'] !== previous['chainId'] || page['announcer'] !== previous['announcer'] || !headFollows(previous['head'], page['head'])
        ) {
          throw new ScanSourceError('CONTINUITY', 'indexer pages disagree');
        }
        previous = page;
        const pageHeaders = page['headers'];
        const pageAnnouncements = page['announcements'];
        if (!Array.isArray(pageHeaders) || !Array.isArray(pageAnnouncements)) return bad();
        // Not push(...array): a large page would overflow the argument limit.
        for (const h of pageHeaders as unknown[]) allHeaders.push(h);
        for (const a of pageAnnouncements as unknown[]) allAnnouncements.push(a);

        const next = page['next'];
        if (typeof next !== 'string' || !DEC.test(next)) break;
        const cursor = BigInt(next);
        if (cursor <= pageStart || cursor > expectedTo) break;
        if (pages === MAX_PAGES) throw new ScanSourceError('TRUNCATED', 'too many indexer pages');
        if (budget === 0) return bad();
        if (signal?.aborted === true) throw new ScanSourceError('TRANSPORT', 'indexer request failed');
        pageStart = cursor;
        pageUrl = `${url}&cursor=${next}`;
      }
      const doc: Record<string, unknown> = { headers: allHeaders, announcements: allAnnouncements };
      // an indexer ahead of the second source is fine: ignore what lies beyond the window we can check
      const headers = parseHeaders(doc['headers']).filter((h) => h.number <= expectedTo);
      if (headers.length === 0) throw new ScanSourceError('CONTINUITY', 'indexer window is incomplete');

      // continuity: exact window, contiguous numbers, parent links
      const first = headers[0] as Header;
      const last = headers[headers.length - 1] as Header;
      if (first.number !== padded.from || last.number !== expectedTo || headers.length !== Number(expectedTo - padded.from) + 1) {
        throw new ScanSourceError('CONTINUITY', 'indexer window is incomplete');
      }
      for (let i = 1; i < headers.length; i++) {
        const h = headers[i] as Header;
        const p = headers[i - 1] as Header;
        if (h.number !== p.number + 1n || h.parentHash !== p.hash) throw new ScanSourceError('CONTINUITY', 'indexer parent-hash chain is broken');
      }
      const byNumber = new Map<bigint, Hex>(headers.map((h) => [h.number, h.hash]));

      const parsed = [];
      // Under their header, but with key or metadata bytes of a length not accepted, which anyone can post.
      const posted = [];
      let skipped = 0;
      // Records of this scheme that cannot be placed or read and may belong to the requested, observed range.
      let rejected = 0;
      const requested = (n: bigint | undefined): boolean => n === undefined || (n >= req.fromBlock && n <= req.toBlock && n <= expectedTo);
      const contents = new Map<string, string>();
      for (const raw of doc['announcements'] as unknown[]) {
        const a = parseAnnouncement(raw, scheme);
        const record = a ?? postedRecord(raw, scheme);
        if (record === undefined || byNumber.get(record.blockNumber) !== record.blockHash) {
          skipped++;
          const claim = claimedPlace(raw);
          // Anyone can post another scheme's event: it may not hold a scan back.
          if ((claim.schemeId === undefined || claim.schemeId === scheme) && requested(claim.blockNumber)) rejected++;
          continue;
        }
        // An exact copy is harmless; a different record for the same log means one of the two is wrong.
        const content = setHash([record]);
        const first = contents.get(record.id);
        if (first === undefined) contents.set(record.id, content);
        else if (first !== content && requested(record.blockNumber)) rejected++;
        if (a !== undefined) {
          parsed.push(a);
        } else {
          skipped++;
          posted.push(record);
        }
      }
      const norm = normalizeSet(parsed, padded.from, expectedTo);
      const apart = normalizeSet(posted, padded.from, expectedTo).announcements;

      // cross-check against the independent source: window ends and every announcement block
      const toCheck = new Set<bigint>([first.number, last.number]);
      for (const a of norm.announcements) toCheck.add(a.blockNumber);
      // Records returned apart sit under the same header chain and are confirmed like the rest (NP-S-7).
      for (const a of apart) toCheck.add(a.blockNumber);
      if (toCheck.size > maxCross) throw new ScanSourceError('TRUNCATED', 'too many blocks to cross-check');
      for (const n of toCheck) {
        const h = await o.secondSource.blockHash(n, signal);
        if (h.toLowerCase() !== byNumber.get(n)) throw new ScanSourceError('HEAD_MISMATCH', 'indexer disagrees with the second source');
      }
      return {
        announcements: norm.announcements,
        head: { number: last.number, hash: last.hash },
        coverage: { fromBlock: padded.from, toBlock: expectedTo },
        skipped: skipped + norm.dropped,
        ...(rejected === 0 ? {} : { rejected }),
        ...(apart.length === 0 ? {} : { posted: apart }),
      };
    },
  };
}
