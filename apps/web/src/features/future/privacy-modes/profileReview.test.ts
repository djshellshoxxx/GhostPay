import { describe, expect, it } from 'vitest';
import { serializeConfig } from '@ghostpay/privacy-profiles';
import {
  cancelDraft, commitDraft, createReviewState, editOption, fixtureReviewBinding,
  proposeCurrent, proposePreset, restoreDraft, reviewAlternative,
} from './profileReview';
import type { ReviewBinding, ReviewState } from './profileReview';

const payer = fixtureReviewBinding('payer');
const empty = createReviewState();
const standard = () => proposePreset(empty, 'standard', payer);

function accept(state: ReviewState, binding = payer) {
  const draft = state.draft!;
  return commitDraft(state, binding, {
    review: draft, acks: draft.evaluation.requiredAcks, consents: draft.requiredConsents,
  });
}

describe('dormant preference review', () => {
  it('explicitly proposes all four fresh Standard settings, with deterministic differences', () => {
    const first = standard();
    expect(first.current).toBeNull();
    expect(first.draft?.changes).toEqual(standard().draft?.changes);
    expect(first.draft?.config.values).toEqual({
      'invoice.encrypt': 'on', 'invoice.coarseTime': 'on', 'net.scanAlign': 'on', 'btc.ordering': 'bip69',
    });
    expect(first.draft?.changes.map(change => change.option)).toHaveLength(4);
    expect(accept(first)).toMatchObject({ revision: 1, draft: null, current: { preset: 'standard' } });
    expect(cancelDraft(first)).toMatchObject({ current: null, draft: null, revision: 0 });
  });

  it('retains cancelled settings and independently disabled options through edits', () => {
    const current = accept(standard());
    const first = editOption(current, 'invoice.encrypt', 'off', payer);
    const second = editOption(first, 'invoice.coarseTime', 'off', payer);
    expect(second.draft?.changes).toEqual([
      { option: 'invoice.encrypt', before: 'on', after: 'off' },
      { option: 'invoice.coarseTime', before: 'on', after: 'off' },
    ]);
    expect(cancelDraft(second).current).toBe(current.current);
    expect(accept(second).current?.preset).toBe('custom');
    expect(current.current?.values['invoice.encrypt']).toBe('on');
  });

  it('starts a new review from saved Custom values without reapplying any preset', () => {
    const custom = accept(editOption(standard(), 'invoice.encrypt', 'off', payer));
    const review = proposeCurrent(custom, payer);
    expect(review.draft?.changes).toEqual([]);
    expect(review.draft?.config).toEqual(custom.current);
    expect(review.draft?.config.values['invoice.encrypt']).toBeUndefined();
    expect(proposeCurrent(custom, fixtureReviewBinding('seller')).draft).toBeNull();
    expect(proposeCurrent(empty, payer).draft).toBeNull();
  });

  it.each(['shielded', 'maximum'] as const)('requires a distinct Custom review of the unavailable %s pool proposal', preset => {
    const state = proposePreset(empty, preset, payer);
    expect(state.draft?.downgrades).toContainEqual(expect.objectContaining({
      option: 'sweep.exit', wanted: 'privacy-pools', got: 'plain',
    }));
    expect(accept(state).current).toBeNull();
    expect(editOption(state, 'invoice.encrypt', 'off', payer).draft?.needsAlternative).toBe(true);
    const alternative = reviewAlternative(state, payer);
    expect(alternative.draft).toMatchObject({
      requestedPreset: preset, config: { preset: 'custom' }, needsAlternative: false,
      downgrades: state.draft?.downgrades,
    });
    expect(accept(alternative).current).toMatchObject({ preset: 'custom', acks: [], consents: [] });
  });

  it('requires every current disclosure and never turns a checked disclosure into a capability', () => {
    const enhanced = reviewAlternative(proposePreset(empty, 'enhanced', payer), payer);
    const draft = enhanced.draft!;
    expect(draft.evaluation.requiredAcks.length).toBeGreaterThan(0);
    expect(commitDraft(enhanced, payer, { review: draft, acks: [], consents: [] }).current).toBeNull();
    expect(accept(enhanced).current?.acks).toEqual([]);
    const missing = editOption(standard(), 'net.rpcProfile', 'tor-browser', payer);
    expect(missing.draft?.evaluation.blocking.length).toBeGreaterThan(0);
    expect(accept(missing).current).toBeNull();
  });

  it('requires distinct explicit consent for direct RPC verification and saves no trust receipt', () => {
    const state = editOption(standard(), 'sweep.verification', 'direct', payer);
    const draft = state.draft!;
    expect(draft.requiredConsents).toEqual(['party:rpc']);
    expect(commitDraft(state, payer, { review: draft, acks: [], consents: [] }).current).toBeNull();
    expect(commitDraft(state, payer, { review: draft, acks: [], consents: ['party:tor-network'] }).current).toBeNull();
    expect(accept(state).current?.consents).toEqual([]);
  });

  it('replaces only the edited downgrade row on an explicitly reviewed alternative', () => {
    const alternate = reviewAlternative(proposePreset(empty, 'maximum', payer), payer);
    const edited = editOption(alternate, 'net.rpcProfile', 'onion', payer);
    expect(edited.draft?.requestedPreset).toBe('maximum');
    expect(edited.draft?.downgrades).toEqual(
      alternate.draft?.downgrades.filter(downgrade => downgrade.option !== 'net.rpcProfile'),
    );
    expect(accept(edited).current).toBeNull();
  });

  it.each([
    ['later draft', (s: ReviewState) => editOption(s, 'invoice.encrypt', 'off', payer)],
    ['cancelled draft', (s: ReviewState) => cancelDraft(s)],
    ['revision conflict', (s: ReviewState) => ({ ...s, revision: s.revision + 1 })],
  ] as const)('rejects stale confirmation after %s', (_, change) => {
    const original = standard();
    expect(commitDraft(change(original), payer, { review: original.draft!, acks: [], consents: [] }).current).toBeNull();
  });

  it.each([
    ['role', { role: 'seller' }], ['account', { accountId: 'alternate' }], ['epoch', { sessionEpoch: 2 }],
    ['endpoint', { endpointId: 'changed' }], ['provider', { providerId: 'changed' }],
    ['policy', { policyRevision: 'changed' }], ['descriptor', { descriptorRevision: 'changed' }],
    ['quote', { quoteTerms: 'changed' }], ['recipient', { recipientTerms: 'changed' }],
    ['fees', { feeTerms: 'changed' }], ['evidence', { evidenceRevision: 'changed' }],
    ['asset', { assetId: 'changed' }], ['build', { buildRevision: 'changed' }],
    ['browser', { browserId: 'changed' }], ['lock', { locked: true }],
    ['network', { context: { ...payer.context, chainId: 1 } }],
  ] as const)('rejects changed %s', (_, change) => {
    const next = accept(standard(), { ...payer, ...change });
    expect(next).toMatchObject({ status: 'stale', draft: null, current: null });
  });

  it('rechecks fixture deadline and quote expiration on confirmation, with equality expired', () => {
    const binding: ReviewBinding = { ...payer, nowMs: 1, deadlineMs: 6, quoteExpiresAtMs: 5 };
    const state = proposePreset(empty, 'standard', binding);
    expect(accept(state, { ...binding, nowMs: 4 }).current?.preset).toBe('standard');
    expect(accept(state, { ...binding, nowMs: 5 }).status).toBe('stale');
    expect(accept(state, { ...binding, nowMs: 0 }).status).toBe('stale');
  });

  it('keeps role/session records isolated even when an obsolete callback supplies the old state', () => {
    const current = accept(standard());
    expect(editOption(current, 'invoice.encrypt', 'off', fixtureReviewBinding('seller'))).toMatchObject({
      draft: null, current: null, status: 'stale',
    });
  });

  it('migrates valid v1 to a draft without applying Standard or carrying acknowledgements', () => {
    const state = restoreDraft(empty, '{"v":1,"preset":"standard","values":{},"acks":["privacy.ack.payerStillPublic"]}', payer);
    expect(state).toMatchObject({ current: null, draft: {
      requestedPreset: 'standard', source: 'restore', config: { preset: 'custom', values: {}, acks: [], consents: [] },
    } });
    expect(state.draft?.changes).toEqual([]);
  });

  it('keeps private-required imported option values intact, strips persisted trust and requires a fresh review', () => {
    const raw = '{"v":2,"preset":"maximum","values":{"sweep.exit":"privacy-pools"},"acks":[],"consents":["party:privacy-pools-operator"]}';
    const state = restoreDraft(empty, raw, payer);
    expect(state.draft?.config).toMatchObject({ preset: 'custom', values: { 'sweep.exit': 'privacy-pools' }, acks: [], consents: [] });
    expect(state.draft?.requiredConsents).toContain('party:privacy-pools-operator');
    expect(accept(state).current).toBeNull();
  });

  it.each([
    ['{"v":999}', '/v'], ['{"v":2,"preset":"custom","values":{},"acks":[],"consents":[],"approved":true}', '/approved'],
    ['{"v":1,"v":2,"preset":"standard","acks":[],"values":{},"consents":[]}', ''],
    ['{"v":1,"preset":"custom","values":{"invoice.encrypt":"on","invoice.encrypt":"off"},"acks":[]}', ''],
    [JSON.stringify('{"v":1,"preset":"standard","values":{},"acks":[]}'), ''],
    ['{', ''], ['"'+ '💬'.repeat(17500) +'"', ''],
  ])('preserves rejected input and current selection without a fallback', (raw, path) => {
    const current = accept(standard());
    const state = restoreDraft(current, raw, payer);
    expect(state.current).toBe(current.current);
    expect(state.draft).toBeNull();
    expect(state.rejected?.original).toBe(raw);
    expect(state.rejected?.errors[0]?.path).toBe(path);
    expect(restoreDraft(empty, raw, payer).current).toBeNull();
  });

  it('round-trips only preference values through canonical v2', () => {
    const current = accept(standard());
    const restored = restoreDraft(empty, serializeConfig(current.current!), payer);
    expect(restored.current).toBeNull();
    expect(restored.draft?.config).toEqual(current.current);
  });
});

it('clears the prior rejection after restoring valid replacement preferences', () => {
  const rejected = restoreDraft(createReviewState(), '{"v":999}', payer);
  const restored = restoreDraft(rejected, '{"v":1,"preset":"standard","values":{},"acks":[]}', payer);
  expect(restored.rejected).toBeNull();
  expect(restored.draft?.source).toBe('restore');
});
