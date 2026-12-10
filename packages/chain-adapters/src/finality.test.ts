import { describe, expect, it } from 'vitest';
import { findChain, type ChainConfig } from './config/chains.js';
import { ChainAdapterError } from './errors.js';
import {
  assessInclusion,
  assessInclusionAcross,
  combineAssessments,
  finalityPolicy,
  parseTaggedBlock,
  type FinalityAssessment,
  type FinalityPolicy,
  type InclusionRef,
} from './finality.js';
import { MAX_PLAUSIBLE_HEAD } from './logs.js';
import type { BlockRef, RpcClient } from './rpc.js';
import type { Hex } from './types.js';

const CHAIN_ID = 11155111;
const hashAt = (n: bigint, salt = 'a'): Hex => `0x${n.toString(16).padStart(64, salt)}`;
const POLICY: FinalityPolicy = { chainId: CHAIN_ID, depth: 10 };
const INC: InclusionRef = { blockNumber: 100n, blockHash: hashAt(100n) };

/** A value, an Error to throw, or a function producing either (to change answers between reads). */
type Answer = unknown;
interface FakeState {
  head: Answer;
  finalized: Answer;
  safe: Answer;
  /** Canonical hash per height; a function lets a test change it between reads. */
  block: (n: bigint, call: number) => Hex | null | Error;
}
interface Fake extends RpcClient {
  readonly calls: string[];
  readonly state: FakeState;
}

const tag = (n: bigint, h: Hex = hashAt(n)): Record<string, unknown> => ({ number: `0x${n.toString(16)}`, hash: h, parentHash: hashAt(n - 1n) });
const resolve = (a: Answer): unknown => {
  const v = typeof a === 'function' ? (a as () => unknown)() : a;
  if (v instanceof Error) throw v;
  return v;
};

function fake(over: Partial<FakeState> = {}, chainId = CHAIN_ID): Fake {
  const calls: string[] = [];
  let blockCalls = 0;
  const state: FakeState = {
    head: 200n,
    finalized: tag(150n),
    safe: tag(180n),
    block: (n) => hashAt(n),
    ...over,
  };
  const request = (method: string, params: readonly unknown[]): Promise<unknown> => {
    calls.push(method === 'eth_getBlockByNumber' ? `${method}:${String(params[0])}` : method);
    try {
      if (method === 'eth_getBlockByNumber' && params[0] === 'finalized') return Promise.resolve(resolve(state.finalized));
      if (method === 'eth_getBlockByNumber' && params[0] === 'safe') return Promise.resolve(resolve(state.safe));
      return Promise.reject(new Error(`unexpected ${method}`));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error('fake failure'));
    }
  };
  return {
    chainId,
    calls,
    state,
    request,
    blockNumber: () => {
      calls.push('eth_blockNumber');
      try {
        const v = resolve(state.head);
        return typeof v === 'bigint' ? Promise.resolve(v) : Promise.reject(new Error('bad head'));
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new Error('fake failure'));
      }
    },
    getBlock: (n): Promise<BlockRef | null> => {
      calls.push(`getBlock:${n.toString()}`);
      const h = state.block(n, blockCalls++);
      if (h instanceof Error) return Promise.reject(h);
      return Promise.resolve(h === null ? null : { number: n, hash: h, parentHash: hashAt(n - 1n) });
    },
    getLogs: () => Promise.reject(new Error('unused')),
  };
}

const chain = (id: number): ChainConfig => {
  const c = findChain(id);
  if (c === undefined) throw new Error('test chain missing');
  return c;
};

describe('finalityPolicy', () => {
  it('takes the chain table depth and binds the chain id', () => {
    expect(finalityPolicy(chain(84532))).toEqual({ chainId: 84532, depth: 100 });
    expect(finalityPolicy(chain(CHAIN_ID))).toEqual({ chainId: CHAIN_ID, depth: 64 });
  });

  it('refuses a depth that is not a positive safe integer (fail closed, never a zero-depth policy)', () => {
    for (const depth of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => finalityPolicy({ ...chain(CHAIN_ID), finalityDepth: depth })).toThrowError(/INVALID_INPUT/);
    }
  });
});

