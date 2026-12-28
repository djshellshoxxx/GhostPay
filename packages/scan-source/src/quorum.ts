import { ScanSourceError, requireArg } from './errors.js';
import { assertTestnetChainId } from './guard.js';
import type { FetchRequest, FetchResult, PublicLogSource } from './types.js';
import { normalizeSet, setHash } from './validate.js';

/**
 * Quorum source: queries every source, needs at least `k` (>= 2) to answer, and fails closed on ANY disagreement
 * among the answers (NP-S-6). Results are compared on the intersection of all coverages: same announcement set
 * hash, and same hash for heads with the same number. Never picks a winner.
 *
 * @security Protects against a single lying source, not against all of them. Does NOT hide anything: every
 * source sees the request. Querying k sources multiplies what is exposed.
 * @throws ScanSourceError `TESTNET_ONLY`, `INVALID_ARGUMENT`, `QUORUM_UNAVAILABLE`, `OUT_OF_RANGE`, `SOURCE_DISAGREE`;
 * the abort reason (an `AbortError` when it is not an `Error`) once `signal` aborts, without waiting for a source.
 */
export function createQuorumSource(sources: readonly PublicLogSource[], k: number): PublicLogSource {
  const rawSources: unknown = sources;
  if (!Array.isArray(rawSources)) throw new ScanSourceError('INVALID_ARGUMENT', 'sources must be an array');
  const len = sources.length;
  const list: PublicLogSource[] = [];
  for (let i = 0; i < len; i++) {
    if (!Object.hasOwn(sources, i)) throw new ScanSourceError('INVALID_ARGUMENT', 'sparse sources array');
    const src = sources[i];
    if (src === undefined) throw new ScanSourceError('INVALID_ARGUMENT', 'sparse sources array');
    list.push(src);
  }
  requireArg(Number.isInteger(k) && k >= 2 && k <= list.length, 'k must be between 2 and the number of sources');
  // One source listed twice would answer twice and agree with itself: that is not a quorum.
  requireArg(new Set(list).size === list.length, 'sources must be distinct');
  return {
    kind: 'quorum',
    integrity: 'quorum',
    async fetch(req: FetchRequest, signal?: AbortSignal): Promise<FetchResult> {
      assertTestnetChainId(req.chainId);
      requireArg(req.fromBlock >= 0n && req.toBlock >= req.fromBlock, 'invalid block range');
      throwIfAborted(signal);
      const settled = await settleAll(list, req, signal);
      // A cancelled scan never returns a result, even when every source ignored the signal and answered.
      throwIfAborted(signal);
      const ok = settled.filter((s): s is PromiseFulfilledResult<FetchResult> => s.status === 'fulfilled').map((s) => s.value);
      if (ok.length < k) throw new ScanSourceError('QUORUM_UNAVAILABLE', 'not enough sources answered');
      const from = ok.reduce((m, r) => (r.coverage.fromBlock > m ? r.coverage.fromBlock : m), 0n);
      const to = ok.reduce((m, r) => (r.coverage.toBlock < m ? r.coverage.toBlock : m), ok[0]?.coverage.toBlock ?? 0n);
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
      const refHash = setHash(views[0] ?? []);
      for (const v of views) {
        if (setHash(v) !== refHash) throw new ScanSourceError('SOURCE_DISAGREE', 'sources disagree on the announcement set');
      }
      const first = ok[0] as FetchResult;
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
      // `rejected` (records that may be missing payments) and `posted` are evidence of a source: agreement on the
      // announcement set must not hide them from the caller.
      const rejected = ok.reduce((n, r) => n + (r.rejected ?? 0), 0);
      const posted = normalizeSet(ok.flatMap((r) => r.posted ?? []), from, to).announcements;
      return {
        announcements: views[0] ?? [],
        head: best.head,
        coverage: { fromBlock: from, toBlock: to },
        skipped: ok.reduce((n, r) => n + r.skipped, 0),
        ...(rejected === 0 ? {} : { rejected }),
        ...(posted.length === 0 ? {} : { posted }),
      };
    },
  };
}

/**
 * @internal Settles every source's answer, but rejects as soon as `signal` aborts: a source that hangs or turns the
 * abort into a transport error must neither hold a cancelled scan open nor turn it into `QUORUM_UNAVAILABLE`.
 */
function settleAll(sources: readonly PublicLogSource[], req: FetchRequest, signal: AbortSignal | undefined): Promise<PromiseSettledResult<FetchResult>[]> {
  const call = (s: PublicLogSource): Promise<FetchResult> =>
    Promise.resolve().then(() => (signal === undefined ? s.fetch(req) : s.fetch(req, signal)));
  if (signal === undefined) return Promise.allSettled(sources.map(call));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError(signal));
    };
    // Registered before any source sees the signal, so the cancellation wins over a source's own rejection.
    signal.addEventListener('abort', onAbort, { once: true });
    void Promise.allSettled(sources.map(call)).then((settled) => {
      signal.removeEventListener('abort', onAbort);
      resolve(settled);
    });
  });
}

/** @internal Throws {@link abortError} once `signal` has aborted. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortError(signal);
}

/** @internal The abort reason when it is an `Error`, else a plain `AbortError`. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException('aborted', 'AbortError');
}
