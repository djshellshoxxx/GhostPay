/**
 * Milestone E independent review of the GP-HOPS-FINAL fix diff (17636a85..1ed94b06): regressions for
 * HOPS-E-1..E-9. Each test was red against 1ed94b06 and pins the fixed behaviour (see
 * docs/handoffs/GP-HOPS-FINAL/FINDINGS.md).
 */
import { describe, expect, it } from 'vitest';
import { resumeLeg, resumePlan, runHopLeg } from './execute.js';
import { makePlan } from './helpers.testutil.js';
import { reduce } from './machine.js';
import { planHops } from './plan.js';
import { serializePlan } from './store.js';
import { DEADLINE_SKEW_S, MAX_ATTEMPTS, type HopDeps, type HopPlan, type RelayerClient } from './types.js';
import type { SimEnv } from './stub.testutil.js';

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return 'none';
};
const leg = (p: HopPlan | null | undefined, i: number): HopPlan['legs'][number] => {
  const l = p?.legs[i];
  if (l === undefined) throw new Error('no leg');
  return l;
};
const past = (deadlineS: bigint | undefined): number => Number((deadlineS ?? 0n) + BigInt(DEADLINE_SKEW_S) + 1n) * 1000;

/** Runs leg i to a confirmed state through the executor. */
async function confirmLeg(env: SimEnv, p: HopPlan, i: number): Promise<HopPlan> {
  env.nowMs = Math.max(env.nowMs, leg(p, i).dueAtMs);
  const sub = await runHopLeg(p, i, env.deps());
  return resumeLeg(sub, i, env.deps());
}

describe('R1 (HOPS-E-2): attempts history vs parsePlan MAX_ATTEMPTS', () => {
  it('after MAX_ATTEMPTS failed submissions the leg refuses to sign again and the stored plan still loads', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    env.failSubmit = true;
    let p: HopPlan = plan;
    for (let n = 0; n < MAX_ATTEMPTS; n++) {
      await expect(runHopLeg(p, 0, env.deps())).rejects.toThrow('relayer down');
      const stored = await env.store.load(plan.id);
      env.nowMs = past(leg(stored, 0).deadlineS);
      p = await resumeLeg(p, 0, env.deps());
      expect(leg(p, 0).state).toBe('due');
    }
    expect(leg(p, 0).attempts).toHaveLength(MAX_ATTEMPTS);
    const signed = env.submissions.length;
    expect(await codeOf(runHopLeg(p, 0, env.deps()))).toBe('ATTEMPT_LIMIT');
    expect(env.submissions).toHaveLength(signed);
    expect(await codeOf(env.store.load(plan.id))).toBe('none');
    expect(await codeOf(resumePlan(plan.id, env.deps()))).toBe('none');
  });
});

describe('R2 (HOPS-E-1/E-5): values the executor persists must be readable by parsePlan', () => {
  it('a relayer txHash that is not 32 bytes does not make the in-flight plan unloadable', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    const relayer: RelayerClient = {
      quote: (id, req) => env.relayer.quote(id, req),
      submit: async (id, body) => {
        await env.relayer.submit(id, body);
        return { txHash: '0x1234' };
      },
    };
    const out = await runHopLeg(plan, 0, env.deps({ relayer }));
    expect(leg(out, 0).state).toBe('submitted');
    expect(await codeOf(env.store.load(plan.id))).toBe('none');
    expect(await codeOf(resumePlan(plan.id, env.deps()))).toBe('none');
  });

  it('a millisecond clock with a fractional part does not make the plan unloadable', async () => {
    const { env, plan } = await makePlan({ hops: 2 }, 1_000_000_000n, 'frac');
    env.nowMs = leg(plan, 0).dueAtMs;
    await runHopLeg(plan, 0, env.deps());
    // e.g. wallClockMs = () => performance.timeOrigin + performance.now(); HopDeps does not require integers.
    env.nowMs += 0.5;
    // `confirmed` writes the next leg's dueAtMs = nowMs + delayMs and saves it.
    expect(await codeOf(resumePlan(plan.id, env.deps()))).toBe('none');
    expect(await codeOf(env.store.load(plan.id))).toBe('none');
  });

  it('planHops refuses a relayer id that parsePlan could not read back (empty or longer than 128)', async () => {
    for (const id of ['r'.repeat(129), '']) {
      expect(await codeOf(makePlan({ hops: 1, relayers: [{ id, url: 'http://a' }], relayerSelection: 'same' }))).toBe('INVALID_INPUT');
    }
    const ok = await makePlan({ hops: 1, relayers: [{ id: 'r'.repeat(128), url: 'http://a' }], relayerSelection: 'same' });
    ok.env.nowMs = leg(ok.plan, 0).dueAtMs;
    await runHopLeg(ok.plan, 0, ok.env.deps());
    expect(await codeOf(ok.env.store.load(ok.plan.id))).toBe('none');
  });

  it('planHops floors a fractional clock and refuses a non-finite one', async () => {
    const { env, input } = await makePlan({ hops: 1 });
    const at = (t: number): ReturnType<typeof planHops> => planHops(input, { addrs: env.addrs, rng: env.rng, nowMs: () => t });
    const p = await at(1_700_000_000_000.75);
    expect(p.createdAtMs).toBe(1_700_000_000_000);
    expect(Number.isSafeInteger(leg(p, 0).dueAtMs)).toBe(true);
    for (const t of [Number.NaN, Number.POSITIVE_INFINITY, -1]) expect(await codeOf(at(t))).toBe('INVALID_INPUT');
  });
});

