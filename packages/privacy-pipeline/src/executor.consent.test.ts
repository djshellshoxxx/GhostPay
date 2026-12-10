import { describe, expect, it } from 'vitest';
import { createExecutor, createRun } from './executor.js';
import {
  FakeChain,
  FakeConfirmer,
  FakeProbe,
  FakeStore,
  allDrivers,
  makePorts,
} from './fakeDrivers.testutil.js';
import { ALL_CAPS, fullCtx, pipe } from './fixtures.testutil.js';
import type { PipelineRun } from './machine.js';
import type { StepDriver } from './ports.js';
import { sanitizeRun, serializeRun } from './serialize.js';
import type { PipelineLayers, Purpose } from './types.js';
import { validate } from './validate.js';

function rig(layers: Partial<PipelineLayers> = { verification: 'direct' }) {
  const pipeline = pipe('payer', [{ kind: 'src.wallet' }, { kind: 'pay.submit' }], { layers });
  const context = fullCtx({ selfTests: new Set<Purpose>(['read-address']) });
  const run = createRun(pipeline, context);
  const chain = new FakeChain();
  const store = new FakeStore();
  const confirmer = new FakeConfirmer();
  const probe = new FakeProbe();
  probe.caps = new Set(ALL_CAPS);
  const counters = { submits: 0 };
  const drivers = allDrivers({ chain }, counters, ['src.wallet', 'pay.submit']);
  const reads: string[] = [];
  for (const driver of Object.values(drivers)) {
    const inner = driver.reconcile.bind(driver);
    driver.reconcile = (instance) => {
      reads.push(instance.kind);
      return inner(instance);
    };
  }
  const ports = makePorts({ drivers, store, confirmer, probe });
  const ex = createExecutor(ports);
  const saved = (): PipelineRun => sanitizeRun(store.data.get(run.id)) as PipelineRun;
  const payment = (): StepDriver => drivers['pay.submit'] as StepDriver;
  return {
    pipeline,
    run,
    chain,
    store,
    confirmer,
    probe,
    counters,
    drivers,
    reads,
    ports,
    ex,
    saved,
    payment,
    start: () => ex.start(run, new Set(validate(pipeline, context).requiredAcks)),
  };
}

type Rig = ReturnType<typeof rig>;
const target = (run: PipelineRun) => run.instances.find((instance) => instance.kind === 'pay.submit')!;
const prompts = (r: Rig) => r.confirmer.seen.filter((checkpoint) => checkpoint.kind === 'CP-5');

async function pending(r: Rig): Promise<void> {
  const submit = r.payment().submit.bind(r.payment());
  r.payment().submit = async (...args) => {
    r.chain.autoConfirm = false;
    try {
      return await submit(...args);
    } finally {
      r.chain.autoConfirm = true;
    }
  };
  await r.start();
  expect(target(r.saved()).state).toBe('submitted');
  r.reads.length = 0;
}

