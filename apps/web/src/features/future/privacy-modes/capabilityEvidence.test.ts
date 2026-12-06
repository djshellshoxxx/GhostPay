import { describe, expect, it, vi } from 'vitest';
import {
  architectureAliasTargets, evaluateCapabilitySet, type AssetRefV1, type CapabilityDescriptorV1, type CapabilityInputs,
} from './capabilityEvidence';

const native: AssetRefV1 = { schema: 'ghostpay.asset-ref/v1', network: 'eip155:11155111', asset: 'native', decimals: 18 };
const descriptor: CapabilityDescriptorV1 = {
  schema: 'ghostpay.capability/v1', moduleId: 'P02', implementationVersion: 'fixture-v1',
  evidence: 'qualified', chainsAndAssets: [native], requires: [], optionalPorts: [], limits: { maxReads: 2 },
  reveals: ['RPC queries'], qualificationRef: 'synthetic-review',
};
const base: CapabilityInputs = {
  descriptors: [descriptor], enabledModuleIds: ['P02'], approvedAssets: [native],
  context: { browserId: 'synthetic-browser', buildRevision: 'synthetic-build', providerId: 'provider-A',
    endpointId: 'endpoint-A', policyRevision: 'policy-1', evidenceRevision: 'review-1', sessionEpoch: 2, asset: native },
  registry: [], qualifications: [], observations: [], nowMs: 1000,
};

function rows(input: CapabilityInputs) {
  const result = evaluateCapabilitySet(input);
  if (!result.ok) throw new Error(result.code);
  return result.evaluations;
}

// Manufacture independent inputs only in this synthetic test. Production evidence must come from reviewed sources.
function syntheticRecords(input = base): CapabilityInputs {
  const evaluations = rows(input);
  return {
    ...input,
    qualifications: evaluations.map(r => ({ moduleId: r.moduleId, descriptorDigest: r.descriptorDigest,
      qualificationContextDigest: r.qualificationContextDigest, qualificationRef: 'synthetic-review' })),
    registry: evaluations.map(r => ({ moduleId: r.moduleId, maturity: 'existing', maxObservationAgeMs: 300 })),
    observations: evaluations.map(r => ({ moduleId: r.moduleId, descriptorDigest: r.descriptorDigest,
      observationContextDigest: r.observationContextDigest, consented: true, availability: 'available',
      observedAtMs: 900, expiresAtMs: 1300 })),
  };
}

