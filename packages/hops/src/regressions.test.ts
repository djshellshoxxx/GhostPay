/**
 * GP-HOPS-FINAL regressions. Each block names the finding in docs/handoffs/GP-HOPS-FINAL/FINDINGS.md.
 * Written to fail on the pre-fix source (`da26adff`) and pass after the fix.
 */
import { getAddress } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import { resumeLeg, resumePlan, runHopLeg } from './execute.js';
import { makePlan, setup, TOKEN } from './helpers.testutil.js';
import { isComplete, reduce } from './machine.js';
import { planHops, validatePlan } from './plan.js';
import { assertNoPresign, createMemoryPlanStore, createSealedPlanStore, parsePlan, serializePlan, type BlobStore, type Sealer } from './store.js';
import { DEADLINE_SKEW_S, type HopPlan, type HopQuote, type PlanStore } from './types.js';

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return 'none';
};
const syncCode = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).name;
  }
  return 'none';
};
const leg = (p: HopPlan | null | undefined, i: number): HopPlan['legs'][number] => {
  const l = p?.legs[i];
  if (l === undefined) throw new Error('no leg');
  return l;
};

describe('HOPS-REC-3: confirming a leg never revives a cancelled or failed successor', () => {
  it('cancel(leg 1) while leg 0 is in flight; confirm(leg 0) keeps leg 1 cancelled', async () => {
    const { plan } = await makePlan({ hops: 2 });
    let p = reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs });
    p = reduce(p, { type: 'beginSigning', leg: 0, nonce: 1n, deadlineS: 10n });
    p = reduce(p, { type: 'cancel', leg: 1 });
    p = reduce(p, { type: 'confirmed', leg: 0, nowMs: 5 });
    expect(leg(p, 1).state).toBe('cancelled');
    p = reduce(reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs }), { type: 'beginSigning', leg: 0, nonce: 1n, deadlineS: 10n });
    p = reduce(p, { type: 'fail', leg: 1 });
    expect(leg(reduce(p, { type: 'confirmed', leg: 0, nowMs: 5 }), 1).state).toBe('failed');
  });
});

describe('HOPS-REC-1/2: the store, not a caller snapshot, decides whether a leg may be signed', () => {
  it('a stale `due` snapshot after a durable `signing` cannot sign a second order', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    env.failSubmit = true;
    await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('relayer down');
    env.failSubmit = false;
    const firstNonce = leg(await env.store.load(plan.id), 0).nonce;
    expect(await codeOf(runHopLeg(plan, 0, env.deps()))).toBe('ILLEGAL_TRANSITION');
    expect(env.submissions).toHaveLength(1);
    expect(leg(await env.store.load(plan.id), 0).nonce).toBe(firstNonce);
  });

  it('two concurrent runs of the same leg submit exactly once and keep the submitted nonce', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    const results = await Promise.allSettled([runHopLeg(plan, 0, env.deps()), runHopLeg(plan, 0, env.deps())]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(env.submissions).toHaveLength(1);
    const stored = leg(await env.store.load(plan.id), 0);
    expect(stored.state).toBe('submitted');
    expect(String(stored.nonce)).toBe(env.submissions[0]?.body.order.nonce);
  });

  it('concurrent resumePlan and runHopLeg leave one consistent stored plan', async () => {
    const { env, plan } = await makePlan({ hops: 2 });
    env.nowMs = leg(plan, 0).dueAtMs;
    await env.store.save(plan);
    await Promise.allSettled([runHopLeg(plan, 0, env.deps()), resumePlan(plan.id, env.deps()), runHopLeg(plan, 0, env.deps())]);
    expect(env.submissions).toHaveLength(1);
    const p = (await resumePlan(plan.id, env.deps())) as HopPlan;
    expect(leg(p, 0).state).toBe('confirmed');
  });
});

