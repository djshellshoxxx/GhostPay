import { fail, type SettlementErrorCode } from './errors.js';
import { isDense } from './input.js';
import { LOCAL_CHAIN_ID, TESTNET_CHAIN_IDS, isMainnet } from './network.js';
import type { ProviderDescriptor } from './provider.js';

/**
 * Owner approval to enable one provider on named testnets until `expiresAt`. This is plain data: the integration
 * must take it only from an authenticated, reviewed source (for example a committed release configuration).
 * Nothing in this package creates one.
 *
 * R1 (W6-07, W6S-10): the optional fields bind the record to its issue time, one exact deployment and one provider
 * version, and carry an authenticator. {@link evaluateBoundActivation} requires `issuedAt`, `deploymentDigest` and
 * `providerVersion`, and off the local chain an injected {@link ApprovalVerifier}.
 */
export interface OwnerApprovalRecord {
  readonly approvalId: string;
  /** Provider id the approval applies to. */
  readonly scope: string;
  readonly chainIds: readonly number[];
  /** Unix seconds. */
  readonly expiresAt: number;
  /** Unix seconds the owner issued the record. When present, validity is at most 90 days from it, and it must not be in the future. */
  readonly issuedAt?: number;
  /** `sha256:<64 hex>` of the exact deployment configuration approved (see {@link ActivationBinding}). */
  readonly deploymentDigest?: string;
  /** Provider implementation version approved (`descriptor.version`, `x.y.z`). */
  readonly providerVersion?: string;
  /** Opaque authenticator checked by the injected {@link ApprovalVerifier}; scheme and key are an owner decision. */
  readonly signature?: string;
}

export interface ActivationDecision {
  readonly enabled: boolean;
  readonly reason: string;
  readonly approvalId?: string;
  /** Error code {@link assertActivated} throws for a disabled decision. */
  readonly code?: SettlementErrorCode;
  /** Set by {@link evaluateBoundActivation}: whether an {@link ApprovalVerifier} authenticated the record. */
  readonly authenticated?: boolean;
}

/** Longest approval validity accepted (90 days), so an approval cannot silently become permanent. */
export const MAX_APPROVAL_SECONDS = 90 * 24 * 3600;

export const DEFAULT_ACTIVATION: ActivationDecision = Object.freeze({ enabled: false, reason: 'disabled by default; no owner approval record', code: 'PROVIDER_DISABLED' });

const refuse = (reason: string, code: SettlementErrorCode = 'ACTIVATION_REFUSED'): ActivationDecision => Object.freeze({ enabled: false, reason, code });
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const SIGNATURE = /^[A-Za-z0-9+/=:._-]{1,4096}$/;

/**
 * Reads every field of an untrusted record exactly once (no getter can change a value between checks) and returns a
 * frozen plain copy, or null when the shape is wrong.
 */
function snapshot(approval: unknown): OwnerApprovalRecord | null {
  if (typeof approval !== 'object' || approval === null) return null;
  const a = approval as Record<string, unknown>;
  const { approvalId, scope, chainIds, expiresAt, issuedAt, deploymentDigest, providerVersion, signature } = a;
  if (typeof approvalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/.test(approvalId) || typeof scope !== 'string' || !isDense(chainIds) || chainIds.length > 16 ||
    !Number.isSafeInteger(expiresAt)) {
    return null;
  }
  const chains = Object.freeze([...chainIds]);
  if ((issuedAt !== undefined && !isTime(issuedAt)) || (deploymentDigest !== undefined && (typeof deploymentDigest !== 'string' || !DIGEST.test(deploymentDigest))) ||
    (providerVersion !== undefined && (typeof providerVersion !== 'string' || !VERSION.test(providerVersion))) ||
    (signature !== undefined && (typeof signature !== 'string' || !SIGNATURE.test(signature)))) {
    return null;
  }
  return Object.freeze({
    approvalId, scope, chainIds: chains as readonly number[], expiresAt: expiresAt as number,
    ...(issuedAt === undefined ? {} : { issuedAt }), ...(deploymentDigest === undefined ? {} : { deploymentDigest }),
    ...(providerVersion === undefined ? {} : { providerVersion }), ...(signature === undefined ? {} : { signature }),
  });
}

