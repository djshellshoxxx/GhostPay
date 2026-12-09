/**
 * Milestone G: stress / endurance campaign for `@ghostpay/hops`.
 *
 * Mode: `HOPS_STRESS` unset = smoke (short, runs in CI); `HOPS_STRESS=full` = full workload.
 * `HOPS_STRESS_SEED` (default below) seeds every random choice, so a failure reproduces exactly.
 * Fake clocks only (nothing waits in real time). Synthetic data only; the anvil part talks to 127.0.0.1.
 *
 * A. Model-level endurance: many `SimEnv` plans (1..4 legs, real secp256k1 signatures) driven through
 *    plan creation, cancellation, concurrent execution, recovery, store failures with restarts
 *    (a new store object over the same raw map), and delayed / lost / rejected relayer operations.
 * B. Real-contract bounded workload on local anvil against `GhostPaySweepRelayer` + `PermitToken`.
 *
 * Invariants are asserted, never relaxed; a failing run prints the plan index and seed.
 */
import type { ChildProcess } from 'node:child_process';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createWalletClient, getAddress, http, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resumeLeg, resumePlan, runHopLeg } from '../src/execute.js';
import { setup } from '../src/helpers.testutil.js';
import { isComplete, reduce } from '../src/machine.js';
import { planHops } from '../src/plan.js';
import { parsePlan, serializePlan } from '../src/store.js';
import { SimEnv, seededRng } from '../src/stub.testutil.js';
import {
  DEADLINE_SKEW_S, HopError, type HopDeps, type HopPlan, type HopPlanInput, type PlanStore, type RelayerClient, type SweepSubmission,
} from '../src/types.js';
import {
  ARTIFACTS, CHAIN_ID, ERC20, anvilChainReader, anvilRelayerClient, artifact, available, codeMatchesArtifact, mustRun, publicClient,
  rpc, sendSweep, startAnvil, sweptEvents, type Artifact, type SubmittedTx, type TestRelayer,
} from './anvil.testutil.js';

const FULL = process.env['HOPS_STRESS'] === 'full';
const SEED = process.env['HOPS_STRESS_SEED'] ?? 'hops-stress-1';
const MODE = FULL ? 'full' : 'smoke';
const BPS = 10_000n;
const H = 3_600_000;

/** Model workload size: operations counted per `planHops`, run, resume, reduce event, injected fault and restart. */
const MODEL_TARGET_OPS = FULL ? 10_500 : 400;
const MODEL_PARALLEL = FULL ? 8 : 4;
/** Warm-up: heap is sampled once this many operations have run (allocator, JIT and caches settled). */
const WARMUP_OPS = FULL ? 600 : 80;
/** Heap growth bound. Retained state per plan is zero by design (each plan's env, store and keys are garbage after
 * it ends), so any real leak scales with plan count (hundreds of plans, kB each => tens of MB at least). A forced
 * GC runs before both samples, so remaining growth is JIT/code and bookkeeping; 64 MiB is generous for that and
 * still catches a per-plan retention of more than a few hundred bytes x thousands of plans. */
const HEAP_BOUND = 64 * 1024 * 1024;

function getGc(): () => void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === 'function') return g;
  setFlagsFromString('--expose-gc');
  const f: unknown = runInNewContext('gc');
  return typeof f === 'function' ? (f as () => void) : () => undefined;
}
const gc = getGc();
const heapUsed = (): number => {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
};
const mib = (n: number): number => Math.round((n / 1048576) * 100) / 100;

function makeDice(seed: string): (n: number) => number {
  const r = seededRng(seed);
  const u = new Uint32Array(1);
  return (n) => {
    r.getRandomValues(u);
    return (u[0] ?? 0) % n;
  };
}

function must<T>(x: T | null | undefined): T {
  if (x === undefined || x === null) throw new Error('missing test value');
  return x;
}

// ---------------------------------------------------------------------------------------------
// A. Model-level endurance
// ---------------------------------------------------------------------------------------------

type OpKind = 'plan' | 'run' | 'resumeLeg' | 'resumePlan' | 'cancel' | 'fail' | 'retry' | 'crash' | 'restart';
type Mode = 'ok' | 'down' | 'lost' | 'delayed' | 'rejected';
type SaveFault = 'none' | 'before' | 'after';
const INJECTED = new Set(['relayer unavailable', 'relayer rejected', 'response lost', 'store save failed', 'store load failed', 'crash before sign']);

