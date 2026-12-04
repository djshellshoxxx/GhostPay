// Offline research fixture. Commits change in-memory preferences only.
import { parseStrictJson } from '@ghostpay/invoice-schema';
import {
  applyPreset, MAX_CONFIG_CHARS, OPTION_CATALOGUE, OPTION_IDS, parseConfig,
  reviewConfig, setOption, toConfig,
} from '@ghostpay/privacy-profiles';
import type {
  AckKey, AppliedValue, ConfigError, ConsentKey, Context, Downgrade, Evaluation,
  OptionId, ParseResult, PresetId, ProfileConfig, Selection,
} from '@ghostpay/privacy-profiles';

export interface ReviewBinding {
  readonly role: 'payer' | 'seller';
  readonly profileId: string;
  readonly accountId: string;
  readonly sessionEpoch: number;
  readonly context: { readonly action: 'settings'; readonly env: 'web'; readonly asset: 'native'; readonly chainId: number };
  readonly assetId: string;
  readonly browserId: string;
  readonly buildRevision: string;
  readonly endpointId: string | null;
  readonly providerId: string | null;
  readonly descriptorRevision: string;
  readonly evidenceRevision: string;
  readonly policyRevision: string;
  readonly quoteTerms: string | null;
  readonly recipientTerms: string | null;
  readonly feeTerms: string | null;
  readonly deadlineMs: number | null;
  readonly quoteExpiresAtMs: number | null;
  readonly nowMs: number;
  readonly locked: boolean;
}

export function fixtureReviewBinding(role: ReviewBinding['role']): ReviewBinding {
  return {
    role, profileId: 'fixture', accountId: 'fixture-account', sessionEpoch: 1,
    context: { action: 'settings', env: 'web', asset: 'native', chainId: 11155111 },
    assetId: 'fixture-native', browserId: 'fixture-browser', buildRevision: 'fixture-build',
    endpointId: null, providerId: null, descriptorRevision: 'fixture', evidenceRevision: 'unqualified',
    policyRevision: 'offline', quoteTerms: null, recipientTerms: null, feeTerms: null,
    deadlineMs: null, quoteExpiresAtMs: null, nowMs: 0, locked: false,
  };
}

function ownerKey(b: ReviewBinding): string {
  return JSON.stringify([b.profileId, b.role, b.accountId, b.sessionEpoch]);
}

/** Local context identity for the displayed review. Never persist this as authority. */
export function reviewBindingKey(b: ReviewBinding): string {
  return JSON.stringify([
    ownerKey(b), b.context.action, b.context.env, b.context.chainId, b.context.asset, b.assetId,
    b.browserId, b.buildRevision, b.endpointId, b.providerId, b.descriptorRevision,
    b.evidenceRevision, b.policyRevision, b.quoteTerms, b.recipientTerms, b.feeTerms,
    b.deadlineMs, b.quoteExpiresAtMs, b.locked,
  ]);
}

function fixtureContext(b: ReviewBinding): Context {
  // The fixture has no observations, including for settings imported from another build.
  return { ...b.context, capabilities: new Set() };
}

export interface ProfileDraft {
  readonly config: ProfileConfig;
  readonly requestedPreset: Selection['preset'];
  readonly source: 'preset' | 'edit' | 'restore' | 'alternative';
  readonly downgrades: readonly Downgrade[];
  readonly needsAlternative: boolean;
  readonly changes: readonly { readonly option: OptionId; readonly before: string; readonly after: string }[];
  readonly applied: readonly AppliedValue[];
  readonly evaluation: Evaluation;
  readonly requiredConsents: readonly ConsentKey[];
  readonly bindingKey: string;
  readonly baseRevision: number;
  readonly reviewedAtMs: number;
}

export interface ReviewState {
  readonly revision: number;
  readonly owner: string | null;
  readonly current: ProfileConfig | null;
  readonly draft: ProfileDraft | null;
  readonly rejected: { readonly original: string; readonly errors: readonly ConfigError[] } | null;
  readonly status: 'idle' | 'review-required' | 'committed' | 'blocked' | 'stale';
}