describe('parseTaggedBlock', () => {
  it('accepts a canonical header and reports null as unavailable', () => {
    expect(parseTaggedBlock(tag(5n))).toEqual({ number: 5n, hash: hashAt(5n) });
    expect(parseTaggedBlock(null)).toBeNull();
  });

  it.each([
    ['array', [tag(5n)]],
    ['string', '0x5'],
    ['leading zero quantity', { number: '0x05', hash: hashAt(5n) }],
    ['upper-case quantity', { number: '0xA', hash: hashAt(10n) }],
    ['missing number', { hash: hashAt(5n) }],
    ['short hash', { number: '0x5', hash: '0x1234' }],
    ['upper-case hash', { number: '0x5', hash: hashAt(5n).toUpperCase().replace('0X', '0x') }],
    ['implausible height', { number: `0x${(MAX_PLAUSIBLE_HEAD + 1n).toString(16)}`, hash: hashAt(5n) }],
  ])('rejects a malformed marker: %s', (_name, raw) => {
    expect(() => parseTaggedBlock(raw)).toThrowError(ChainAdapterError);
  });
});

describe('assessInclusion', () => {
  it('reports included with the exact depth below the policy, reading in a fixed order', async () => {
    const rpc = fake({ head: 105n, finalized: tag(90n), safe: tag(95n) });
    const a = await assessInclusion(rpc, INC, POLICY);
    expect(a).toEqual({ status: 'included', inclusion: INC, confirmations: 6n, requiredDepth: 10, protocol: 'none' });
    expect(rpc.calls).toEqual(['getBlock:100', 'eth_getBlockByNumber:finalized', 'eth_getBlockByNumber:safe', 'eth_blockNumber', 'getBlock:100']);
  });

  it('calls an inclusion final only when the depth is reached and the finalized marker covers it', async () => {
    const a = await assessInclusion(fake({ head: 200n, finalized: tag(100n) }), INC, POLICY);
    expect(a).toMatchObject({ status: 'final', protocol: 'finalized', confirmations: 101n });
  });

  it('keeps a deep inclusion at accepted while the finalized marker lags (head advances, marker does not)', async () => {
    const lagging = await assessInclusion(fake({ head: 400n, finalized: tag(99n), safe: tag(120n) }), INC, POLICY);
    expect(lagging).toMatchObject({ status: 'accepted', protocol: 'safe', confirmations: 301n });
    const unsafe = await assessInclusion(fake({ head: 400n, finalized: tag(50n), safe: tag(99n) }), INC, POLICY);
    expect(unsafe).toMatchObject({ status: 'accepted', protocol: 'none' });
  });

  it('never calls a finalized inclusion final before the declared depth (both conditions are required)', async () => {
    const a = await assessInclusion(fake({ head: 105n, finalized: tag(105n), safe: tag(105n) }), INC, POLICY);
    expect(a).toMatchObject({ status: 'included', protocol: 'finalized', confirmations: 6n });
  });

  it('labels a missing finalized tag as unavailable and never upgrades it to final', async () => {
    for (const finalized of [null, new Error('finalized block not found')]) {
      const rpc = fake({ head: 500n, finalized, safe: tag(499n) });
      const a = await assessInclusion(rpc, INC, POLICY);
      expect(a).toMatchObject({ status: 'accepted', protocol: 'unavailable', confirmations: 401n });
      // Without a finalized marker the safe marker is not read: it cannot establish finality either.
      expect(rpc.calls).not.toContain('eth_getBlockByNumber:safe');
    }
  });

  it('treats an unreadable safe tag as no protocol coverage, never as coverage', async () => {
    for (const safe of [null, new Error('safe block not found')]) {
      const a = await assessInclusion(fake({ head: 500n, finalized: tag(50n), safe }), INC, POLICY);
      expect(a).toMatchObject({ status: 'accepted', protocol: 'none' });
    }
  });

  it('does not read the safe tag when the finalized marker already covers the inclusion', async () => {
    const rpc = fake({ finalized: tag(150n) });
    await assessInclusion(rpc, INC, POLICY);
    expect(rpc.calls).not.toContain('eth_getBlockByNumber:safe');
  });

  it('reports reorged only when two reads agree on another canonical hash at the height', async () => {
    const rpc = fake({ block: (n) => hashAt(n, 'c') });
    const a = await assessInclusion(rpc, INC, POLICY);
    expect(a).toEqual({ status: 'reorged', inclusion: INC, confirmations: 0n, requiredDepth: 10, protocol: 'unavailable', reason: 'reorged' });
    expect(rpc.calls).toEqual(['getBlock:100', 'getBlock:100']);
    // One stale read (a lagging backend) is not a reorganization.
    for (const second of [hashAt(100n), hashAt(100n, 'd'), null]) {
      await expect(assessInclusion(fake({ block: (n, call) => (call === 0 ? hashAt(n, 'c') : second) }), INC, POLICY))
        .resolves.toMatchObject({ status: 'unknown', reason: 'changed-during-read' });
    }
    await expect(assessInclusion(fake({ block: (n, call) => (call === 0 ? hashAt(n, 'c') : new Error('down')) }), INC, POLICY))
      .resolves.toMatchObject({ status: 'unknown', reason: 'rpc-error' });
  });

  it('cross-checks a covering marker above the height against the numbered block at its height', async () => {
    const rpc = fake({ finalized: tag(150n) });
    await expect(assessInclusion(rpc, INC, POLICY)).resolves.toMatchObject({ status: 'final', protocol: 'finalized' });
    expect(rpc.calls).toEqual(['getBlock:100', 'eth_getBlockByNumber:finalized', 'eth_blockNumber', 'getBlock:150', 'getBlock:100']);
    // A backend on another fork answers the numbered reads: the marker does not belong to the chain the block was read from.
    const fork = (n: bigint): Hex => (n === 100n ? hashAt(n) : hashAt(n, 'f'));
    await expect(assessInclusion(fake({ block: fork }), INC, POLICY)).resolves.toMatchObject({ status: 'unknown', reason: 'marker-contradiction' });
    await expect(assessInclusion(fake({ block: (n) => (n === 150n ? null : hashAt(n)) }), INC, POLICY)).resolves.toMatchObject({ status: 'unknown', reason: 'marker-contradiction' });
    await expect(assessInclusion(fake({ block: (n) => (n === 150n ? new Error('down') : hashAt(n)) }), INC, POLICY)).resolves.toMatchObject({ status: 'unknown', reason: 'rpc-error' });
    // The safe marker is checked the same way when it is the covering one.
    const safeRpc = fake({ finalized: tag(90n), safe: tag(120n) });
    await expect(assessInclusion(safeRpc, INC, POLICY)).resolves.toMatchObject({ status: 'accepted', protocol: 'safe' });
    expect(safeRpc.calls).toContain('getBlock:120');
    await expect(assessInclusion(fake({ finalized: tag(90n), safe: tag(120n), block: (n) => (n === 120n ? hashAt(n, 'f') : hashAt(n)) }), INC, POLICY))
      .resolves.toMatchObject({ status: 'unknown', reason: 'marker-contradiction' });
  });

  it.each<[string, Partial<FakeState>, string]>([
    ['the block is missing', { block: () => null }, 'block-missing'],
    ['the block changes between the first and last read', { block: (n, call) => (call === 0 ? hashAt(n) : hashAt(n, 'd')) }, 'changed-during-read'],
    ['the block disappears on the re-read', { block: (n, call) => (call === 0 ? hashAt(n) : null) }, 'changed-during-read'],
    ['the head is below the inclusion', { head: 99n, finalized: tag(50n), safe: tag(60n) }, 'head-behind-inclusion'],
    ['the head is implausible', { head: MAX_PLAUSIBLE_HEAD + 1n }, 'implausible-head'],
    ['the finalized marker names another block at the inclusion height', { finalized: tag(100n, hashAt(100n, 'e')) }, 'marker-contradiction'],
    ['the safe marker names another block at the inclusion height', { finalized: tag(90n), safe: tag(100n, hashAt(100n, 'e')) }, 'marker-contradiction'],
    ['the finalized marker is malformed', { finalized: { number: '0x96', hash: 'nope' } }, 'malformed-marker'],
    ['the safe marker is malformed', { finalized: tag(90n), safe: ['x'] }, 'malformed-marker'],
    ['the block read throws', { block: () => new Error('down') }, 'rpc-error'],
    ['the head read throws', { head: new Error('down') }, 'rpc-error'],
  ])('fails closed to unknown when %s', async (_name, over, reason) => {
    const a = await assessInclusion(fake(over), INC, POLICY);
    expect(a).toEqual({ status: 'unknown', inclusion: INC, confirmations: 0n, requiredDepth: 10, protocol: 'unavailable', reason });
  });

  it('drops a marker skewed against the head (load-balanced backends) instead of failing the inclusion', async () => {
    // finalized read from a backend ahead of the one answering the head: no protocol claim, the depth still counts.
    const ahead = await assessInclusion(fake({ head: 140n, finalized: tag(150n) }), INC, POLICY);
    expect(ahead).toMatchObject({ status: 'accepted', protocol: 'unavailable', confirmations: 41n });
    // safe ahead of the head: safe is ignored, the finalized answer stands.
    const safeAhead = await assessInclusion(fake({ head: 140n, finalized: tag(90n), safe: tag(150n) }), INC, POLICY);
    expect(safeAhead).toMatchObject({ status: 'accepted', protocol: 'none' });
    // safe behind finalized: the pair is inconsistent, so neither marker is used.
    const inverted = await assessInclusion(fake({ finalized: tag(90n), safe: tag(80n) }), INC, POLICY);
    expect(inverted).toMatchObject({ status: 'accepted', protocol: 'unavailable' });
    // Never final from a dropped marker, whatever the depth.
    const deep = await assessInclusion(fake({ head: 140n, finalized: tag(141n) }), INC, { chainId: CHAIN_ID, depth: 1 });
    expect(deep.status).toBe('accepted');
  });

  it('handles the genesis block and a head equal to the inclusion height', async () => {
    const genesis = { blockNumber: 0n, blockHash: hashAt(0n) };
    await expect(assessInclusion(fake({ head: 0n, finalized: tag(0n), safe: tag(0n) }), genesis, { chainId: CHAIN_ID, depth: 1 }))
      .resolves.toMatchObject({ status: 'final', confirmations: 1n, protocol: 'finalized' });
    await expect(assessInclusion(fake({ head: 100n, finalized: tag(99n), safe: tag(100n) }), INC, { chainId: CHAIN_ID, depth: 1 }))
      .resolves.toMatchObject({ status: 'accepted', confirmations: 1n, protocol: 'safe' });
    await expect(assessInclusion(fake({ head: 100n, finalized: tag(99n), safe: tag(100n) }), INC, { chainId: CHAIN_ID, depth: 2 }))
      .resolves.toMatchObject({ status: 'included', confirmations: 1n });
  });

  it('binds the client to the policy chain', async () => {
    await expect(assessInclusion(fake({}, 1), INC, POLICY)).rejects.toThrowError(/CHAIN_MISMATCH/);
  });

  it.each<[string, InclusionRef]>([
    ['negative height', { blockNumber: -1n, blockHash: INC.blockHash }],
    ['implausible height', { blockNumber: MAX_PLAUSIBLE_HEAD + 1n, blockHash: INC.blockHash }],
    ['malformed hash', { blockNumber: 1n, blockHash: '0x12' }],
    ['upper-case hash', { blockNumber: 1n, blockHash: `0x${'A'.repeat(64)}` }],
  ])('refuses an invalid inclusion reference before any request: %s', async (_name, inc) => {
    const rpc = fake();
    await expect(assessInclusion(rpc, inc, POLICY)).rejects.toThrowError(/INVALID_INPUT/);
    expect(rpc.calls).toEqual([]);
  });

  it('refuses an invalid policy before any request', async () => {
    const rpc = fake();
    await expect(assessInclusion(rpc, INC, { chainId: CHAIN_ID, depth: 0 })).rejects.toThrowError(/INVALID_INPUT/);
    expect(rpc.calls).toEqual([]);
  });

  it('sends nothing when already cancelled and stops at the next step when cancelled mid-way', async () => {
    const done = new AbortController();
    done.abort(new Error('user cancelled'));
    const idle = fake();
    await expect(assessInclusion(idle, INC, POLICY, { signal: done.signal })).rejects.toThrowError('user cancelled');
    expect(idle.calls).toEqual([]);

    const ctl = new AbortController();
    const rpc = fake({ finalized: () => { ctl.abort(new Error('stop')); return tag(150n); } });
    await expect(assessInclusion(rpc, INC, POLICY, { signal: ctl.signal })).rejects.toThrowError('stop');
    // The answer that arrived after the cancel is discarded and no later request is sent.
    expect(rpc.calls).toEqual(['getBlock:100', 'eth_getBlockByNumber:finalized']);
  });

  it('sends no request once cancelled, even when the cancel lands between two reads', async () => {
    const ctl = new AbortController();
    // The cancel fires after the finalized answer was taken but before the next read is issued.
    const rpc = fake({ finalized: () => { setTimeout(() => { ctl.abort(new Error('late')); }, 0); return tag(150n); } });
    const slow = rpc.blockNumber.bind(rpc);
    rpc.blockNumber = () => new Promise((r) => { setTimeout(r, 5); }).then(slow);
    await expect(assessInclusion(rpc, INC, POLICY, { signal: ctl.signal })).rejects.toThrowError('late');
    expect(rpc.calls).not.toContain('getBlock:150');
  });

  it('never issues a read once cancelled, wherever the cancel lands (microtask sweep)', async () => {
    // The cancel is fired after 0..79 microtask turns, so it lands inside reads and in the gaps between them. Each
    // read records whether it was issued after the cancel; none may be (no request leaves after the user cancels).
    let cancelled = 0;
    for (let turns = 0; turns < 80; turns++) {
      const ctl = new AbortController();
      const rpc = fake();
      const late: string[] = [];
      const note = (name: string): void => { if (ctl.signal.aborted) late.push(name); };
      const request = rpc.request.bind(rpc);
      const blockNumber = rpc.blockNumber.bind(rpc);
      const getBlock = rpc.getBlock.bind(rpc);
      rpc.request = (m, p) => { note(m); return request(m, p); };
      rpc.blockNumber = () => { note('eth_blockNumber'); return blockNumber(); };
      rpc.getBlock = (n) => { note(`getBlock:${n.toString()}`); return getBlock(n); };
      let tick = Promise.resolve();
      for (let i = 0; i < turns; i++) tick = tick.then(() => undefined);
      void tick.then(() => { ctl.abort(new Error('sweep')); });
      const outcome = await assessInclusion(rpc, INC, POLICY, { signal: ctl.signal }).then(
        (a) => a.status,
        (e: unknown) => (e instanceof Error ? e.message : 'other'),
      );
      expect(late, `cancel after ${turns.toString()} turns`).toEqual([]);
      expect(['final', 'sweep']).toContain(outcome);
      if (outcome === 'sweep') cancelled++;
    }
    expect(cancelled).toBeGreaterThan(0);
  });

  it('propagates a cancel raised by a failing read instead of reporting an RPC error', async () => {
    const ctl = new AbortController();
    const rpc = fake({ head: () => { ctl.abort(new Error('gone')); return new Error('aborted fetch'); } });
    await expect(assessInclusion(rpc, INC, POLICY, { signal: ctl.signal })).rejects.toThrowError('gone');
  });
});