interface ModelStats {
  readonly ops: Record<OpKind, number>;
  plans: number;
  completed: number;
  cancelled: number;
  signedOrders: number;
  landedSweeps: number;
  delayedLanded: number;
  delayedDropped: number;
  storeFaults: number;
  hopErrors: Record<string, number>;
  readonly violations: string[];
}

function newStats(): ModelStats {
  return {
    ops: { plan: 0, run: 0, resumeLeg: 0, resumePlan: 0, cancel: 0, fail: 0, retry: 0, crash: 0, restart: 0 },
    plans: 0, completed: 0, cancelled: 0, signedOrders: 0, landedSweeps: 0, delayedLanded: 0, delayedDropped: 0, storeFaults: 0,
    hopErrors: {}, violations: [],
  };
}
const totalOps = (s: ModelStats): number => Object.values(s.ops).reduce((a, b) => a + b, 0);

/** Drives one plan through a random fault schedule, then heals and checks every invariant. */
async function drivePlan(idx: number, stats: ModelStats): Promise<void> {
  const tag = `plan#${idx} seed=${SEED}`;
  const viol = (m: string): void => {
    stats.violations.push(`${tag}: ${m}`);
  };
  const dice = makeDice(`${SEED}:drv:${idx}`);
  const hops = (1 + dice(4)) as 1 | 2 | 3 | 4;
  const balance = BigInt(1_000_000 + dice(1_000_000)) * BigInt(1 + dice(100_000));
  const feeBps = BigInt(10 + dice(91));
  const wantCancel = dice(5) === 0;
  const { env, input } = await setup(balance, { hops, relayerSelection: dice(3) === 0 ? 'same' : 'rotate' }, `${SEED}:env:${idx}`);
  env.feeBps = feeBps;

  const raw = new Map<string, string>();
  const ctl = { relay: 'ok' as Mode, save: 'none' as SaveFault, load: false, crashSign: false };
  const signed: SweepSubmission[] = [];
  const delayed: { id: string; body: SweepSubmission }[] = [];
  const orders = new Map<string, { nonce: bigint; deadlineS: bigint }[]>();

  const record = (p: HopPlan): void => {
    for (const l of p.legs) {
      if ((l.state !== 'signing' && l.state !== 'submitted') || l.nonce === undefined || l.deadlineS === undefined) continue;
      const list = orders.get(l.from) ?? [];
      if (list.some((o) => o.nonce === l.nonce)) continue;
      const nowS = BigInt(Math.floor(env.nowMs / 1000));
      if (list.some((o) => nowS <= o.deadlineS + BigInt(DEADLINE_SKEW_S))) {
        viol(`leg ${l.index} got a new order while an earlier order could still land`);
      }
      list.push({ nonce: l.nonce, deadlineS: l.deadlineS });
      orders.set(l.from, list);
    }
  };
  const newStore = (): PlanStore => ({
    save: async (p) => {
      const text = serializePlan(p);
      if (ctl.save === 'before') {
        ctl.save = 'none';
        stats.storeFaults++;
        throw new Error('store save failed');
      }
      raw.set(p.id, text);
      if (ctl.save === 'after') {
        ctl.save = 'none';
        stats.storeFaults++;
        throw new Error('store save failed');
      }
      record(p);
      return Promise.resolve();
    },
    load: async (id) => {
      if (ctl.load) {
        ctl.load = false;
        stats.storeFaults++;
        throw new Error('store load failed');
      }
      const t = raw.get(id);
      return Promise.resolve(t === undefined ? null : parsePlan(t));
    },
  });
  let store = newStore();

  const relayer: RelayerClient = {
    quote: (id, req) => env.relayer.quote(id, req),
    submit: async (id, body) => {
      signed.push(body);
      stats.signedOrders++;
      const mode = ctl.relay;
      ctl.relay = 'ok';
      if (mode === 'down') throw new Error('relayer unavailable');
      if (mode === 'rejected') throw new Error('relayer rejected');
      if (mode === 'delayed') {
        delayed.push({ id, body });
        return { txHash: `0x${signed.length.toString(16).padStart(64, '0')}` };
      }
      const r = await env.relayer.submit(id, body);
      if (mode === 'lost') throw new Error('response lost');
      return r;
    },
  };
  const deps = (): HopDeps =>
    env.deps({
      store,
      relayer,
      addrs: {
        next: () => env.addrs.next(),
        withSecretAt: async (i, fn) => {
          if (ctl.crashSign) {
            ctl.crashSign = false;
            throw new Error('crash before sign');
          }
          return env.addrs.withSecretAt(i, fn);
        },
      },
    });

  /** Counts one operation; HopErrors and injected faults are expected outcomes, anything else is a violation. */
  async function attempt<T>(kind: OpKind, f: () => Promise<T>): Promise<T | undefined> {
    stats.ops[kind]++;
    try {
      return await f();
    } catch (e) {
      if (e instanceof HopError) stats.hopErrors[e.code] = (stats.hopErrors[e.code] ?? 0) + 1;
      else if (!(e instanceof Error && INJECTED.has(e.message))) viol(`unexpected error in ${kind}: ${String(e)}`);
      return undefined;
    }
  }
  const stored = (): HopPlan | null => {
    const t = raw.get(idPlan);
    if (t === undefined) return null;
    try {
      return parsePlan(t);
    } catch (e) {
      viol(`stored plan does not parse: ${String(e)}`);
      return null;
    }
  };
  const flush = async (): Promise<void> => {
    for (const d of delayed.splice(0)) {
      try {
        await env.relayer.submit(d.id, d.body);
        stats.delayedLanded++;
      } catch {
        stats.delayedDropped++;
      }
    }
  };
  const persist = async (p: HopPlan): Promise<void> => store.save(p);

  const plan0 = await attempt('plan', () => planHops(input, { addrs: env.addrs, rng: env.rng, nowMs: () => env.nowMs }));
  if (plan0 === undefined) {
    viol('planHops failed for a valid input');
    return;
  }
  const idPlan = plan0.id;
  stats.plans++;
  if (dice(2) === 0) await persist(plan0);
  const firstOpen = (p: HopPlan): number => p.legs.findIndex((l) => l.state !== 'confirmed' && l.state !== 'cancelled');

  for (let step = 0; step < 30; step++) {
    const view = stored() ?? plan0;
    if (isComplete(view) || view.legs.every((l) => l.state === 'confirmed' || l.state === 'cancelled')) break;
    if (dice(100) < 30) {
      env.nowMs += (1_300 + dice(600)) * 1000;
      if (dice(2) === 0) await flush();
    }
    const i = Math.max(0, firstOpen(view));
    const leg = must(view.legs[i]);
    const roll = dice(100);
    if (roll < 50) {
      const r = dice(100);
      ctl.relay = r < 60 ? 'ok' : r < 72 ? 'down' : r < 82 ? 'lost' : r < 92 ? 'delayed' : 'rejected';
      const sf = dice(100);
      ctl.save = sf < 85 ? 'none' : sf < 92 ? 'before' : 'after';
      ctl.load = dice(100) < 4;
      ctl.crashSign = dice(100) < 4;
      stats.ops.crash += (ctl.relay === 'ok' ? 0 : 1) + (ctl.save === 'none' ? 0 : 1) + (ctl.load ? 1 : 0) + (ctl.crashSign ? 1 : 0);
      env.nowMs = Math.max(env.nowMs, leg.dueAtMs) + dice(1000);
      await attempt('run', () => runHopLeg(dice(4) === 0 ? plan0 : view, i, deps()));
      ctl.relay = 'ok';
      ctl.save = 'none';
      ctl.load = false;
      ctl.crashSign = false;
    } else if (roll < 58) {
      env.nowMs = Math.max(env.nowMs, leg.dueAtMs);
      await Promise.all([0, 1, 2].map(() => attempt('run', () => runHopLeg(view, i, deps()))));
    } else if (roll < 70) {
      await attempt('resumeLeg', () => resumeLeg(view, i, deps()));
    } else if (roll < 80) {
      await attempt('resumePlan', () => resumePlan(idPlan, deps()));
    } else if (roll < 88) {
      stats.ops.restart++;
      store = newStore();
    } else if (roll < 94) {
      const f = await attempt('fail', async () => persist(reduce(view, { type: 'fail', leg: i })));
      if (f !== undefined || dice(2) === 0) {
        const v2 = stored() ?? view;
        await attempt('retry', async () => persist(reduce(v2, { type: 'retry', leg: i })));
      }
    } else if (wantCancel) {
      let p = view;
      for (let j = i; j < p.legs.length; j++) {
        const st = must(p.legs[j]).state;
        if (st === 'planned' || st === 'waiting' || st === 'due') {
          stats.ops.cancel++;
          p = reduce(p, { type: 'cancel', leg: j });
        }
      }
      await attempt('cancel', async () => persist(p));
      stats.ops.cancel--; // the persist above is part of the same cancel operation
    }
  }

  // Heal: healthy store, honest relayer, clock past every order window; resume and finish what can be finished.
  ctl.relay = 'ok';
  ctl.save = 'none';
  ctl.load = false;
  ctl.crashSign = false;
  stats.ops.restart++;
  store = newStore();
  await flush();
  for (let g = 0; g < 6 * hops + 8; g++) {
    env.nowMs += 1_300_000;
    const p = await attempt('resumePlan', () => resumePlan(idPlan, deps()));
    const v = p ?? stored() ?? plan0;
    if (v.legs.some((l) => l.state === 'cancelled') || isComplete(v)) break;
    const i = v.legs.findIndex((l) => l.state !== 'confirmed');
    const leg = must(v.legs[i]);
    if (leg.state === 'failed') {
      await attempt('retry', async () => persist(reduce(v, { type: 'retry', leg: i })));
    } else if (leg.state === 'waiting' || leg.state === 'due') {
      env.nowMs = Math.max(env.nowMs, leg.dueAtMs);
      await attempt('run', () => runHopLeg(v, i, deps()));
    }
  }

  // ---- invariants -------------------------------------------------------------------------
  const fin = stored();
  if (fin === null) {
    if (signed.length > 0 || env.usedNonces.size > 0) viol('orders were signed but no plan is stored (persist-before-sign broken)');
    return;
  }
  const again = await attempt('resumePlan', () => resumePlan(idPlan, { ...deps(), store: newStore() }));
  if (again === undefined || again === null) viol('stored plan does not resume');

  // no duplicate financial effects: at most one used nonce per leg owner, ledger has exactly 2 entries per landed sweep
  const perOwner = new Map<string, number>();
  for (const k of env.usedNonces) perOwner.set(k.split(':')[0] as string, (perOwner.get(k.split(':')[0] as string) ?? 0) + 1);
  for (const [o, n] of perOwner) if (n > 1) viol(`owner ${o} has ${n} used nonces`);
  stats.landedSweeps += env.usedNonces.size;
  if (env.ledger.length !== 1 + 2 * env.usedNonces.size) viol('ledger size does not match landed sweeps');
  // conservation, and funds sit at one address at most (besides the fee address)
  let sum = 0n;
  const holders: string[] = [];
  for (const [a, b] of env.balances) {
    sum += b;
    if (b > 0n && a !== env.feeTo) holders.push(a);
  }
  if (sum !== balance) viol(`conservation broken: ${sum} != ${balance}`);
  if (holders.length > 1) viol(`funds split over ${holders.length} addresses`);
  // persist-before-sign: every order that was ever signed is recorded on its leg (current nonce or attempts)
  for (const b of signed) {
    const l = fin.legs.find((x) => x.from === b.order.owner);
    const known = l !== undefined && (l.nonce === BigInt(b.order.nonce) || (l.attempts ?? []).some((a) => a.nonce === BigInt(b.order.nonce)));
    if (!known) viol(`signed order for ${b.order.owner} (nonce ${b.order.nonce}) is not in the stored plan`);
  }
  // leg state matches chain: a leg whose order landed is confirmed, a confirmed leg has a landed order
  for (const l of fin.legs) {
    const nonces = [...(l.attempts ?? []).map((a) => a.nonce), ...(l.nonce === undefined ? [] : [l.nonce])];
    const landed = nonces.some((n) => env.usedNonces.has(`${l.from}:${n}`));
    if (landed && l.state !== 'confirmed') viol(`leg ${l.index} order landed on chain but leg is ${l.state}`);
    if (l.state === 'confirmed' && !landed) viol(`leg ${l.index} confirmed without a landed order`);
  }
  const cancelled = fin.legs.some((l) => l.state === 'cancelled');
  if (cancelled) stats.cancelled++;
  if (!cancelled) {
    if (!isComplete(fin)) viol(`plan did not complete after healing (${fin.legs.map((l) => l.state).join(',')})`);
    else {
      stats.completed++;
      let a = balance;
      let fees = 0n;
      for (let j = 0; j < hops; j++) {
        const f = (a * feeBps) / BPS;
        fees += f;
        a -= f;
      }
      if ((env.balances.get(must(fin.legs[hops - 1]).to) ?? 0n) !== a) viol('final balance differs from oracle');
      if ((env.balances.get(env.feeTo) ?? 0n) !== fees) viol('fee total differs from oracle');
    }
  }
}

