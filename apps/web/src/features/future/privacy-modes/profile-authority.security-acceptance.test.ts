/**
 * Composition acceptance for dormant F18 boundaries: encrypted preferences -> explicit preference
 * review -> independently supplied capability evidence -> one-use action approval. The in-memory
 * store and synthetic qualification records are test fixtures; production feature activation and
 * real provider qualification are deliberately not inferred from these results.
 */
import { webcrypto } from 'node:crypto';
import { parseConfig } from '@ghostpay/privacy-profiles';
import { describe, expect, it } from 'vitest';
import { prepareCapabilityScopedAction, type CapabilityScopedAction } from './actionApproval';
import { evaluateCapabilitySet, type CapabilityInputs, type EvidenceContext } from './capabilityEvidence';
import {
  commitDraft, createReviewState, editOption, fixtureReviewBinding, restoreDraft,
  type ReviewBinding, type ReviewState,
} from './profileReview';
import { createProfileStorage, type ProfileCiphertextCodec, type ProfileCiphertextStore } from './profileStorage';

const binding: ReviewBinding = {
  ...fixtureReviewBinding('payer'), accountId: 'account-a', profileId: 'profile-a', sessionEpoch: 7, nowMs: 25,
};
const asset = { schema: 'ghostpay.asset-ref/v1', network: 'eip155:11155111', asset: 'native', decimals: 18 } as const;
const moduleIds = ['F18', 'P11', 'FEE01', 'P18', 'P06'];

function confirm(state: ReviewState, owner = binding): ReviewState {
  const draft = state.draft;
  if (draft === null) throw new Error('Fixture needs an explicit preference proposal');
  const committed = commitDraft(state, owner, {
    review: draft, acks: draft.evaluation.requiredAcks, consents: draft.requiredConsents,
  });
  expect(committed.status).toBe('committed');
  expect(committed.current).not.toBeNull();
  return committed;
}

function preferences(owner = binding): ReviewState {
  return confirm(restoreDraft(createReviewState(),
    '{"v":2,"preset":"custom","values":{"invoice.encrypt":"on"},"acks":[],"consents":[]}', owner), owner);
}

/** Creates synthetic evidence independently of preferences, as a future reviewed composition root must. */
function freshEvidence(input: CapabilityInputs, observedAtMs = 10): CapabilityInputs {
  const result = evaluateCapabilitySet({ ...input, qualifications: [], observations: [] });
  if (!result.ok) throw new Error('Invalid synthetic evidence fixture');
  return {
    ...input,
    qualifications: result.evaluations.map(row => ({ moduleId: row.moduleId, descriptorDigest: row.descriptorDigest,
      qualificationRef: 'synthetic-reviewed-ref', qualificationContextDigest: row.qualificationContextDigest })),
    observations: result.evaluations.map(row => ({ moduleId: row.moduleId, descriptorDigest: row.descriptorDigest,
      observationContextDigest: row.observationContextDigest, consented: true, availability: 'available',
      observedAtMs, expiresAtMs: 1000 })),
  };
}

function evidence(epoch: number): CapabilityInputs {
  return freshEvidence({
    context: { browserId: 'browser-a', buildRevision: 'build-a', providerId: 'provider-a', endpointId: 'endpoint-a',
      policyRevision: 'policy-a', evidenceRevision: 'evidence-a', sessionEpoch: epoch, asset },
    descriptors: moduleIds.map(moduleId => ({ schema: 'ghostpay.capability/v1', moduleId,
      implementationVersion: 'v1', evidence: 'qualified', chainsAndAssets: [asset],
      requires: moduleId === 'F18' ? ['P11', 'FEE01', 'P18'] : moduleId === 'FEE01' ? ['P06'] : [],
      optionalPorts: [], limits: {}, reveals: [], qualificationRef: 'synthetic-reviewed-ref' })),
    enabledModuleIds: moduleIds, approvedAssets: [asset],
    registry: moduleIds.map(moduleId => ({ moduleId, maturity: 'existing', maxObservationAgeMs: 500 })),
    qualifications: [], observations: [], nowMs: binding.nowMs,
  });
}

