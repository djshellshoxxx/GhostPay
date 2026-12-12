import { getAddress } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import { resumeLeg, resumePlan, runHopLeg } from './execute.js';
import { isComplete } from './machine.js';
import { makePlan, runAll, TOKEN } from './helpers.testutil.js';
import { createMemoryPlanStore, parsePlan, serializePlan } from './store.js';
import type { HopLeg, HopPlan, HopQuote, PlanStore, SweepSubmission } from './types.js';

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try { await p; } catch (e) { return (e as { code?: string }).code ?? (e as Error).message; }
  return 'none';
};

describe('runHopLeg', () => {
  it('3-leg run: fees exact, final balance matches ladder, nonces unique, each owner signed', async () => {
    const { env, plan } = await makePlan({ hops: 3 });
    const done = await runAll(env, plan);
    expect(isComplete(done)).toBe(true);
    const last = done.legs[2];
    let amt = 1_000_000_000n;
    for (const l of done.legs) { expect(l.expectedAmountIn).toBe(amt); amt -= l.expectedFee; }
    expect(env.balances.get(last?.to ?? '')).toBe(amt);
    for (const l of done.legs.slice(0, 2)) expect(env.balances.get(l.to)).toBe(0n);
    expect(env.balances.get(plan.source)).toBe(0n);
    expect(new Set(env.submissions.map((s) => s.body.order.nonce)).size).toBe(3);
    for (const [i, s] of env.submissions.entries()) {
      expect(s.body.order.owner).toBe(done.legs[i]?.from);
      expect(s.body.order.destination).toBe(done.legs[i]?.to);
      expect(s.body.order.token).toBe(TOKEN);
    }
    // consecutive legs use different relayers (rotate, 2 relayers)
    expect(env.submissions[1]?.relayerId).not.toBe(env.submissions[0]?.relayerId);
  });

  it('total fee ceiling is enforced again at due time: quotes raised after planning cannot exceed maxTotalFeeBps of the source amount', async () => {
    const { env, plan } = await makePlan({ hops: 3, maxTotalFeeBps: 500 });
    expect(plan.maxTotalFeeBps).toBe(500);
    env.feeBps = 300n;
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    let p = await resumeLeg(await runHopLeg(plan, 0, env.deps()), 0, env.deps());
    expect(p.legs[0]).toMatchObject({ state: 'confirmed', orderAmount: 1_000_000_000n, orderFee: 30_000_000n });
    env.nowMs = p.legs[1]?.dueAtMs ?? 0;
    const saved = (env.store as ReturnType<typeof createMemoryPlanStore>).raw.get(plan.id);
    const sent = env.submissions.length;
    // 300 + 291 = 591 bps > 500: refused, nothing persisted or sent.
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('FEE_CAP');
    expect((env.store as ReturnType<typeof createMemoryPlanStore>).raw.get(plan.id)).toBe(saved);
    expect(env.submissions).toHaveLength(sent);
    env.feeBps = 200n;
    p = await resumeLeg(await runHopLeg(p, 1, env.deps()), 1, env.deps());
    expect(p.legs[1]?.state).toBe('confirmed');
  });

  it('total fee ceiling counts the highest fee signed for a leg: an older higher-fee order that lands after revertToDue is not under-counted', async () => {
    const { env, plan } = await makePlan({ hops: 2, maxTotalFeeBps: 500 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    // Order 1 at 300 bps is signed but the relayer withholds it (submit fails here).
    env.feeBps = 300n;
    env.failSubmit = true;
    await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('relayer down');
    const order1 = env.submissions[0]?.body as SweepSubmission;
    const signedAtMs = env.nowMs;
    env.nowMs += 901_000;
    let p = await resumeLeg((await env.store.load(plan.id)) as HopPlan, 0, env.deps());
    expect(p.legs[0]).toMatchObject({ state: 'due', maxOrderFee: 30_000_000n });
    expect(p.legs[0]).not.toHaveProperty('orderFee');
    // Order 2 at 0 bps is signed, not landed.
    env.feeBps = 0n;
    await expect(runHopLeg(p, 0, env.deps())).rejects.toThrow('relayer down');
    env.failSubmit = false;
    // Order 1 lands (chain time still inside its deadline).
    const wall = env.nowMs;
    env.nowMs = signedAtMs;
    await env.relayer.submit('a', order1);
    env.nowMs = wall + 901_000;
    p = await resumeLeg((await env.store.load(plan.id)) as HopPlan, 0, env.deps());
    expect(p.legs[0]).toMatchObject({ state: 'confirmed', orderFee: 0n, maxOrderFee: 30_000_000n });
    // Leg 1 at 300 bps: 300 + 291 = 591 bps > 500, refused; 200 bps (494) accepted.
    env.nowMs = p.legs[1]?.dueAtMs ?? 0;
    env.feeBps = 300n;
    const sent = env.submissions.length;
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('FEE_CAP');
    expect(env.submissions).toHaveLength(sent);
    env.feeBps = 200n;
    p = await resumeLeg(await runHopLeg(p, 1, env.deps()), 1, env.deps());
    expect(isComplete(p)).toBe(true);
    const fees = env.ledger.filter((t) => t.to === env.feeTo).reduce((s, t) => s + t.amount, 0n);
    expect((fees * 10_000n) / 1_000_000_000n).toBeLessThanOrEqual(500n);
  });

  it('stored plans without maxOrderFee load and count orderFee or the modelled fee (backward compatible)', async () => {
    const { env, plan } = await makePlan({ hops: 2, maxTotalFeeBps: 500 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    env.feeBps = 300n;
    const p0 = await resumeLeg(await runHopLeg(plan, 0, env.deps()), 0, env.deps());
    expect(p0.legs[0]).not.toHaveProperty('maxOrderFee');
    const text = serializePlan(p0);
    expect(text).not.toContain('maxOrderFee');
    const p = parsePlan(text);
    env.nowMs = p.legs[1]?.dueAtMs ?? 0;
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('FEE_CAP');
    env.feeBps = 200n;
    expect((await runHopLeg(p, 1, env.deps())).legs[1]?.state).toBe('submitted');
  });

  it('total fee ceiling on stored plans: legacy plans without maxTotalFeeBps or recorded fees use the modelled figures; a corrupt ceiling is refused', async () => {
    const { env, plan } = await makePlan({ hops: 2, maxTotalFeeBps: 5_000 });
    const { maxTotalFeeBps: _m, ...rest } = plan;
    void _m;
    const legacy: HopPlan = rest;
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    // Modelled total of the legacy plan is 99 bps (50 + 49.75); 100 bps on leg 0 alone is above it even though the plan allowed 5_000.
    env.feeBps = 100n;
    expect(await codeOf(runHopLeg(legacy, 0, env.deps()))).toBe('FEE_CAP');
    expect(await codeOf(runHopLeg({ ...plan, maxTotalFeeBps: 10_001 }, 0, env.deps()))).toBe('INVALID_INPUT');
    expect(await codeOf(runHopLeg({ ...plan, maxTotalFeeBps: -1 }, 0, env.deps()))).toBe('INVALID_INPUT');
    expect(await codeOf(runHopLeg({ ...plan, maxTotalFeeBps: 1.5 }, 0, env.deps()))).toBe('INVALID_INPUT');
    // Legacy confirmed leg 0 without orderAmount/orderFee: its modelled amount and fee count.
    env.feeBps = 50n;
    let p = await resumeLeg(await runHopLeg(legacy, 0, env.deps()), 0, env.deps());
    const l0 = p.legs[0] as HopLeg;
    const { orderAmount: _a, orderFee: _f, ...bare } = l0;
    void _a; void _f;
    p = { ...p, legs: p.legs.map((l, i) => (i === 0 ? bare : l)) };
    env.nowMs = p.legs[1]?.dueAtMs ?? 0;
    env.feeBps = 51n; // 50 + 50.7 = 100 bps > 99
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('FEE_CAP');
    env.feeBps = 49n;
    p = await resumeLeg(await runHopLeg(p, 1, env.deps()), 1, env.deps());
    expect(isComplete(p)).toBe(true);
  });

  it('malformed due-time quote is refused with INVALID_INPUT before beginSigning: nothing persisted, leg stays due', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    await env.store.save(plan);
    const raw = (env.store as ReturnType<typeof createMemoryPlanStore>).raw;
    const saved = raw.get(plan.id);
    const l0 = plan.legs[0] as HopLeg;
    for (const q of [
      { fee: -1n }, { fee: 5 }, { feeTo: 5 }, { feeTo: 'nope' }, { feeTo: l0.from.toLowerCase() }, { feeTo: l0.to },
      { feeTo: env.sweepRelayer }, { expiresAtMs: undefined }, { expiresAtMs: Number.NaN }, { expiresAtMs: '9999999999999' },
      { expiresAtMs: 1.5e12 + 0.5 }, { expiresAtMs: Number.POSITIVE_INFINITY },
    ]) {
      const relayer = { ...env.relayer, quote: async (id: string, req: Parameters<typeof env.relayer.quote>[1]) => ({ ...(await env.relayer.quote(id, req)), ...q }) as never };
      expect(await codeOf(runHopLeg(plan, 0, env.deps({ relayer })))).toBe('INVALID_INPUT');
    }
    expect(raw.get(plan.id)).toBe(saved);
    expect(env.submissions).toHaveLength(0);
    expect(env.zeroized).toHaveLength(0);
    const ok = await runHopLeg(plan, 0, env.deps({
      relayer: { ...env.relayer, quote: async (id, req) => ({ ...(await env.relayer.quote(id, req)), feeTo: env.feeTo.toLowerCase() as HopLeg['to'] }) },
    }));
    expect(ok.legs[0]?.state).toBe('submitted');
    expect(env.submissions[0]?.body.order.feeTo).toBe(env.feeTo);
  });

  it('due-time quote fields are read exactly once: getters that change value after validation cannot slip past the check', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    const reads = { fee: 0, feeTo: 0, expiresAtMs: 0 };
    const flaky = (good: HopQuote, bad: Record<keyof typeof reads, unknown>): HopQuote => {
      const o = {};
      for (const k of ['fee', 'feeTo', 'expiresAtMs'] as const) Object.defineProperty(o, k, { enumerable: true, get: () => (reads[k]++ === 0 ? good[k] : bad[k]) });
      return o as HopQuote;
    };
    const relayer = { ...env.relayer, quote: async (id: string, req: Parameters<typeof env.relayer.quote>[1]) => flaky(await env.relayer.quote(id, req), { fee: '1', feeTo: 5, expiresAtMs: Number.NaN }) };
    const out = await runHopLeg(plan, 0, env.deps({ relayer }));
    expect(reads).toEqual({ fee: 1, feeTo: 1, expiresAtMs: 1 });
    expect(out.legs[0]).toMatchObject({ state: 'submitted', orderFee: 5_000_000n });
    expect(env.submissions[0]?.body.order).toMatchObject({ fee: '5000000', feeTo: env.feeTo });
    // Invalid on the first (only) read: INVALID_INPUT, not a TypeError from a later read.
    const p2 = await makePlan({ hops: 1 }, 1_000_000_000n, 'flaky2');
    p2.env.nowMs = p2.plan.legs[0]?.dueAtMs ?? 0;
    reads.fee = 0; reads.feeTo = 0; reads.expiresAtMs = 0;
    const bad = { ...p2.env.relayer, quote: async (id: string, req: Parameters<typeof env.relayer.quote>[1]) => {
      const q = await p2.env.relayer.quote(id, req);
      return flaky({ ...q, fee: '1' as unknown as bigint }, { fee: 1n, feeTo: q.feeTo, expiresAtMs: q.expiresAtMs });
    } };
    expect(await codeOf(runHopLeg(p2.plan, 0, p2.env.deps({ relayer: bad })))).toBe('INVALID_INPUT');
    expect(p2.env.submissions).toHaveLength(0);
  });

  it('order fields: deadline <= now + 900 s, fee <= quote and <= 300 bps, amount = balance read at signing (HOP-REQ-6)', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.balances.set(plan.source, 1_000_000_123n); // balance moved since planning
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    const reads: string[] = [];
    const chain = { ...env.chain, tokenBalance: (t: HopLeg['to'], owner: HopLeg['to']) => { reads.push(owner); return env.chain.tokenBalance(t, owner); } };
    const out = await runHopLeg(plan, 0, env.deps({ chain }));
    // Destination snapshot is read before the source balance (an order landing in between cannot count as destination growth).
    expect(reads).toEqual([plan.legs[0]?.to, plan.source]);
    expect(out.legs[0]?.destBalanceBefore).toBe(0n);
    const o = env.submissions[0]?.body.order;
    expect(o?.amount).toBe('1000000123');
    expect(BigInt(o?.deadline ?? 0)).toBe(BigInt(Math.floor(env.nowMs / 1000) + 900));
    expect(BigInt(o?.fee ?? 0) * 10_000n).toBeLessThanOrEqual(BigInt(o?.amount ?? 0) * 300n);
    expect(env.zeroized.every(Boolean)).toBe(true);
  });

  it('request shape: no plan id, no previous-leg reference, only allowed keys (HOP-RLY-2); quote per leg at due time (HOP-RLY-1)', async () => {
    const { env, plan } = await makePlan({ hops: 2 });
    const before = env.quoteCalls.length;
    await runAll(env, plan);
    expect(env.quoteCalls.length - before).toBe(2);
    for (const q of env.quoteCalls.slice(before)) expect(Object.keys(q.req).sort()).toEqual(['amount', 'chainId', 'token']);
    for (const s of env.submissions) {
      expect(Object.keys(s.body).sort()).toEqual(['chainId', 'order', 'permit', 'signature']);
      const text = JSON.stringify(s.body);
      expect(text).not.toContain(plan.id);
      for (const l of plan.legs) if (l.index !== s.body.order.owner.length) expect(text.includes(l.relayerId) && l.relayerId.length > 3).toBe(false);
    }
  });

  it('refuses before due, stale quote, fee cap, tiny balance, zero balance, direct, unknown leg', async () => {
    const { env, plan } = await makePlan({ hops: 2 });
    expect(await codeOf(runHopLeg(plan, 0, env.deps()))).toBe('NOT_DUE');
    expect(await codeOf(runHopLeg(plan, 1, env.deps()))).toBe('NOT_DUE');
    expect(await codeOf(runHopLeg(plan, 9, env.deps()))).toBe('ILLEGAL_TRANSITION');
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    env.quoteTtlMs = 0;
    expect(await codeOf(runHopLeg(plan, 0, env.deps()))).toBe('QUOTE_STALE');
    env.quoteTtlMs = 60_000;
    env.feeBps = 400n;
    expect(await codeOf(runHopLeg(plan, 0, env.deps()))).toBe('FEE_CAP');
    env.feeBps = 10_000n;
    expect(await codeOf(runHopLeg(plan, 0, env.deps()))).toBe('AMOUNT_TOO_SMALL');
    env.feeBps = 50n;
    env.balances.set(plan.source, 0n);
    expect(await codeOf(runHopLeg(plan, 0, env.deps()))).toBe('AMOUNT_TOO_SMALL');
    expect(await codeOf(runHopLeg({ ...plan, chainId: 1 }, 0, env.deps()))).toBe('MAINNET_FORBIDDEN');
    expect(env.submissions).toHaveLength(0);
    const d = await makePlan({ hops: 1, relayerSelection: 'direct' });
    d.env.nowMs = d.plan.legs[0]?.dueAtMs ?? 0;
    expect(await codeOf(runHopLeg(d.plan, 0, d.env.deps()))).toBe('DIRECT_UNSUPPORTED');
    // already signing -> illegal
    const p2: HopPlan = { ...plan, legs: plan.legs.map((l, i) => (i === 0 ? { ...l, state: 'confirmed' } : l)) };
    expect(await codeOf(runHopLeg(p2, 0, env.deps()))).toBe('ILLEGAL_TRANSITION');
  });

  it('session gate declining leaves the plan due and signs nothing', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    env.authorize = false;
    const out = await runHopLeg(plan, 0, env.deps());
    expect(out.legs[0]?.state).toBe('due');
    expect(env.submissions).toHaveLength(0);
    expect(env.zeroized).toHaveLength(0);
  });

  it('key is zeroised even when signing path throws (HOP-REQ-9)', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    const badPermit = { ...env.chain, permitReader: { ...env.chain.permitReader, name: () => Promise.reject(new Error('boom')) } };
    expect(await codeOf(runHopLeg(plan, 0, env.deps({ chain: badPermit })))).toBe('boom');
    expect(env.zeroized).toEqual([true]);
  });

  it('persist-before-sign: stored state is `signing` with nonce before any signature exists; stored JSON has no signature', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    const seen: string[] = [];
    const store: PlanStore = {
      save: (p) => { seen.push(`${p.legs[0]?.state}:${p.legs[0]?.nonce !== undefined}:${env.submissions.length}:${env.zeroized.length}`); return Promise.resolve(); },
      load: () => Promise.resolve(null),
    };
    await runHopLeg(plan, 0, env.deps({ store }));
    expect(seen).toEqual(['signing:true:0:0', 'submitted:true:1:1']);
  });
});