describe('HOPS-REC-4/5/6, FIN-3: an uncertain order is never replaced while it can still land, and a late landing is detected', () => {
  async function signingLeg() {
    const { env, plan } = await makePlan({ hops: 2 });
    env.nowMs = leg(plan, 0).dueAtMs;
    env.failSubmit = true;
    await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('relayer down');
    env.failSubmit = false;
    const stored = (await env.store.load(plan.id)) as HopPlan;
    return { env, plan, stored, deadlineS: leg(stored, 0).deadlineS as bigint };
  }

  it('no revert to `due` within the clock-skew margin after the deadline', async () => {
    const { env, stored, deadlineS } = await signingLeg();
    env.nowMs = Number(deadlineS + 1n) * 1000;
    expect(leg(await resumeLeg(stored, 0, env.deps()), 0).state).toBe('signing');
    env.nowMs = Number(deadlineS + BigInt(DEADLINE_SKEW_S) + 1n) * 1000;
    expect(leg(await resumeLeg(stored, 0, env.deps()), 0).state).toBe('due');
  });

  it('a reverted attempt keeps its nonce as evidence; if it lands late the leg confirms instead of sticking', async () => {
    const { env, plan, stored, deadlineS } = await signingLeg();
    const first = leg(stored, 0);
    env.nowMs = Number(deadlineS + BigInt(DEADLINE_SKEW_S) + 1n) * 1000;
    const due = await resumeLeg(stored, 0, env.deps());
    expect(leg(due, 0).attempts?.map((a) => a.nonce)).toEqual([first.nonce]);
    // The first order lands late (e.g. lagging RPC / block time behind the wall clock).
    const sub = env.submissions[0]?.body;
    if (sub === undefined) throw new Error('no submission');
    env.usedNonces.add(`${sub.order.owner}:${sub.order.nonce}`);
    env.balances.set(first.from, 0n);
    env.balances.set(first.to, BigInt(sub.order.amount) - BigInt(sub.order.fee));
    const out = await runHopLeg(due, 0, env.deps());
    expect(leg(out, 0).state).toBe('confirmed');
    expect(leg(out, 1).state).toBe('waiting');
    expect(env.submissions).toHaveLength(1);
    // resumePlan finds it too.
    expect(leg(await resumePlan(plan.id, env.deps()), 0).state).toBe('confirmed');
  });

  it('fail -> retry from `submitted` keeps the nonce and refuses a new order while the old one may land', async () => {
    const { env, stored } = await signingLeg();
    let p = reduce(stored, { type: 'fail', leg: 0 });
    expect(leg(p, 0).nonce).toBeDefined();
    p = reduce(p, { type: 'retry', leg: 0 });
    expect(leg(p, 0).attempts).toHaveLength(1);
    await env.store.save(p);
    expect(await codeOf(runHopLeg(p, 0, env.deps()))).toBe('ATTEMPT_PENDING');
    expect(env.submissions).toHaveLength(1);
    env.nowMs = Number((leg(stored, 0).deadlineS as bigint) + BigInt(DEADLINE_SKEW_S) + 1n) * 1000;
    const out = await runHopLeg(p, 0, env.deps());
    expect(leg(out, 0).state).toBe('submitted');
    expect(env.submissions).toHaveLength(2);
  });

  it('a `due` or `failed` leg whose earlier attempt is used confirms on resume', async () => {
    const { env, stored } = await signingLeg();
    const sub = env.submissions[0]?.body;
    if (sub === undefined) throw new Error('no submission');
    const failed = reduce(stored, { type: 'fail', leg: 0 });
    const retried = reduce(failed, { type: 'retry', leg: 0 });
    // Not landed yet: due/failed legs stay as they are.
    await env.store.save(failed);
    expect(leg(await resumeLeg(failed, 0, env.deps()), 0).state).toBe('failed');
    await env.store.save(retried);
    expect(leg(await resumeLeg(retried, 0, env.deps()), 0).state).toBe('due');
    env.usedNonces.add(`${sub.order.owner}:${sub.order.nonce}`);
    await env.store.save(failed);
    expect(leg(await resumeLeg(failed, 0, env.deps()), 0).state).toBe('confirmed');
    await env.store.save(retried);
    expect(leg(await resumeLeg(retried, 0, env.deps()), 0).state).toBe('confirmed');
  });

  it('revertToDue keeps the tx hash of a submitted order with its nonce', async () => {
    const { plan } = await makePlan({ hops: 1 });
    let p = reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs });
    p = reduce(p, { type: 'beginSigning', leg: 0, nonce: 9n, deadlineS: 10n });
    p = reduce(p, { type: 'submitted', leg: 0, txHash: `0x${'ab'.repeat(32)}` });
    p = reduce(p, { type: 'revertToDue', leg: 0 });
    expect(leg(p, 0).attempts).toEqual([{ nonce: 9n, deadlineS: 10n, txHash: `0x${'ab'.repeat(32)}` }]);
    expect(parsePlan(serializePlan(p))).toEqual(p);
    // `confirmed` from `due` needs evidence of an earlier order.
    expect(syncCode(() => reduce(reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs }), { type: 'confirmed', leg: 0, nowMs: 1 }))).toBe('ILLEGAL_TRANSITION');
  });
});