function decide(d: ProviderDescriptor, chainId: number, a: OwnerApprovalRecord | null, nowSeconds: number): ActivationDecision {
  if (a === null) return refuse('malformed approval record');
  const { approvalId, scope, chainIds, expiresAt, issuedAt } = a;
  if (chainIds.some(isMainnet)) return refuse('approval names a mainnet', 'MAINNET_REFUSED');
  if (!Number.isSafeInteger(nowSeconds)) return refuse('no trusted time');
  if (d.enabledByDefault !== false || scope !== d.id) return refuse('approval is for another provider');
  if (!TESTNET_CHAIN_IDS.includes(chainId) || !chainIds.includes(chainId) || !d.chainIds.includes(chainId)) return refuse('approval does not cover this chain');
  if (expiresAt <= nowSeconds || expiresAt - nowSeconds > MAX_APPROVAL_SECONDS) return refuse('approval expired or valid for too long');
  if (issuedAt !== undefined && (issuedAt > nowSeconds || expiresAt - issuedAt > MAX_APPROVAL_SECONDS)) return refuse('approval issued in the future or valid for too long from its issue time');
  if (d.maturity === 'test-double' && chainId !== LOCAL_CHAIN_ID) return refuse('test doubles run only on the local chain');
  return Object.freeze({ enabled: true, reason: 'owner approval in force', approvalId });
}

/**
 * Pure decision. Enabled only if every rule holds: testnet chain the descriptor supports, an approval for exactly
 * this provider that names the chain and no mainnet, unexpired, valid for at most {@link MAX_APPROVAL_SECONDS} from
 * now and (when the record carries `issuedAt`, R1 W6-07) from its issue time, which must not lie in the future; test
 * doubles only on the local chain.
 *
 * This form does not authenticate the record or bind it to a deployment. Adapters must use
 * {@link evaluateBoundActivation} (R1, W6S-10); this form stays for read-only UI status and compatibility.
 */
export function evaluateActivation(d: ProviderDescriptor, chainId: number, approval: OwnerApprovalRecord | undefined, nowSeconds: number): ActivationDecision {
  if (isMainnet(chainId)) return refuse('mainnet is never activated in this mission', 'MAINNET_REFUSED');
  if (approval === undefined) return DEFAULT_ACTIVATION;
  return decide(d, chainId, snapshot(approval), nowSeconds);
}

/** @throws SettlementError PROVIDER_DISABLED (no approval), ACTIVATION_REFUSED, MAINNET_REFUSED. */
export function assertActivated(d: ProviderDescriptor, chainId: number, approval: OwnerApprovalRecord | undefined, nowSeconds: number): ActivationDecision {
  const decision = evaluateActivation(d, chainId, approval, nowSeconds);
  if (!decision.enabled) fail(decision.code ?? 'ACTIVATION_REFUSED', `provider not active: ${decision.reason}`);
  return decision;
}

/**
 * Canonical encoding v1 of a bound approval record, the bytes an owner signs and an {@link ApprovalVerifier} checks:
 * UTF-8 of `JSON.stringify(["ghostpay.owner-approval/v1", approvalId, scope, chainIds joined by ",", issuedAt, expiresAt,
 * deploymentDigest, providerVersion])`, integers in base 10. `signature` is not part of the signed bytes.
 * @throws SettlementError INVALID_INPUT (malformed, or `issuedAt` / `deploymentDigest` / `providerVersion` missing).
 */
export function encodeApprovalRecord(approval: OwnerApprovalRecord): Uint8Array {
  const a = snapshot(approval);
  if (a === null || a.issuedAt === undefined || a.deploymentDigest === undefined || a.providerVersion === undefined || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(a.scope) ||
    a.chainIds.some((c) => typeof c !== 'number' || !Number.isSafeInteger(c) || c <= 0)) {
    return fail('INVALID_INPUT', 'approval record needs approvalId, scope, chainIds, issuedAt, expiresAt, deploymentDigest and providerVersion');
  }
  const fields = ['ghostpay.owner-approval/v1', a.approvalId, a.scope, a.chainIds.map(String).join(','), String(a.issuedAt), String(a.expiresAt), a.deploymentDigest, a.providerVersion];
  return new TextEncoder().encode(JSON.stringify(fields));
}

