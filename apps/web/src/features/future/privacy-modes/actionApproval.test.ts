import { emptyConfig, type ProfileConfig } from '@ghostpay/privacy-profiles';
import { expect, it, vi } from 'vitest';
import { prepareActionApproval, prepareCapabilityScopedAction, type CapabilityScopedAction, type LiveActionReview } from './actionApproval';
import { evaluateCapabilitySet, type CapabilityInputs } from './capabilityEvidence';

const hash = (char: string) => char.repeat(64);
const setup = (): LiveActionReview => ({
  role: 'payer',
  accountId: 'account-a',
  profileId: 'profile-a',
  sessionEpoch: 2,
  preferenceRevision: 4,
  workflowRevision: 7,
  operationDigest: hash('a'),
  assetId: 'native:sepolia',
  termsDigest: hash('b'),
  evidenceDigest: hash('c'),
  evidenceExpiresAtMs: 100,
  termsExpireAtMs: 110,
  deadlineMs: 120,
  nowMs: 25,
  locked: false,
  qualified: true,
  context: { action: 'pay', asset: 'native', env: 'web', chainId: 11155111, capabilities: new Set() },
  config: emptyConfig(),
});

it('keeps an immutable operation review and issues at most one use', () => {
  const live = setup();
  const review = prepareActionApproval(live);
  expect(review?.snapshot.context.action).toBe('pay');
  expect(Object.isFrozen(review?.snapshot.config.values)).toBe(true);
  const approval = review?.accept(() => ({ ...live, nowMs: 30 }));
  expect(approval?.(() => ({ ...live, nowMs: 31 }))).toBe(true);
  expect(approval?.(() => live)).toBe(false);
  expect(review?.accept(() => live)).toBeNull();
});

it.each([
  { sessionEpoch: 3 }, { accountId: 'account-b' }, { profileId: 'profile-b' },
  { assetId: 'other-asset' }, { role: 'seller' }, { preferenceRevision: 5 }, { workflowRevision: 8 },
  { operationDigest: hash('d') }, { termsDigest: hash('d') }, { evidenceDigest: hash('d') },
  { evidenceExpiresAtMs: 101 }, { termsExpireAtMs: 111 }, { deadlineMs: 121 }, { locked: true }, { qualified: false },
  { nowMs: 100 }, { nowMs: 24 }, { config: { ...emptyConfig(), values: { 'invoice.encrypt': 'on' } } },
] as readonly Partial<LiveActionReview>[])('retires approval on a changed or expired live binding (%j)', change => {
  const original = setup();
  const review = prepareActionApproval(original);
  const approval = review?.accept(() => original);
  expect(approval).toBeTypeOf('function');
  expect(approval?.(() => ({ ...original, ...change }))).toBe(false);
  expect(approval?.(() => original)).toBe(false);
});

it('requires a current approved asset and matching role, and rejects missing exact terms', () => {
  const source = setup();
  expect(prepareActionApproval({ ...source, qualified: false })).toBeNull();
  expect(prepareActionApproval({ ...source, termsDigest: '' })).toBeNull();
  expect(prepareActionApproval({ ...source, role: 'seller' })).toBeNull();
  expect(prepareActionApproval({ ...source, context: { ...source.context, chainId: 1 } })).toBeNull();
  expect(prepareActionApproval({ ...source, nowMs: 26, deadlineMs: 26 })).toBeNull();
  const missingAsset = { ...source.context };
  delete missingAsset.asset;
  expect(prepareActionApproval({ ...source, context: missingAsset })).toBeNull();
});

it('refuses an invalid config or a new capability between review and acceptance', () => {
  const source = setup();
  expect(prepareActionApproval({
    ...source, config: { ...source.config, v: 99 } as unknown as ProfileConfig,
  })).toBeNull();
  const review = prepareActionApproval(source);
  expect(review?.accept(() => ({
    ...source, context: { ...source.context, capabilities: new Set(['tor-socks']) },
  }))).toBeNull();
});

