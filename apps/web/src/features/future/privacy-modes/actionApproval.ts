import {
  createSnapshot, inspectConfig, snapshotIsCurrent, TESTNET_CHAIN_IDS,
  type Capability, type ConfigSnapshot, type Context, type ProfileConfig,
} from '@ghostpay/privacy-profiles';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { evaluateCapabilitySet, type CapabilityInputs } from './capabilityEvidence';

export interface LiveActionReview {
  readonly role: 'payer' | 'seller';
  readonly accountId: string;
  readonly profileId: string;
  readonly sessionEpoch: number;
  readonly preferenceRevision: number;
  /** Advances on sleep/resume, operation cancellation, and workflow changes. */
  readonly workflowRevision: number;
  /** The reviewed executor commits to the exact transaction or other operation, including destination and gas. */
  readonly operationDigest: string;
  readonly assetId: string;
  /** Digest of exact fee/recipient terms approved by the fee policy, including explicit no-add-on terms. */
  readonly termsDigest: string;
  /** Exact descriptor, provider, endpoint, observation, policy and build evidence. */
  readonly evidenceDigest: string;
  readonly evidenceExpiresAtMs: number;
  readonly termsExpireAtMs: number;
  readonly deadlineMs: number;
  readonly nowMs: number;
  readonly locked: boolean;
  readonly qualified: boolean;
  readonly context: Context;
  readonly config: ProfileConfig;
}

type ReadLiveAction = () => LiveActionReview;
type ConsumeApproval = (readCurrent: ReadLiveAction) => boolean;

const DIGEST = /^[a-f0-9]{64}$/;
// The F18 product and its three declared hard dependencies must be ready in this context.
const REQUIRED_MODULES = ['F18', 'P11', 'FEE01', 'P18'] as const;
const ACTION_ROLES = new Map<Context['action'], LiveActionReview['role']>([
  ['pay', 'payer'],
  ['create-invoice', 'seller'],
  ['scan', 'seller'],
  ['sweep', 'seller'],
]);

function ownData<T extends object>(value: T): T {
  const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
  if (entries.some(([, descriptor]) => !Object.hasOwn(descriptor, 'value'))) throw new TypeError('Expected review data');
  return Object.fromEntries(entries.map(([key, descriptor]) => [key, descriptor.value as unknown])) as T;
}

function moduleIds(value: readonly string[]): string[] {
  if (!Array.isArray(value)) throw new TypeError('Invalid module list');
  const length: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0 || length > 64) {
    throw new TypeError('Invalid module list');
  }
  const ids: string[] = [];
  for (let i = 0; i < length; i += 1) {
    const entry = Object.getOwnPropertyDescriptor(value, String(i));
    if (typeof entry?.value !== 'string') throw new TypeError('Invalid module ID');
    ids.push(entry.value);
  }
  return ids;
}

function capture(review: LiveActionReview): LiveActionReview | null {
  const input = ownData(review);
  const context = ownData(input.context);
  const capabilities = new Set<Capability>();
  for (const capability of Set.prototype.values.call(context.capabilities) as IterableIterator<Capability>) {
    if (capabilities.size === 128) return null;
    capabilities.add(capability);
  }
  const config = ownData(input.config);
  const inspected = inspectConfig({ ...config, values: ownData(config.values) });
  if (inspected.errors.length > 0) return null;
  return { ...input, context: { ...context, capabilities }, config: inspected.config };
}

function binding(review: LiveActionReview): string | null {
  const actionRole = ACTION_ROLES.get(review.context.action);
  if (review.qualified !== true || review.locked !== false
    || actionRole === undefined || actionRole !== review.role
    || (review.context.env !== 'web' && review.context.env !== 'web-onion')
    || !(TESTNET_CHAIN_IDS as readonly unknown[]).includes(review.context.chainId)
    || !Object.hasOwn(review.context, 'asset') || review.context.asset === undefined || review.context.asset === 'btc') return null;

  for (const id of [review.accountId, review.profileId, review.assetId]) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 256) return null;
  }
  for (const digest of [review.operationDigest, review.termsDigest, review.evidenceDigest]) {
    if (typeof digest !== 'string' || !DIGEST.test(digest)) return null;
  }
  for (const value of [review.sessionEpoch, review.preferenceRevision, review.workflowRevision, review.nowMs]) {
    if (!Number.isSafeInteger(value) || value < 0) return null;
  }
  for (const expiry of [review.deadlineMs, review.evidenceExpiresAtMs, review.termsExpireAtMs]) {
    if (!Number.isSafeInteger(expiry) || expiry <= review.nowMs) return null;
  }

  return JSON.stringify([
    review.role, review.profileId, review.accountId, review.sessionEpoch, review.preferenceRevision, review.workflowRevision,
    review.assetId, review.operationDigest, review.termsDigest, review.evidenceDigest,
    review.deadlineMs, review.evidenceExpiresAtMs, review.termsExpireAtMs,
  ]);
}

export interface ActionApprovalReview {
  readonly snapshot: ConfigSnapshot;
  /** Call after explicit approval of this operation, with the authoritative current context. */
  accept(readCurrent: ReadLiveAction): ConsumeApproval | null;
  cancel(): void;
}