describe('CP-5 reconciliation consent across public operations', () => {
  it('start refuses every direct read before any approval', async () => {
    const r = rig();
    r.confirmer.decline.add('CP-5');
    const out = await r.start();
    expect(r.reads).toEqual([]);
    expect(out).toMatchObject({ status: 'paused', pauseReason: 'direct-read-declined' });
    expect(out.instances[0]?.intentKey).toBeDefined();
    expect(out.instances[0]?.state).toBe('submitted');
    expect(prompts(r)).toHaveLength(1);
  });

  it.each(['advance', 'resume'] as const)(
    '%s respects refusal after a prior operation accepted',
    async (operation) => {
      const r = rig();
      await pending(r);
      const before = target(r.saved());
      const count = prompts(r).length;
      r.confirmer.decline.add('CP-5');
      const out = await r.ex[operation](r.run.id);
      expect(r.reads).toEqual([]);
      expect(out.status).toBe('paused');
      expect(target(out)).toMatchObject({
        intentKey: before.intentKey,
        ref: before.ref,
        attempts: before.attempts,
      });
      expect(['submitted', 'reconciling']).toContain(target(out).state);
      expect(r.counters.submits).toBe(2);
      expect(prompts(r)).toHaveLength(count + 1);
    },
  );

  it.each(['wrong-hash', 'throws'] as const)('does not read when CP-5 %s', async (response) => {
    const r = rig();
    const confirm = r.confirmer.confirm.bind(r.confirmer);
    r.confirmer.confirm = (checkpoint) => {
      if (checkpoint.kind !== 'CP-5') return confirm(checkpoint);
      if (response === 'throws') return Promise.reject(new Error('private-provider-error'));
      return Promise.resolve({ ok: true, planHash: `0x${'ff'.repeat(32)}` as const });
    };
    const out = await r.start();
    expect(r.reads).toEqual([]);
    expect(out.status).toBe('paused');
    expect(out.pauseReason).not.toContain('private-provider-error');
    expect(out.instances[0]?.intentKey).toBeDefined();
  });

  it.each(['signing', 'submitted', 'reconciling'] as const)(
    'abort preserves a declined %s effect in running and paused runs',
    async (state) => {
      for (const status of ['running', 'paused'] as const) {
        const r = rig();
        await pending(r);
        const prior = r.saved();
        const payment = target(prior);
        const seeded: PipelineRun = {
          ...prior,
          status,
          instances: prior.instances.map((instance) => {
            if (instance !== payment) return instance;
            const next = {
              ...instance,
              state,
              ...(state === 'reconciling' ? { resumeFrom: 'submitted' as const } : {}),
            };
            if (state === 'signing') delete next.ref;
            return next;
          }),
        };
        r.store.data.set(r.run.id, serializeRun(seeded));
        for (const key of r.chain.status.keys()) r.chain.status.set(key, 'done');
        r.confirmer.decline.add('CP-5');
        await expect(r.ex.abort(r.run.id)).rejects.toMatchObject({ code: 'E_ABORT_IN_FLIGHT' });
        expect(r.reads).toEqual([]);
        expect(r.saved().status).toBe('paused');
        expect(target(r.saved())).toMatchObject({ intentKey: payment.intentKey, attempts: payment.attempts });
        expect(target(r.saved()).ref).toBe(target(seeded).ref);
        expect(['signing', 'submitted', 'reconciling']).toContain(target(r.saved()).state);
        expect(r.counters.submits).toBe(2);
      }
    },
  );

  it.each(
    [false, true].flatMap((effect) => ['consent', 'route', 'capability'].map((gate) => ({ effect, gate }))),
  )(
    'lost submit response preserves ambiguity with $gate refusal (effect recorded: $effect)',
    async ({ effect, gate }) => {
      const r = rig({ verification: 'direct', transport: { 'read-address': 'ohttp' } });
      const driver = r.payment();
      const prepare = driver.prepare.bind(driver);
      let failPrepare = true;
      driver.prepare = (...args) => {
        if (failPrepare) {
          failPrepare = false;
          return Promise.reject(new Error('temporary prepare outage'));
        }
        return prepare(...args);
      };
      await r.start();
      expect(r.saved()).toMatchObject({ status: 'paused', pauseReason: 'retryable:prepare-failed' });
      const submit = driver.submit.bind(driver);
      let attempts = 0;
      driver.submit = async (...args) => {
        attempts += 1;
        if (attempts === 1) {
          if (effect) await submit(...args);
          throw new Error('lost submission response');
        }
        return submit(...args);
      };
      r.reads.length = 0;
      if (gate === 'consent') r.confirmer.decline.add('CP-5');
      if (gate === 'route') r.probe.failing.add('read-address');
      if (gate === 'capability') r.probe.caps.delete('ohttp-gateway-rpc');
      const out = await r.ex.resume(r.run.id);
      const payment = target(out);
      expect(r.reads).toEqual([]);
      expect(out.status).toBe('paused');
      expect(payment.state).toBe('reconciling');
      expect(payment.intentKey).toBeDefined();
      expect(payment.attempts).toBe(1);
      expect(attempts).toBe(1);
      expect(r.chain.effects.get(payment.intentKey!) ?? 0).toBe(effect ? 1 : 0);
      r.confirmer.decline.clear();
      r.probe.failing.clear();
      r.probe.caps.add('ohttp-gateway-rpc');
      const recovered = await createExecutor(r.ports).resume(r.run.id);
      expect(recovered.status).toBe('completed');
      expect(attempts).toBe(effect ? 1 : 2);
      expect(r.chain.effects.get(payment.intentKey!)).toBe(1);
    },
  );

  it('renews consent for a CP-4 plan change during the same operation', async () => {
    const r = rig();
    const firstHash = r.run.planHash;
    r.payment().quote = () => Promise.resolve({ feeBps: 1_000 });
    const confirm = r.confirmer.confirm.bind(r.confirmer);
    r.confirmer.confirm = async (checkpoint) => {
      if (checkpoint.kind === 'CP-5' && checkpoint.planHash !== firstHash) {
        r.confirmer.seen.push(checkpoint);
        return { ok: false, planHash: checkpoint.planHash };
      }
      return confirm(checkpoint);
    };
    const out = await r.start();
    expect(out.status).toBe('paused');
    expect(out.planHash).not.toBe(firstHash);
    expect(prompts(r).map((checkpoint) => checkpoint.planHash)).toEqual([firstHash, out.planHash]);
    expect(r.reads).toEqual(['src.wallet']);
    expect(target(out).state).toBe('submitted');
    expect(r.counters.submits).toBe(2);
  });

  it('uses one plan-bound grant per operation and asks again on the next operation', async () => {
    const r = rig();
    await pending(r);
    expect(prompts(r)).toHaveLength(1);
    await r.ex.advance(r.run.id);
    expect(prompts(r)).toHaveLength(2);
    for (const key of r.chain.status.keys()) r.chain.status.set(key, 'done');
    expect((await r.ex.resume(r.run.id)).status).toBe('completed');
    expect(prompts(r)).toHaveLength(3);
    expect(r.counters.submits).toBe(2);
  });

  it.each([false, true])(
    'refuses a plan mutated during approval without overwriting recovery evidence (rejects: %s)',
    async (rejects) => {
      const r = rig();
      let savedBody: string | undefined;
      let savedCount = -1;
      const confirm = r.confirmer.confirm.bind(r.confirmer);
      r.confirmer.confirm = (checkpoint) => {
        if (checkpoint.kind === 'CP-5') {
          savedBody = r.store.data.get(r.run.id);
          savedCount = r.store.saves;
          Object.defineProperty(r.pipeline.layers, 'verification', { value: 'address-free' });
          if (rejects) return Promise.reject(new Error('approval interrupted'));
        }
        return confirm(checkpoint);
      };
      await expect(r.start()).rejects.toMatchObject({ code: 'E_PLAN_HASH' });
      expect(r.reads).toEqual([]);
      expect(r.store.data.get(r.run.id)).toBe(savedBody);
      expect(r.store.saves).toBe(savedCount);
      expect(r.saved()).not.toBeNull();
      expect(r.saved().pipeline.layers.verification).toBe('direct');
      expect(r.saved().instances[0]?.intentKey).toBeDefined();
    },
  );

  it('keeps unresolved evidence after a driver rejection and renews consent for recovery', async () => {
    const r = rig();
    await pending(r);
    const reconcile = r.payment().reconcile.bind(r.payment());
    r.payment().reconcile = () => Promise.reject(new Error('read unavailable'));
    const before = target(r.saved());
    await expect(r.ex.resume(r.run.id)).rejects.toThrow('read unavailable');
    expect(target(r.saved())).toMatchObject({
      state: 'reconciling',
      intentKey: before.intentKey,
      ref: before.ref,
    });
    const count = prompts(r).length;
    r.payment().reconcile = reconcile;
    for (const key of r.chain.status.keys()) r.chain.status.set(key, 'done');
    expect((await r.ex.resume(r.run.id)).status).toBe('completed');
    expect(prompts(r)).toHaveLength(count + 1);
    expect(r.counters.submits).toBe(2);
  });

  it('a failed pause save still cannot reach a forbidden driver', async () => {
    const r = rig();
    await pending(r);
    r.confirmer.decline.add('CP-5');
    r.store.dead = true;
    await expect(r.ex.advance(r.run.id)).rejects.toThrow();
    expect(r.reads).toEqual([]);
    expect(target(r.saved()).intentKey).toBeDefined();
    expect(r.counters.submits).toBe(2);
  });
});