function action(state: ReviewState, owner = binding): CapabilityScopedAction {
  if (state.current === null) throw new Error('Action fixture requires reviewed preferences');
  return {
    operation: {
      role: owner.role, accountId: owner.accountId, profileId: owner.profileId, sessionEpoch: owner.sessionEpoch,
      preferenceRevision: state.revision, workflowRevision: 1,
      operationDigest: 'a'.repeat(64), assetId: `${asset.network}/${asset.asset}`,
      deadlineMs: 2000, nowMs: owner.nowMs, locked: false,
      context: { action: 'pay', asset: 'native', chainId: 11155111, env: 'web', capabilities: new Set() },
      config: state.current,
    },
    capabilityInputs: evidence(owner.sessionEpoch),
    fee: { kind: 'approved', digest: 'f'.repeat(64), expiresAtMs: 1000 },
  };
}

async function encryptedStore() {
  const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const records = new Map<string, string>();
  const codec: ProfileCiphertextCodec = {
    async seal(plaintext, additionalData) {
      const iv = webcrypto.getRandomValues(new Uint8Array(12));
      const encrypted = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext);
      return Buffer.concat([iv, new Uint8Array(encrypted)]).toString('base64');
    },
    async open(sealed, additionalData) {
      const packed = new Uint8Array(Buffer.from(sealed, 'base64'));
      return new Uint8Array(await webcrypto.subtle.decrypt(
        { name: 'AES-GCM', iv: packed.slice(0, 12), additionalData }, key, packed.slice(12),
      ));
    },
  };
  const store: ProfileCiphertextStore = {
    read: slot => Promise.resolve(records.get(slot) ?? null),
    compareAndSwap(slot, expected, next, guard) {
      guard();
      if ((records.get(slot) ?? null) !== expected) return Promise.resolve(false);
      guard();
      records.set(slot, next);
      return Promise.resolve(true);
    },
  };
  return { store, codec };
}

describe('F18 recovered preferences never become action authority', () => {
  it('requires a new preference review and current evidence after real encrypted recovery in a later session', async () => {
    const original = preferences();
    const originalAction = action(original);
    let live = originalAction;
    const oldReview = prepareCapabilityScopedAction(() => live);
    const oldApproval = oldReview?.accept();
    expect(oldApproval).toBeTypeOf('function');

    const { store, codec } = await encryptedStore();
    let epoch = binding.sessionEpoch;
    const storedScope = { slot: 'opaque-profile-slot-01', role: binding.role, accountId: binding.accountId,
      profileId: binding.profileId, sessionEpoch: epoch };
    const current = (scope: typeof storedScope) => scope.sessionEpoch === epoch;
    const saved = createProfileStorage(storedScope, store, codec, current);
    await saved.save(await saved.read(), { ...original.current!,
      acks: ['privacy.ack.ctTrust'], consents: ['party:rpc'] });

    epoch++;
    const reopened = createProfileStorage({ ...storedScope, sessionEpoch: epoch }, store, codec, current);
    const restored = await reopened.read();
    if (restored.kind !== 'restore') throw new Error('Expected recovered preferences');
    expect(parseConfig(restored.configText)).toMatchObject({ ok: true, config: {
      values: original.current!.values, acks: [], consents: [],
    } });
    const nextOwner = { ...binding, sessionEpoch: epoch };
    const proposal = restoreDraft(createReviewState(), restored.configText, nextOwner);
    expect(proposal.current).toBeNull();
    expect(proposal.status).toBe('review-required');
    const reviewed = confirm(proposal, nextOwner);

    // Even explicit preference confirmation does not manufacture current observations for a new session.
    const nextAction = action(reviewed, nextOwner);
    live = { ...nextAction, capabilityInputs: {
      ...originalAction.capabilityInputs,
      context: { ...originalAction.capabilityInputs.context, sessionEpoch: epoch },
    } };
    expect(prepareCapabilityScopedAction(() => live)).toBeNull();
    expect(oldApproval?.()).toBe(false);

    live = nextAction;
    expect(oldApproval?.()).toBe(false);
    const newlyReviewed = prepareCapabilityScopedAction(() => live)?.accept();
    expect(newlyReviewed).toBeTypeOf('function');
    expect(newlyReviewed?.()).toBe(true);
    expect(newlyReviewed?.()).toBe(false);
    expect(reviewed.current?.values).toEqual(original.current?.values);
  });

  it('invalidates an approved action after a reviewed edit even when the final preferences return to their old values', () => {
    const original = preferences();
    let live = action(original);
    const approval = prepareCapabilityScopedAction(() => live)?.accept();
    expect(approval).toBeTypeOf('function');

    const disabled = confirm(editOption(original, 'invoice.encrypt', 'off', binding));
    const restored = confirm(editOption(disabled, 'invoice.encrypt', 'on', binding));
    expect(restored.current).toEqual(original.current);
    expect(restored.revision).toBe(original.revision + 2);
    live = { ...live, operation: { ...live.operation, preferenceRevision: restored.revision, config: restored.current! } };
    expect(approval?.()).toBe(false);
    const freshApproval = prepareCapabilityScopedAction(() => live)?.accept();
    expect(freshApproval?.()).toBe(true);
  });
});