/**
 * A dormant, in-memory F18 check. A caller must obtain authoritative scope and qualification from reviewed ports.
 * The action must consume approval in its final synchronous preflight. The caller's existing wallet, journal and
 * signing authorization still apply independently.
 */
export function prepareActionApproval(review: LiveActionReview): ActionApprovalReview | null {
  try {
    const prepared = capture(review);
    if (prepared === null) return null;
    const key = binding(prepared);
    if (key === null) return null;
    const result = createSnapshot(prepared.config, prepared.context);
    if (!result.ok) return null;

    const { snapshot } = result;
    let lastClock = prepared.nowMs;
    let accepted = false;
    let used = false;
    let cancelled = false;
    function sameReview(readCurrent: ReadLiveAction): boolean {
      try {
        const current = capture(readCurrent());
        if (current === null || binding(current) !== key || current.nowMs < lastClock
          || !snapshotIsCurrent(snapshot, current.config, current.context)) return false;
        lastClock = current.nowMs;
        return true;
      } catch {
        return false;
      }
    }

    return Object.freeze({
      snapshot,
      accept(readCurrent: ReadLiveAction): ConsumeApproval | null {
        if (accepted || cancelled) return null;
        accepted = true;
        if (!sameReview(readCurrent) || cancelled) return null;
        return current => {
          if (used || cancelled) return false;
          used = true;
          return sameReview(current) && !cancelled;
        };
      },
      cancel() { cancelled = true; },
    });
  } catch {
    return null;
  }
}

export interface CapabilityScopedAction {
  readonly operation: Omit<LiveActionReview, 'qualified' | 'evidenceDigest' | 'evidenceExpiresAtMs' | 'termsDigest' | 'termsExpireAtMs'>;
  readonly capabilityInputs: CapabilityInputs;
  /** Only the fee-policy adapter may produce approved terms. Missing policy never becomes a free quote. */
  readonly fee: { readonly kind: 'unavailable' } | { readonly kind: 'approved'; readonly digest: string; readonly expiresAtMs: number };
}

/** Compose provider evidence and fee policy independently at review, acceptance, and final preflight. */
export function prepareCapabilityScopedAction(readCurrent: () => CapabilityScopedAction) {
  function read(): LiveActionReview {
    const current = ownData(readCurrent());
    const operation = ownData(current.operation);
    const fee = ownData(current.fee);
    const inputs = ownData(current.capabilityInputs);
    const evidenceContext = ownData(inputs.context);
    const asset = ownData(evidenceContext.asset);
    const context = ownData(operation.context);
    if (fee.kind !== 'approved' || operation.nowMs !== inputs.nowMs
      || operation.sessionEpoch !== evidenceContext.sessionEpoch
      || asset.network !== `eip155:${String(context.chainId)}`
      || context.asset !== (asset.asset === 'native' ? 'native' : 'erc20')
      || operation.assetId !== `${asset.network}/${asset.asset}`) throw new Error('Action scope unavailable');

    const enabledModuleIds = moduleIds(inputs.enabledModuleIds);
    const enabled = new Set(enabledModuleIds);
    // Until the composition root has a reviewed module-to-library mapping, no selected module
    // can assert an advanced wallet, relayer or routing capability to the policy evaluator.
    if (!REQUIRED_MODULES.every(id => enabled.has(id))
      || Set.prototype.values.call(context.capabilities).next().done !== true) {
      throw new Error('Action capability mapping unavailable');
    }
    const result = evaluateCapabilitySet({ ...inputs, enabledModuleIds, context: { ...evidenceContext, asset } });
    if (!result.ok) throw new Error('Action evidence unavailable');

    // Every selected module must be ready. The evaluator also checks its mandatory dependencies.
    const selected = result.evaluations.filter(row => enabled.has(row.moduleId));
    if (enabled.size === 0 || selected.length !== enabled.size || selected.some(row => row.readyUntilMs === null)) {
      throw new Error('Action capability unavailable');
    }
    const evidenceExpiresAtMs = Math.min(...selected.map(row => row.readyUntilMs ?? 0));
    const evidenceDigest = bytesToHex(sha256(utf8ToBytes(JSON.stringify([
      'F18/action-evidence/v1', result.descriptorSetDigest,
      selected.map(row => [row.moduleId, row.qualificationContextDigest, row.observationContextDigest,
        row.observedAtMs, row.readyUntilMs]),
    ]))));
    return { ...operation, context: { ...context, capabilities: new Set() }, termsDigest: fee.digest, termsExpireAtMs: fee.expiresAtMs,
      evidenceDigest, evidenceExpiresAtMs, qualified: true };
  }

  try {
    const review = prepareActionApproval(read());
    if (review === null) return null;
    return Object.freeze({
      snapshot: review.snapshot,
      accept() {
        const approval = review.accept(read);
        return approval === null ? null : () => approval(read);
      },
      cancel: () => review.cancel(),
    });
  } catch {
    return null;
  }
}