describe('R3 (HOPS-E-3/E-4/E-6): total fee limit at signing', () => {
  it('an S1 balance below the planned sourceBalance does not strand funds at S2 with a permanent FEE_CAP', async () => {
    const { env, plan } = await makePlan({ hops: 2, maxTotalFeeBps: 500 });
    // The payment arrived 10 % short of the amount the plan was built for (or S1 was partly spent).
    env.balances.set(leg(plan, 0).from, 900_000_000n);
    let p = await confirmLeg(env, plan, 0);
    expect(leg(p, 0).state).toBe('confirmed');
    env.nowMs = leg(p, 1).dueAtMs;
    // Realised fees: 50 bps per leg, about 100 bps in total, far under the 500 bps limit.
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('none');
    p = (await env.store.load(plan.id)) as HopPlan;
    expect(leg(p, 1).state).toBe('submitted');
  });

  it('an extra deposit to S1 does not switch the total limit off for later legs', async () => {
    const { env, plan } = await makePlan({ hops: 2, maxTotalFeeBps: 500 });
    env.fund(plan.token, leg(plan, 0).from, 100_000_000n);
    env.feeBps = 250n;
    const p = await confirmLeg(env, plan, 0);
    env.nowMs = leg(p, 1).dueAtMs;
    env.feeBps = 290n;
    // 250 + 290 bps compounded is about 532 bps of what the user put in: above the 500 bps limit.
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('FEE_CAP');
  });

  it('a plan persisted before GP-HOPS-FINAL with maxTotalFeeBps 800 is not re-capped at 500 mid-chain', async () => {
    const { env, plan } = await makePlan({ hops: 2, maxTotalFeeBps: 800 }, 1_000_000_000n, 'legacy');
    env.feeBps = 290n;
    // Simulate the legacy record: same plan, without the new field (the pre-fix serializer never wrote it).
    const { maxTotalFeeBps: _drop, ...legacy } = plan;
    void _drop;
    await env.store.save(legacy);
    const p = await confirmLeg(env, legacy, 0);
    expect(leg(p, 0).state).toBe('confirmed');
    env.nowMs = leg(p, 1).dueAtMs;
    // 290 + 290 bps (about 572 bps) was inside the user's 800 bps limit when the plan was made.
    expect(await codeOf(runHopLeg(p, 1, env.deps()))).toBe('none');
  });
});

describe('R4 (HOPS-E-7): evidence of a signed order on a cancelled leg', () => {
  it('fail -> retry -> cancel while the order can still land; a landing is still reconciled', async () => {
    const { env, plan } = await makePlan({ hops: 2 });
    env.nowMs = leg(plan, 0).dueAtMs;
    env.failSubmit = true;
    await expect(runHopLeg(plan, 0, env.deps())).rejects.toThrow('relayer down');
    env.failSubmit = false;
    const stored = (await env.store.load(plan.id)) as HopPlan;
    const cancelled = reduce(reduce(reduce(stored, { type: 'fail', leg: 0 }), { type: 'retry', leg: 0 }), { type: 'cancel', leg: 0 });
    await env.store.save(cancelled);
    expect(leg(cancelled, 0).attempts).toHaveLength(1);
    // The withheld order lands (relayer retried it / it was in a mempool).
    const body = env.submissions[0]?.body;
    if (body === undefined) throw new Error('no body');
    env.failSubmit = false;
    await env.relayer.submit('a', body);
    const after = await resumePlan(plan.id, env.deps());
    // Funds left S1; the plan must not keep claiming leg 0 is cancelled (and leg 1 planned forever).
    expect(leg(after, 0).state).toBe('confirmed');
    // The cancel still holds for the rest of the chain: the successor is cancelled, never started.
    expect(leg(after, 1).state).toBe('cancelled');
  });
});