describe('HOPS-FIN-1/7: the user total-fee limit holds at signing and is compared exactly', () => {
  it('fresh quotes above preview cannot push the realised total above maxTotalFeeBps', async () => {
    const { env, plan } = await makePlan({ hops: 3, maxTotalFeeBps: 500 });
    let p = plan;
    env.nowMs = leg(p, 0).dueAtMs;
    env.feeBps = 290n; // below the 300 bps per-leg cap, far above the 50 bps preview
    p = await runHopLeg(p, 0, env.deps());
    p = await resumeLeg(p, 0, env.deps());
    env.nowMs = leg(p, 1).dueAtMs;
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('FEE_CAP');
    expect(env.submissions).toHaveLength(1);
    const after = leg(await env.store.load(plan.id), 1);
    expect(['waiting', 'due']).toContain(after.state);
    expect(after.nonce).toBeUndefined();
  });

  it('a modelled total of 500.3 bps is refused under a 500 bps limit (no floor rounding)', async () => {
    const fees = [25_030n, 25_000n]; // 250.3 + 256.4 bps per leg (under 300); total 50_030 / 1_000_000 = 500.3 bps
    const { env, input } = await setup(1_000_000n, {
      hops: 2,
      quotes: (j: number): Promise<HopQuote> => Promise.resolve({ fee: fees[j - 1] ?? 0n, feeTo: getAddress('0x00000000000000000000000000000000000fee01'), expiresAtMs: 1 }),
    });
    expect(await codeOf(planHops(input, { addrs: env.addrs, rng: env.rng, nowMs: () => env.nowMs }))).toBe('FEE_CAP');
  });
});