const assessment = (over: Partial<FinalityAssessment>): FinalityAssessment => ({
  status: 'final', inclusion: INC, confirmations: 50n, requiredDepth: 10, protocol: 'finalized', ...over,
});

describe('combineAssessments', () => {
  it('refuses an empty list instead of inventing an inclusion', () => {
    expect(() => combineAssessments([])).toThrowError(/INVALID_INPUT/);
  });

  it('returns the weakest status, depth and marker, never the most permissive answer', () => {
    const c = combineAssessments([
      assessment({}),
      assessment({ status: 'accepted', confirmations: 40n, protocol: 'safe' }),
      assessment({ status: 'final', confirmations: 70n, protocol: 'finalized' }),
    ]);
    expect(c).toEqual(assessment({ status: 'accepted', confirmations: 40n, protocol: 'safe' }));
    expect(combineAssessments([assessment({ protocol: 'none', status: 'accepted' }), assessment({ protocol: 'unavailable', status: 'accepted' })]))
      .toMatchObject({ protocol: 'unavailable' });
    expect(combineAssessments([assessment({ status: 'included', confirmations: 3n, protocol: 'none' }), assessment({})]))
      .toMatchObject({ status: 'included', confirmations: 3n });
  });

  it('turns any unknown answer into unknown', () => {
    expect(combineAssessments([assessment({}), assessment({ status: 'unknown', confirmations: 0n, protocol: 'unavailable', reason: 'rpc-error' })]))
      .toMatchObject({ status: 'unknown', reason: 'rpc-error', confirmations: 0n });
  });

  it('reports reorged only when every provider agrees, and disagreement as unknown', () => {
    const reorged = assessment({ status: 'reorged', confirmations: 0n, protocol: 'unavailable', reason: 'reorged' });
    expect(combineAssessments([reorged, reorged])).toEqual(reorged);
    expect(combineAssessments([assessment({}), reorged])).toMatchObject({ status: 'unknown', reason: 'providers-disagree', confirmations: 0n });
  });

  it('refuses values it does not know and internally inconsistent assessments (fail closed)', () => {
    const forged = [
      assessment({ status: 'pending' as never }),
      assessment({ protocol: 'bogus' as never }),
      assessment({ status: 'final', confirmations: 5n }),
      assessment({ status: 'final', protocol: 'safe' }),
      assessment({ status: 'accepted', confirmations: 9n, protocol: 'none' }),
      assessment({ status: 'included', confirmations: 10n, protocol: 'none' }),
      assessment({ confirmations: -1n }),
      assessment({ status: 'unknown', confirmations: 3n, protocol: 'unavailable', reason: 'rpc-error' }),
    ];
    for (const bad of forged) expect(() => combineAssessments([assessment({}), bad])).toThrowError(/INVALID_INPUT/);
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a lone assessment whose required depth is %s (a zero depth would make anything final)', (requiredDepth) => {
    expect(() => combineAssessments([assessment({ requiredDepth })])).toThrowError(/INVALID_INPUT/);
  });

  it('refuses to combine answers about different inclusions', () => {
    expect(() => combineAssessments([assessment({}), assessment({ inclusion: { blockNumber: 100n, blockHash: hashAt(100n, 'f') } })])).toThrowError(/INVALID_INPUT/);
    expect(() => combineAssessments([assessment({}), assessment({ requiredDepth: 11 })])).toThrowError(/INVALID_INPUT/);
  });
});

