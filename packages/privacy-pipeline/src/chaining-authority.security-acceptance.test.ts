/**
 * Planner/executor security acceptance using the real state machine and local synthetic driver
 * ports. These tests exercise orchestration boundaries; they do not qualify a live pool driver.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createExecutor, createRun } from './executor.js';
import { FakeChain, FakeClock, FakeConfirmer, FakeProbe, FakeStore, allDrivers, makePorts } from './fakeDrivers.testutil.js';
import { ALL_CAPS, fullCtx, pipe, step } from './fixtures.testutil.js';
import { expand, planHash } from './plan.js';
import { templateFor } from './presets.js';
import { sanitizePipeline, sanitizeRun, serializeRun } from './serialize.js';
import type { Context, Pipeline, Purpose } from './types.js';
import { validate } from './validate.js';

const SEED = 0x0d05cafe;
const purposes: readonly Purpose[] = ['rpc', 'scan', 'read-address', 'relayer', 'sponsor', 'pool-relayer', 'decrypt-relayer', 'payjoin-directory'];
const caps = [...ALL_CAPS, 'pp-relayer', 'railgun-broadcaster'];

function sellerPool(count = 2, partials = 1): Pipeline {
  return pipe('seller', [
    step('recv.stealth'),
    step('pool.deposit', { pool: 'shielded-pool', n: count, exitGas: 'buffer' }),
    step('pool.dwell'),
    step('pool.exit', { partials }),
  ]);
}

function rig() {
  const pipeline = sellerPool();
  const context = fullCtx({ selfTests: new Set(purposes) });
  const chain = new FakeChain();
  const store = new FakeStore();
  const clock = new FakeClock();
  const probe = new FakeProbe();
  probe.caps = new Set(ALL_CAPS);
  const counters = { submits: 0 };
  const confirmer = new FakeConfirmer();
  const drivers = allDrivers({ chain, store }, counters, pipeline.steps.map(row => row.kind));
  const executor = createExecutor(makePorts({ drivers, store, clock, probe, confirmer }));
  const start = () => executor.start(createRun(pipeline, context), new Set(validate(pipeline, context).requiredAcks));
  return { pipeline, context, chain, store, clock, probe, counters, confirmer, executor, start };
}

describe('chain continuation uses current capability authority', () => {
  it.each(['resume', 'advance'] as const)('does not submit another step through %s after pool capability revocation', async continuation => {
    const { pipeline, chain, store, clock, probe, counters, executor, start } = rig();
    const waiting = await start();
    expect(waiting.status).toBe('running');
    expect(waiting.instances.some(instance => instance.state === 'waiting')).toBe(true);
    const priorEffects = chain.effectCount();
    const priorSubmissions = counters.submits;

    probe.caps = new Set();
    clock.now += 4 * 24 * 3_600_000;
    const stopped = await executor[continuation](pipeline.id).catch((error: unknown) => {
      // A typed hard refusal also satisfies the boundary, provided it creates no further effect.
      expect(error).toMatchObject({ code: 'E_NOT_VALID' });
      return null;
    });
    expect(chain.effectCount()).toBe(priorEffects);
    expect(counters.submits).toBe(priorSubmissions);
    if (stopped !== null) {
      expect(stopped.status).toBe('paused');
      expect(stopped.pipeline).toEqual(pipeline);
    }

    // Losing a capability must preserve recovery state and must not silently rewrite the plan.
    const persisted = sanitizeRun(store.data.get(pipeline.id));
    expect(persisted?.pipeline).toEqual(pipeline);
    expect(persisted?.status).toBe(stopped === null ? 'running' : 'paused');
    probe.caps = new Set(ALL_CAPS);
    expect((await executor.resume(pipeline.id)).status).toBe('completed');
    expect([...chain.effects.values()].every(count => count === 1)).toBe(true);
  });

  it('rechecks capabilities after confirmation before the driver can sign or submit', async () => {
    const { pipeline, chain, store, clock, probe, confirmer, executor, start } = rig();
    const confirm = confirmer.confirm.bind(confirmer);
    let revoke = true;
    confirmer.confirm = checkpoint => {
      if (checkpoint.kind === 'CP-3' && revoke) probe.caps = new Set();
      return confirm(checkpoint);
    };
    const paused = await start();
    expect(paused).toMatchObject({ status: 'paused', pauseReason: 'capability-unavailable' });
    expect(chain.effectCount()).toBe(1); // Only the preceding synthetic receive step completed.
    expect(paused.instances.some(instance => instance.state === 'signing')).toBe(true);
    expect(sanitizeRun(store.data.get(pipeline.id))?.pipeline).toEqual(pipeline);

    revoke = false;
    probe.caps = new Set(ALL_CAPS);
    expect((await executor.resume(pipeline.id)).status).toBe('running');
    clock.now += 4 * 24 * 3_600_000;
    expect((await executor.advance(pipeline.id)).status).toBe('completed');
    expect([...chain.effects.values()].every(count => count === 1)).toBe(true);
  });

  it('still reconciles submitted work and exposes emergency exits after capability loss', async () => {
    const { pipeline, chain, probe, executor, start } = rig();
    chain.autoConfirm = false;
    const pending = await start();
    expect(pending.instances.some(instance => instance.state === 'submitted')).toBe(true);
    const effects = chain.effectCount();
    probe.caps = new Set();
    for (const id of chain.status.keys()) chain.status.set(id, 'done');
    const paused = await executor.resume(pipeline.id);
    expect(paused.status).toBe('paused');
    expect(paused.instances[0]?.state).toBe('done');
    expect(chain.effectCount()).toBe(effects);
    expect(await executor.status(pipeline.id)).toMatchObject({ status: 'paused' });
    const recovery = await executor.abort(pipeline.id);
    expect(recovery.lineages.some(lineage => lineage.holding !== null && lineage.exits.length > 0)).toBe(true);
    expect(chain.effectCount()).toBe(effects);
  });

  it('fails closed with a fixed reason when the live capability source fails', async () => {
    const { pipeline, chain, clock, probe, executor, start } = rig();
    await start();
    const effects = chain.effectCount();
    clock.now += 4 * 24 * 3_600_000;
    probe.capabilities = () => Promise.reject(new Error('private-capability-provider-detail'));
    expect(await executor.advance(pipeline.id)).toMatchObject({ status: 'paused', pauseReason: 'capability-unavailable' });
    expect(chain.effectCount()).toBe(effects);
  });
});

describe('seeded pool-chain planning and checkpoint integrity', () => {
  it('keeps 512 D05 chain proposals buffer-only and refuses unsupported payer note sources without a plain fallback', () => {
    let proposals = 0;
    let unavailable = 0;
    fc.assert(fc.property(
      fc.subarray(caps),
      fc.constantFrom('web' as const, 'web-onion' as const, 'node' as const),
      fc.constantFrom(31337, 11155111, 84532),
      fc.constantFrom('native' as const, 'erc20' as const, 'erc20-permit' as const),
      (selected, env, chainId, asset) => {
        const context: Context = { env, capabilities: new Set(selected), testMode: false, selfTests: new Set(purposes) };
        const target = { chain: { family: 'evm' as const, chainId }, asset };
        expect(templateFor('shielded', 'payer', context, target)).toMatchObject({
          status: 'unavailable', reason: 'payer-note-source-unsupported',
        });
        const result = templateFor('shielded', 'seller', context, target);
        if (result.status === 'unavailable') {
          unavailable++;
          expect(result.reason).toBe('pool-unavailable');
          expect(Object.hasOwn(result, 'pipeline')).toBe(false);
          return;
        }
        proposals++;
        expect(validate(result.pipeline, context).ok).toBe(true);
        expect(result.pipeline.steps.map(row => row.kind)).toEqual(['recv.stealth', 'pool.deposit', 'pool.dwell', 'pool.exit']);
        expect(result.pipeline.steps[1]?.params?.['exitGas']).toBe('buffer');
        expect(result.pipeline.layers.transport).toEqual({});
        expect(result.pipeline.layers.scanMode).toBe('range');
        expect(sanitizePipeline(JSON.parse(JSON.stringify(result.pipeline)) as unknown)).toEqual(result.pipeline);
        expect(expand(result.pipeline).lineages).toBe(2);
      },
    ), { seed: SEED, numRuns: 512 });
    expect(proposals).toBeGreaterThan(0);
    expect(unavailable).toBeGreaterThan(0);
  });

  it('neutralizes 256 seeded lineage substitutions and rejects changed economic plans after checkpoint roundtrips', () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 8 }), fc.integer({ min: 1, max: 2 }),
      fc.integer({ min: 0, max: 255 }), (count, partials, salt) => {
        const pipeline = { ...sellerPool(count, partials), id: `seeded-${String(salt)}-${String(count)}-${String(partials)}` };
        const run = createRun(pipeline, fullCtx());
        const roundtrip = sanitizeRun(serializeRun(run));
        expect(roundtrip).toEqual(run);
        const nodes = expand(pipeline).nodes;
        expect(new Set(nodes.map(node => node.instanceId)).size).toBe(nodes.length);
        expect(expand(pipeline).lineages).toBe(count * partials);
        const child = run.instances.findIndex(instance => instance.lineagePath.length > 0);
        expect(child).toBeGreaterThanOrEqual(0);

        const alteredLineage = { ...run, instances: run.instances.map((instance, index) => index === child
          ? { ...instance, lineagePath: [count + 1] } : instance) };
        // Lineage metadata is reconstructed from the plan, never accepted from checkpoint fields.
        expect(sanitizeRun(alteredLineage)).toEqual(run);
        const alteredEconomics: Pipeline = { ...pipeline, invoiceGross: String(1000 + salt) };
        expect(planHash(alteredEconomics)).not.toBe(run.planHash);
        expect(sanitizeRun({ ...run, pipeline: alteredEconomics })).toBeNull();
      }), { seed: SEED + 1, numRuns: 256 });
  });
});
