// Seeded property tests for finality.ts. Each property draws a "world" (what a node answers to every read) and checks
// the result against a decision table written from the EVM-1 rules and against model-free invariants. Case counts come
// from FINALITY_FUZZ_RUNS (per property, default 1 000 for CI); the qualification campaign uses 20 000 per property.
// Seeds are fixed, so a failure reproduces with the printed seed and path.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assessInclusion,
  assessInclusionAcross,
  combineAssessments,
  type FinalityAssessment,
  type FinalityPolicy,
  type FinalityStatus,
  type ProtocolMarker,
} from './finality.js';
import { MAX_PLAUSIBLE_HEAD } from './logs.js';
import type { BlockRef, RpcClient } from './rpc.js';
import type { Hex } from './types.js';

const RUNS = Number(process.env['FINALITY_FUZZ_RUNS'] ?? 1000);
const CHAIN_ID = 11155111;
const SEED = 0x9e1f1a1;

const hashArb = fc.stringMatching(/^[0-9a-f]{64}$/).map((s): Hex => `0x${s}`);

/** A tag answer with its validity known by construction (the model never parses). */
type Tag =
  | { readonly kind: 'null' }
  | { readonly kind: 'error' }
  | { readonly kind: 'valid'; readonly number: bigint; readonly sameHash: boolean }
  | { readonly kind: 'junk'; readonly raw: unknown };

const JUNK: readonly unknown[] = [
  'finalized', 7, true, [], [{ number: '0x1' }], {}, { number: '0x1' }, { hash: `0x${'1'.repeat(64)}` },
  { number: '0x01', hash: `0x${'1'.repeat(64)}` }, { number: '0xA', hash: `0x${'1'.repeat(64)}` },
  { number: '1', hash: `0x${'1'.repeat(64)}` }, { number: 1, hash: `0x${'1'.repeat(64)}` },
  { number: '0x1', hash: `0x${'1'.repeat(63)}` }, { number: '0x1', hash: `0x${'A'.repeat(64)}` },
  { number: '0x1', hash: `0X${'1'.repeat(64)}` }, { number: `0x${(MAX_PLAUSIBLE_HEAD + 1n).toString(16)}`, hash: `0x${'1'.repeat(64)}` },
  { number: '0x', hash: `0x${'1'.repeat(64)}` }, { number: null, hash: null },
];

const tagArb = (n: bigint): fc.Arbitrary<Tag> => fc.oneof(
  { weight: 2, arbitrary: fc.constant<Tag>({ kind: 'null' }) },
  { weight: 2, arbitrary: fc.constant<Tag>({ kind: 'error' }) },
  { weight: 8, arbitrary: fc.record({ kind: fc.constant('valid' as const), number: fc.bigInt({ min: n > 20n ? n - 20n : 0n, max: n + 600n }), sameHash: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constantFrom(...JUNK).map((raw): Tag => ({ kind: 'junk', raw })) },
);

type BlockRead = 'same' | 'other' | 'null' | 'error';
interface World {
  readonly n: bigint;
  readonly depth: number;
  readonly hash: Hex;
  readonly other: Hex;
  /** First read of the block at the inclusion height, and every later read of it. */
  readonly b1: BlockRead;
  readonly b2: BlockRead;
  /** Read of the block at the covering marker's height: `same` returns the hash the marker named. */
  readonly mk: BlockRead;
  readonly finalized: Tag;
  readonly safe: Tag;
  readonly head: bigint | 'error';
}

const worldArb: fc.Arbitrary<World> = fc
  .record({
    n: fc.oneof({ weight: 9, arbitrary: fc.bigInt({ min: 0n, max: 2000n }) }, { weight: 1, arbitrary: fc.constantFrom(MAX_PLAUSIBLE_HEAD - 1n, MAX_PLAUSIBLE_HEAD) }),
    depth: fc.integer({ min: 1, max: 300 }),
    hash: hashArb,
    other: hashArb,
    b1: fc.constantFrom<BlockRead>('same', 'same', 'same', 'same', 'other', 'null', 'error'),
    b2: fc.constantFrom<BlockRead>('same', 'same', 'same', 'same', 'same', 'other', 'null', 'error'),
    mk: fc.constantFrom<BlockRead>('same', 'same', 'same', 'same', 'same', 'other', 'null', 'error'),
  })
  .filter((w) => w.hash !== w.other)
  .chain((w) => fc.record({
    finalized: tagArb(w.n),
    safe: tagArb(w.n),
    head: fc.oneof(
      { weight: 12, arbitrary: fc.bigInt({ min: w.n > 5n ? w.n - 5n : 0n, max: w.n + 700n }) },
      { weight: 1, arbitrary: fc.constant<'error'>('error') },
      { weight: 1, arbitrary: fc.constant(MAX_PLAUSIBLE_HEAD + 1n) },
    ),
  }).map((rest) => ({ ...w, ...rest })));

function tagRaw(t: Tag, w: World): unknown {
  switch (t.kind) {
    case 'null': return null;
    case 'error': return new Error('tag not supported');
    case 'junk': return t.raw;
    case 'valid': return { number: `0x${t.number.toString(16)}`, hash: t.sameHash ? w.hash : w.other, parentHash: w.other };
  }
}

/** Fake node answering from a world; records every read. */
function node(w: World, chainId = CHAIN_ID): RpcClient & { readonly calls: string[] } {
  const calls: string[] = [];
  let blockReads = 0;
  const answer = (v: unknown): Promise<unknown> => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v));
  return {
    chainId,
    calls,
    request: (method, params) => {
      calls.push(`${method}:${String(params[0])}`);
      if (params[0] === 'finalized') return answer(tagRaw(w.finalized, w));
      if (params[0] === 'safe') return answer(tagRaw(w.safe, w));
      return Promise.reject(new Error('unexpected'));
    },
    blockNumber: () => {
      calls.push('head');
      return w.head === 'error' ? Promise.reject(new Error('down')) : Promise.resolve(w.head);
    },
    getBlock: (k): Promise<BlockRef | null> => {
      calls.push('block');
      const atInclusion = k === w.n;
      const read = atInclusion ? (blockReads++ === 0 ? w.b1 : w.b2) : w.mk;
      if (read === 'error') return Promise.reject(new Error('down'));
      if (read === 'null') return Promise.resolve(null);
      const named = markerHashAt(w, k);
      const hash = atInclusion ? (read === 'same' ? w.hash : w.other) : read === 'same' ? named : named === w.hash ? w.other : w.hash;
      return Promise.resolve({ number: k, hash, parentHash: w.other });
    },
    getLogs: () => Promise.reject(new Error('unused')),
  };
}

