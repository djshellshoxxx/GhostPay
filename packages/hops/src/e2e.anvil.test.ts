import { getAddress, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SWEEP_DOMAIN_NAME, SWEEP_DOMAIN_VERSION, SWEEP_TYPES, buildPermitTypedData, buildSweepTypedData,
} from '@ghostpay/chain-adapters';
import { unsafeRevealSecret } from '@ghostpay/core-crypto';
import { CrashError, Rig, aesSealer, anvilOk, artifactsOk, requireAnvil, revertName } from './anvil.testutil.js';
import { resumeLeg, resumePlan, runHopLeg } from './execute.js';
import { DELAY } from './helpers.testutil.js';
import { isComplete, reduce } from './machine.js';
import { planHops, previewCost } from './plan.js';
import { createMemoryPlanStore, createSealedPlanStore, serializePlan } from './store.js';
import { SimEnv } from './stub.testutil.js';
import type { HopDeps, HopLeg, HopPlan, HopPlanInput, PlanStore, SweepSubmission } from './types.js';

// Spec docs/remote/privacy-specs/hops.md section 8 test 3 and 9 acceptance 2 and 5.
// Real compiled GhostPaySweepRelayer + PermitToken (ERC-2612) on a local anvil (chain 31337), two relayer keys, hop keys from a seeded
// address source, a controllable wall clock kept aligned with chain time. Bytecode comes from `forge build` in packages/contracts.
// Limits (see DEVIATIONS.md): anvil is not mainnet or a public testnet, the token is a mock, relayer keys are local, the router
// step `P -> Router -> S1` is replaced by a direct mint to S1, and nothing here says anything about unlinkability or anonymity.
const available = anvilOk && artifactsOk;