describe('crash injection and resume (HOP-REQ-8)', () => {
  async function crashAfter(n: number) {
    const { env, plan } = await makePlan({ hops: 2 }, 1_000_000_000n, `crash${n}`);
    const real = createMemoryPlanStore();
    let saves = 0;
    const store: PlanStore = {
      save: async (p) => {
        if (saves++ === n) throw new Error('crash');
        await real.save(p);
      },
      load: (id) => real.load(id),
    };
    await real.save(plan);
    env.store = store;
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    return { env, plan, real, store };
  }

  it('crash while persisting `signing`: nothing was signed or sent', async () => {
    const { env, plan, real } = await crashAfter(0);
    await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('crash');
    expect(env.submissions).toHaveLength(0);
    expect(env.zeroized).toHaveLength(0);
    expect((await real.load(plan.id))?.legs[0]?.state).toBe('waiting');
  });

  it('crash after signing persisted: resume finds nonce used -> confirmed, exactly one sweep', async () => {
    const { env, plan, real } = await crashAfter(1); // signing saved, submitted save crashes
    await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('crash');
    const stored = await real.load(plan.id);
    expect(stored?.legs[0]?.state).toBe('signing');
    expect(stored?.legs[0]?.nonce).toBeDefined();
    env.store = real;
    const resumed = await resumePlan(plan.id, env.deps({ store: real }));
    expect(resumed?.legs[0]?.state).toBe('confirmed');
    expect(resumed?.legs[1]?.state).toBe('waiting');
    expect(env.submissions).toHaveLength(1);
    // finish leg 2
    env.nowMs = resumed?.legs[1]?.dueAtMs ?? 0;
    const fin = await runHopLeg(resumed as HopPlan, 1, env.deps({ store: real }));
    const fin2 = await resumeLeg(fin, 1, env.deps({ store: real }));
    expect(isComplete(fin2)).toBe(true);
    expect(env.submissions).toHaveLength(2);
  });

  it('signing persisted, relayer never got it: inside deadline stays; after deadline -> due; re-run sweeps once', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
    env.failSubmit = true;
    await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('relayer down');
    const stored = await env.store.load(plan.id);
    expect(stored?.legs[0]?.state).toBe('signing');
    expect(await resumeLeg(stored as HopPlan, 0, env.deps())).toEqual(stored);
    env.nowMs += 901_000;
    const due = await resumeLeg(stored as HopPlan, 0, env.deps());
    expect(due.legs[0]?.state).toBe('due');
    env.failSubmit = false;
    const out = await runHopLeg(due, 0, env.deps());
    expect(out.legs[0]?.state).toBe('submitted');
    expect(env.balances.get(plan.legs[0]?.to ?? '')).toBe(995_000_000n);
  });

  it('spec 4.4: past the deadline with the stored nonce unused, resume reads source and destination balances before choosing confirmed or due', async () => {
    const mk = async (seed: string) => {
      const { env, plan } = await makePlan({ hops: 2 }, 1_000_000_000n, seed);
      env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
      env.failSubmit = true;
      await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('relayer down');
      env.failSubmit = false;
      const stored = (await env.store.load(plan.id)) as HopPlan;
      env.nowMs += 901_000;
      return { env, stored, l0: stored.legs[0] as HopLeg };
    };
    // An earlier order for this leg landed: source empty, destination funded -> confirmed, next leg scheduled.
    const a = await mk('rec-a');
    a.env.balances.set(a.l0.from, 0n);
    a.env.balances.set(a.l0.to, 995_000_000n);
    const ra = await resumeLeg(a.stored, 0, a.env.deps());
    expect(ra.legs[0]?.state).toBe('confirmed');
    expect(ra.legs[1]?.state).toBe('waiting');
    expect((await a.env.store.load(a.stored.id))?.legs[0]?.state).toBe('confirmed');
    // Destination funded (e.g. dust) but the source still holds the funds -> due, so the re-run sweeps them.
    const b = await mk('rec-b');
    b.env.balances.set(b.l0.to, 1n);
    expect((await resumeLeg(b.stored, 0, b.env.deps())).legs[0]?.state).toBe('due');
    // Destination grew by a full order but the source still holds funds -> due.
    const f = await mk('rec-f');
    f.env.balances.set(f.l0.to, 995_000_000n);
    expect((await resumeLeg(f.stored, 0, f.env.deps())).legs[0]?.state).toBe('due');
    // Both empty -> due (nothing landed here).
    const c = await mk('rec-c');
    c.env.balances.set(c.l0.from, 0n);
    expect((await resumeLeg(c.stored, 0, c.env.deps())).legs[0]?.state).toBe('due');
    // Source emptied elsewhere, destination grew by less than orderAmount - highest fee signed -> due.
    const d = await mk('rec-d');
    expect(d.l0).toMatchObject({ orderAmount: 1_000_000_000n, orderFee: 5_000_000n, destBalanceBefore: 0n });
    d.env.balances.set(d.l0.from, 0n);
    d.env.balances.set(d.l0.to, 994_999_999n);
    expect((await resumeLeg(d.stored, 0, d.env.deps())).legs[0]?.state).toBe('due');
    // Stored before the destination snapshot or order amount existed: no evidence, never confirmed by balances -> due.
    const e = await mk('rec-e');
    e.env.balances.set(e.l0.from, 0n);
    e.env.balances.set(e.l0.to, 995_000_000n);
    for (const k of ['destBalanceBefore', 'orderAmount'] as const) {
      const legacy: HopPlan = { ...e.stored, legs: e.stored.legs.map((l, i) => (i === 0 ? Object.fromEntries(Object.entries(l).filter(([x]) => x !== k)) as unknown as HopLeg : l)) };
      expect((await resumeLeg(legacy, 0, e.env.deps())).legs[0]?.state).toBe('due');
    }
  });

  it('spec 4.4 reconcile needs destination balance evidence: an external destination that already held funds is not taken for a landed sweep', async () => {
    const ext = getAddress('0x00000000000000000000000000000000000e0e01');
    const mk = async (seed: string) => {
      const { env, plan } = await makePlan({ hops: 1, finalDestination: { kind: 'external', address: ext } }, 1_000_000_000n, seed);
      env.fund(TOKEN, ext, 2_000_000_000n);
      env.nowMs = plan.legs[0]?.dueAtMs ?? 0;
      env.failSubmit = true;
      await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('relayer down');
      env.failSubmit = false;
      const stored = (await env.store.load(plan.id)) as HopPlan;
      env.nowMs += 901_000;
      return { env, stored, order: env.submissions[0]?.body as SweepSubmission };
    };
    // Source swept elsewhere, destination unchanged (but funded): no confirm, the plan is not complete.
    const a = await mk('ext-a');
    expect(a.stored.legs[0]).toMatchObject({ to: ext, destBalanceBefore: 2_000_000_000n });
    a.env.balances.set(a.stored.legs[0]?.from ?? '', 0n);
    const ra = await resumeLeg(a.stored, 0, a.env.deps());
    expect(ra.legs[0]?.state).toBe('due');
    expect(isComplete(ra)).toBe(false);
    // The order does land on top of the existing funds: confirmed.
    const b = await mk('ext-b');
    const wall = b.env.nowMs;
    b.env.nowMs -= 901_000;
    await b.env.relayer.submit('a', b.order);
    b.env.nowMs = wall;
    b.env.usedNonces.clear(); // as if landed under another nonce: only the balances tell
    const rb = await resumeLeg(b.stored, 0, b.env.deps());
    expect(rb.legs[0]?.state).toBe('confirmed');
    expect(isComplete(rb)).toBe(true);
  });

  it('resume edge cases: untouched legs, unknown id, missing nonce, bad index', async () => {
    const { env, plan } = await makePlan({ hops: 2 });
    expect(await resumeLeg(plan, 0, env.deps())).toBe(plan);
    expect(await resumePlan('nope', env.deps())).toBeNull();
    await env.store.save(plan);
    expect((await resumePlan(plan.id, env.deps()))?.legs[0]?.state).toBe('waiting');
    const bad: HopPlan = { ...plan, legs: plan.legs.map((l, i) => (i === 0 ? { ...l, state: 'signing' } : l)) };
    expect(await codeOf(resumeLeg(bad, 0, env.deps()))).toBe('ILLEGAL_TRANSITION');
    expect(await codeOf(resumeLeg(plan, 7, env.deps()))).toBe('ILLEGAL_TRANSITION');
    expect(await codeOf(resumeLeg({ ...plan, chainId: 1 }, 0, env.deps()))).toBe('MAINNET_FORBIDDEN');
  });
});