/** The hash a valid marker at height `k` names (the fake chain's numbered block there, when it agrees). */
function markerHashAt(w: World, k: bigint): Hex {
  for (const t of [w.finalized, w.safe]) if (t.kind === 'valid' && t.number === k) return t.sameHash ? w.hash : w.other;
  return w.other;
}

interface Expected { readonly status: FinalityStatus; readonly protocol?: ProtocolMarker; readonly reason?: string }

/** The EVM-1 decision table, written from the rules (not from the implementation's control flow). */
function model(w: World): Expected {
  const bad = (reason: string): Expected => ({ status: reason === 'reorged' ? 'reorged' : 'unknown', reason });
  if (w.b1 === 'error') return bad('rpc-error');
  if (w.b1 === 'null') return bad('block-missing');
  // Another hash at the height: a reorganization only when the second read names that same other hash.
  if (w.b1 === 'other') return bad(w.b2 === 'other' ? 'reorged' : w.b2 === 'error' ? 'rpc-error' : 'changed-during-read');
  // Markers: null or error = no marker; junk = untrustworthy answer.
  // A marker number above MAX_PLAUSIBLE_HEAD is as untrustworthy as junk.
  const junk = (t: Tag): boolean => t.kind === 'junk' || (t.kind === 'valid' && t.number > MAX_PLAUSIBLE_HEAD);
  if (junk(w.finalized)) return bad('malformed-marker');
  let fin = w.finalized.kind === 'valid' ? w.finalized : undefined;
  const safeRead = fin !== undefined && fin.number < w.n;
  if (safeRead && junk(w.safe)) return bad('malformed-marker');
  let safe = safeRead && w.safe.kind === 'valid' ? w.safe : undefined;
  if (w.head === 'error') return bad('rpc-error');
  const head = w.head;
  const markers = [fin, safe];
  // Skew between backends (marker above the head, safe below finalized) makes the marker unusable, not the inclusion.
  if (fin !== undefined && fin.number > head) { fin = undefined; safe = undefined; }
  if (safe !== undefined && safe.number > head) safe = undefined;
  if (fin !== undefined && safe !== undefined && safe.number < fin.number) { fin = undefined; safe = undefined; }
  const covering = fin !== undefined && fin.number >= w.n ? fin : safe !== undefined && safe.number >= w.n ? safe : undefined;
  const crossRead = covering !== undefined && covering.number > w.n;
  if (crossRead && w.mk === 'error') return bad('rpc-error');
  if (w.b2 !== 'same') return bad(w.b2 === 'error' ? 'rpc-error' : 'changed-during-read');
  if (head > MAX_PLAUSIBLE_HEAD) return bad('implausible-head');
  if (head < w.n) return bad('head-behind-inclusion');
  // A marker naming another block at the inclusion height contradicts the inclusion itself.
  if (markers.some((m) => m !== undefined && m.number === w.n && !m.sameHash)) return bad('marker-contradiction');
  // The covering marker must name the hash the node's numbered block at its height has.
  if (crossRead && w.mk !== 'same') return bad('marker-contradiction');
  const protocol: ProtocolMarker = fin === undefined ? 'unavailable' : fin.number >= w.n ? 'finalized' : safe !== undefined && safe.number >= w.n ? 'safe' : 'none';
  const deep = head - w.n + 1n >= BigInt(w.depth);
  return { status: !deep ? 'included' : protocol === 'finalized' ? 'final' : 'accepted', protocol };
}