describe('HOPS-FIN-2/6: a malformed quote is refused before anything is persisted or signed', () => {
  const bad: [string, (q: HopQuote, from: string, to: string) => HopQuote, string][] = [
    ['zero feeTo', (q) => ({ ...q, feeTo: '0x0000000000000000000000000000000000000000' }), 'INVALID_INPUT'],
    ['feeTo = owner', (q, from) => ({ ...q, feeTo: from as HopQuote['feeTo'] }), 'INVALID_INPUT'],
    ['feeTo = destination', (q, _f, to) => ({ ...q, feeTo: to as HopQuote['feeTo'] }), 'INVALID_INPUT'],
    ['feeTo = token', (q) => ({ ...q, feeTo: TOKEN }), 'INVALID_INPUT'],
    ['feeTo not an address', (q) => ({ ...q, feeTo: '0x1234' }), 'INVALID_INPUT'],
    ['fee is a number', (q) => ({ ...q, fee: 1 as unknown as bigint }), 'INVALID_INPUT'],
    ['negative fee', (q) => ({ ...q, fee: -1n }), 'INVALID_INPUT'],
    ['NaN expiry', (q) => ({ ...q, expiresAtMs: Number.NaN }), 'QUOTE_STALE'],
    ['missing expiry', (q) => ({ ...q, expiresAtMs: undefined as unknown as number }), 'QUOTE_STALE'],
  ];
  it.each(bad)('%s', async (_name, mutate, code) => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    const l = leg(plan, 0);
    const relayer = { ...env.relayer, quote: async (id: string, req: { chainId: number; token: HopQuote['feeTo']; amount: string }) => mutate(await env.relayer.quote(id, req), l.from, l.to) };
    expect(await codeOf(runHopLeg(plan, 0, env.deps({ relayer })))).toBe(code);
    expect(await env.store.load(plan.id)).toBeNull();
    expect(env.submissions).toHaveLength(0);
    expect(env.zeroized).toHaveLength(0);
  });

  it('feeTo equal to the sweep relayer contract is refused', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    const relayer = { ...env.relayer, quote: async (id: string, req: { chainId: number; token: HopQuote['feeTo']; amount: string }) => ({ ...(await env.relayer.quote(id, req)), feeTo: env.sweepRelayer }) };
    expect(await codeOf(runHopLeg(plan, 0, env.deps({ relayer })))).toBe('INVALID_INPUT');
  });
});

describe('HOPS-FIN-4: an external final destination cannot be the token contract or the zero address', () => {
  it.each([['token', TOKEN], ['zero', '0x0000000000000000000000000000000000000000']])('%s', async (_n, address) => {
    const { env, input } = await setup(1_000_000_000n, { hops: 1, finalDestination: { kind: 'external', address: address as HopQuote['feeTo'] } });
    expect(await codeOf(planHops(input, { addrs: env.addrs, rng: env.rng, nowMs: () => env.nowMs }))).toBe('INVALID_INPUT');
  });
});

describe('HOPS-FIN-5 / SER-1: parsePlan only returns structurally valid plans', () => {
  async function text(): Promise<{ plan: HopPlan; json: Record<string, unknown> }> {
    const { plan } = await makePlan({ hops: 2 });
    return { plan, json: JSON.parse(serializePlan(plan)) as Record<string, unknown> };
  }
  const legsOf = (j: Record<string, unknown>): Record<string, unknown>[] => j['legs'] as Record<string, unknown>[];
  const cases: [string, (j: Record<string, unknown>) => void][] = [
    ['empty leg object', (j) => { j['legs'] = [{}]; }],
    ['unknown state', (j) => { (legsOf(j)[0] as Record<string, unknown>)['state'] = 'bogus'; }],
    ['amount as JSON number', (j) => { (legsOf(j)[0] as Record<string, unknown>)['expectedAmountIn'] = 5; }],
    ['amount as decimal string', (j) => { (legsOf(j)[0] as Record<string, unknown>)['expectedFee'] = { __big__: '1e3' }; }],
    ['bigint marker with extra key', (j) => { (legsOf(j)[0] as Record<string, unknown>)['expectedFee'] = { __big__: '1', x: 1 }; }],
    ['bigint marker not a string', (j) => { (legsOf(j)[0] as Record<string, unknown>)['expectedFee'] = { __big__: 7 }; }],
    ['residue between legs', (j) => { (legsOf(j)[1] as Record<string, unknown>)['expectedAmountIn'] = { __big__: '1' }; }],
    ['bad address', (j) => { (legsOf(j)[0] as Record<string, unknown>)['to'] = '0xnot'; }],
    ['negative index', (j) => { (legsOf(j)[0] as Record<string, unknown>)['index'] = -1; }],
    ['missing id', (j) => { delete j['id']; }],
    ['weak flag missing', (j) => { delete j['weak']; }],
    ['token not an address', (j) => { j['token'] = 42; }],
    ['legs not an array', (j) => { j['legs'] = {}; }],
    ['nonce on a waiting leg', (j) => { (legsOf(j)[0] as Record<string, unknown>)['nonce'] = { __big__: '1' }; }],
    ['unknown leg field', (j) => { (legsOf(j)[0] as Record<string, unknown>)['v'] = 27; }],
    ['delay bounds not numbers', (j) => { j['delay'] = { minMs: 'a', maxMs: 1 }; }],
    ['attempt with stray key', (j) => { (legsOf(j)[0] as Record<string, unknown>)['attempts'] = [{ nonce: { __big__: '1' }, deadlineS: { __big__: '2' }, r: '0x' }]; }],
    ['negative fee cap', (j) => { j['maxTotalFeeBps'] = -1; }],
  ];
  it.each(cases)('%s -> INVALID_INPUT family', async (_name, mutate) => {
    const { json } = await text();
    mutate(json);
    expect(['INVALID_INPUT', 'CONSOLIDATION', 'PRESIGN_FORBIDDEN', 'NOT_ACKED', 'ADDRESS_REUSE', 'AMOUNT_TOO_SMALL']).toContain(syncCode(() => parsePlan(JSON.stringify(json))));
  });

  it('round-trips valid plans, including legacy plans without attempts or maxTotalFeeBps', async () => {
    const { plan, json } = await text();
    expect(parsePlan(serializePlan(plan))).toEqual(plan);
    delete json['maxTotalFeeBps'];
    expect(parsePlan(JSON.stringify(json)).legs).toEqual(plan.legs);
  });
});