export function createReviewState(): ReviewState {
  return { revision: 0, owner: null, current: null, draft: null, rejected: null, status: 'idle' };
}

export function isCurrentOwner(state: ReviewState, b: ReviewBinding): boolean {
  return !b.locked && (state.owner === null || state.owner === ownerKey(b));
}

function usable(state: ReviewState, b: ReviewBinding): boolean {
  const beforeExpiry = (expiry: number | null) => expiry === null || (Number.isSafeInteger(expiry) && b.nowMs < expiry);
  return isCurrentOwner(state, b) && Number.isSafeInteger(b.nowMs) && b.nowMs >= 0
    && beforeExpiry(b.deadlineMs) && beforeExpiry(b.quoteExpiresAtMs)
    && b.context.action === 'settings' && b.context.env === 'web'
    && b.context.asset === 'native' && b.context.chainId === 11155111;
}

function stale(state: ReviewState, b: ReviewBinding): ReviewState {
  return { ...(isCurrentOwner(state, b) ? state : createReviewState()), draft: null, status: 'stale' };
}

export function isCurrentDraft(state: ReviewState, b: ReviewBinding): boolean {
  const d = state.draft;
  return d !== null && usable(state, b) && d.baseRevision === state.revision
    && d.bindingKey === reviewBindingKey(b) && b.nowMs >= d.reviewedAtMs;
}

interface DraftProposal {
  readonly config: ProfileConfig;
  readonly requestedPreset: Selection['preset'];
  readonly source: ProfileDraft['source'];
  readonly downgrades: readonly Downgrade[];
  readonly needsAlternative: boolean;
}

function withDraft(state: ReviewState, b: ReviewBinding, proposal: DraftProposal): ReviewState {
  const review = reviewConfig(proposal.config, fixtureContext(b));
  const changes = OPTION_IDS.flatMap(option => {
    const before = state.current?.values[option] ?? OPTION_CATALOGUE[option].defaultValue;
    const after = review.evaluation.effective[option];
    return before === after ? [] : [Object.freeze({ option, before, after })];
  });
  const draft: ProfileDraft = Object.freeze({
    ...proposal, config: review.config, evaluation: review.evaluation, applied: review.applied,
    requiredConsents: Object.freeze(review.requiredConsents.map(requirement => requirement.key)),
    changes: Object.freeze(changes), bindingKey: reviewBindingKey(b),
    reviewedAtMs: b.nowMs, baseRevision: state.revision,
  });
  const blocked = proposal.needsAlternative || review.evaluation.blocking.some(issue => issue.code !== 'E_ACK_MISSING');
  return { ...state, owner: ownerKey(b), draft, status: blocked ? 'blocked' : 'review-required' };
}

export function proposePreset(state: ReviewState, preset: PresetId, b: ReviewBinding): ReviewState {
  if (!usable(state, b)) return stale(state, b);
  const result = applyPreset(preset, fixtureContext(b));
  if (result.selection.preset !== preset || result.evaluation.blocking.some(issue => issue.key === 'privacy.err.unknownPreset')) {
    return { ...state, draft: null, status: 'blocked' };
  }
  const needsAlternative = result.downgrades.length > 0;
  return withDraft(state, b, {
    config: toConfig({ ...result.selection, preset: needsAlternative ? 'custom' : preset }),
    requestedPreset: preset, source: 'preset', downgrades: result.downgrades, needsAlternative,
  });
}

export function proposeCurrent(state: ReviewState, b: ReviewBinding): ReviewState {
  if (!usable(state, b)) return stale(state, b);
  if (!state.current) return { ...state, draft: null, status: 'blocked' };
  return withDraft(state, b, {
    config: state.current, requestedPreset: state.current.preset, source: 'edit',
    downgrades: [], needsAlternative: false,
  });
}

export function reviewAlternative(state: ReviewState, b: ReviewBinding): ReviewState {
  if (!isCurrentDraft(state, b)) return stale(state, b);
  const d = state.draft!;
  if (!d.needsAlternative) return state;
  return withDraft(state, b, {
    config: d.config, requestedPreset: d.requestedPreset, source: 'alternative', downgrades: d.downgrades,
    needsAlternative: false,
  });
}