it('fails closed when current state cannot be read and never revives the approval', () => {
  const original = setup();
  const approval = prepareActionApproval(original)?.accept(() => original);
  expect(approval?.(() => { throw new Error('cancelled'); })).toBe(false);
  expect(approval?.(() => original)).toBe(false);
  const review = prepareActionApproval(original);
  expect(review?.accept(() => { throw new Error('disconnected'); })).toBeNull();
  expect(review?.accept(() => original)).toBeNull();
});

it('detects mutated input and allows a capability set with different ordering only when equivalent', () => {
  const source = setup();
  const supported = { ...source, context: { ...source.context, capabilities: new Set(['tor-socks', 'onion-origin'] as const) } };
  const review = prepareActionApproval(supported);
  expect(review?.accept(() => ({ ...supported, context: { ...supported.context, capabilities: new Set(['onion-origin', 'tor-socks']) } }))).toBeTypeOf('function');
  const mutation = prepareActionApproval(supported);
  supported.context.capabilities.delete('tor-socks');
  expect(mutation?.accept(() => supported)).toBeNull();
});

it('rejects cancellation during current-state evaluation at either boundary', () => {
  const live = setup();
  const pending = prepareActionApproval(live);
  expect(pending?.accept(() => {
    pending.cancel();
    return live;
  })).toBeNull();
  const accepted = prepareActionApproval(live);
  const approval = accepted?.accept(() => live);
  expect(approval?.(() => {
    accepted?.cancel();
    return live;
  })).toBe(false);
});

it('refuses an unmapped action with a missing runtime role and refuses action accessors', () => {
  const source = setup();
  const unmapped = { ...source, role: undefined, context: { ...source.context, action: 'settings' } };
  expect(prepareActionApproval(unmapped as unknown as LiveActionReview)).toBeNull();
  const getter = Object.defineProperty({ ...source }, 'nowMs', { get: () => 25 });
  expect(prepareActionApproval(getter)).toBeNull();
});

it('rejects rollback after acceptance and expired terms at exactly the deadline', () => {
  const source = setup();
  const approval = prepareActionApproval(source)?.accept(() => ({ ...source, nowMs: 30 }));
  expect(approval?.(() => ({ ...source, nowMs: 29 }))).toBe(false);

  const earlierTerms = { ...source, termsExpireAtMs: 50 };
  const termsApproval = prepareActionApproval(earlierTerms)?.accept(() => earlierTerms);
  expect(termsApproval?.(() => ({ ...earlierTerms, nowMs: 50 }))).toBe(false);

  const earlierDeadline = { ...source, deadlineMs: 70 };
  const deadlineApproval = prepareActionApproval(earlierDeadline)?.accept(() => earlierDeadline);
  expect(deadlineApproval?.(() => ({ ...earlierDeadline, nowMs: 70 }))).toBe(false);
});

function scoped(): CapabilityScopedAction {
  const live = setup();
  const asset = { schema: 'ghostpay.asset-ref/v1', network: 'eip155:11155111', asset: 'native', decimals: 18 } as const;
  const dependencies = ['P11', 'FEE01', 'P18'];
  const modules = ['F18', ...dependencies, 'P06'];
  const inputs: CapabilityInputs = {
    context: { browserId: 'browser', buildRevision: 'build', providerId: 'provider', endpointId: 'endpoint',
      policyRevision: 'policy', evidenceRevision: 'evidence', sessionEpoch: live.sessionEpoch, asset },
    approvedAssets: [asset],
    enabledModuleIds: modules,
    descriptors: modules.map(moduleId => ({ schema: 'ghostpay.capability/v1', moduleId, implementationVersion: 'v1',
      evidence: 'qualified', chainsAndAssets: [asset], requires: moduleId === 'F18' ? dependencies : moduleId === 'FEE01' ? ['P06'] : [],
      optionalPorts: [], limits: {}, reveals: [], qualificationRef: 'ref' })),
    registry: modules.map(moduleId => ({ moduleId, maturity: 'existing', maxObservationAgeMs: 40 })),
    qualifications: [], observations: [], nowMs: live.nowMs,
  };
  const pending = evaluateCapabilitySet(inputs);
  if (!pending.ok) throw new Error('Fixture did not evaluate');
  return {
    operation: { ...live, assetId: 'eip155:11155111/native' },
    capabilityInputs: {
      ...inputs,
      qualifications: pending.evaluations.map(row => ({ moduleId: row.moduleId, descriptorDigest: row.descriptorDigest,
        qualificationRef: 'ref', qualificationContextDigest: row.qualificationContextDigest })),
      observations: pending.evaluations.map(row => ({ moduleId: row.moduleId, descriptorDigest: row.descriptorDigest,
        observationContextDigest: row.observationContextDigest, consented: true, availability: 'available',
        observedAtMs: 10, expiresAtMs: 120 })),
    },
    fee: { kind: 'approved', digest: hash('f'), expiresAtMs: 70 },
  };
}