describe('HOPS-SER-2/4: every store path enforces the presign whitelist and fails closed with HopError', () => {
  it('serializePlan (and so every store) refuses a leg carrying permit-signature-shaped fields', async () => {
    const { plan } = await makePlan({ hops: 1 });
    const smuggled = { ...plan, legs: plan.legs.map((l) => ({ ...l, r: '0x01', v: 27 })) } as unknown as HopPlan;
    expect(syncCode(() => serializePlan(smuggled))).toBe('PRESIGN_FORBIDDEN');
    const store: PlanStore = createMemoryPlanStore();
    expect(await codeOf(store.save(smuggled))).toBe('PRESIGN_FORBIDDEN');
  });

  it('a cyclic object graph is refused with a HopError, not a RangeError', async () => {
    const { plan } = await makePlan({ hops: 1 });
    const cyclic = { ...plan, extra: {} as Record<string, unknown> };
    cyclic.extra['self'] = cyclic;
    expect(syncCode(() => serializePlan(cyclic as unknown as HopPlan))).toBe('INVALID_INPUT');
  });
});

describe('fail-closed store and plan checks for the new fields', () => {
  it('rejects bad fee limits, attempt history on never-due legs, stray attempt keys and oversize input', async () => {
    const { plan } = await makePlan({ hops: 1 });
    const { validatePlan } = await import('./plan.js');
    expect(syncCode(() => validatePlan({ ...plan, maxTotalFeeBps: 10_001 }))).toBe('INVALID_INPUT');
    expect(syncCode(() => validatePlan({ ...plan, maxTotalFeeBps: 1.5 }))).toBe('INVALID_INPUT');
    const withHistory = { ...plan, legs: plan.legs.map((l) => ({ ...l, attempts: [{ nonce: 1n, deadlineS: 2n }] })) };
    expect(syncCode(() => serializePlan(withHistory))).toBe('PRESIGN_FORBIDDEN');
    const due = reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs });
    const stray = { ...due, legs: due.legs.map((l) => ({ ...l, attempts: [{ nonce: 1n, deadlineS: 2n, v: 27 }] })) } as unknown as HopPlan;
    expect(syncCode(() => serializePlan(stray))).toBe('PRESIGN_FORBIDDEN');
    expect(syncCode(() => parsePlan('x'.repeat(300_000)))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(7 as unknown as string))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan('[]'))).toBe('INVALID_INPUT');
    const j = JSON.parse(serializePlan(plan)) as Record<string, unknown>;
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, signature: '0x' })))).toBe('PRESIGN_FORBIDDEN');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, extra: 1 })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, chainId: 1 })))).toBe('MAINNET_FORBIDDEN');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, handoff: 'x' })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, relayerSelection: 'x' })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, externalDestination: 'no' })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, delay: { minMs: 1, maxMs: 2, x: 3 } })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, delay: 5 })))).toBe('INVALID_INPUT');
    const legs = j['legs'] as Record<string, unknown>[];
    const withLeg = (patch: Record<string, unknown>): string => JSON.stringify({ ...j, legs: [{ ...legs[0], ...patch }] });
    expect(syncCode(() => parsePlan(withLeg({ relayerId: '' })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(withLeg({ to: (legs[0]?.['to'] as string).toLowerCase() })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(withLeg({ txHash: '0x12' })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(withLeg({ attempts: 'x' })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(withLeg({ attempts: [5] })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(withLeg({ toIndex: -2 })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(withLeg({ expectedFee: { __big__: '9'.repeat(79) } })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(withLeg({ nonce: 5 })))).toBe('INVALID_INPUT');
    expect(syncCode(() => parsePlan(JSON.stringify({ ...j, legs: [legs[0], legs[0], legs[0], legs[0], legs[0]] })))).toBe('INVALID_INPUT');
  });
});

describe('HOPS-EXT-2 (#917 cross-orchestrator note): addresses must be canonical, so case cannot hide reuse', () => {
  it('validatePlan refuses a lowercase copy of an earlier address and any non-checksummed address', async () => {
    const { plan } = await makePlan({ hops: 2 });
    const l0 = leg(plan, 0);
    const l1 = leg(plan, 1);
    const lower = <T extends string>(a: T): T => a.toLowerCase() as T;
    const { validatePlan } = await import('./plan.js');
    expect(syncCode(() => validatePlan({ ...plan, legs: [l0, { ...l1, to: lower(plan.source) }] }))).toBe('INVALID_INPUT');
    expect(syncCode(() => validatePlan({ ...plan, legs: [l0, { ...l1, to: lower(l1.to) }] }))).toBe('INVALID_INPUT');
    expect(syncCode(() => validatePlan({ ...plan, token: lower(plan.token) }))).toBe('INVALID_INPUT');
    expect(syncCode(() => validatePlan({ ...plan, source: lower(plan.source), legs: plan.legs.map((x, i) => (i === 0 ? { ...x, from: lower(x.from) } : x)) }))).toBe('INVALID_INPUT');
    expect(() => validatePlan(plan)).not.toThrow();
  });
});

describe('completion stays truthful after the fixes', () => {
  it('3-leg run completes, conserves value and stores the fee limit', async () => {
    const { env, plan } = await makePlan({ hops: 3, maxTotalFeeBps: 400 });
    expect(plan.maxTotalFeeBps).toBe(400);
    let p = plan;
    for (let i = 0; i < 3; i++) {
      env.nowMs = Math.max(env.nowMs, leg(p, i).dueAtMs);
      p = await runHopLeg(p, i, env.deps());
      p = await resumeLeg(p, i, env.deps());
    }
    expect(isComplete(p)).toBe(true);
    const fin = leg(p, 2);
    expect((env.balances.get(fin.to) ?? 0n) + (env.balances.get(env.feeTo) ?? 0n)).toBe(1_000_000_000n);
  });
});

describe('HOPS-EXT-3 (#917 independent review): store binding and boundary checks', () => {
  const ZERO = '0x0000000000000000000000000000000000000000';
  // Test-only sealer: XOR with a fixed byte (stands in for an AEAD; the binding under test is the id check).
  const sealer: Sealer = {
    seal: (b) => Promise.resolve(b.map((x) => x ^ 0x5a)),
    open: (b) => Promise.resolve(b.map((x) => x ^ 0x5a)),
  };
  const blobStore = (): BlobStore & { m: Map<string, Uint8Array> } => {
    const m = new Map<string, Uint8Array>();
    return { m, put: (k, v) => Promise.resolve(void m.set(k, v)), get: (k) => Promise.resolve(m.get(k) ?? null) };
  };

  it('a sealed blob of another plan swapped under this id is refused, not loaded', async () => {
    const a = (await makePlan({ hops: 1 }, 1_000_000_000n, 'ext3-a')).plan;
    const b = (await makePlan({ hops: 2 }, 1_000_000_000n, 'ext3-b')).plan;
    expect(a.id).not.toBe(b.id);
    const blobs = blobStore();
    const store = createSealedPlanStore(blobs, sealer);
    await store.save(a);
    await store.save(b);
    blobs.m.set(`hops/${a.id}`, blobs.m.get(`hops/${b.id}`) as Uint8Array);
    expect(await codeOf(store.load(a.id))).toBe('INVALID_INPUT');
    expect((await store.load(b.id))?.id).toBe(b.id);
  });

  it('the memory store refuses a record whose plan id differs from the key', async () => {
    const a = (await makePlan({ hops: 1 }, 1_000_000_000n, 'ext3-c')).plan;
    const b = (await makePlan({ hops: 1 }, 1_000_000_000n, 'ext3-d')).plan;
    const store = createMemoryPlanStore();
    store.raw.set(a.id, serializePlan(b));
    expect(await codeOf(store.load(a.id))).toBe('INVALID_INPUT');
  });

  it('the sealed store refuses invalid UTF-8 instead of replacing it', async () => {
    const a = (await makePlan({ hops: 1 }, 1_000_000_000n, 'ext3-e')).plan;
    const blobs = blobStore();
    const store = createSealedPlanStore(blobs, sealer);
    const text = serializePlan(a);
    const id = `"relayerId":"${leg(a, 0).relayerId}"`;
    expect(text.includes(id)).toBe(true);
    const enc = new TextEncoder();
    const [head, tail] = [text.slice(0, text.indexOf(id) + id.length - 1), text.slice(text.indexOf(id) + id.length - 1)];
    const bytes = new Uint8Array([...enc.encode(head), 0xff, ...enc.encode(tail)]);
    blobs.m.set(`hops/${a.id}`, await sealer.seal(bytes));
    expect(await codeOf(store.load(a.id))).toBe('INVALID_INPUT');
  });

  it('validatePlan refuses a leg sending to the token or the zero address, and a zero source', async () => {
    const { plan } = await makePlan({ hops: 2 });
    const last = leg(plan, 1);
    for (const to of [TOKEN, ZERO]) {
      const bad: HopPlan = { ...plan, legs: [leg(plan, 0), { ...last, to: getAddress(to) }] };
      expect(syncCode(() => validatePlan(bad))).toBe('INVALID_INPUT');
    }
    const zeroSrc: HopPlan = { ...plan, source: getAddress(ZERO), legs: [{ ...leg(plan, 0), from: getAddress(ZERO) }, last] };
    expect(syncCode(() => validatePlan(zeroSrc))).toBe('INVALID_INPUT');
  });

  it('assertNoPresign refuses a deadline on a leg that has not been signed', async () => {
    const { plan } = await makePlan({ hops: 1 });
    for (const state of ['planned', 'waiting', 'due'] as const) {
      const bad: HopPlan = { ...plan, legs: [{ ...leg(plan, 0), state, deadlineS: 10n }] };
      expect(syncCode(() => assertNoPresign(bad))).toBe('PRESIGN_FORBIDDEN');
    }
  });

  it('a polluted Object.prototype.__big__ does not change how plans parse', async () => {
    const { plan } = await makePlan({ hops: 1 });
    const text = serializePlan(plan);
    const proto = Object.prototype as Record<string, unknown>;
    proto['__big__'] = '1';
    try {
      expect(syncCode(() => parsePlan(text))).toBe('none');
    } finally {
      delete proto['__big__'];
    }
  });
});