export function editOption(state: ReviewState, option: OptionId, value: string, b: ReviewBinding): ReviewState {
  if (!usable(state, b) || (state.draft && !isCurrentDraft(state, b))) return stale(state, b);
  if (state.draft?.needsAlternative) return state;
  const base = state.draft?.config ?? state.current;
  if (!base) return { ...state, status: 'blocked' };
  const result = setOption(base, option, value, fixtureContext(b));
  if (result.evaluation.blocking.some(issue => issue.code === 'E_UNKNOWN_VALUE' || issue.code === 'E_NOT_SELECTABLE')) {
    return { ...state, draft: null, status: 'blocked' };
  }
  return withDraft(state, b, {
    config: toConfig(result.selection), requestedPreset: state.draft?.requestedPreset ?? base.preset,
    source: 'edit', downgrades: state.draft?.downgrades.filter(row => row.option !== option) ?? [],
    needsAlternative: false,
  });
}

function parsePreferenceText(original: string): ParseResult {
  // Budget in bytes as well as JS string units; bound work before encoding or parsing.
  if (original.length > MAX_CONFIG_CHARS || new TextEncoder().encode(original).length > MAX_CONFIG_CHARS) {
    return { ok: false, errors: [{ code: 'E_CONFIG_TOO_LARGE', key: 'privacy.err.config.tooLarge', path: '' }] };
  }
  try {
    // Catch duplicate fields before a generic JSON decoder can collapse them.
    const raw = parseStrictJson(original);
    if (typeof raw === 'string') {
      return { ok: false, errors: [{ code: 'E_CONFIG_NOT_OBJECT', key: 'privacy.err.config.notObject', path: '' }] };
    }
    return parseConfig(raw);
  } catch {
    return { ok: false, errors: [{ code: 'E_CONFIG_NOT_JSON', key: 'privacy.err.config.notJson', path: '' }] };
  }
}

export function restoreDraft(state: ReviewState, original: string, b: ReviewBinding): ReviewState {
  if (!usable(state, b)) return stale(state, b);
  const parsed = parsePreferenceText(original);
  if (!parsed.ok) {
    return { ...state, owner: ownerKey(b), draft: null, rejected: { original, errors: parsed.errors }, status: 'blocked' };
  }
  // Only a matching fresh Standard can keep its effective label. Preserve imported labels separately.
  const imported = parsed.config;
  const standard = imported.preset === 'standard' ? applyPreset('standard', fixtureContext(b)).selection : null;
  const matchesStandard = standard && OPTION_IDS.every(id => standard.values[id] === imported.values[id]);
  return withDraft({ ...state, rejected: null }, b, {
    config: toConfig({ preset: matchesStandard ? 'standard' : 'custom', values: imported.values, acks: [] }),
    requestedPreset: imported.preset, source: 'restore', downgrades: [], needsAlternative: false,
  });
}

export function cancelDraft(state: ReviewState): ReviewState {
  return { ...state, draft: null, status: state.current ? 'committed' : state.rejected ? 'blocked' : 'idle' };
}

/** A one-review disclosure check. No acknowledgement or consent is kept in saved preferences. */
export interface PreferenceConfirmation {
  readonly review: ProfileDraft;
  readonly acks: readonly AckKey[];
  readonly consents: readonly ConsentKey[];
}

export function commitDraft(state: ReviewState, b: ReviewBinding, confirmation: PreferenceConfirmation): ReviewState {
  if (!isCurrentDraft(state, b)) return stale(state, b);
  const d = state.draft!;
  // An old button callback cannot accept (or cancel) a replacement review with different choices.
  if (d !== confirmation.review) return state;
  if (d.needsAlternative) return { ...state, status: 'blocked' };
  const review = reviewConfig({ ...d.config, acks: confirmation.acks, consents: confirmation.consents }, fixtureContext(b));
  if (!review.ready || review.unusedConsents.length > 0 ||
      confirmation.acks.some(ack => !review.evaluation.requiredAcks.includes(ack))) {
    return { ...state, status: 'blocked' };
  }
  return { ...state, current: d.config, draft: null, revision: state.revision + 1, status: 'committed' };
}