describe('F18 current evidence remains bound through acceptance and use', () => {
  const contextChanges: readonly { name: string; change: Partial<EvidenceContext> }[] = [
    { name: 'browser', change: { browserId: 'browser-b' } },
    { name: 'build', change: { buildRevision: 'build-b' } },
    { name: 'provider', change: { providerId: 'provider-b' } },
    { name: 'endpoint', change: { endpointId: 'endpoint-b' } },
    { name: 'policy', change: { policyRevision: 'policy-b' } },
    { name: 'evidence revision', change: { evidenceRevision: 'evidence-b' } },
  ];

  it.each(contextChanges)('requires a new action review after independently qualifying a different $name', ({ change }) => {
    const reviewed = preferences();
    let live = action(reviewed);
    const originalConfig = live.operation.config;
    const approval = prepareCapabilityScopedAction(() => live)?.accept();
    expect(approval).toBeTypeOf('function');
    live = { ...live, capabilityInputs: freshEvidence({ ...live.capabilityInputs,
      context: { ...live.capabilityInputs.context, ...change } }) };

    // New evidence is itself valid, but it was not part of the previous action review.
    expect(prepareCapabilityScopedAction(() => live)).not.toBeNull();
    expect(approval?.()).toBe(false);
    expect(live.operation.config).toBe(originalConfig);
    const freshApproval = prepareCapabilityScopedAction(() => live)?.accept();
    expect(freshApproval?.()).toBe(true);
  });

  it('does not extend an existing action grant when observations are refreshed before expiry', () => {
    let live = action(preferences());
    const approval = prepareCapabilityScopedAction(() => live)?.accept();
    expect(approval).toBeTypeOf('function');
    live = { ...live, capabilityInputs: freshEvidence(live.capabilityInputs, 20) };
    expect(prepareCapabilityScopedAction(() => live)).not.toBeNull();
    expect(approval?.()).toBe(false);
    expect(prepareCapabilityScopedAction(() => live)?.accept()?.()).toBe(true);
  });

  const revocations: readonly { name: string; change: (input: CapabilityInputs) => CapabilityInputs }[] = [
    { name: 'consent for fee-policy dependency', change: input => ({ ...input,
      observations: input.observations.map(row => row.moduleId === 'P06' ? { ...row, consented: false } : row) }) },
    { name: 'availability of fee-policy dependency', change: input => ({ ...input,
      observations: input.observations.map(row => row.moduleId === 'P06' ? { ...row, availability: 'unavailable' } : row) }) },
    { name: 'qualification of fee-policy dependency', change: input => ({ ...input,
      qualifications: input.qualifications.filter(row => row.moduleId !== 'P06') }) },
    { name: 'registry maturity of fee-policy dependency', change: input => ({ ...input,
      registry: input.registry.map(row => row.moduleId === 'P06' ? { ...row, maturity: 'experimental' } : row) }) },
  ];

  it.each(revocations)('retires the grant on revoked $name and never silently changes the selected profile', ({ change }) => {
    const original = action(preferences());
    let live = original;
    const approval = prepareCapabilityScopedAction(() => live)?.accept();
    expect(approval).toBeTypeOf('function');
    live = { ...live, capabilityInputs: change(live.capabilityInputs) };
    expect(prepareCapabilityScopedAction(() => live)).toBeNull();
    expect(approval?.()).toBe(false);
    expect(live.operation.config).toBe(original.operation.config);
    live = original;
    expect(approval?.()).toBe(false);
    expect(prepareCapabilityScopedAction(() => live)?.accept()?.()).toBe(true);
  });
});