describe('assessInclusionAcross', () => {
  it('asks providers one after another and combines to the weakest answer', async () => {
    const a = fake({ head: 400n, finalized: tag(300n) });
    const b = fake({ head: 150n, finalized: tag(90n), safe: tag(120n) });
    const c = await assessInclusionAcross([a, b], INC, POLICY);
    expect(c).toMatchObject({ status: 'accepted', protocol: 'safe', confirmations: 51n });
    expect(a.calls.length).toBeGreaterThan(0);
    expect(b.calls.length).toBeGreaterThan(0);
  });

  it('stops asking further providers once one is unknown', async () => {
    const bad = fake({ head: new Error('down') });
    const later = fake();
    await expect(assessInclusionAcross([bad, later], INC, POLICY)).resolves.toMatchObject({ status: 'unknown' });
    expect(later.calls).toEqual([]);
  });

  it('keeps asking after a reorged answer, so one provider cannot fake an agreed reorganization', async () => {
    const liar = fake({ block: (n) => hashAt(n, 'c') });
    const honest = fake();
    await expect(assessInclusionAcross([liar, honest], INC, POLICY)).resolves.toMatchObject({ status: 'unknown', reason: 'providers-disagree' });
    expect(honest.calls.length).toBeGreaterThan(0);
    await expect(assessInclusionAcross([liar, fake({ block: (n) => hashAt(n, 'c') })], INC, POLICY)).resolves.toMatchObject({ status: 'reorged' });
  });

  it('does not ask the next provider after a cancel', async () => {
    const ctl = new AbortController();
    const first = fake({ head: () => { ctl.abort(new Error('cancel')); return 200n; } });
    const second = fake();
    await expect(assessInclusionAcross([first, second], INC, POLICY, { signal: ctl.signal })).rejects.toThrowError('cancel');
    expect(second.calls).toEqual([]);
  });

  it('refuses providers on another chain before sending anything', async () => {
    const a = fake();
    await expect(assessInclusionAcross([a, fake({}, 1)], INC, POLICY)).rejects.toThrowError(/CHAIN_MISMATCH/);
    expect(a.calls).toEqual([]);
  });

  it('is unknown without providers', async () => {
    await expect(assessInclusionAcross([], INC, POLICY)).resolves.toMatchObject({ status: 'unknown', reason: 'no-providers' });
  });
});