describe('R5 (HOPS-E-8): caller plan vs stored plan', () => {
  it('a cancel the caller applied to its plan is not silently dropped by runHopLeg', async () => {
    const { env, plan } = await makePlan({ hops: 2 });
    let p = await confirmLeg(env, plan, 0);
    p = reduce(p, { type: 'cancel', leg: 1 });
    env.nowMs = leg(p, 1).dueAtMs;
    const code = await codeOf(runHopLeg(p, 1, env.deps()));
    expect(code).not.toBe('none');
    expect(env.submissions).toHaveLength(1);
  });
});

describe('R6 (HOPS-E-9): lock re-entrancy', () => {
  it('a SignPort that reads the plan through resumePlan does not deadlock runHopLeg', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    const signWithSession = {
      // e.g. a prompt that shows the current stored plan before the user approves.
      authorize: async (): Promise<boolean> => {
        await resumePlan(plan.id, env.deps());
        return true;
      },
    };
    const deps: HopDeps = env.deps({ signWithSession });
    const timeout = new Promise<string>((r) => setTimeout(() => r('deadlock'), 2_000));
    const run = runHopLeg(plan, 0, deps).then(() => 'done', (e: unknown) => String(e));
    expect(await Promise.race([run, timeout])).toBe('done');
  });
});

describe('sanity (HOPS-E-2/E-5): the writer never produces what the reader refuses', () => {
  it('reduce refuses a beginSigning past MAX_ATTEMPTS; serializePlan refuses a hand-built longer history', async () => {
    const { plan } = await makePlan({ hops: 1 });
    let p = reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs });
    for (let n = 0; n < MAX_ATTEMPTS; n++) {
      p = reduce(p, { type: 'beginSigning', leg: 0, nonce: BigInt(n), deadlineS: 10n });
      p = reduce(p, { type: 'revertToDue', leg: 0 });
    }
    expect(() => serializePlan(p)).not.toThrow();
    expect(() => reduce(p, { type: 'beginSigning', leg: 0, nonce: 999n, deadlineS: 10n })).toThrow(expect.objectContaining({ code: 'ATTEMPT_LIMIT' }));
    const l0 = leg(p, 0);
    const longer: HopPlan = { ...p, legs: [{ ...l0, attempts: [...(l0.attempts ?? []), { nonce: 1000n, deadlineS: 10n }] }] };
    expect(() => serializePlan(longer)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('reduce refuses to write a clock value that is not a non-negative safe integer', async () => {
    const { plan } = await makePlan({ hops: 2 });
    let p = reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs });
    p = reduce(p, { type: 'beginSigning', leg: 0, nonce: 1n, deadlineS: 10n });
    for (const nowMs of [0.5, Number.NaN, -1, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => reduce(p, { type: 'confirmed', leg: 0, nowMs })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    }
    expect(() => reduce(p, { type: 'beginSigning', leg: 0, nonce: 1n << 256n, deadlineS: 10n })).toThrow();
  });
});

describe('total limit and session gate edges (HOPS-E-3, HOPS-E-9)', () => {
  it('a confirmed earlier leg without a fee record counts as the per-leg worst case (300 bps)', async () => {
    const { env, plan } = await makePlan({ hops: 2, maxTotalFeeBps: 500 });
    const p0 = await confirmLeg(env, plan, 0);
    // Legacy record: drop the landed order's amount and fee from leg 0.
    const l0 = leg(p0, 0);
    const stripped = { ...l0 } as Record<string, unknown>;
    delete stripped['amount'];
    delete stripped['fee'];
    const legacy: HopPlan = { ...p0, legs: [stripped as unknown as HopPlan['legs'][number], leg(p0, 1)] };
    await env.store.save(legacy);
    env.nowMs = leg(legacy, 1).dueAtMs;
    env.feeBps = 210n; // 300 + 210 compounded is above 500 bps
    expect(await codeOf(runHopLeg(legacy, 1, env.deps()))).toBe('FEE_CAP');
    env.feeBps = 190n; // 300 + 190 compounded is under 500 bps
    expect(await codeOf(runHopLeg(legacy, 1, env.deps()))).toBe('none');
  });

  it('a leg whose order history changed while the session gate was open is not signed', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    env.nowMs = leg(plan, 0).dueAtMs;
    const signWithSession = {
      authorize: async (): Promise<boolean> => {
        // Another tab signs and gives up an order of the same leg meanwhile.
        const s = (await env.store.load(plan.id)) as HopPlan;
        const ticked = reduce(s, { type: 'tick', nowMs: env.nowMs });
        await env.store.save(reduce(reduce(ticked, { type: 'beginSigning', leg: 0, nonce: 7n, deadlineS: 1n }), { type: 'revertToDue', leg: 0 }));
        return true;
      },
    };
    await env.store.save(plan);
    expect(await codeOf(runHopLeg(plan, 0, env.deps({ signWithSession })))).toBe('ILLEGAL_TRANSITION');
    expect(env.submissions).toHaveLength(0);
  });
});