it('composes qualified evidence with approved terms and checks them again at use', () => {
  let live = scoped();
  const plan = prepareCapabilityScopedAction(() => live);
  expect(plan).not.toBeNull();
  const approval = plan?.accept();
  expect(approval).toBeTypeOf('function');
  expect(approval?.()).toBe(true);

  const second = prepareCapabilityScopedAction(() => live)?.accept();
  live = { ...live, fee: { kind: 'unavailable' } };
  expect(second?.()).toBe(false);
  expect(prepareCapabilityScopedAction(() => live)).toBeNull();
});

it('blocks absent matches and fixture-only evidence at the action boundary', () => {
  const live = scoped();
  expect(prepareCapabilityScopedAction(() => ({
    ...live, capabilityInputs: { ...live.capabilityInputs, qualifications: [] },
  }))).toBeNull();
  expect(prepareCapabilityScopedAction(() => ({
    ...live, capabilityInputs: { ...live.capabilityInputs, enabledModuleIds: [] },
  }))).toBeNull();
  expect(prepareCapabilityScopedAction(() => ({
    ...live, operation: { ...live.operation, assetId: 'other-asset' },
  }))).toBeNull();
});

it('uses the earlier reviewed observation freshness limit even while fee terms remain current', () => {
  let live = scoped();
  const action = prepareCapabilityScopedAction(() => live)?.accept();
  expect(action).toBeTypeOf('function');
  live = { ...live, operation: { ...live.operation, nowMs: 50 }, capabilityInputs: { ...live.capabilityInputs, nowMs: 50 } };
  expect(action?.()).toBe(false);
});

it('rejects unrelated readiness and blocks unmapped library capability assertions', () => {
  const live = scoped();
  expect(prepareCapabilityScopedAction(() => ({
    ...live, capabilityInputs: { ...live.capabilityInputs, enabledModuleIds: ['P11'] },
  }))).toBeNull();
  const safe = prepareCapabilityScopedAction(() => live);
  const approval = safe?.accept();
  expect(approval).toBeTypeOf('function');
  const changed = { ...live, operation: { ...live.operation,
    context: { ...live.operation.context, capabilities: new Set(['eip7702'] as const) } } };
  expect(prepareCapabilityScopedAction(() => changed)).toBeNull();
});

it('rejects unsupported asset classifications and oversized module lists without iterating them', () => {
  const live = scoped();
  expect(prepareCapabilityScopedAction(() => ({ ...live, operation: {
    ...live.operation, context: { ...live.operation.context, asset: 'erc20-permit' },
  } }))).toBeNull();
  const enabledModuleIds = Array<string>(65).fill('P11');
  const iterator = vi.fn(() => { throw new Error('Unexpected iteration'); });
  Object.defineProperty(enabledModuleIds, Symbol.iterator, { value: iterator });
  expect(prepareCapabilityScopedAction(() => ({
    ...live, capabilityInputs: { ...live.capabilityInputs, enabledModuleIds },
  }))).toBeNull();
  expect(iterator).not.toHaveBeenCalled();
});