describe('hops anvil e2e prerequisites', () => {
  it('has anvil and the forge artifacts when REQUIRE_ANVIL=1', () => {
    if (requireAnvil) expect({ anvil: anvilOk, artifacts: artifactsOk }, 'run `forge build` in packages/contracts and set ANVIL_BIN').toEqual({ anvil: true, artifacts: true });
  });
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { return (e as { code?: string }).code ?? (e as Error).message; }
  return 'none';
};
const errOf = async (p: Promise<unknown>): Promise<unknown> => {
  try { await p; } catch (e) { return e; }
  return undefined;
};

interface ScenarioOpts {
  balance?: bigint;
  hops?: 1 | 2 | 3 | 4;
  bps?: { a: bigint; b: bigint };
  minFee?: bigint;
  token?: Address;
  input?: Partial<HopPlanInput>;
}

interface Scenario {
  readonly seed: string;
  readonly env: SimEnv;
  readonly s1: { readonly index: number; readonly address: Address };
  readonly input: HopPlanInput;
  readonly blobs: Map<string, Uint8Array>;
  /** Serialised plan at every save: exactly what reached storage. */
  readonly saved: string[];
  plan: HopPlan;
  store: PlanStore;
  deps(over?: Partial<HopDeps>): HopDeps;
  /** Simulates a process restart: a new store instance over the same persisted bytes; in-memory plan objects are dropped. */
  restart(): void;
}

describe.skipIf(!available)('hops e2e on anvil: real GhostPaySweepRelayer, mock PermitToken, two relayer keys (testnet-only, weak mode)', () => {
  let rig: Rig;

  beforeAll(async () => {
    rig = await Rig.start();
  }, 90_000);

  afterAll(() => {
    // beforeAll may have failed before assigning rig: do not add a TypeError on top of the real start error.
    (rig as Rig | undefined)?.stop();
  });

  /** Fresh seeded scenario: S1 funded by mint (stands in for `P -> Router -> S1`), plan made, plan saved. */
  async function scenario(seed: string, o: ScenarioOpts = {}): Promise<Scenario> {
    const balance = o.balance ?? 1_000_000_000n;
    const token = o.token ?? rig.token;
    rig.resetFor(seed, o.bps);
    for (const id of ['a', 'b']) rig.policy(id).minFee = o.minFee ?? 0n;
    await rig.syncClock();
    const env = new SimEnv(seed);
    const s1 = await env.addrs.next();
    await rig.mint(s1.address, balance, token === rig.plainToken ? 'plain' : 'permit');
    const blobs = new Map<string, Uint8Array>();
    const saved: string[] = [];
    let restarts = 0;
    const mkStore = (): PlanStore => {
      const inner = createSealedPlanStore(
        { put: (k, v) => { blobs.set(k, v); return Promise.resolve(); }, get: (k) => Promise.resolve(blobs.get(k) ?? null) },
        aesSealer(seed, `${seed}:iv:${restarts++}`),
      );
      return { save: async (p) => { saved.push(serializePlan(p)); await inner.save(p); }, load: (id) => inner.load(id) };
    };
    const input: HopPlanInput = {
      chainId: rig.chainId,
      token,
      source: s1.address,
      sourceIndex: s1.index,
      sourceBalance: balance,
      hops: o.hops ?? 3,
      delay: DELAY,
      finalDestination: { kind: 'self-derived' },
      relayers: [{ id: 'a', url: 'http://relayer-a.local' }, { id: 'b', url: 'http://relayer-b.local' }],
      relayerSelection: 'rotate',
      quotes: (_leg, amountIn) => rig.relayer.quote('a', { chainId: rig.chainId, token, amount: String(amountIn) }),
      maxTotalFeeBps: 500,
      ackWeak: true,
      handoff: 'none',
      tokenSupportsPermit: await rig.supportsPermit(token),
      ...o.input,
    };
    const plan = await planHops(input, { addrs: env.addrs, rng: env.rng, nowMs: () => rig.nowMs });
    const sc: Scenario = {
      seed, env, s1, input, blobs, saved, plan,
      store: mkStore(),
      deps: (over = {}) => env.deps({
        relayer: rig.relayer,
        chain: rig.chainReader(),
        store: sc.store,
        wallClockMs: () => rig.nowMs,
        sweepRelayer: rig.sweepRelayer,
        ...over,
      }),
      restart: () => { sc.store = mkStore(); },
    };
    await sc.store.save(plan);
    return sc;
  }

  const leg = (p: HopPlan, i: number): HopLeg => p.legs[i] as HopLeg;

  /** Waits (clock + chain) until leg `i` is due, then runs it; the plan returned is `submitted`. */
  async function runDue(sc: Scenario, i: number): Promise<HopPlan> {
    await rig.advanceTo(Math.max(rig.nowMs, leg(sc.plan, i).dueAtMs));
    sc.plan = await runHopLeg(sc.plan, i, sc.deps());
    return sc.plan;
  }

  /** Reads `nonceUsed` on the real contract and confirms the leg (what the app does on its next unlock tick). */
  async function confirm(sc: Scenario, i: number): Promise<HopPlan> {
    sc.plan = await resumeLeg(sc.plan, i, sc.deps());
    return sc.plan;
  }

  async function runAll(sc: Scenario): Promise<number[]> {
    const confirmedAt: number[] = [];
    for (let i = 0; i < sc.plan.legs.length; i++) {
      await runDue(sc, i);
      await confirm(sc, i);
      confirmedAt.push(rig.nowMs);
    }
    return confirmedAt;
  }

  const swept = async (p: HopPlan): ReturnType<Rig['sweptLogs']> => {
    const owners = new Set(p.legs.map((l) => l.from));
    return (await rig.sweptLogs()).filter((l) => owners.has(l.owner));
  };

  /** Signs a sweep + permit with a viem account (not a hop key) for orders the hops package would refuse to build. */
  async function viemOrder(o: { amount: bigint; fee: bigint; destination: Address; feeTo: Address; deadline: bigint; nonce: bigint }): Promise<SweepSubmission> {
    const owner = rig.owner;
    const message = { token: rig.token, owner: owner.address, ...o };
    const signature = await owner.signTypedData({
      domain: { name: SWEEP_DOMAIN_NAME, version: SWEEP_DOMAIN_VERSION, chainId: rig.chainId, verifyingContract: rig.sweepRelayer },
      types: SWEEP_TYPES,
      primaryType: 'Sweep',
      message,
    });
    const ptd = await buildPermitTypedData({
      chainId: rig.chainId, token: rig.token, owner: owner.address, spender: rig.sweepRelayer, value: o.amount, deadline: o.deadline, reader: rig.chainReader().permitReader,
    });
    const ps = await owner.signTypedData(ptd);
    return {
      chainId: rig.chainId,
      order: { token: rig.token, owner: owner.address, destination: o.destination, feeTo: o.feeTo, amount: o.amount.toString(), fee: o.fee.toString(), deadline: o.deadline.toString(), nonce: o.nonce.toString() },
      signature,
      permit: { value: o.amount.toString(), deadline: o.deadline.toString(), v: parseInt(ps.slice(130, 132), 16), r: ps.slice(0, 66) as Hex, s: `0x${ps.slice(66, 130)}` },
    };
  }

  const ladder = (start: bigint, bpsPerLeg: readonly bigint[]): { amountIn: bigint; fee: bigint }[] => {
    const out: { amountIn: bigint; fee: bigint }[] = [];
    let a = start;
    for (const b of bpsPerLeg) {
      const fee = (a * b) / 10_000n;
      out.push({ amountIn: a, fee });
      a -= fee;
    }
    return out;
  };

  it('3-leg delayed forwarding, two relayer keys, real contract: balances, per-leg fees, Swept events, nonces, gasless hop addresses (acceptance 2 and 5)', async () => {
    const sc = await scenario('e2e-happy');
    const { plan } = sc;
    const src = sc.s1.address;

    // Plan shape: three sweeps S1 -> S2 -> S3 -> D, one-use addresses, rotation across the two relayer keys.
    expect(plan.legs).toHaveLength(3);
    expect(new Set([src, ...plan.legs.map((l) => l.to)]).size).toBe(4);
    expect(plan.legs.map((l, i) => l.from === (i === 0 ? src : leg(plan, i - 1).to))).toEqual([true, true, true]);
    expect(plan.legs[1]?.relayerId).not.toBe(plan.legs[0]?.relayerId);
    expect(plan.legs[2]?.relayerId).not.toBe(plan.legs[1]?.relayerId);
    expect(new Set(plan.legs.map((l) => l.relayerId))).toEqual(new Set(['a', 'b']));
    // Deterministic: the same seed and clock rebuild the identical plan.
    const envB = new SimEnv('e2e-happy');
    const s1B = await envB.addrs.next();
    const planB = await planHops({ ...sc.input, source: s1B.address, sourceIndex: s1B.index }, { addrs: envB.addrs, rng: envB.rng, nowMs: () => plan.createdAtMs });
    expect(planB).toEqual(plan);
    // Hop addresses are fresh: no token, no native gas, never sent a transaction.
    for (const a of [src, ...plan.legs.map((l) => l.to)]) {
      expect(await rig.nativeBalance(a)).toBe(0n);
      expect(await rig.txCount(a)).toBe(0);
    }
    for (const l of plan.legs) expect(await rig.balanceOf(l.to)).toBe(0n);
    expect(await rig.balanceOf(src)).toBe(1_000_000_000n);

    // Controllable clock: nothing runs before the drawn due time, and nothing is persisted by the refusal.
    const savedBefore = sc.saved.length;
    await rig.advanceTo(leg(plan, 0).dueAtMs - 1_000);
    expect(await codeOf(runHopLeg(plan, 0, sc.deps()))).toBe('NOT_DUE');
    expect(await codeOf(runHopLeg(plan, 2, sc.deps()))).toBe('NOT_DUE');
    expect(sc.saved).toHaveLength(savedBefore);
    expect(rig.submitCalls).toBe(0);

    const quotesBeforeRun = rig.quoteLog.length;
    const confirmedAt = await runAll(sc);
    const done = sc.plan;
    expect(isComplete(done)).toBe(true);

    // Later legs became due `confirmedAt + drawn delay` (not earlier), so the wait is part of the plan and not of any pre-signed order.
    for (const i of [1, 2]) {
      expect(plan.legs[i]?.delayMs).toBeGreaterThanOrEqual(DELAY.minMs);
      expect(leg(done, i).dueAtMs).toBe((confirmedAt[i - 1] as number) + leg(done, i).delayMs);
    }

    // Balances on the real token: everything moved, final = ladder, fee recipients hold exactly the fees.
    const expected = ladder(1_000_000_000n, [50n, 50n, 50n]);
    const finalAmount = (expected[2] as { amountIn: bigint; fee: bigint }).amountIn - (expected[2] as { amountIn: bigint; fee: bigint }).fee;
    expect(await rig.balanceOf(src)).toBe(0n);
    expect(await rig.balanceOf(leg(done, 0).to)).toBe(0n);
    expect(await rig.balanceOf(leg(done, 1).to)).toBe(0n);
    expect(await rig.balanceOf(leg(done, 2).to)).toBe(finalAmount);
    const feeOf = (id: string): bigint => expected.reduce((s, e, i) => (leg(done, i).relayerId === id ? s + e.fee : s), 0n);
    expect(await rig.balanceOf(rig.policy('a').feeTo)).toBe(feeOf('a'));
    expect(await rig.balanceOf(rig.policy('b').feeTo)).toBe(feeOf('b'));
    expect(finalAmount + feeOf('a') + feeOf('b')).toBe(1_000_000_000n);

    // Per-leg fee: the contract's own Swept events, <= 300 bps, and the preview matches measured fees within 1 base unit (acceptance 5).
    const logs = await swept(done);
    expect(logs).toHaveLength(3);
    const preview = previewCost(plan);
    for (const [i, l] of logs.entries()) {
      const e = expected[i] as { amountIn: bigint; fee: bigint };
      expect(l).toMatchObject({ token: rig.token, owner: leg(done, i).from, destination: leg(done, i).to, amount: e.amountIn, fee: e.fee });
      expect(l.fee * 10_000n).toBeLessThanOrEqual(l.amount * 300n);
      const diff = l.fee - (preview.perLeg[i] as { fee: bigint }).fee;
      expect(diff >= -1n && diff <= 1n).toBe(true);
    }
    // Chain order, and each leg was mined by its assigned relayer key (two distinct local keys), not by the hop address (gasless).
    expect(logs.map((l) => l.owner)).toEqual(done.legs.map((l) => l.from));
    for (const [i, l] of done.legs.entries()) {
      const receipt = await rig.pub.getTransactionReceipt({ hash: l.txHash as Hex });
      expect(receipt.status).toBe('success');
      expect(getAddress(receipt.from)).toBe(rig.policy(l.relayerId).account.address);
      expect(receipt.transactionHash).toBe(logs[i]?.txHash);
      expect(receipt.blockNumber).toBeGreaterThan(0n);
    }
    expect(new Set(done.legs.map((l) => rig.policy(l.relayerId).account.address)).size).toBe(2);
    for (const a of [src, ...done.legs.map((l) => l.to)]) {
      expect(await rig.nativeBalance(a)).toBe(0n);
      expect(await rig.txCount(a)).toBe(0);
    }

    // Unique single-use nonces, all consumed on the real contract; permit consumed once; relayer allowance fully used.
    const nonces = rig.mined.map((m) => m.body.order.nonce);
    expect(new Set(nonces).size).toBe(3);
    for (const [i, l] of done.legs.entries()) {
      expect(l.nonce?.toString()).toBe(nonces[i]);
      expect(await rig.nonceUsedOnChain(l.from, l.nonce as bigint)).toBe(true);
      expect(await rig.permitNonce(l.from)).toBe(1n);
      expect(await rig.allowance(l.from)).toBe(0n);
    }

    // HOP-REQ-6 / HOP-RLY-1: fresh quote per leg at due time from that leg's relayer, for the amount on chain; deadline <= 900 s.
    const runQuotes = rig.quoteLog.slice(quotesBeforeRun);
    expect(runQuotes.map((q) => [q.relayerId, q.req.amount])).toEqual(done.legs.map((l, i) => [l.relayerId, (expected[i] as { amountIn: bigint }).amountIn.toString()]));
    for (const m of rig.mined) {
      const block = await rig.pub.getBlock({ blockNumber: (await rig.pub.getTransactionReceipt({ hash: m.txHash })).blockNumber });
      expect(block.timestamp).toBeLessThanOrEqual(BigInt(m.body.order.deadline));
      expect(BigInt(m.body.order.deadline) - block.timestamp).toBeLessThanOrEqual(900n);
    }

    // HOP-REQ-7 / HOP-REQ-9: no signature, permit part or key ever reached storage; every hop key was zeroised after use.
    const everySaved = sc.saved.join('\n');
    for (const m of rig.mined) for (const secretish of [m.body.signature, m.body.permit.r, m.body.permit.s]) expect(everySaved).not.toContain(secretish.slice(2));
    for (const k of sc.env.keys) expect(everySaved).not.toContain(Buffer.from(unsafeRevealSecret(k)).toString('hex'));
    expect(sc.env.zeroized).toHaveLength(3);
    expect(sc.env.zeroized.every(Boolean)).toBe(true);
  });

  it('relayers price differently: each leg pays the fee its relayer quoted at due time (<= 300 bps), recipients and final amount add up', async () => {
    const sc = await scenario('e2e-priced', { bps: { a: 50n, b: 120n }, hops: 3 });
    await runAll(sc);
    const done = sc.plan;
    expect(isComplete(done)).toBe(true);
    const logs = await swept(done);
    let amt = 1_000_000_000n;
    const byRelayer: Record<string, bigint> = { a: 0n, b: 0n };
    for (const [i, l] of logs.entries()) {
      const bps = rig.policy(leg(done, i).relayerId).bps;
      expect(l.amount).toBe(amt);
      expect(l.fee).toBe((amt * bps) / 10_000n);
      expect(l.fee * 10_000n).toBeLessThanOrEqual(l.amount * 300n);
      byRelayer[leg(done, i).relayerId] = (byRelayer[leg(done, i).relayerId] as bigint) + l.fee;
      amt -= l.fee;
    }
    expect(await rig.balanceOf(leg(done, 2).to)).toBe(amt);
    expect(await rig.balanceOf(rig.policy('a').feeTo)).toBe(byRelayer['a']);
    expect(await rig.balanceOf(rig.policy('b').feeTo)).toBe(byRelayer['b']);
  });

  it('HOP-REQ-3 / HOP-REQ-6: each leg sweeps the whole on-chain balance read at signing, so tokens that arrive after planning leave no residue', async () => {
    const sc = await scenario('e2e-dust', { hops: 2 });
    await rig.mint(sc.s1.address, 777n); // lands after planning: the plan's ladder is now stale by 777 units
    await runAll(sc);
    const logs = await swept(sc.plan);
    expect(logs.map((l) => l.amount)).toEqual([1_000_000_777n, 1_000_000_777n - (1_000_000_777n * 50n) / 10_000n]);
    expect(await rig.balanceOf(sc.s1.address)).toBe(0n);
    expect(await rig.balanceOf(leg(sc.plan, 0).to)).toBe(0n);
    const [first, second] = logs as [(typeof logs)[number], (typeof logs)[number]];
    expect(await rig.balanceOf(leg(sc.plan, 1).to)).toBe(second.amount - second.fee);
    expect(first.amount).not.toBe(leg(sc.plan, 0).expectedAmountIn);
  });

  it('HOP-RLY-1: an expired quote is never used (nothing persisted, signed or sent)', async () => {
    const sc = await scenario('e2e-stale-quote', { hops: 1 });
    await rig.advanceTo(leg(sc.plan, 0).dueAtMs);
    rig.ttlMs = 0;
    const savedBefore = sc.saved.length;
    expect(await codeOf(runHopLeg(sc.plan, 0, sc.deps()))).toBe('QUOTE_STALE');
    expect(sc.saved).toHaveLength(savedBefore);
    expect(rig.submitCalls).toBe(0);
    expect(await rig.balanceOf(sc.s1.address)).toBe(1_000_000_000n);
    rig.ttlMs = 60_000;
    sc.plan = await runHopLeg(sc.plan, 0, sc.deps());
    await confirm(sc, 0);
    expect(isComplete(sc.plan)).toBe(true);
  });

  it('FEE_CAP: 300 bps per leg is the ceiling at plan time and at due time; the contract itself has no cap', async () => {
    // Plan time: 301 bps on any leg is refused, nothing is signed or sent.
    expect(await codeOf(scenario('fee-cap-301', { hops: 1, bps: { a: 301n, b: 301n } }))).toBe('FEE_CAP');
    // Total modelled fee: three legs at the 300 bps ceiling = 873 bps total, above the default 500 bps total cap.
    expect(await codeOf(scenario('fee-cap-total', { hops: 3, bps: { a: 300n, b: 300n } }))).toBe('FEE_CAP');

    // Due time: the quote moved to 301 bps after planning; refused before any state change, signature or tx.
    const sc = await scenario('fee-cap-run', { hops: 2 });
    await rig.advanceTo(leg(sc.plan, 0).dueAtMs);
    const savedBefore = sc.saved.length;
    const zBefore = sc.env.zeroized.length;
    for (const id of ['a', 'b']) rig.policy(id).bps = 301n;
    expect(await codeOf(runHopLeg(sc.plan, 0, sc.deps()))).toBe('FEE_CAP');
    expect(rig.submitCalls).toBe(0);
    expect(sc.saved).toHaveLength(savedBefore);
    expect(sc.env.zeroized).toHaveLength(zBefore);
    expect(await rig.balanceOf(sc.s1.address)).toBe(1_000_000_000n);
    expect((await swept(sc.plan)).length).toBe(0);
    // Exactly 300 bps is accepted and lands with exactly that fee on chain.
    for (const id of ['a', 'b']) rig.policy(id).bps = 300n;
    sc.plan = await runHopLeg(sc.plan, 0, sc.deps());
    await confirm(sc, 0);
    expect((await swept(sc.plan))[0]).toMatchObject({ amount: 1_000_000_000n, fee: 30_000_000n });

    // Full 3-leg plan at exactly the ceiling with the total cap raised: every leg lands at 300 bps.
    const top = await scenario('fee-cap-top', { hops: 3, bps: { a: 300n, b: 300n }, input: { maxTotalFeeBps: 1_000 } });
    await runAll(top);
    for (const l of await swept(top.plan)) expect(l.fee * 10_000n).toBe(l.amount * 300n);

    // The contract does not enforce any cap: a 40 % fee signed by the owner lands. The only cap is the one in hops.
    rig.resetFor('fee-cap-contract');
    await rig.syncClock();
    await rig.mint(rig.owner.address, 1_000_000n);
    const sub = await viemOrder({ amount: 1_000_000n, fee: 400_000n, destination: rig.policy('b').feeTo, feeTo: rig.policy('a').feeTo, deadline: BigInt(Math.floor(rig.nowMs / 1000) + 900), nonce: 4_000n });
    await rig.send('a', sub);
    expect(await rig.balanceOf(rig.policy('a').feeTo)).toBe(400_000n);
  });

  it('FEE_CAP total budget at due time: relayers raising quotes after planning cannot push the fees paid past maxTotalFeeBps of the source amount', async () => {
    // Planned at 50 bps per leg (149 bps modelled), accepted total 500 bps.
    const sc = await scenario('fee-total-due', { hops: 3, input: { maxTotalFeeBps: 500 } });
    for (const id of ['a', 'b']) rig.policy(id).bps = 300n;
    // Leg 0 at 300 bps: 300 of the 500 bps budget, accepted.
    await runDue(sc, 0);
    await confirm(sc, 0);
    expect((await swept(sc.plan))[0]).toMatchObject({ amount: 1_000_000_000n, fee: 30_000_000n });
    // Leg 1 at 300 bps would bring the paid total to 591 bps: refused before any state change, signature or tx.
    await rig.advanceTo(leg(sc.plan, 1).dueAtMs);
    const savedBefore = sc.saved.length;
    const zBefore = sc.env.zeroized.length;
    const sentBefore = rig.submitCalls;
    expect(await codeOf(runHopLeg(sc.plan, 1, sc.deps()))).toBe('FEE_CAP');
    expect(rig.submitCalls).toBe(sentBefore);
    expect(sc.saved).toHaveLength(savedBefore);
    expect(sc.env.zeroized).toHaveLength(zBefore);
    expect(await rig.balanceOf(leg(sc.plan, 1).from)).toBe(970_000_000n);
    // 200 bps keeps the total at 494 bps: accepted.
    for (const id of ['a', 'b']) rig.policy(id).bps = 200n;
    await runDue(sc, 1);
    await confirm(sc, 1);
    // Leg 2: paid 49_400_000; the plan-time rule floor(total * 10_000 / source) <= 500 allows 699_999 more and refuses 700_000.
    for (const id of ['a', 'b']) { rig.policy(id).bps = 0n; rig.policy(id).minFee = 700_000n; }
    await rig.advanceTo(leg(sc.plan, 2).dueAtMs);
    expect(await codeOf(runHopLeg(sc.plan, 2, sc.deps()))).toBe('FEE_CAP');
    for (const id of ['a', 'b']) rig.policy(id).minFee = 699_999n;
    await runDue(sc, 2);
    await confirm(sc, 2);
    expect(isComplete(sc.plan)).toBe(true);
    const paid = (await swept(sc.plan)).reduce((s, l) => s + l.fee, 0n);
    expect(paid).toBe(50_099_999n);
    expect((paid * 10_000n) / 1_000_000_000n).toBe(500n);
  });

  it('malformed due-time quote (negative fee, bad or colliding feeTo, missing or non-integer expiresAtMs) is refused with INVALID_INPUT before anything is persisted, so the leg stays `due` and then runs', async () => {
    const sc = await scenario('bad-quote', { hops: 2 });
    await rig.advanceTo(leg(sc.plan, 0).dueAtMs);
    const target = leg(sc.plan, 0);
    const bad = (q: Record<string, unknown>): HopDeps['relayer'] => ({
      ...rig.relayer,
      quote: async (id, req) => ({ ...(await rig.relayer.quote(id, req)), ...q }),
    });
    const savedBefore = sc.saved.length;
    const zBefore = sc.env.zeroized.length;
    for (const q of [
      { fee: -1n }, { fee: 1 }, { feeTo: '0x1234' }, { feeTo: target.from }, { feeTo: target.to },
      { feeTo: rig.sweepRelayer.toLowerCase() }, { expiresAtMs: undefined }, { expiresAtMs: Number.NaN }, { expiresAtMs: String(rig.nowMs + 60_000) },
    ]) {
      expect(await codeOf(runHopLeg(sc.plan, 0, sc.deps({ relayer: bad(q) })))).toBe('INVALID_INPUT');
    }
    expect(sc.saved).toHaveLength(savedBefore);
    expect(sc.env.zeroized).toHaveLength(zBefore);
    expect(rig.submitCalls).toBe(0);
    sc.restart();
    const stored = (await resumePlan(sc.plan.id, sc.deps())) as HopPlan;
    expect(leg(stored, 0).state).not.toBe('signing');
    expect(leg(stored, 0).nonce).toBeUndefined();
    // A well-formed quote then runs the leg normally.
    await runDue(sc, 0);
    await confirm(sc, 0);
    expect(leg(sc.plan, 0).state).toBe('confirmed');
  });

  it('AMOUNT_TOO_SMALL: amount <= fee is refused by hops at plan and due time, with the same boundary as the contract (InvalidAmount)', async () => {
    // Plan time: fee floor above the balance, and fee == balance (the contract needs amount > fee).
    expect(await codeOf(scenario('small-plan-1', { hops: 2, balance: 100n, minFee: 150n }))).toBe('AMOUNT_TOO_SMALL');
    expect(await codeOf(scenario('small-plan-2', { hops: 2, balance: 150n, minFee: 150n }))).toBe('AMOUNT_TOO_SMALL');
    // Due time: the fee floor rose above the balance after planning; refused before anything is signed.
    const sc = await scenario('small-run', { hops: 2, balance: 1_000_000n });
    await rig.advanceTo(leg(sc.plan, 0).dueAtMs);
    for (const id of ['a', 'b']) rig.policy(id).minFee = 1_000_000n;
    const savedBefore = sc.saved.length;
    expect(await codeOf(runHopLeg(sc.plan, 0, sc.deps()))).toBe('AMOUNT_TOO_SMALL');
    expect(rig.submitCalls).toBe(0);
    expect(sc.saved).toHaveLength(savedBefore);
    expect(await rig.balanceOf(sc.s1.address)).toBe(1_000_000n);

    // The real contract draws the line at the same place: amount == fee reverts, amount == fee + 1 is accepted.
    rig.resetFor('small-contract');
    await rig.syncClock();
    await rig.mint(rig.owner.address, 1_000n);
    const feeTo = rig.policy('a').feeTo;
    const deadline = BigInt(Math.floor(rig.nowMs / 1000) + 900);
    // buildSweepTypedData refuses amount == fee itself (never signs an order that would revert), so sign it directly.
    expect(() => buildSweepTypedData(rig.chainId, rig.sweepRelayer, { token: rig.token, owner: rig.owner.address, destination: rig.policy('b').feeTo, feeTo, amount: 150n, fee: 150n, deadline, nonce: 1n })).toThrow();
    const eq = await viemOrder({ amount: 150n, fee: 150n, destination: rig.policy('b').feeTo, feeTo, deadline, nonce: 1n });
    expect(revertName(await errOf(rig.send('a', eq)))).toBe('InvalidAmount');
    const gt = await viemOrder({ amount: 151n, fee: 150n, destination: rig.policy('b').feeTo, feeTo, deadline, nonce: 2n });
    await rig.send('a', gt);
    expect(await rig.balanceOf(feeTo)).toBe(150n);
    expect(await rig.balanceOf(rig.policy('b').feeTo)).toBe(1n);
  });

  it('NO_PERMIT: a token without ERC-2612 is refused at plan time, and the real contract could not have moved it', async () => {
    expect(await rig.supportsPermit(rig.token)).toBe(true);
    expect(await rig.supportsPermit(rig.plainToken)).toBe(false);
    expect(await codeOf(scenario('no-permit', { hops: 2, token: rig.plainToken }))).toBe('NO_PERMIT');

    // Why: a fresh stealth address cannot approve anything, so a sweep with a (useless) permit reverts and funds stay put.
    rig.resetFor('no-permit-contract');
    await rig.syncClock();
    await rig.mint(rig.owner.address, 1_000_000n, 'plain');
    const feeTo = rig.policy('a').feeTo;
    const deadline = BigInt(Math.floor(rig.nowMs / 1000) + 900);
    const good = await viemOrder({ amount: 1_000_000n, fee: 5_000n, destination: rig.policy('b').feeTo, feeTo, deadline, nonce: 7n });
    const onPlain: SweepSubmission = {
      ...good,
      order: { ...good.order, token: rig.plainToken },
      signature: await rig.owner.signTypedData({
        domain: { name: SWEEP_DOMAIN_NAME, version: SWEEP_DOMAIN_VERSION, chainId: rig.chainId, verifyingContract: rig.sweepRelayer },
        types: SWEEP_TYPES,
        primaryType: 'Sweep',
        message: { token: rig.plainToken, owner: rig.owner.address, destination: rig.policy('b').feeTo, feeTo, amount: 1_000_000n, fee: 5_000n, deadline, nonce: 7n },
      }),
    };
    const err = await errOf(rig.send('a', onPlain));
    expect(err).toBeDefined();
    expect(await rig.balanceOf(rig.owner.address, rig.plainToken)).toBe(1_000_000n);
    expect(await rig.balanceOf(rig.policy('b').feeTo, rig.plainToken)).toBe(0n);
    expect(await rig.nonceUsedOnChain(rig.owner.address, 7n)).toBe(false);
  });

  it('mainnet and unknown chain ids are refused at every entry point before any chain read, signature or send', async () => {
    const sc = await scenario('mainnet', { hops: 2 });
    await rig.advanceTo(leg(sc.plan, 0).dueAtMs);
    const reads = rig.readReads;
    const zeroized = sc.env.zeroized.length;
    for (const chainId of [1, 10, 56, 137, 8453, 42161, 31338]) {
      const wrong = { ...sc.plan, chainId };
      expect(await codeOf(planHops({ ...sc.input, chainId }, { addrs: sc.env.addrs, rng: sc.env.rng, nowMs: () => rig.nowMs }))).toBe('MAINNET_FORBIDDEN');
      expect(await codeOf(runHopLeg(wrong, 0, sc.deps()))).toBe('MAINNET_FORBIDDEN');
      expect(await codeOf(resumeLeg(wrong, 0, sc.deps()))).toBe('MAINNET_FORBIDDEN');
      expect(() => reduce(wrong, { type: 'tick', nowMs: rig.nowMs })).toThrow(/testnet/);
      expect(() => serializePlan(wrong)).toThrow(/testnet/);
    }
    // A mainnet plan found in storage is refused on load by resumePlan.
    const mem = createMemoryPlanStore();
    mem.raw.set(sc.plan.id, serializePlan(sc.plan).replace('"chainId":31337', '"chainId":1'));
    expect(await codeOf(resumePlan(sc.plan.id, sc.deps({ store: mem })))).toBe('MAINNET_FORBIDDEN');
    expect(rig.readReads).toBe(reads);
    expect(rig.submitCalls).toBe(0);
    expect(sc.env.zeroized).toHaveLength(zeroized);
    expect(await rig.balanceOf(sc.s1.address)).toBe(1_000_000_000n);
  });

  it('wrong chain: a plan for another testnet id is refused by the permit domain check, and by the real contract when that check is absent', async () => {
    // (1) Reader with DOMAIN_SEPARATOR (the supported adapter shape): the token's real domain (31337) differs from the plan's (84532).
    const a = await scenario('wrong-chain-a', { hops: 1, input: { chainId: 84532 } });
    await rig.advanceTo(leg(a.plan, 0).dueAtMs);
    expect(await codeOf(runHopLeg(a.plan, 0, a.deps()))).toBe('UNSUPPORTED_TOKEN');
    expect(rig.submitCalls).toBe(0);
    expect(await rig.balanceOf(a.s1.address)).toBe(1_000_000_000n);
    // Persist-before-sign left a `signing` leg with a nonce but no signature material; it recovers after the order deadline.
    const stored = await a.store.load(a.plan.id);
    expect(stored?.legs[0]?.state).toBe('signing');
    expect(stored?.legs[0]?.txHash).toBeUndefined();
    expect(a.saved.join('\n')).not.toMatch(/signature|"sig"/i);
    await rig.advanceTo(rig.nowMs + 901_000);
    const resumed = await resumePlan(a.plan.id, a.deps());
    expect(resumed?.legs[0]?.state).toBe('due');
    expect(resumed?.legs[0]?.nonce).toBeUndefined();

    // (2) Reader without DOMAIN_SEPARATOR: the order is signed for 84532 and the contract (chain 31337) rejects the signature.
    const b = await scenario('wrong-chain-b', { hops: 1, input: { chainId: 84532 } });
    await rig.advanceTo(leg(b.plan, 0).dueAtMs);
    const err = await errOf(runHopLeg(b.plan, 0, b.deps({ chain: rig.chainReader({ domainSeparator: false }) })));
    expect(revertName(err)).toBe('InvalidSignature');
    expect(rig.mined).toHaveLength(0);
    expect(await rig.balanceOf(b.s1.address)).toBe(1_000_000_000n);
    const owner = leg(b.plan, 0).from;
    expect(await rig.permitNonce(owner)).toBe(0n);
    expect(await rig.sweptLogs().then((l) => l.filter((x) => x.owner === owner))).toHaveLength(0);
  });

  it('tampered permit, signature or order is refused by the contract; nothing moves; the untampered order then lands once and the leg confirms', async () => {
    const sc = await scenario('tamper', { hops: 2 });
    const target = leg(sc.plan, 0);
    await rig.advanceTo(target.dueAtMs);
    // Capture the genuinely signed order the package produced for leg 0 (crash right before the relayer would send it).
    let captured: { id: string; body: SweepSubmission } | undefined;
    rig.hooks.beforeSend = (id, body) => { captured = { id, body }; throw new CrashError('capture'); };
    expect(await errOf(runHopLeg(sc.plan, 0, sc.deps()))).toBeInstanceOf(CrashError);
    rig.hooks = {};
    const { id, body } = captured as { id: string; body: SweepSubmission };
    const flip = (h: Hex): Hex => `0x${h.slice(2, -1)}${h.endsWith('0') ? '1' : '0'}`;
    const attacker = rig.attacker.address;
    const variants: [string, (b: SweepSubmission) => SweepSubmission, string | undefined][] = [
      ['permit value one below amount', (b) => ({ ...b, permit: { ...b.permit, value: (BigInt(b.permit.value) - 1n).toString() } }), 'PermitValueTooLow'],
      ['permit s flipped', (b) => ({ ...b, permit: { ...b.permit, s: flip(b.permit.s) } }), 'ERC20InsufficientAllowance'],
      ['permit r flipped', (b) => ({ ...b, permit: { ...b.permit, r: flip(b.permit.r) } }), 'ERC20InsufficientAllowance'],
      ['permit v flipped', (b) => ({ ...b, permit: { ...b.permit, v: b.permit.v === 27 ? 28 : 27 } }), 'ERC20InsufficientAllowance'],
      ['permit deadline extended by 1 s', (b) => ({ ...b, permit: { ...b.permit, deadline: (BigInt(b.permit.deadline) + 1n).toString() } }), 'ERC20InsufficientAllowance'],
      ['sweep signature bit flipped', (b) => ({ ...b, signature: flip(b.signature) }), undefined],
      ['destination swapped for the attacker', (b) => ({ ...b, order: { ...b.order, destination: attacker } }), 'InvalidSignature'],
      ['fee inflated to 90 %', (b) => ({ ...b, order: { ...b.order, fee: ((BigInt(b.order.amount) * 9n) / 10n).toString() } }), 'InvalidSignature'],
      ['feeTo swapped for the attacker', (b) => ({ ...b, order: { ...b.order, feeTo: attacker } }), 'InvalidSignature'],
      ['amount lowered by 1', (b) => ({ ...b, order: { ...b.order, amount: (BigInt(b.order.amount) - 1n).toString() } }), 'InvalidSignature'],
      ['nonce changed', (b) => ({ ...b, order: { ...b.order, nonce: (BigInt(b.order.nonce) + 1n).toString() } }), 'InvalidSignature'],
      ['owner swapped for the attacker', (b) => ({ ...b, order: { ...b.order, owner: attacker } }), 'InvalidSignature'],
    ];
    for (const [label, mutate, name] of variants) {
      const err = await errOf(rig.send(id, mutate(body)));
      expect(err, label).toBeDefined();
      if (name !== undefined) expect(revertName(err), label).toBe(name);
    }
    // Nothing moved, nothing was consumed.
    expect(await rig.balanceOf(target.from)).toBe(1_000_000_000n);
    expect(await rig.balanceOf(target.to)).toBe(0n);
    expect(await rig.balanceOf(attacker)).toBe(0n);
    expect(await rig.nonceUsedOnChain(target.from, BigInt(body.order.nonce))).toBe(false);
    expect(await rig.permitNonce(target.from)).toBe(0n);
    expect((await swept(sc.plan)).length).toBe(0);

    // A front-run permit (anyone may submit the owner's permit) does not block the sweep: the allowance is already there.
    const hash = await rig.wallet(rig.attacker).writeContract({
      address: rig.token, abi: rig.abis.permitToken, functionName: 'permit', chain: null,
      args: [target.from, rig.sweepRelayer, BigInt(body.permit.value), BigInt(body.permit.deadline), body.permit.v, body.permit.r, body.permit.s],
    });
    await rig.pub.waitForTransactionReceipt({ hash });
    expect(await rig.allowance(target.from)).toBe(BigInt(body.permit.value));
    expect(await rig.permitNonce(target.from)).toBe(1n);
    await rig.send(id, body);
    expect(await rig.balanceOf(target.from)).toBe(0n);
    expect(await rig.permitNonce(target.from)).toBe(1n);
    expect(await rig.allowance(target.from)).toBe(0n);

    // The store (restart) still says `signing` with that nonce; resume reads the contract and confirms exactly once.
    sc.restart();
    const resumed = await resumePlan(sc.plan.id, sc.deps());
    expect(resumed?.legs[0]?.state).toBe('confirmed');
    expect(resumed?.legs[1]?.state).toBe('waiting');
    expect((await swept(sc.plan)).length).toBe(1);
  });

  it('replay: the same signed order, its permit and a second runHopLeg are all refused; the state machine stays consistent', async () => {
    const sc = await scenario('replay', { hops: 2 });
    await runDue(sc, 0);
    await confirm(sc, 0);
    const before = await rig.balanceOf(leg(sc.plan, 0).to);
    const sub = rig.mined[0] as { relayerId: string; body: SweepSubmission };
    const logsBefore = (await swept(sc.plan)).length;

    // Contract: the sweep nonce is single-use (simulated revert, and a force-mined tx that reverts on chain).
    expect(revertName(await errOf(rig.send(sub.relayerId, sub.body)))).toBe('NonceAlreadyUsed');
    const forced = await rig.send(sub.relayerId, sub.body, { forceMine: true });
    expect(forced.receipt.status).toBe('reverted');
    // Token: the permit nonce moved on, so the same permit signature cannot be used again either.
    const permitErr = await errOf(
      rig.wallet(rig.attacker).writeContract({
        address: rig.token, abi: rig.abis.permitToken, functionName: 'permit', chain: null,
        args: [sub.body.order.owner, rig.sweepRelayer, BigInt(sub.body.permit.value), BigInt(sub.body.permit.deadline), sub.body.permit.v, sub.body.permit.r, sub.body.permit.s],
      }),
    );
    expect(revertName(permitErr)).toBe('ERC2612InvalidSigner');
    expect(await rig.balanceOf(leg(sc.plan, 0).to)).toBe(before);
    expect((await swept(sc.plan)).length).toBe(logsBefore);

    // Package: a confirmed leg cannot be run, signed or begun again; resume leaves it alone.
    const submitCalls = rig.submitCalls;
    const zeroized = sc.env.zeroized.length;
    expect(await codeOf(runHopLeg(sc.plan, 0, sc.deps()))).toBe('ILLEGAL_TRANSITION');
    expect(() => reduce(sc.plan, { type: 'beginSigning', leg: 0, nonce: 5n, deadlineS: 5n, amount: 100n, fee: 1n, destBalance: 0n })).toThrow(/illegal/);
    expect(await resumeLeg(sc.plan, 0, sc.deps())).toBe(sc.plan);
    expect(rig.submitCalls).toBe(submitCalls);
    expect(sc.env.zeroized).toHaveLength(zeroized);
    // And the plan still completes normally afterwards.
    await runDue(sc, 1);
    await confirm(sc, 1);
    expect(isComplete(sc.plan)).toBe(true);
    expect((await swept(sc.plan)).length).toBe(2);
  });

  describe('crash and resume: store restart at each transition, per leg, ends with exactly one sweep per leg and no double-spend', () => {
    type Point = 'signed-not-sent' | 'mined-not-recorded' | 'submitted-not-confirmed';
    const points: Point[] = ['signed-not-sent', 'mined-not-recorded', 'submitted-not-confirmed'];
    const cases = points.flatMap((p) => [0, 1, 2].map((i) => [p, i] as const));

    it.each(cases)('%s at leg %i', async (point, crashLeg) => {
      const sc = await scenario(`crash-${point}-${crashLeg}`, { hops: 3 });
      for (let i = 0; i < 3; i++) {
        if (i !== crashLeg) {
          await runDue(sc, i);
          await confirm(sc, i);
          continue;
        }
        await rig.advanceTo(Math.max(rig.nowMs, leg(sc.plan, i).dueAtMs));
        const planId = sc.plan.id;
        if (point === 'signed-not-sent') rig.hooks.beforeSend = () => { throw new CrashError('after persist-before-sign, before send'); };
        if (point === 'mined-not-recorded') rig.hooks.afterMined = () => { throw new CrashError('after mining, before the submitted save'); };
        const run = runHopLeg(sc.plan, i, sc.deps());
        if (point === 'submitted-not-confirmed') await run;
        else expect(await errOf(run)).toBeInstanceOf(CrashError);
        rig.hooks = {};

        // Process restart: only the persisted bytes survive.
        sc.restart();
        const persisted = (await sc.store.load(planId)) as HopPlan;
        const pl = leg(persisted, i);
        expect(pl.state).toBe(point === 'submitted-not-confirmed' ? 'submitted' : 'signing');
        expect(pl.nonce).toBeDefined();
        // The leg is not `due`, so nothing can sign it again while the stored order may still be live.
        expect(await codeOf(runHopLeg(persisted, i, sc.deps()))).toBe('ILLEGAL_TRANSITION');

        let resumed = (await resumePlan(planId, sc.deps())) as HopPlan;
        if (point === 'signed-not-sent') {
          // Nothing landed and the order is still inside its deadline: unchanged until the deadline passes.
          expect(leg(resumed, i).state).toBe('signing');
          expect(await rig.nonceUsedOnChain(pl.from, pl.nonce as bigint)).toBe(false);
          await rig.advanceTo(Number(pl.deadlineS) * 1000 + 1_000);
          resumed = (await resumePlan(planId, sc.deps())) as HopPlan;
          expect(leg(resumed, i).state).toBe('due');
          expect(leg(resumed, i).nonce).toBeUndefined();
          sc.plan = resumed;
          await runDue(sc, i);
          await confirm(sc, i);
          expect(leg(sc.plan, i).nonce).not.toBe(pl.nonce);
          // The abandoned order never landed and its nonce stays unused.
          expect(await rig.nonceUsedOnChain(pl.from, pl.nonce as bigint)).toBe(false);
        } else {
          // The sweep did land: resume sees the used nonce and confirms without signing again.
          expect(leg(resumed, i).state).toBe('confirmed');
          expect(leg(resumed, i).nonce).toBe(pl.nonce);
          sc.plan = resumed;
        }
        expect(sc.env.zeroized.every(Boolean)).toBe(true);
      }

      const done = sc.plan;
      expect(isComplete(done)).toBe(true);
      // Exactly one sweep per leg on the real contract, no double-spend, balances follow the ladder.
      const logs = await swept(done);
      expect(logs).toHaveLength(3);
      expect(logs.map((l) => l.owner)).toEqual(done.legs.map((l) => l.from));
      let amt = 1_000_000_000n;
      for (const [i, l] of logs.entries()) {
        expect(l.amount).toBe(amt);
        expect(l.fee).toBe((amt * 50n) / 10_000n);
        amt -= l.fee;
        expect(await rig.nonceUsedOnChain(leg(done, i).from, leg(done, i).nonce as bigint)).toBe(true);
        expect(await rig.permitNonce(leg(done, i).from)).toBe(1n);
      }
      expect(await rig.balanceOf(sc.s1.address)).toBe(0n);
      expect(await rig.balanceOf(leg(done, 2).to)).toBe(amt);
      const fees = (await rig.balanceOf(rig.policy('a').feeTo)) + (await rig.balanceOf(rig.policy('b').feeTo));
      expect(fees + amt).toBe(1_000_000_000n);
      // No signature ever reached storage, including the crash snapshots.
      for (const m of rig.mined) expect(sc.saved.join('\n')).not.toContain(m.body.signature.slice(2));
    });
  });

  it('stale plan snapshot (restored backup) cannot double-spend: the leg is refused because the balance is already swept', async () => {
    const sc = await scenario('stale-snapshot', { hops: 2 });
    const snapshot = new Map(sc.blobs);
    await runDue(sc, 0);
    await confirm(sc, 0);
    expect((await swept(sc.plan)).length).toBe(1);
    // Restore the older persisted bytes (before leg 0 was ever signed) and restart.
    sc.blobs.clear();
    for (const [k, v] of snapshot) sc.blobs.set(k, v);
    sc.restart();
    const stale = (await resumePlan(sc.plan.id, sc.deps())) as HopPlan;
    expect(leg(stale, 0).state).toBe('waiting');
    const submitCalls = rig.submitCalls;
    const quotes = rig.quoteLog.length;
    const zeroized = sc.env.zeroized.length;
    expect(await codeOf(runHopLeg(stale, 0, sc.deps()))).toBe('AMOUNT_TOO_SMALL');
    expect(rig.submitCalls).toBe(submitCalls);
    expect(rig.quoteLog).toHaveLength(quotes);
    expect(sc.env.zeroized).toHaveLength(zeroized);
    expect((await swept(sc.plan)).length).toBe(1);
    expect(await rig.balanceOf(sc.s1.address)).toBe(0n);
    expect(await rig.permitNonce(sc.s1.address)).toBe(1n);
  });

  it('order deadline boundary: resume keeps `signing` through the deadline second (the contract still accepts it) and reverts to `due` one second later (the contract rejects it)', async () => {
    const sc = await scenario('deadline-edge', { hops: 2 });
    const target = leg(sc.plan, 0);
    await rig.advanceTo(target.dueAtMs);
    let captured: { id: string; body: SweepSubmission } | undefined;
    rig.hooks.beforeSend = (id, body) => { captured = { id, body }; throw new CrashError('capture'); };
    expect(await errOf(runHopLeg(sc.plan, 0, sc.deps()))).toBeInstanceOf(CrashError);
    rig.hooks = {};
    const { id, body } = captured as { id: string; body: SweepSubmission };
    const deadlineS = BigInt(body.order.deadline);
    expect(deadlineS).toBe(BigInt(Math.floor(rig.nowMs / 1000) + 900));

    // At the deadline second: package keeps the leg `signing`; the contract accepts a tx mined in exactly that second.
    sc.restart();
    await rig.advanceTo(Number(deadlineS) * 1000, { mine: false });
    expect(leg((await resumePlan(sc.plan.id, sc.deps())) as HopPlan, 0).state).toBe('signing');
    const edge = await rig.send(id, body, { forceMine: true });
    expect(edge.receipt.status).toBe('success');
    expect((await rig.pub.getBlock({ blockNumber: edge.receipt.blockNumber })).timestamp).toBe(deadlineS);
    expect(leg((await resumePlan(sc.plan.id, sc.deps())) as HopPlan, 0).state).toBe('confirmed');

    // One second later on a second plan: package reverts to `due`; the stale order is dead on chain (Expired), so re-signing is safe.
    const late = await scenario('deadline-late', { hops: 2 });
    await rig.advanceTo(leg(late.plan, 0).dueAtMs);
    let stale: { id: string; body: SweepSubmission } | undefined;
    rig.hooks.beforeSend = (rid, b) => { stale = { id: rid, body: b }; throw new CrashError('capture'); };
    expect(await errOf(runHopLeg(late.plan, 0, late.deps()))).toBeInstanceOf(CrashError);
    rig.hooks = {};
    const lateDeadlineS = BigInt((stale as { body: SweepSubmission }).body.order.deadline);
    await rig.advanceTo(Number(lateDeadlineS) * 1000 + 1_000);
    const due = (await resumePlan(late.plan.id, late.deps())) as HopPlan;
    expect(leg(due, 0).state).toBe('due');
    const staleSend = stale as { id: string; body: SweepSubmission };
    expect(revertName(await errOf(rig.send(staleSend.id, staleSend.body)))).toBe('Expired');
    late.plan = due;
    await runDue(late, 0);
    await confirm(late, 0);
    expect(leg(late.plan, 0).state).toBe('confirmed');
    expect(revertName(await errOf(rig.send(staleSend.id, staleSend.body)))).toBe('Expired');
    expect((await swept(late.plan)).length).toBe(1);
  });

  /**
   * Two signed orders for one leg, wall clock ahead of chain time: the package believes the first order is dead (its wall-clock
   * deadline passed) and signs a second one, but the first still lands on chain. Returns the plan after restart + resume.
   * No assertions inside: callers assert what they pin.
   */
  async function twoOrdersWedge(
    seed: string,
    bps?: { first: bigint; second: bigint },
  ): Promise<{ sc: Scenario; afterFirstResume: HopPlan; resumed: HopPlan; secondSubmitError: unknown }> {
    const sc = await scenario(seed, { hops: 2 });
    const target = leg(sc.plan, 0);
    await rig.advanceTo(target.dueAtMs);
    const price = (b: bigint | undefined): void => { if (b !== undefined) for (const id of ['a', 'b']) rig.policy(id).bps = b; };
    price(bps?.first);
    let first: { id: string; body: SweepSubmission } | undefined;
    rig.hooks.beforeSend = (id, body) => { first = { id, body }; throw new CrashError('capture'); };
    await errOf(runHopLeg(sc.plan, 0, sc.deps()));
    const order1 = first as { id: string; body: SweepSubmission };
    // Wall clock 1 s past the deadline while the chain has not moved: skew (or inclusion latency), so the first order is still valid on chain.
    rig.nowMs = Number(order1.body.order.deadline) * 1000 + 1_000;
    sc.restart();
    const afterFirstResume = (await resumePlan(sc.plan.id, sc.deps())) as HopPlan;
    sc.plan = afterFirstResume;
    price(bps?.second);
    // The relayer that held order 1 lands it just before order 2 is sent; order 2 then reverts (balance already moved).
    rig.hooks.beforeSend = async () => { rig.hooks = {}; await rig.send(order1.id, order1.body); };
    const secondSubmitError = await errOf(runHopLeg(sc.plan, 0, sc.deps()));
    rig.hooks = {};
    // Order 2's own deadline passes; the app restarts and resumes.
    await rig.advanceTo(rig.nowMs + 1_000_000);
    sc.restart();
    const resumed = (await resumePlan(sc.plan.id, sc.deps())) as HopPlan;
    return { sc, afterFirstResume, resumed, secondSubmitError };
  }

  it('spec 4.4: when funds moved under an older order, resume reads the destination balance and reconciles the leg to `confirmed`; the plan then completes', async () => {
    const { sc, afterFirstResume, resumed, secondSubmitError } = await twoOrdersWedge('wedge-observed');
    const target = leg(sc.plan, 0);
    // Preconditions of the wedge: the first order was judged dead by wall clock, a second order was signed and reverted on chain.
    expect(leg(afterFirstResume, 0).state).toBe('due');
    expect(secondSubmitError).toBeDefined();
    // The sweep S1 -> S2 happened (once), under the first order.
    expect(await rig.balanceOf(target.from)).toBe(0n);
    expect(await rig.balanceOf(target.to)).toBeGreaterThan(0n);
    expect((await swept(sc.plan)).length).toBe(1);
    // Recovery reads nonceUsed and the destination balance: the leg is confirmed and the next leg is scheduled.
    expect(leg(resumed, 0).state).toBe('confirmed');
    expect(leg(resumed, 1).state).toBe('waiting');
    sc.plan = resumed;
    await runDue(sc, 1);
    await confirm(sc, 1);
    expect(isComplete(sc.plan)).toBe(true);
    expect((await swept(sc.plan)).length).toBe(2);
    expect(await rig.balanceOf(leg(sc.plan, 0).to)).toBe(0n);
  });

  it('spec 4.4 recovery reads nonceUsed AND the destination balance: the leg whose funds already moved reconciles to `confirmed` (final state)', async () => {
    const { resumed } = await twoOrdersWedge('wedge-expected');
    expect(leg(resumed, 0).state).toBe('confirmed');
  });

  it('FEE_CAP total budget counts the highest fee signed per leg: an older 300 bps order that lands after a 0 bps re-sign still counts 300 bps', async () => {
    // Order 1 at 300 bps judged dead by wall clock, order 2 re-signed at 0 bps, order 1 lands: the leg paid 300 bps.
    const { sc, afterFirstResume, resumed } = await twoOrdersWedge('wedge-fee', { first: 300n, second: 0n });
    expect(leg(afterFirstResume, 0)).toMatchObject({ state: 'due', maxOrderFee: 30_000_000n });
    expect(leg(resumed, 0)).toMatchObject({ state: 'confirmed', orderFee: 0n, maxOrderFee: 30_000_000n });
    expect((await swept(sc.plan))[0]).toMatchObject({ amount: 1_000_000_000n, fee: 30_000_000n });
    sc.plan = resumed;
    // Leg 1 at 300 bps would make 591 bps > 500: refused before any state change, signature or tx.
    for (const id of ['a', 'b']) rig.policy(id).bps = 300n;
    await rig.advanceTo(leg(sc.plan, 1).dueAtMs);
    const savedBefore = sc.saved.length;
    const sentBefore = rig.submitCalls;
    expect(await codeOf(runHopLeg(sc.plan, 1, sc.deps()))).toBe('FEE_CAP');
    expect(rig.submitCalls).toBe(sentBefore);
    expect(sc.saved).toHaveLength(savedBefore);
    // 200 bps keeps the total at 494 bps: accepted; fees actually paid stay within the cap.
    for (const id of ['a', 'b']) rig.policy(id).bps = 200n;
    await runDue(sc, 1);
    await confirm(sc, 1);
    expect(isComplete(sc.plan)).toBe(true);
    const paid = (await swept(sc.plan)).reduce((t, l) => t + l.fee, 0n);
    expect((paid * 10_000n) / 1_000_000_000n).toBeLessThanOrEqual(500n);
  });

  it('limitation (DEVIATIONS 14, residual): an order that lands after resume already reverted the leg to `due` leaves the leg `due` with nothing to sweep', async () => {
    const sc = await scenario('wedge-residual', { hops: 2 });
    const target = leg(sc.plan, 0);
    await rig.advanceTo(target.dueAtMs);
    let first: { id: string; body: SweepSubmission } | undefined;
    rig.hooks.beforeSend = (id, body) => { first = { id, body }; throw new CrashError('capture'); };
    await errOf(runHopLeg(sc.plan, 0, sc.deps()));
    rig.hooks = {};
    const order1 = first as { id: string; body: SweepSubmission };
    // Revert margin is 1 s past the contract-inclusive deadline, measured on the wall clock: ordinary inclusion latency is enough.
    rig.nowMs = Number(order1.body.order.deadline) * 1000 + 1_000;
    sc.restart();
    const reverted = (await resumePlan(sc.plan.id, sc.deps())) as HopPlan;
    // The order lands in a block at the deadline second, after the revert and before the re-run reads the balance.
    rig.nowMs = Number(order1.body.order.deadline) * 1000;
    await rig.advanceTo(Number(order1.body.order.deadline) * 1000, { mine: false });
    await rig.send(order1.id, order1.body, { forceMine: true });
    rig.nowMs = Number(order1.body.order.deadline) * 1000 + 1_000;
    const refused = await codeOf(runHopLeg(reverted, 0, sc.deps()));
    sc.restart();
    const after = (await resumePlan(sc.plan.id, sc.deps())) as HopPlan;
    expect(leg(reverted, 0).state).toBe('due');
    expect(refused).toBe('AMOUNT_TOO_SMALL');
    expect(leg(after, 0).state).toBe('due');
    expect(leg(after, 1).state).toBe('planned');
    // Funds are at S2 (one sweep, no double spend); the plan does not learn it.
    expect(await rig.balanceOf(target.from)).toBe(0n);
    expect(await rig.balanceOf(target.to)).toBeGreaterThan(0n);
    expect((await swept(sc.plan)).length).toBe(1);
  });

  it('store restart between legs (sealed store): the plan resumes from persisted bytes only and completes', async () => {
    const sc = await scenario('restart-mid', { hops: 3 });
    await runDue(sc, 0);
    await confirm(sc, 0);
    await runDue(sc, 1);
    // Restart while leg 1 is `submitted`: in-memory plan dropped, new store instance, unknown ids stay unknown.
    const id = sc.plan.id;
    sc.restart();
    expect(await sc.store.load('0'.repeat(32))).toBeNull();
    expect(await resumePlan('0'.repeat(32), sc.deps())).toBeNull();
    const back = (await resumePlan(id, sc.deps())) as HopPlan;
    expect(back.legs.map((l) => l.state)).toEqual(['confirmed', 'confirmed', 'waiting']);
    expect(leg(back, 1).txHash).toBeDefined();
    sc.plan = back;
    await runDue(sc, 2);
    await confirm(sc, 2);
    expect(isComplete(sc.plan)).toBe(true);
    expect((await swept(sc.plan)).length).toBe(3);
    // Persisted bytes are sealed: no plaintext address or nonce is readable in them.
    for (const bytes of sc.blobs.values()) {
      const text = Buffer.from(bytes).toString('latin1');
      expect(text).not.toContain(sc.s1.address.slice(2));
      expect(text).not.toContain('"nonce"');
    }
  });
});
