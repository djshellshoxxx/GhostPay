import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CAPABILITY_IDS, REASON_CODES, runCapabilityProbes, type CapabilityId, type CapabilityResult } from './index';
import { domError, healthyGlobals, withThrowingGetter } from './capabilities.testutil';

const CANARY = 'CANARY-7f3a-never-in-a-report';
const GLOBAL_KEYS = ['isSecureContext', 'crypto', 'indexedDB', 'localStorage', 'sessionStorage', 'navigator', 'Worker', 'Blob', 'URL', 'document', 'WebAssembly'] as const;
const STATUSES = ['available', 'unavailable', 'degraded'] as const;

/** Every property is a callable that returns another such value and never settles when awaited: the worst "restricted browser". */
function echo(): unknown {
  const target = function noop(): void { /* intentionally empty */ };
  return new Proxy(target, {
    get: () => echo(),
    apply: () => echo(),
    construct: () => echo() as object,
    set: () => true,
  });
}

/** Throws a canary-laden error with the given name on any access. */
function thrower(name: string): unknown {
  const boom = (): never => { throw domError(name, CANARY); };
  return new Proxy({}, { get: boom, has: boom, ownKeys: boom, getOwnPropertyDescriptor: boom, set: boom });
}

/**
 * fast-check inspects every generated value, which would trigger the hostile proxies while generating. Generate inert
 * descriptions instead and build the hostile objects inside the property.
 */
type Spec =
  | { readonly kind: 'plain'; readonly value: unknown }
  | { readonly kind: 'thrower'; readonly name: string }
  | { readonly kind: 'echo' }
  | { readonly kind: 'rejecter' }
  | { readonly kind: 'throwsOnRead' };

const spec: fc.Arbitrary<Spec> = fc.oneof(
  fc.constantFrom<unknown>(undefined, null, true, 0, '', {}, []).map((value): Spec => ({ kind: 'plain', value })),
  fc.anything().map((value): Spec => ({ kind: 'plain', value })),
  fc.constantFrom('SecurityError', 'QuotaExceededError', 'NotAllowedError', 'Other', '').map((name): Spec => ({ kind: 'thrower', name })),
  fc.constant<Spec>({ kind: 'echo' }),
  fc.constant<Spec>({ kind: 'rejecter' }),
  fc.constant<Spec>({ kind: 'throwsOnRead' }),
);

function materialize(slot: Spec): unknown {
  switch (slot.kind) {
    case 'plain': return slot.value;
    case 'thrower': return thrower(slot.name);
    case 'echo': return echo();
    case 'rejecter': return () => Promise.reject(domError('NotAllowedError', CANARY));
    case 'throwsOnRead': return undefined;
  }
}

function build(slots: Readonly<Record<(typeof GLOBAL_KEYS)[number], Spec>>): object {
  const g = {};
  for (const key of GLOBAL_KEYS) {
    const slot = slots[key];
    if (slot.kind === 'throwsOnRead') withThrowingGetter(g, key, 'SecurityError');
    else Object.defineProperty(g, key, { value: materialize(slot), enumerable: true, configurable: true });
  }
  return g;
}

const hostileSlots = fc.record({
  isSecureContext: spec, crypto: spec, indexedDB: spec, localStorage: spec, sessionStorage: spec, navigator: spec, Worker: spec, Blob: spec, URL: spec, document: spec, WebAssembly: spec,
});

const isClosed = (report: readonly CapabilityResult[], requested: readonly CapabilityId[]): void => {
  expect(report.map((r) => r.id)).toEqual(CAPABILITY_IDS.filter((id) => requested.includes(id)));
  for (const r of report) {
    expect(STATUSES).toContain(r.status);
    expect(REASON_CODES).toContain(r.reason);
    expect(Object.keys(r).sort()).toEqual(['id', 'reason', 'status']);
    // A capability is available exactly when its reason says it works; no failure reason can sit beside "available".
    expect(r.status === 'available').toBe(r.reason === 'ok' || r.reason === 'presence-only');
  }
};

