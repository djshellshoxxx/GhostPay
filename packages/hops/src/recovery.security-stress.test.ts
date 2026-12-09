import { describe, expect, it } from 'vitest';
import { makePlan } from './helpers.testutil.js';
import { runHopLeg, resumePlan } from './execute.js';
import { isComplete } from './machine.js';
import { serializePlan, assertNoPresign } from './store.js';
import { DEADLINE_SKEW_S, type HopPlan } from './types.js';

// The existing SimEnv is a local ledger/relayer fake; sweep and permit signing still use real package code.
const SEEDS = [0x484f5001, 0x484f5002, 0x484f5003, 0x484f5004] as const;

describe('multi-leg interruption stress', () => {
  it.each(SEEDS)('seed %i: six plans, 2–4 legs, repeated restart at persist/submit boundaries', async (seed) => {
    for (let run = 0; run < 6; run++) {
      const initialBalance = 1_000_000n + BigInt(run) * 7919n;
      const { env, plan } = await makePlan({ hops: (2 + run % 3) as 2 | 3 | 4 }, initialBalance, `stress:${seed}:${run}`);
      let current = plan;
      await env.store.save(current);
      const underlying = env.store;
      for (let legIndex = 0; legIndex < plan.legs.length; legIndex++) {
        const leg = current.legs[legIndex]!;
        env.nowMs = Math.max(env.nowMs, leg.dueAtMs);
        const mode = (seed + run + legIndex) % 3;
        const sentBefore = env.submissions.length;
        const scopesBefore = env.zeroized.length;
        // Session refusal does not acquire a secret or submit even when the leg is due.
        env.authorize = false;
        current = await runHopLeg(current, legIndex, env.deps());
        expect(env.submissions.length).toBe(sentBefore);
        expect(env.zeroized.length).toBe(scopesBefore);
        env.authorize = true;
        let interrupted = false;
        env.store = {
          load: (id) => underlying.load(id),
          save: async (p: HopPlan) => {
            const state = p.legs[legIndex]!.state;
            if (!interrupted && mode === 0 && state === 'signing') {
              interrupted = true;
              await underlying.save(p);
              throw new Error('synthetic stop after durable signing state');
            }
            if (!interrupted && mode === 1 && state === 'submitted') {
              interrupted = true;
              throw new Error('synthetic stop after accepted submission');
            }
            await underlying.save(p);
          },
        };
        if (mode < 2) {
          await expect(runHopLeg(current, legIndex, env.deps())).rejects.toThrow('synthetic stop');
          const persisted = (await underlying.load(plan.id))!;
          expect(persisted.legs[legIndex]!.state).toBe('signing');
          if (mode === 0) {
            expect(env.submissions.length).toBe(sentBefore);
            expect(env.zeroized.length).toBe(scopesBefore);
            current = (await resumePlan(plan.id, env.deps()))!;
            expect(current.legs[legIndex]!.state).toBe('signing');
            env.nowMs = Number(persisted.legs[legIndex]!.deadlineS! + BigInt(DEADLINE_SKEW_S) + 1n) * 1000;
            current = (await resumePlan(plan.id, env.deps()))!;
            expect(current.legs[legIndex]).not.toHaveProperty('nonce');
            await runHopLeg(current, legIndex, env.deps());
          }
        } else await runHopLeg(current, legIndex, env.deps());
        env.store = underlying;
        current = (await resumePlan(plan.id, env.deps()))!;
        expect(current.legs[legIndex]!.state).toBe('confirmed');
        expect(env.submissions.length).toBe(sentBefore + 1);
        expect(env.zeroized.length).toBe(scopesBefore + 1);
        expect(env.zeroized.every(Boolean)).toBe(true);
        assertNoPresign(current);
        expect(serializePlan(current)).not.toMatch(/signature|privateKey|secret|rawTx/);
        // Repeated refresh/restart cannot send again or change a terminal leg.
        expect(await resumePlan(plan.id, env.deps())).toEqual(current);
        expect(env.submissions.length).toBe(sentBefore + 1);
      }
      expect(isComplete(current)).toBe(true);
      expect(env.usedNonces.size).toBe(plan.legs.length);
      const final = current.legs.at(-1)!;
      expect((env.balances.get(final.to) ?? 0n) + (env.balances.get(env.feeTo) ?? 0n)).toBe(initialBalance);
      expect(env.submissions.map((s) => s.body.order.owner)).toEqual(plan.legs.map((l) => l.from));
    }
  }, 30_000);
});