/**
 * Authenticates an approval record, for example a signature in `record.signature` over `canonical` under a pinned
 * release key. Scheme and key are an owner decision (R1). Must return exactly `true`; anything else, or a throw, refuses.
 */
export type ApprovalVerifier = (canonical: Uint8Array, record: OwnerApprovalRecord) => boolean | Promise<boolean>;

export type ApprovedDeploymentStatus = 'synthetic' | 'testnet-candidate' | 'owner-approved';
const DEPLOYMENT_STATUSES: readonly ApprovedDeploymentStatus[] = ['synthetic', 'testnet-candidate', 'owner-approved'];

/** What the provider instance actually uses; the approval must name exactly this. */
export interface ActivationBinding {
  /** `sha256:<64 hex>` of the exact deployment configuration (adapter-defined; `digestFields` is one way to build it). */
  readonly deploymentDigest: string;
  /** Status of that deployment. Off the local chain only `owner-approved` activates (R1, W6-07). */
  readonly deploymentStatus: ApprovedDeploymentStatus;
  /** REQUIRED off the local chain 31337: without it activation is refused (fail closed, R1 W6S-10). Optional on 31337. */
  readonly verifier?: ApprovalVerifier;
}

/**
 * {@link evaluateActivation} plus the R1 binding rules: `issuedAt` (not in the future, at most 90 days before
 * `expiresAt`), `providerVersion` equal to the descriptor's, `deploymentDigest` equal to the binding's, deployment status
 * `owner-approved` off the local chain, and authentication by `binding.verifier`, which is required off the local chain.
 * Never throws: a verifier that throws or returns anything but `true` refuses.
 */
export async function evaluateBoundActivation(d: ProviderDescriptor, chainId: number, approval: OwnerApprovalRecord | undefined, nowSeconds: number, binding: ActivationBinding): Promise<ActivationDecision> {
  if (isMainnet(chainId)) return refuse('mainnet is never activated in this mission', 'MAINNET_REFUSED');
  if (approval === undefined) return DEFAULT_ACTIVATION;
  const a = snapshot(approval);
  const base = decide(d, chainId, a, nowSeconds);
  if (!base.enabled || a === null) return base;
  let canonical: Uint8Array;
  try {
    canonical = encodeApprovalRecord(a);
  } catch {
    return refuse('approval record is not bound: it needs issuedAt, deploymentDigest and providerVersion');
  }
  if (typeof binding !== 'object' || binding === null) return refuse('activation binding missing');
  const { deploymentDigest, deploymentStatus, verifier } = binding;
  if (typeof deploymentDigest !== 'string' || !DIGEST.test(deploymentDigest) || !DEPLOYMENT_STATUSES.includes(deploymentStatus) ||
    (verifier !== undefined && typeof verifier !== 'function')) {
    return refuse('activation binding malformed');
  }
  if (a.providerVersion !== d.version) return refuse('approval is for another provider version');
  if (a.deploymentDigest !== deploymentDigest) return refuse('approval is for another deployment');
  if (chainId !== LOCAL_CHAIN_ID && deploymentStatus !== 'owner-approved') return refuse('deployment status is not owner-approved');
  if (verifier === undefined) {
    if (chainId !== LOCAL_CHAIN_ID) return refuse('approval record is not authenticated: an approval verifier is required off the local chain');
  } else {
    let ok: unknown;
    try {
      ok = await verifier(canonical, a);
    } catch {
      ok = false;
    }
    if (ok !== true) return refuse('approval record failed authentication');
  }
  return Object.freeze({ enabled: true, reason: 'owner approval in force, bound to this deployment', approvalId: a.approvalId, authenticated: verifier !== undefined });
}

/** @throws SettlementError PROVIDER_DISABLED (no approval), ACTIVATION_REFUSED, MAINNET_REFUSED. */
export async function assertBoundActivation(d: ProviderDescriptor, chainId: number, approval: OwnerApprovalRecord | undefined, nowSeconds: number, binding: ActivationBinding): Promise<ActivationDecision> {
  const decision = await evaluateBoundActivation(d, chainId, approval, nowSeconds, binding);
  if (!decision.enabled) fail(decision.code ?? 'ACTIVATION_REFUSED', `provider not active: ${decision.reason}`);
  return decision;
}