describe('hops stress campaign: model-level endurance (SimEnv)', () => {
  it(`${MODE}: >= ${MODEL_TARGET_OPS} lifecycle operations, invariants after every plan, bounded heap`, async () => {
    const stats = newStats();
    const t0 = performance.now();
    let next = 0;
    let heapBefore = -1;
    while (totalOps(stats) < MODEL_TARGET_OPS) {
      const batch: Promise<void>[] = [];
      for (let k = 0; k < MODEL_PARALLEL; k++) batch.push(drivePlan(next++, stats));
      await Promise.all(batch);
      if (heapBefore < 0 && totalOps(stats) >= WARMUP_OPS) heapBefore = heapUsed();
    }
    const seconds = (performance.now() - t0) / 1000;
    if (heapBefore < 0) heapBefore = heapUsed();
    const heapAfter = heapUsed();
    const report = {
      mode: MODE, seed: SEED, seconds: Math.round(seconds * 100) / 100, totalOps: totalOps(stats), opsPerSecond: Math.round(totalOps(stats) / seconds),
      heapBeforeMiB: mib(heapBefore), heapAfterMiB: mib(heapAfter), rssMiB: mib(process.memoryUsage().rss), ops: stats.ops,
      plans: stats.plans, completed: stats.completed, cancelled: stats.cancelled, signedOrders: stats.signedOrders, landedSweeps: stats.landedSweeps,
      delayedLanded: stats.delayedLanded, delayedDropped: stats.delayedDropped, storeFaults: stats.storeFaults, hopErrors: stats.hopErrors,
    };
    process.stdout.write(`[hops-stress-model] ${JSON.stringify(report)}\n`);
    expect(stats.violations).toEqual([]);
    expect(totalOps(stats)).toBeGreaterThanOrEqual(MODEL_TARGET_OPS);
    expect(stats.completed).toBeGreaterThan(0);
    expect(stats.cancelled).toBeGreaterThan(0);
    expect(heapAfter - heapBefore).toBeLessThan(HEAP_BOUND);
  }, FULL ? 3_600_000 : 40_000);
});