describe('reconciliation transport checks', () => {
  it.each(['self-test', 'capability', 'probe-error'])(
    'abort refuses an unavailable route (%s)',
    async (failure) => {
      const r = rig({ verification: 'address-free', transport: { 'read-address': 'ohttp' } });
      await pending(r);
      const before = target(r.saved());
      for (const key of r.chain.status.keys()) r.chain.status.set(key, 'done');
      if (failure === 'self-test') r.probe.failing.add('read-address');
      if (failure === 'capability') r.probe.caps.delete('ohttp-gateway-rpc');
      if (failure === 'probe-error') r.probe.selfTest = () => Promise.reject(new Error('route unavailable'));
      await expect(r.ex.abort(r.run.id)).rejects.toMatchObject({ code: 'E_ABORT_IN_FLIGHT' });
      expect(r.reads).toEqual([]);
      expect(r.saved().status).toBe('paused');
      expect(target(r.saved())).toMatchObject({
        intentKey: before.intentKey,
        ref: before.ref,
        attempts: before.attempts,
      });
      expect(['submitted', 'reconciling']).toContain(target(r.saved()).state);
      expect(r.saved().pipeline.layers.transport['read-address']).toBe('ohttp');
      expect(r.counters.submits).toBe(2);
    },
  );
  it.each(['direct', 'address-free'] as const)(
    'blocks a failed read-address route for %s verification',
    async (verification) => {
      const r = rig({ verification, transport: { 'read-address': 'ohttp' } });
      r.probe.failing.add('read-address');
      const out = await r.start();
      expect(r.reads).toEqual([]);
      expect(out.status).toBe('paused');
      expect(out.pipeline.layers.transport['read-address']).toBe('ohttp');
    },
  );

  it.each(['capability', 'environment', 'probe-rejection', 'capability-rejection'] as const)(
    'refuses unavailable read transport: %s',
    async (failure) => {
      const r = rig({
        verification: 'address-free',
        transport: { 'read-address': failure === 'environment' ? 'tor-browser' : 'ohttp' },
      });
      if (failure === 'capability') r.probe.caps.delete('ohttp-gateway-rpc');
      if (failure === 'probe-rejection')
        r.probe.selfTest = () => Promise.reject(new Error('secret route diagnostics'));
      if (failure === 'capability-rejection') {
        const capabilities = r.probe.capabilities.bind(r.probe);
        let count = 0;
        r.probe.capabilities = () =>
          ++count === 1 ? capabilities() : Promise.reject(new Error('secret capability diagnostics'));
      }
      const out = await r.start();
      expect(r.reads).toEqual([]);
      expect(out.status).toBe('paused');
      expect(out.pauseReason).not.toContain('secret');
    },
  );

  it('checks the route after the consent dialog finishes', async () => {
    const r = rig({ verification: 'direct', transport: { 'read-address': 'ohttp' } });
    const confirm = r.confirmer.confirm.bind(r.confirmer);
    r.confirmer.confirm = (checkpoint) => {
      if (checkpoint.kind === 'CP-5') r.probe.failing.add('read-address');
      return confirm(checkpoint);
    };
    expect((await r.start()).status).toBe('paused');
    expect(r.reads).toEqual([]);
  });

  it.each([false, true])(
    'refuses a plan mutated by the route probe before saving (rejects: %s)',
    async (rejects) => {
      const r = rig({ verification: 'address-free', transport: { 'read-address': 'ohttp' } });
      let savedBody: string | undefined;
      let savedCount = -1;
      r.probe.selfTest = () => {
        savedBody = r.store.data.get(r.run.id);
        savedCount = r.store.saves;
        Object.defineProperty(r.pipeline.layers.transport, 'read-address', { value: 'direct' });
        return rejects ? Promise.reject(new Error('probe interrupted')) : Promise.resolve(false);
      };
      await expect(r.start()).rejects.toMatchObject({ code: 'E_PLAN_HASH' });
      expect(r.reads).toEqual([]);
      expect(r.store.data.get(r.run.id)).toBe(savedBody);
      expect(r.store.saves).toBe(savedCount);
      expect(r.saved()).not.toBeNull();
      expect(r.saved().pipeline.layers.transport['read-address']).toBe('ohttp');
    },
  );

  it('checks route freshness on each read while reusing the current operation grant', async () => {
    const r = rig({ verification: 'direct', transport: { 'read-address': 'ohttp' } });
    const driver = r.drivers['src.wallet'] as StepDriver;
    const reconcile = driver.reconcile.bind(driver);
    driver.reconcile = (instance) => {
      r.probe.failing.add('read-address');
      return reconcile(instance);
    };
    const out = await r.start();
    expect(out.status).toBe('paused');
    expect(r.reads).toEqual(['src.wallet']);
    expect(prompts(r)).toHaveLength(1);
  });

  it('checks the route again between pending polls of the same payment', async () => {
    const r = rig({ verification: 'direct', transport: { 'read-address': 'ohttp' } });
    await pending(r);
    const driver = r.payment();
    const reconcile = driver.reconcile.bind(driver);
    driver.reconcile = (instance) => {
      r.probe.failing.add('read-address');
      return reconcile(instance);
    };
    const submits = r.counters.submits;
    const count = prompts(r).length;
    const out = await r.ex.resume(r.run.id);
    expect(out.status).toBe('paused');
    expect(r.reads).toEqual(['pay.submit']);
    expect(prompts(r)).toHaveLength(count + 1);
    expect(r.counters.submits).toBe(submits);
  });

  it('does not request CP-5 for an address-free direct transport', async () => {
    const r = rig({ verification: 'address-free' });
    expect((await r.start()).status).toBe('completed');
    expect(r.reads).toEqual(['src.wallet', 'pay.submit']);
    expect(prompts(r)).toHaveLength(0);
  });
});