describe('landed order record (HOPS-E-3)', () => {
  it('confirming from an earlier attempt makes that attempt the current order and keeps the other as an attempt', async () => {
    const { plan } = await makePlan({ hops: 2 });
    let p = reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs });
    p = reduce(p, { type: 'beginSigning', leg: 0, nonce: 11n, deadlineS: 10n, amount: 1_000n, fee: 30n });
    p = reduce(p, { type: 'revertToDue', leg: 0 });
    p = reduce(p, { type: 'beginSigning', leg: 0, nonce: 22n, deadlineS: 20n, amount: 1_000n, fee: 5n });
    const c = reduce(p, { type: 'confirmed', leg: 0, nowMs: 1, nonce: 11n });
    const l0 = leg(c, 0);
    expect(l0.state).toBe('confirmed');
    expect([l0.nonce, l0.deadlineS, l0.amount, l0.fee]).toEqual([11n, 10n, 1_000n, 30n]);
    expect(l0.attempts).toEqual([{ nonce: 22n, deadlineS: 20n, amount: 1_000n, fee: 5n }]);
    // Confirming from the current order leaves it in place.
    const d = reduce(p, { type: 'confirmed', leg: 0, nowMs: 1, nonce: 22n });
    expect([leg(d, 0).nonce, leg(d, 0).fee]).toEqual([22n, 5n]);
    expect(leg(d, 0).attempts).toEqual([{ nonce: 11n, deadlineS: 10n, amount: 1_000n, fee: 30n }]);
  });
});

describe('final review follow-ups (HOPS-RV-1, HOPS-RV-3)', () => {
  it('resumeLeg also applies a cancel the caller made to its unsaved plan (RV-1)', async () => {
    const { env, plan } = await makePlan({ hops: 2 });
    env.nowMs = leg(plan, 0).dueAtMs;
    const p = await runHopLeg(plan, 0, env.deps());
    const q = reduce(p, { type: 'cancel', leg: 1 });
    const out = await resumeLeg(q, 0, env.deps());
    expect(leg(out, 0).state).toBe('confirmed');
    expect(leg(out, 1).state).toBe('cancelled');
    expect(leg(await env.store.load(plan.id), 1).state).toBe('cancelled');
    env.nowMs += 10 * 86_400_000;
    expect(await codeOf(runHopLeg(out, 1, env.deps()))).toBe('ILLEGAL_TRANSITION');
    expect(env.submissions).toHaveLength(1);
  });

  it('a leg at ATTEMPT_LIMIT is refused before any balance read or relayer quote (RV-3)', async () => {
    const { env, plan } = await makePlan({ hops: 1 });
    let p = reduce(plan, { type: 'tick', nowMs: leg(plan, 0).dueAtMs });
    for (let n = 0; n < MAX_ATTEMPTS; n++) {
      p = reduce(p, { type: 'beginSigning', leg: 0, nonce: BigInt(n + 1), deadlineS: 10n });
      p = reduce(p, { type: 'revertToDue', leg: 0 });
    }
    await env.store.save(p);
    env.nowMs = leg(p, 0).dueAtMs;
    let reads = 0;
    const chain = { ...env.chain, tokenBalance: (): Promise<bigint> => { reads++; return Promise.resolve(1n); } };
    let quotes = 0;
    const relayer: RelayerClient = { quote: async (id, req) => { quotes++; return env.relayer.quote(id, req); }, submit: (id, b) => env.relayer.submit(id, b) };
    expect(await codeOf(runHopLeg(p, 0, env.deps({ chain, relayer })))).toBe('ATTEMPT_LIMIT');
    expect([reads, quotes]).toEqual([0, 0]);
  });
});