describe('F18 historical qualification and current availability', () => {
  const reviewed = syntheticRecords();

  it('leaves missing observations untested, missing maturity unknown and bare historical labels uncorroborated', () => {
    const network = vi.spyOn(globalThis, 'fetch');
    try {
      expect(rows(base)[0]).toMatchObject({ supportedInContext: true, evidence: 'qualified', qualifiedForContext: false,
        registryMaturity: 'unknown', availability: 'untested', readyUntilMs: null });
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });

  it('AC11 retains independently bound historical qualification across provider loss or expiry', () => {
    expect(rows(reviewed)[0]).toMatchObject({ readyUntilMs: 1200, evidence: 'qualified', qualifiedForContext: true,
      observedAtMs: 900, availability: 'available' });
    const denied = { ...reviewed, observations: [{ ...reviewed.observations[0]!, availability: 'unavailable' as const }] };
    expect(rows(denied)[0]).toMatchObject({ readyUntilMs: null, evidence: 'qualified', qualifiedForContext: true, availability: 'unavailable' });
    expect(rows({ ...reviewed, nowMs: 1200 })[0]).toMatchObject({
      readyUntilMs: null, evidence: 'qualified', qualifiedForContext: true, availability: 'stale',
    });
    expect(rows({ ...reviewed, nowMs: 899 })[0]?.availability).toBe('stale');
  });

  it('requires positive consent, provider freshness policy and the earliest applicable exclusive expiry', () => {
    const obs = reviewed.observations[0]!;
    expect(rows({ ...reviewed, observations: [{ ...obs, consented: false }] })[0]).toMatchObject({
      availability: 'untested', readyUntilMs: null,
    });
    expect(rows({ ...reviewed, registry: [{ moduleId: 'P02', maturity: 'existing' }] })[0]).toMatchObject({
      availability: 'stale', readyUntilMs: null,
    });
    expect(rows({ ...reviewed, observations: [{ ...obs, expiresAtMs: 1100 }] })[0]?.readyUntilMs).toBe(1100);
    expect(rows({ ...reviewed, nowMs: 1100, observations: [{ ...obs, expiresAtMs: 1100 }] })[0]?.readyUntilMs).toBeNull();
  });

  it.each(['fixture-only', 'testnet', 'unavailable'] as const)('AC12 reachable %s cannot qualify or be action-ready', evidence => {
    const input = syntheticRecords({ ...base, descriptors: [{ ...descriptor, evidence }] });
    expect(rows(input)[0]).toMatchObject({ evidence, availability: 'available', qualifiedForContext: false, readyUntilMs: null });
  });

  it.each(['unknown', 'poc', 'stub', 'experimental', 'test-only', 'spike-gated', 'watch'] as const)(
    'does not promote %s maturity from a positive observation', maturity => {
      expect(rows({ ...reviewed, registry: [{ moduleId: 'P02', maturity, maxObservationAgeMs: 300 }] })[0])
        .toMatchObject({ registryMaturity: maturity, readyUntilMs: null });
    });

  it.each(['browserId', 'buildRevision', 'providerId', 'evidenceRevision'] as const)(
    'invalidates qualification and availability on %s change', key => {
      expect(rows({ ...reviewed, context: { ...reviewed.context, [key]: 'changed' } })[0])
        .toMatchObject({ evidence: 'qualified', qualifiedForContext: false, availability: 'stale', readyUntilMs: null });
    });
  it.each([{ endpointId: 'changed' }, { policyRevision: 'changed' }, { sessionEpoch: 3 }])(
    'invalidates just the live observation on %o change', change => {
      expect(rows({ ...reviewed, context: { ...reviewed.context, ...change } })[0])
        .toMatchObject({ qualifiedForContext: true, availability: 'stale', readyUntilMs: null });
    });

  it('binds both records to the descriptor, and matches the independent qualification reference', () => {
    expect(rows({ ...reviewed, descriptors: [{ ...descriptor, limits: { maxReads: 3 } }] })[0])
      .toMatchObject({ qualifiedForContext: false, availability: 'stale', readyUntilMs: null });
    expect(rows({ ...reviewed, qualifications: [{ ...reviewed.qualifications[0]!, qualificationRef: 'unrelated' }] })[0])
      .toMatchObject({ qualifiedForContext: false, availability: 'available', readyUntilMs: null });
  });

  it('AC12 intersects descriptor support, application-approved asset and existing testnet guard', () => {
    const token = { ...native, asset: '0x' + 'a1'.repeat(20), decimals: 6 };
    for (const asset of [{ ...native, network: 'eip155:84532' }, token]) {
      expect(rows({ ...reviewed, context: { ...reviewed.context, asset } })[0])
        .toMatchObject({ supportedInContext: false, qualifiedForContext: false, availability: 'stale', readyUntilMs: null });
    }
    const tokenContext = { ...base, descriptors: [{ ...descriptor, chainsAndAssets: [token] }],
      context: { ...base.context, asset: token }, approvedAssets: [token] };
    expect(rows(syntheticRecords(tokenContext))[0]?.readyUntilMs).toBe(1200);
    expect(rows(syntheticRecords({ ...tokenContext, approvedAssets: [{ ...token, decimals: 18 }] }))[0]?.readyUntilMs).toBeNull();
    const mainnet = { ...native, network: 'eip155:1' };
    expect(rows(syntheticRecords({ ...base, descriptors: [{ ...descriptor, chainsAndAssets: [mainnet] }],
      context: { ...base.context, asset: mainnet }, approvedAssets: [mainnet] }))[0]?.supportedInContext).toBe(false);
  });
});

describe('F18 descriptor and dependency boundary', () => {
  const parent: CapabilityDescriptorV1 = { ...descriptor, moduleId: 'P10', requires: ['P02'], optionalPorts: ['P09'] };
  const graph: CapabilityInputs = { ...base, descriptors: [parent, descriptor], enabledModuleIds: ['P10', 'P02'] };

  it('propagates required dependency support, readiness, expiry and explicit disabling without optional activation', () => {
    const tested = syntheticRecords(graph);
    const consumer = (input: CapabilityInputs) => rows(input).find(r => r.moduleId === 'P10');
    expect(consumer(tested)?.readyUntilMs).toBe(1200);
    expect(consumer({ ...tested, registry: tested.registry.map(r => r.moduleId === 'P02' ? { ...r, maxObservationAgeMs: 150 } : r) })?.readyUntilMs).toBe(1050);
    expect(consumer({ ...tested, observations: tested.observations.filter(r => r.moduleId !== 'P02') }))
      .toMatchObject({ readyUntilMs: null, supportedInContext: true, reasons: ['dependency-not-ready:P02'] });
    expect(consumer({ ...tested, enabledModuleIds: ['P10'] })).toMatchObject({ readyUntilMs: null, supportedInContext: false });
    expect(consumer({ ...base, descriptors: [parent], enabledModuleIds: ['P10'] })?.reasons).toContain('unsupported-dependency:P02');
    // The reviewed module registry independently requires P02 for P10. A descriptor cannot remove it.
    const omitted = syntheticRecords({ ...graph, descriptors: [{ ...parent, requires: [], optionalPorts: ['P02'] }, descriptor] });
    expect(consumer(omitted)).toMatchObject({ readyUntilMs: null, reasons: ['undeclared-dependency:P02'] });
  });

  it('derives reproducible digests regardless of descriptor-set insertion order', () => {
    expect(evaluateCapabilitySet(graph)).toEqual(evaluateCapabilitySet({ ...graph, descriptors: [descriptor, parent] }));
    const before = rows(graph)[0]!.descriptorDigest;
    expect(before).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rows({ ...base, descriptors: [{ ...descriptor, limits: { maxReads: 3 } }] })[0]?.descriptorDigest).not.toBe(before);
  });

  it('validates cycles even when disabled and preserves canonical alias display without activation', () => {
    const cycle = { ...descriptor, optionalPorts: ['P10'] };
    expect(evaluateCapabilitySet({ ...graph, descriptors: [parent, cycle], enabledModuleIds: [] }))
      .toEqual({ ok: false, code: 'PRESET_DEPENDENCY_CONFLICT' });
    expect(architectureAliasTargets('5d')).toEqual(['P02', 'P03', 'F15']);
    expect(architectureAliasTargets('5k')).toEqual(['existing-spec-18']);
    expect(architectureAliasTargets('constructor')).toEqual([]);
    expect(evaluateCapabilitySet({ ...base, enabledModuleIds: ['5d'] }).ok).toBe(false);
    expect(rows(syntheticRecords({ ...base, descriptors: [{ ...descriptor, moduleId: 'P07' }], enabledModuleIds: ['P07'] }))[0])
      .toMatchObject({ readyUntilMs: null, supportedInContext: false });
  });

  it('refuses oversized sets, excessive edges and duplicate identities', () => {
    const ids = Array.from({ length: 18 }, (_, i) => 'P' + String(i + 1).padStart(2, '0'));
    const dense = ids.map(moduleId => ({ ...descriptor, moduleId, optionalPorts: ids.filter(id => id !== moduleId) }));
    expect(evaluateCapabilitySet({ ...base, descriptors: dense })).toEqual({ ok: false, code: 'PRESET_EVIDENCE_INCOMPLETE' });
    for (const descriptors of [Array<CapabilityDescriptorV1>(65).fill(descriptor), [descriptor, descriptor]]) {
      expect(evaluateCapabilitySet({ ...base, descriptors }).ok).toBe(false);
    }
    const tested = syntheticRecords();
    expect(evaluateCapabilitySet({ ...tested, observations: [...tested.observations, ...tested.observations] }).ok).toBe(false);
  });

  it('rejects invented descriptor authority, unknown module IDs, noncanonical assets, accessors and extended arrays', () => {
    const fields: readonly object[] = [
      { availability: 'available' }, { supportedInContext: true }, { maturity: 'existing' }, { schema: 'future' },
      { moduleId: 'P99' }, { requires: ['5a'] }, { requires: ['P03', 'P03'] }, { requires: ['P03'], optionalPorts: ['P03'] },
      { chainsAndAssets: [native, { ...native, decimals: 17 }] }, { chainsAndAssets: [{ ...native, network: 'eip155:01' }] },
      { chainsAndAssets: [{ ...native, asset: '0x' + '0'.repeat(40) }] }, { reveals: ['x'.repeat(4097)] },
      { limits: { bogus: -1 } }, { limits: null }, { reveals: Object.assign(['one'], { extra: 'two' }) },
    ];
    for (const override of fields) expect(evaluateCapabilitySet({ ...base, descriptors: [{ ...descriptor, ...override }] }).ok).toBe(false);
    let read = false;
    const bad = Object.defineProperty({ ...descriptor }, 'implementationVersion', {
      get() { read = true; return 'false-version'; }, enumerable: true,
    });
    expect(evaluateCapabilitySet({ ...base, descriptors: [bad] }).ok).toBe(false);
    expect(read).toBe(false);
  });
});
