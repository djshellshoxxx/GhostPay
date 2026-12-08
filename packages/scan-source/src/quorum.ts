import { ScanSourceError, requireArg } from './errors.js';
import { assertTestnetChainId } from './guard.js';
import type { FetchRequest, FetchResult, PublicLogSource, ScanAnnouncement } from './types.js';
import { setHash } from './validate.js';

/**
 * Quorum source: queries every source, needs at least `k` (>= 2) to answer, and fails closed on ANY disagreement
 * among the answers (NP-S-6). Results are compared on the intersection of all coverages: same announcement set
 * hash, and same hash for heads with the same number. Never picks a winner.
 *
 * @security Protects against a single lying source, not against all of them. Does NOT hide anything: every
 * source sees the request. Querying k sources multiplies what is exposed.
 * @throws ScanSourceError `TESTNET_ONLY`, `INVALID_ARGUMENT`, `QUORUM_UNAVAILABLE`, `OUT_OF_RANGE`, `SOURCE_DISAGREE`.
 */
export function createQuorumSource(sources: readonly PublicLogSource[], k: number): PublicLogSource {
  requireArg(Number.isInteger(k) && k >= 2 && k <= sources.length, 'k must be between 2 and the number of sources');
  return {
    kind: 'quorum',
    integrity: 'quorum',
    async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchResult> {
      assertTestnetChainId(req.chainId);
      requireArg(req.fromBlock >= 0n && req.toBlock >= req.fromBlock, 'invalid block range');
      signal?.throwIfAborted();
      const settled = await (signal === undefined
        ? Promise.allSettled(sources.map((s) => s.fetch(req, signal)))
        : new Promise<PromiseSettledResult<FetchResult>[]>((resolve, reject) => {
            const onAbort = (): void => {
              try {
                signal.throwIfAborted();
              } catch (e) {
                reject(e instanceof Error ? e : new DOMException('aborted', 'AbortError'));
              }
            };
            signal.addEventListener('abort', onAbort, { once: true });
            void Promise.allSettled(sources.map((s) => s.fetch(req, signal))).then((res) => {
              signal.removeEventListener('abort', onAbort);
              resolve(res);
            });
          }));
      signal?.throwIfAborted();
      const ok = settled.filter((s): s is PromiseFulfilledResult<FetchResult> => s.status === 'fulfilled').map((s) => s.value);
      if (ok.length < k) throw new ScanSourceError('QUORUM_UNAVAILABLE', 'not enough sources answered');
      const first = ok[0] as FetchResult;
      const from = ok.reduce((m, r) => (r.coverage.fromBlock > m ? r.coverage.fromBlock : m), 0n);
      const to = ok.reduce((m, r) => (r.coverage.toBlock < m ? r.coverage.toBlock : m), first.coverage.toBlock);
      if (from > to) throw new ScanSourceError('SOURCE_DISAGREE', 'sources cover disjoint windows');
      if (ok.every((r) => r.head.number < req.fromBlock)) {
        throw new ScanSourceError('OUT_OF_RANGE', 'window starts beyond the head');
      }
      for (const r of ok) {
        const expectedTo = req.toBlock < r.head.number ? req.toBlock : r.head.number;
        if (r.head.number < req.fromBlock || r.coverage.fromBlock > req.fromBlock || r.coverage.toBlock < expectedTo) {
          throw new ScanSourceError('SOURCE_DISAGREE', 'source coverage narrower than requested window');
        }
      }
      const views = ok.map((r) => r.announcements.filter((a) => a.blockNumber >= from && a.blockNumber <= to));
      const firstView = views[0] as ScanAnnouncement[];
      const refHash = setHash(firstView);
      for (const v of views) {
        if (setHash(v) !== refHash) throw new ScanSourceError('SOURCE_DISAGREE', 'sources disagree on the announcement set');
      }
      const heads = new Map<bigint, string>();
      for (const r of ok) {
        const hash = r.head.hash.toLowerCase();
        const previous = heads.get(r.head.number);
        if (previous !== undefined && hash !== previous) {
          throw new ScanSourceError('SOURCE_DISAGREE', 'sources disagree on the head hash');
        }
        heads.set(r.head.number, hash);
      }
      const best = ok.reduce((m, r) => (r.head.number > m.head.number ? r : m), first);
      const skipped = ok.reduce((m, r) => (r.skipped > m ? r.skipped : m), 0);
      const rejected = ok.reduce((m, r) => (r.rejected !== undefined && r.rejected > m ? r.rejected : m), 0);
      return {
        announcements: firstView,
        head: best.head,
        coverage: { fromBlock: from, toBlock: to },
        skipped,
        ...(rejected > 0 ? { rejected } : {}),
      };
    },
  };
}