describe('plan integrity around CP-4 and accessor-backed layers', () => {
  const routed = { verification: 'address-free', transport: { 'read-address': 'ohttp' } } as const;

  it('refuses to re-approve a plan changed while the CP-4 dialog was open', async () => {
    const r = rig({ ...routed, transport: { ...routed.transport } });
    const firstHash = r.run.planHash;
    r.payment().quote = () => Promise.resolve({ feeBps: 1_000 });
    const confirm = r.confirmer.confirm.bind(r.confirmer);
    r.confirmer.confirm = (checkpoint) => {
      if (checkpoint.kind === 'CP-4')
        Object.defineProperty(r.pipeline.layers.transport, 'read-address', { value: 'direct' });
      return confirm(checkpoint);
    };
    await expect(r.start()).rejects.toMatchObject({ code: 'E_PLAN_HASH' });
    expect(r.saved().planHash).toBe(firstHash);
    expect(r.counters.submits).toBe(1); // the wallet source only; the payment never ran
  });

  it('refuses CP-4 for a plan changed before the drift was found', async () => {
    const r = rig({ ...routed, transport: { ...routed.transport } });
    const firstHash = r.run.planHash;
    r.payment().quote = () => {
      Object.defineProperty(r.pipeline.layers.transport, 'read-address', { value: 'direct' });
      return Promise.resolve({ feeBps: 1_000 });
    };
    await expect(r.start()).rejects.toMatchObject({ code: 'E_PLAN_HASH' });
    expect(r.confirmer.seen.some((checkpoint) => checkpoint.kind === 'CP-4')).toBe(false);
    expect(r.saved().planHash).toBe(firstHash);
    expect(r.counters.submits).toBe(1); // the wallet source only; the payment never ran
  });

  // An accessor answers the hash with the approved value and every other reader with a weaker one.
  const twoFaced = (target: object, key: string, hashed: string, otherwise: string): void => {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: () => (new Error().stack?.includes('planHash') === true ? hashed : otherwise),
    });
  };

  it('asks CP-5 from the hashed verification value, never a second read', async () => {
    const r = rig();
    r.confirmer.decline.add('CP-5');
    twoFaced(r.pipeline.layers, 'verification', 'direct', 'address-free');
    const out = await r.start().catch((error: unknown) => error);
    expect(r.reads).toEqual([]);
    if (out instanceof Error) expect(out).toMatchObject({ code: 'E_PLAN_HASH' });
    else expect(out).toMatchObject({ status: 'paused' });
  });

  it('checks the hashed read-address route, never a second read', async () => {
    const r = rig({ ...routed, transport: { ...routed.transport } });
    r.probe.selfTest = (purpose) => {
      r.reads.push(`self-test:${purpose}`);
      return Promise.resolve(true);
    };
    twoFaced(r.pipeline.layers.transport, 'read-address', 'ohttp', 'direct');
    const out = await r.start().catch((error: unknown) => error);
    // Every driver read must follow a fresh route self-test, as the hashed route requires.
    r.reads.forEach((entry, index) => {
      if (!entry.startsWith('self-test:')) expect(r.reads[index - 1]).toBe('self-test:read-address');
    });
    if (out instanceof Error) expect(out).toMatchObject({ code: 'E_PLAN_HASH' });
  });
});