const RANK: Readonly<Record<FinalityStatus, number>> = { unknown: -2, reorged: -1, included: 0, accepted: 1, final: 2 };
const policyOf = (w: World): FinalityPolicy => ({ chainId: CHAIN_ID, depth: w.depth });

describe('finality properties', () => {
  it('matches the EVM-1 decision table for every world (P1)', async () => {
    await fc.assert(fc.asyncProperty(worldArb, async (w) => {
      const a = await assessInclusion(node(w), { blockNumber: w.n, blockHash: w.hash }, policyOf(w));
      const e = model(w);
      expect(a.status).toBe(e.status);
      if (e.reason !== undefined) expect(a.reason).toBe(e.reason);
      if (e.protocol !== undefined) expect(a.protocol).toBe(e.protocol);
    }), { numRuns: RUNS, seed: SEED });
  });

  it('never claims more than the evidence holds (P2, model-free invariants)', async () => {
    await fc.assert(fc.asyncProperty(worldArb, async (w) => {
      const rpc = node(w);
      const a = await assessInclusion(rpc, { blockNumber: w.n, blockHash: w.hash }, policyOf(w));
      if (a.status === 'final') {
        expect(w.finalized.kind === 'valid' && w.finalized.number >= w.n && w.finalized.number <= (w.head as bigint)).toBe(true);
        expect(a.protocol).toBe('finalized');
      }
      if (a.status === 'final' || a.status === 'accepted' || a.status === 'included') {
        expect(w.b1).toBe('same');
        expect(w.b2).toBe('same');
        if (a.protocol === 'finalized' || a.protocol === 'safe') expect(w.mk === 'same' || (w.finalized.kind === 'valid' && w.finalized.number === w.n) || (w.safe.kind === 'valid' && w.safe.number === w.n)).toBe(true);
        expect(typeof w.head === 'bigint' && w.head >= w.n && w.head <= MAX_PLAUSIBLE_HEAD).toBe(true);
        expect(a.confirmations).toBe((w.head as bigint) - w.n + 1n);
        expect(a.status === 'included').toBe(a.confirmations < BigInt(w.depth));
      } else {
        expect(a.confirmations).toBe(0n);
        expect(a.protocol).toBe('unavailable');
        expect(a.reason).toBeDefined();
      }
      if (w.finalized.kind === 'null' || w.finalized.kind === 'error') expect(a.status).not.toBe('final');
      // At most five reads, and the safe tag only when the finalized marker exists and does not cover the block.
      expect(rpc.calls.length).toBeLessThanOrEqual(6);
      if (rpc.calls.includes('eth_getBlockByNumber:safe')) expect(w.finalized.kind === 'valid' && w.finalized.number < w.n).toBe(true);
    }), { numRuns: RUNS, seed: SEED + 1 });
  });

  it('stops at once when cancelled at any read and never reports a status afterwards (P3)', async () => {
    await fc.assert(fc.asyncProperty(worldArb, fc.integer({ min: 0, max: 6 }), async (w, stopAt) => {
      const ctl = new AbortController();
      const inner = node(w);
      let reads = 0;
      const tick = <T>(p: Promise<T>): Promise<T> => { if (reads++ === stopAt) ctl.abort(new Error('cancel')); return p; };
      const rpc: RpcClient = {
        chainId: CHAIN_ID,
        request: (m, p) => tick(inner.request(m, p)),
        blockNumber: () => tick(inner.blockNumber()),
        getBlock: (n) => tick(inner.getBlock(n)),
        getLogs: () => Promise.reject(new Error('unused')),
      };
      let outcome: FinalityAssessment | Error;
      try {
        outcome = await assessInclusion(rpc, { blockNumber: w.n, blockHash: w.hash }, policyOf(w), { signal: ctl.signal });
      } catch (e) {
        outcome = e as Error;
      }
      if (ctl.signal.aborted) {
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toBe('cancel');
        expect(reads).toBe(stopAt + 1); // no read after the cancel
      } else {
        expect(outcome).not.toBeInstanceOf(Error);
      }
    }), { numRuns: RUNS, seed: SEED + 2 });
  });

  it('combines providers to the weakest answer, order-independently, and never upgrades (P4)', async () => {
    await fc.assert(fc.asyncProperty(worldArb, fc.array(worldArb, { minLength: 1, maxLength: 4 }), fc.nat(), async (base, extra, shift) => {
      // All providers are asked about the same inclusion and policy.
      const ws = [base, ...extra.map((x) => ({ ...x, n: base.n, depth: base.depth, hash: base.hash, other: x.other === base.hash ? base.other : x.other }))];
      const each = await Promise.all(ws.map((w) => assessInclusion(node(w), { blockNumber: base.n, blockHash: base.hash }, policyOf(base))));
      const c = combineAssessments(each);
      const rotated = each.map((_, i) => each[(i + shift) % each.length] as FinalityAssessment);
      const r = combineAssessments(rotated);
      expect([r.status, r.confirmations, r.protocol]).toEqual([c.status, c.confirmations, c.protocol]);
      if (each.some((a) => a.status === 'unknown')) expect(c.status).toBe('unknown');
      else if (each.every((a) => a.status === 'reorged')) expect(c.status).toBe('reorged');
      else if (each.some((a) => a.status === 'reorged')) expect([c.status, c.reason]).toEqual(['unknown', 'providers-disagree']);
      else {
        for (const a of each) {
          expect(RANK[c.status]).toBeLessThanOrEqual(RANK[a.status]);
          expect(c.confirmations <= a.confirmations).toBe(true);
        }
        expect(each.some((a) => a.status === c.status)).toBe(true);
      }
      // Adding a provider never raises the combined answer.
      const fewer = combineAssessments(each.slice(0, -1).length === 0 ? each : each.slice(0, -1));
      if (RANK[fewer.status] >= 0 && RANK[c.status] >= 0) expect(RANK[c.status]).toBeLessThanOrEqual(RANK[fewer.status]);
    }), { numRuns: RUNS, seed: SEED + 3 });
  });

  it('cannot be upgraded by a lying provider among honest ones (P5)', async () => {
    await fc.assert(fc.asyncProperty(worldArb, worldArb, async (honest, liarWorld) => {
      const liar = { ...liarWorld, n: honest.n, depth: honest.depth, hash: honest.hash, other: liarWorld.other === honest.hash ? honest.other : liarWorld.other };
      const inc = { blockNumber: honest.n, blockHash: honest.hash };
      const alone = await assessInclusion(node(honest), inc, policyOf(honest));
      for (const order of [[honest, liar], [liar, honest]]) {
        const both = await assessInclusionAcross(order.map((w) => node(w)), inc, policyOf(honest));
        if (RANK[alone.status] >= 0 && RANK[both.status] >= 0) expect(RANK[both.status]).toBeLessThanOrEqual(RANK[alone.status]);
        if (alone.status === 'unknown') expect(both.status).toBe('unknown');
        // A liar alone can never turn an honest canonical answer into an agreed reorganization.
        if (RANK[alone.status] >= 0) expect(both.status).not.toBe('reorged');
      }
    }), { numRuns: RUNS, seed: SEED + 4 });
  });

  it('never throws for arbitrary marker and head answers except on invalid input (P6)', async () => {
    await fc.assert(fc.asyncProperty(fc.anything(), fc.anything(), fc.anything(), fc.bigInt({ min: 0n, max: 5000n }), async (finRaw, safeRaw, headRaw, n) => {
      const hash: Hex = `0x${'a'.repeat(64)}`;
      const rpc: RpcClient = {
        chainId: CHAIN_ID,
        request: (_m, p) => Promise.resolve(p[0] === 'finalized' ? finRaw : safeRaw),
        blockNumber: () => (typeof headRaw === 'bigint' ? Promise.resolve(headRaw) : Promise.reject(new Error('bad head'))),
        getBlock: (k) => Promise.resolve({ number: k, hash, parentHash: hash }),
        getLogs: () => Promise.reject(new Error('unused')),
      };
      const a = await assessInclusion(rpc, { blockNumber: n, blockHash: hash }, { chainId: CHAIN_ID, depth: 12 });
      expect(['unknown', 'included', 'accepted', 'final']).toContain(a.status);
    }), { numRuns: RUNS, seed: SEED + 5 });
  });
});