// ---------------------------------------------------------------------------------------------
// B. Real-contract bounded workload on anvil
// ---------------------------------------------------------------------------------------------

describe.runIf(mustRun)('hops stress anvil prerequisites (REQUIRE_ANVIL=1 must not skip)', () => {
  it('anvil binary and forge artifacts exist', () => {
    expect(available).toBe(true);
  });
});

const DEPLOYER_KEY: Hex = `0x${'d7'.repeat(32)}`;
const ETH = '0x56bc75e2d63100000';
const ANVIL_PLANS = FULL ? 30 : 3;

describe.skipIf(!available)('hops stress campaign: real-contract workload on anvil', () => {
  let proc: ChildProcess | undefined;
  let url = '';
  let pub: PublicClient;
  let token: Address;
  let sweepRelayer: Address;
  let clockMs = 0;
  const arts = { sweepRelayer: artifact(ARTIFACTS.sweepRelayer), token: artifact(ARTIFACTS.token) } as const satisfies Record<string, Artifact>;
  const relayers: TestRelayer[] = [
    { id: 'rly-a', hotKey: `0x${'c1'.repeat(32)}`, feeTo: getAddress('0x00000000000000000000000000000000000ca001'), feeBps: 25n, quoteTtlMs: 60_000, loseResponse: false, down: false },
    { id: 'rly-b', hotKey: `0x${'c2'.repeat(32)}`, feeTo: getAddress('0x00000000000000000000000000000000000cb001'), feeBps: 50n, quoteTtlMs: 60_000, loseResponse: false, down: false },
    { id: 'rly-c', hotKey: `0x${'c3'.repeat(32)}`, feeTo: getAddress('0x00000000000000000000000000000000000cc001'), feeBps: 120n, quoteTtlMs: 60_000, loseResponse: false, down: false },
  ];
  const txLog: SubmittedTx[] = [];
  const quoteLog: { relayerId: string; req: object }[] = [];
  const withheld: SweepSubmission[] = [];
  const replays: { hash: Hex; owner: Address; kind: string }[] = [];
  const mints: Hex[] = [];

  const bal = (a: Address): Promise<bigint> => pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [a] });
  const allowance = (o: Address, s: Address): Promise<bigint> => pub.readContract({ address: token, abi: ERC20, functionName: 'allowance', args: [o, s] });

  async function warpTo(ms: number): Promise<void> {
    const latest = await pub.getBlock();
    const target = BigInt(Math.ceil(ms / 1000));
    const ts = target > latest.timestamp ? target : latest.timestamp + 1n;
    await rpc(url, 'evm_setNextBlockTimestamp', [Number(ts)]);
    await rpc(url, 'evm_mine');
    clockMs = Math.max(ms, Number(ts) * 1000);
  }
  async function deploy(art: Artifact, args: readonly unknown[] = []): Promise<Address> {
    const w = createWalletClient({ account: privateKeyToAccount(DEPLOYER_KEY), transport: http(url) });
    const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args, chain: null });
    const r = await pub.waitForTransactionReceipt({ hash });
    expect(r.status).toBe('success');
    const at = getAddress(must(r.contractAddress));
    expect(codeMatchesArtifact(must(await pub.getCode({ address: at })), art)).toBe(true);
    return at;
  }
  async function mint(to: Address, amount: bigint): Promise<void> {
    const w = createWalletClient({ account: privateKeyToAccount(DEPLOYER_KEY), transport: http(url) });
    const hash = await w.writeContract({ address: token, abi: ERC20, functionName: 'mint', args: [to, amount], chain: null });
    mints.push(hash);
    expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
  }
  const relayerClient = (): RelayerClient =>
    anvilRelayerClient({ url, sweepRelayer: () => sweepRelayer, abi: arts.sweepRelayer.abi, relayers, clockMs: () => clockMs, log: txLog, quotes: quoteLog, withheld });
  const deps = (env: SimEnv): HopDeps =>
    env.deps({ relayer: relayerClient(), chain: anvilChainReader(pub, () => sweepRelayer, arts.sweepRelayer.abi), wallClockMs: () => clockMs, sweepRelayer });
  const relayerOf = (id: string): TestRelayer => must(relayers.find((r) => r.id === id));

  beforeAll(async () => {
    const a = await startAnvil();
    proc = a.proc;
    url = a.url;
    pub = publicClient(url);
    expect(await pub.getChainId()).toBe(CHAIN_ID);
    for (const k of [DEPLOYER_KEY, ...relayers.map((r) => r.hotKey)]) await rpc(url, 'anvil_setBalance', [privateKeyToAccount(k).address, ETH]);
    sweepRelayer = await deploy(arts.sweepRelayer);
    token = await deploy(arts.token, [6]);
    clockMs = Number((await pub.getBlock()).timestamp) * 1000;
  }, 60_000);
  afterAll(() => {
    proc?.kill('SIGKILL');
  });

  /** Sends a withheld or already-landed order again from the relayer's hot key; the contract must revert it. */
  async function replay(rel: TestRelayer, body: SweepSubmission, kind: string): Promise<void> {
    const hash = await sendSweep(url, sweepRelayer, arts.sweepRelayer.abi, rel.hotKey, body);
    replays.push({ hash, owner: getAddress(body.order.owner), kind });
  }

  it(`${MODE}: ${ANVIL_PLANS} plans, injected lost responses and relayer-down legs, recovery after deadline + skew, exact oracle`, async () => {
    const t0 = performance.now();
    const dice = makeDice(`${SEED}:anvil`);
    const expectedFeesByAddr = new Map<Address, bigint>(relayers.map((r) => [r.feeTo, 0n]));
    const owners: Address[] = [];
    const finals: { to: Address; amount: bigint }[] = [];
    const swept: { owner: Address; destination: Address; amount: bigint; fee: bigint }[] = [];
    let minted = 0n;
    let injected = { lost: 0, down: 0 };

    for (let p = 0; p < ANVIL_PLANS; p++) {
      const env = new SimEnv(`${SEED}:anvil-env:${p}`);
      const s1 = await env.addrs.next();
      const balance = BigInt(1_000_000 + dice(9_000_000)) * BigInt(1 + dice(1000));
      await mint(s1.address, balance);
      minted += balance;
      const hops = FULL ? (2 + (p % 2) as 2 | 3) : 2;
      const rc = relayerClient();
      const input: HopPlanInput = {
        chainId: CHAIN_ID, token, source: s1.address, sourceIndex: s1.index, sourceBalance: balance, hops,
        delay: { minMs: 60_000, maxMs: H / 4, maxTotalMs: 7 * 24 * H },
        finalDestination: { kind: 'self-derived' },
        relayers: relayers.map((r) => ({ id: r.id, url: `http://127.0.0.1/${r.id}` })),
        relayerSelection: 'rotate',
        quotes: (_l, amountIn) => rc.quote('rly-a', { chainId: CHAIN_ID, token, amount: String(amountIn) }),
        maxTotalFeeBps: 500, ackWeak: true, handoff: 'none', tokenSupportsPermit: true,
      };
      let plan = await planHops(input, { addrs: env.addrs, rng: env.rng, nowMs: () => clockMs });
      const d = deps(env);
      const scenario = p % 4; // 0 clean, 1 lost response, 2 relayer down, 3 lost on first leg and down on last
      const injectAt = (i: number): 'lost' | 'down' | 'none' => {
        if (scenario === 1 && i === 0) return 'lost';
        if (scenario === 2 && i === hops - 1) return 'down';
        if (scenario === 3 && i === 0) return 'lost';
        if (scenario === 3 && i === hops - 1) return 'down';
        return 'none';
      };

      for (let i = 0; i < hops; i++) {
        const leg = must(plan.legs[i]);
        const rel = relayerOf(leg.relayerId);
        await warpTo(leg.dueAtMs);
        const inj = injectAt(i);
        if (inj === 'lost') {
          rel.loseResponse = true;
          const before = txLog.length;
          await expect(runHopLeg(plan, i, d)).rejects.toThrow('response lost');
          rel.loseResponse = false;
          injected = { ...injected, lost: injected.lost + 1 };
          expect(txLog.length).toBe(before + 1);
          await pub.waitForTransactionReceipt({ hash: must(txLog[txLog.length - 1]).hash });
          plan = must(await resumePlan(plan.id, d));
          expect(must(plan.legs[i]).state).toBe('confirmed');
          // The landed order is sent again by the relayer: the contract refuses the replay.
          await replay(rel, must(txLog[txLog.length - 1]).body, 'replay-landed');
        } else if (inj === 'down') {
          rel.down = true;
          await expect(runHopLeg(plan, i, d)).rejects.toThrow('relayer unavailable');
          rel.down = false;
          injected = { ...injected, down: injected.down + 1 };
          const st = must(must(await env.store.load(plan.id)).legs[i]);
          expect(st.state).toBe('signing');
          const deadline = must(st.deadlineS);
          // Inside deadline + skew the executor leaves the leg alone.
          plan = must(await resumePlan(plan.id, d));
          expect(must(plan.legs[i]).state).toBe('signing');
          await warpTo(Number(deadline + BigInt(DEADLINE_SKEW_S) + 2n) * 1000);
          plan = must(await resumePlan(plan.id, d));
          expect(must(plan.legs[i]).state).toBe('due');
          // The withheld order is past its deadline now; the relayer sending it late must revert.
          await replay(rel, must(withheld.find((b) => getAddress(b.order.owner) === leg.from)), 'replay-withheld');
          plan = await runHopLeg(plan, i, d);
          await pub.waitForTransactionReceipt({ hash: must(must(plan.legs[i]).txHash) });
          plan = await resumeLeg(plan, i, d);
        } else {
          plan = await runHopLeg(plan, i, d);
          await pub.waitForTransactionReceipt({ hash: must(must(plan.legs[i]).txHash) });
          plan = await resumeLeg(plan, i, d);
        }
        expect(must(plan.legs[i]).state).toBe('confirmed');
      }
      expect(isComplete(plan)).toBe(true);
      const again = must(await resumePlan(plan.id, d));
      expect(isComplete(again)).toBe(true);

      // Oracle: every hop sweeps the full balance and pays floor(balance * bps / 10_000) to its relayer's fee address.
      let a = balance;
      for (const leg of plan.legs) {
        const rel = relayerOf(leg.relayerId);
        const fee = (a * rel.feeBps) / BPS;
        swept.push({ owner: leg.from, destination: leg.to, amount: a, fee });
        expectedFeesByAddr.set(rel.feeTo, (expectedFeesByAddr.get(rel.feeTo) ?? 0n) + fee);
        owners.push(leg.from);
        a -= fee;
      }
      finals.push({ to: must(plan.legs[hops - 1]).to, amount: a });
      expect(await bal(must(plan.legs[hops - 1]).to)).toBe(a);
      for (const leg of plan.legs) {
        expect(await bal(leg.from)).toBe(0n);
        expect(await allowance(leg.from, sweepRelayer)).toBe(0n);
      }
    }

    // Receipts: exactly one successful Swept per leg owner, reverts only for injected replays.
    let reverted = 0;
    const okByOwner = new Map<Address, number>();
    for (const t of txLog) {
      const r = await pub.waitForTransactionReceipt({ hash: t.hash });
      const owner = getAddress(t.body.order.owner);
      if (r.status === 'success') {
        okByOwner.set(owner, (okByOwner.get(owner) ?? 0) + 1);
        const ev = sweptEvents(r, arts.sweepRelayer.abi);
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ token, owner, destination: getAddress(t.body.order.destination), amount: BigInt(t.body.order.amount), fee: BigInt(t.body.order.fee) });
      } else {
        reverted++;
      }
    }
    for (const t of replays) {
      const r = await pub.waitForTransactionReceipt({ hash: t.hash });
      if (r.status === 'success') okByOwner.set(t.owner, (okByOwner.get(t.owner) ?? 0) + 1);
      else reverted++;
      expect(sweptEvents(r, arts.sweepRelayer.abi)).toHaveLength(r.status === 'success' ? 1 : 0);
    }
    for (const o of owners) expect(okByOwner.get(o)).toBe(1);
    expect(reverted).toBe(replays.length);
    expect(replays.length).toBeGreaterThan(0);
    // Every landed sweep equals the oracle; fee addresses received exactly the sum; value is conserved.
    const landed = txLog.filter((t) => owners.includes(getAddress(t.body.order.owner)));
    for (const s of swept) {
      const hit = landed.find((t) => getAddress(t.body.order.owner) === s.owner);
      expect(hit?.body.order).toMatchObject({ destination: s.destination, amount: s.amount.toString(), fee: s.fee.toString() });
    }
    let feeSum = 0n;
    for (const [addr, exp] of expectedFeesByAddr) {
      expect(await bal(addr)).toBe(exp);
      feeSum += exp;
    }
    let finalSum = 0n;
    for (const f of finals) finalSum += f.amount;
    expect(finalSum + feeSum).toBe(minted);

    const totalTxs = mints.length + txLog.length + replays.length;
    const report = {
      mode: MODE, seed: SEED, plans: ANVIL_PLANS, legs: owners.length, totalTxs, mintTxs: mints.length, sweepTxs: txLog.length, replayTxs: replays.length,
      revertedTxs: reverted, injected, quotes: quoteLog.length, wallSeconds: Math.round((performance.now() - t0) / 10) / 100,
    };
    process.stdout.write(`[hops-stress-anvil] ${JSON.stringify(report)}\n`);
  }, FULL ? 3_600_000 : 120_000);
});