describe('capability probes under arbitrary hostile browsers (property)', () => {
  it('never throws, never hangs, and reports only closed statuses and reason codes', async () => {
    await fc.assert(
      fc.asyncProperty(hostileSlots, async (slots) => {
        const report = await runCapabilityProbes(build(slots), { include: [...CAPABILITY_IDS], timeoutMs: 5 });
        isClosed(report, CAPABILITY_IDS);
      }),
      { numRuns: 150 },
    );
  });

  it('never carries error messages, names or injected values into a report', async () => {
    await fc.assert(
      fc.asyncProperty(hostileSlots, async (slots) => {
        const report = await runCapabilityProbes(build(slots), { include: [...CAPABILITY_IDS], timeoutMs: 5 });
        expect(JSON.stringify(report)).not.toContain(CANARY);
        expect(JSON.parse(JSON.stringify(report))).toEqual(report);
      }),
      { numRuns: 100 },
    );
  });

  it('is total for any value passed as the globals object or options', async () => {
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.anything(), async (g, options) => {
        // The public contract is typed, but a caller bug must still not reject.
        const report = await runCapabilityProbes(g as object, options as never);
        expect(Array.isArray(report)).toBe(true);
      }),
      { numRuns: 60 },
    );
  });
});

describe('capability probes are independent of each other (property)', () => {
  type Breaker = (g: ReturnType<typeof healthyGlobals>) => void;
  const breakers: Readonly<Record<string, { readonly affects: CapabilityId; readonly apply: Breaker }>> = {
    localStorage: { affects: 'localStorage', apply: (g) => { withThrowingGetter(g, 'localStorage', 'SecurityError'); } },
    sessionStorage: { affects: 'sessionStorage', apply: (g) => { withThrowingGetter(g, 'sessionStorage', 'SecurityError'); } },
    indexedDb: { affects: 'indexedDb', apply: (g) => { g['indexedDB'] = undefined; } },
    webAssembly: { affects: 'webAssembly', apply: (g) => { g['WebAssembly'] = undefined; } },
    worker: { affects: 'worker', apply: (g) => { g['Worker'] = undefined; } },
    camera: { affects: 'camera', apply: (g) => { (g['navigator'] as Record<string, unknown>)['mediaDevices'] = undefined; } },
    clipboardRead: { affects: 'clipboardRead', apply: (g) => { ((g['navigator'] as { clipboard: Record<string, unknown> }).clipboard)['readText'] = undefined; } },
    storageEstimate: { affects: 'storageEstimate', apply: (g) => { (g['navigator'] as Record<string, unknown>)['storage'] = undefined; } },
    blobDownload: { affects: 'blobDownload', apply: (g) => { g['URL'] = undefined; } },
    secureContext: { affects: 'secureContext', apply: (g) => { g['isSecureContext'] = undefined; } },
  };

  it('breaking any subset leaves every other capability exactly as in a healthy browser', async () => {
    const baseline = await runCapabilityProbes(healthyGlobals(), { include: [...CAPABILITY_IDS] });
    await fc.assert(
      fc.asyncProperty(fc.subarray(Object.keys(breakers)), async (names) => {
        const g = healthyGlobals();
        for (const name of names) (breakers[name] as { apply: Breaker }).apply(g);
        const broken = new Set(names.map((name) => (breakers[name] as { affects: CapabilityId }).affects));
        const report = await runCapabilityProbes(g, { include: [...CAPABILITY_IDS] });
        for (const result of report) {
          if (broken.has(result.id)) expect(result.status).not.toBe('available');
          else expect(result).toEqual(baseline.find((r) => r.id === result.id));
        }
      }),
      { numRuns: 60 },
    );
  });

  it('gives the same answer when run again against the same browser', async () => {
    await fc.assert(
      fc.asyncProperty(fc.subarray(Object.keys(breakers)), async (names) => {
        const g = healthyGlobals();
        for (const name of names) (breakers[name] as { apply: Breaker }).apply(g);
        const first = await runCapabilityProbes(g, { include: [...CAPABILITY_IDS] });
        const second = await runCapabilityProbes(g, { include: [...CAPABILITY_IDS] });
        expect(second).toEqual(first);
      }),
      { numRuns: 30 },
    );
  });
});
