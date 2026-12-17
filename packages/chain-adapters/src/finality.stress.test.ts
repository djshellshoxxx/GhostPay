// Bounded stress for finality.ts with local fakes only (no network). Each operation is one assessment on a fake node
// whose answers arrive after a random number of event-loop turns, so completions interleave. A share of operations is
// cancelled at a random moment, a share sees a reorganization between its reads, and a share goes through three
// providers. Size: FINALITY_STRESS_OPS (default 10 000); FINALITY_SOAK_MS repeats rounds for a soak run.
import { describe, expect, it } from 'vitest';
import { assessInclusion, assessInclusionAcross, type FinalityAssessment, type FinalityPolicy } from './finality.js';
import type { BlockRef, RpcClient } from './rpc.js';
import type { Hex } from './types.js';

const OPS = Number(process.env['FINALITY_STRESS_OPS'] ?? 10_000);
const SOAK_MS = Number(process.env['FINALITY_SOAK_MS'] ?? 0);
const CONCURRENCY = 250;
const CHAIN_ID = 84532;
const POLICY: FinalityPolicy = { chainId: CHAIN_ID, depth: 100 };

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const hashOf = (n: bigint, salt: string): Hex => `0x${n.toString(16).padStart(64, salt)}`;
const turns = (k: number): Promise<void> => new Promise((r) => { let left = k; const step = (): void => { if (left-- <= 0) r(); else setImmediate(step); }; step(); });

interface Op {
  readonly n: bigint;
  readonly head: bigint;
  readonly finalized: bigint;
  readonly reorgAtRead: number; // -1: never
  readonly cancelAfterTurns: number; // -1: never
}

interface Counters { started: number; afterAbort: number; inFlight: number }

function node(op: Op, rnd: () => number, counters: Counters, isAborted: () => boolean, seen: { reorg: boolean }): RpcClient {
  let reads = 0;
  let reorged = false;
  const hashAt = (k: bigint): Hex => (reorged && k === op.n ? hashOf(k, 'c') : hashOf(k, 'a'));
  const answer = async <T>(value: () => T): Promise<T> => {
    if (isAborted()) counters.afterAbort++;
    counters.started++;
    counters.inFlight++;
    // From the chosen read on, the block at the inclusion height is replaced (a reorganization between reads).
    if (op.reorgAtRead >= 0 && reads++ >= op.reorgAtRead) reorged = true;
    try {
      await turns(Math.floor(rnd() * 4));
      if (reorged) seen.reorg = true;
      return value();
    } finally {
      counters.inFlight--;
    }
  };
  return {
    chainId: CHAIN_ID,
    request: (_m, p) => answer(() => {
      const tag = p[0] === 'finalized' ? op.finalized : op.finalized + 10n;
      return { number: `0x${tag.toString(16)}`, hash: hashAt(tag), parentHash: hashOf(tag - 1n, 'a') };
    }),
    blockNumber: () => answer(() => op.head),
    getBlock: (k): Promise<BlockRef | null> => answer(() => ({ number: k, hash: hashAt(k), parentHash: hashOf(k - 1n, 'a') })),
    getLogs: () => Promise.reject(new Error('unused')),
  };
}

function expected(op: Op): FinalityAssessment['status'] {
  const confirmations = op.head - op.n + 1n;
  if (confirmations < BigInt(POLICY.depth)) return 'included';
  // A finalized marker above the head is skew and is dropped (depth only).
  return op.finalized >= op.n && op.finalized <= op.head ? 'final' : 'accepted';
}

async function round(seed: number, ops: number): Promise<{ readonly statuses: Record<string, number>; readonly counters: Counters; readonly cancelled: number }> {
  const rnd = prng(seed);
  const counters: Counters = { started: 0, afterAbort: 0, inFlight: 0 };
  const statuses: Record<string, number> = {};
  let cancelled = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < ops) {
      const i = next++;
      const n = BigInt(1000 + Math.floor(rnd() * 1000));
      const op: Op = {
        n,
        head: n + BigInt(Math.floor(rnd() * 300)),
        finalized: n - 150n + BigInt(Math.floor(rnd() * 300)),
        reorgAtRead: rnd() < 0.1 ? 1 + Math.floor(rnd() * 4) : -1,
        cancelAfterTurns: rnd() < 0.3 ? Math.floor(rnd() * 12) : -1,
      };
      const ctl = new AbortController();
      if (op.cancelAfterTurns >= 0) void turns(op.cancelAfterTurns).then(() => { ctl.abort(new Error(`cancel ${String(i)}`)); });
      const many = i % 5 === 0;
      const seen = { reorg: false };
      const clients = many
        ? [0, 1, 2].map(() => node({ ...op, reorgAtRead: -1 }, rnd, counters, () => ctl.signal.aborted, seen))
        : [node(op, rnd, counters, () => ctl.signal.aborted, seen)];
      let a: FinalityAssessment | undefined;
      let error: unknown;
      try {
        a = many
          ? await assessInclusionAcross(clients, { blockNumber: n, blockHash: hashOf(n, 'a') }, POLICY, { signal: ctl.signal })
          : await assessInclusion(clients[0] as RpcClient, { blockNumber: n, blockHash: hashOf(n, 'a') }, POLICY, { signal: ctl.signal });
      } catch (e) {
        error = e;
      }
      if (a === undefined) {
        // Only a cancel ends an assessment without a status, and it surfaces as the cancel's own reason.
        expect(ctl.signal.aborted).toBe(true);
        expect((error as Error).message).toBe(`cancel ${String(i)}`);
        cancelled++;
        continue;
      }
      statuses[a.status] = (statuses[a.status] ?? 0) + 1;
      if (seen.reorg) {
        // The last read is always the block at the height again, so a reorganization at any later read is caught:
        // it is never reported as included, accepted or final.
        expect(a.status).toBe('unknown');
      } else {
        expect(a.status).toBe(expected(op));
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await turns(20); // let pending cancel timers fire
  return { statuses, counters, cancelled };
}

describe('finality stress', () => {
  it(`runs ${String(OPS)} interleaved assessments with cancel storms and mid-read reorgs, bounded and leak-free`, async () => {
    const before = process.memoryUsage().heapUsed;
    const started = Date.now();
    let rounds = 0;
    let total = 0;
    const all: Record<string, number> = {};
    do {
      const r = await round(0x5eed + rounds, OPS);
      rounds++;
      total += OPS;
      for (const [k, v] of Object.entries(r.statuses)) all[k] = (all[k] ?? 0) + v;
      // Every read finished: nothing is left in flight once all assessments settled.
      expect(r.counters.inFlight).toBe(0);
      // No read is started after its own cancel: the only reads counted after an abort were already in flight.
      expect(r.counters.afterAbort).toBe(0);
      expect(r.cancelled).toBeGreaterThan(0);
    } while (Date.now() - started < SOAK_MS);
    const heapGrowthMb = (process.memoryUsage().heapUsed - before) / 2 ** 20;
    // Recorded for the evidence file; the bound is loose so GC timing cannot make it flaky.
    console.log(JSON.stringify({ rounds, total, statuses: all, heapGrowthMb: Math.round(heapGrowthMb), ms: Date.now() - started }));
    expect(heapGrowthMb).toBeLessThan(256);
    for (const s of ['included', 'accepted', 'final', 'unknown']) expect(all[s] ?? 0).toBeGreaterThan(0);
  }, 600_000);
});
