import { fail, type SettlementErrorCode } from './errors.js';
import { isDense } from './input.js';
import { LOCAL_CHAIN_ID, TESTNET_CHAIN_IDS, isMainnet } from './network.js';
import type { ProviderDescriptor } from './provider.js';

/**
 * Owner approval to enable one provider on named testnets until `expiresAt`. This is plain data: the integration
 * must take it only from an authenticated, reviewed source (for example a committed release configuration).
 * Nothing in this package creates one.
 */
export interface OwnerApprovalRecord {
  readonly approvalId: string;
  /** Provider id the approval applies to. */
  readonly scope: string;
  readonly chainIds: readonly number[];
  /** Unix seconds. */
  readonly expiresAt: number;
}

export interface ActivationDecision {
  readonly enabled: boolean;
  readonly reason: string;
  readonly approvalId?: string;
  /** Error code {@link assertActivated} throws for a disabled decision. */
  readonly code?: SettlementErrorCode;
}

/** Longest approval validity accepted (90 days), so an approval cannot silently become permanent. */
export const MAX_APPROVAL_SECONDS = 90 * 24 * 3600;

export const DEFAULT_ACTIVATION: ActivationDecision = Object.freeze({ enabled: false, reason: 'disabled by default; no owner approval record', code: 'PROVIDER_DISABLED' });

const refuse = (reason: string, code: SettlementErrorCode = 'ACTIVATION_REFUSED'): ActivationDecision => Object.freeze({ enabled: false, reason, code });

/**
 * Pure decision. Enabled only if every rule holds: testnet chain the descriptor supports, an approval for exactly
 * this provider that names the chain and no mainnet, unexpired, valid for at most {@link MAX_APPROVAL_SECONDS},
 * and test doubles only on the local chain.
 */
export function evaluateActivation(d: ProviderDescriptor, chainId: number, approval: OwnerApprovalRecord | undefined, nowSeconds: number): ActivationDecision {
  if (isMainnet(chainId)) return refuse('mainnet is never activated in this mission', 'MAINNET_REFUSED');
  if (approval === undefined) return DEFAULT_ACTIVATION;
  if (typeof approval !== 'object' || approval === null) return refuse('malformed approval record');
  const { approvalId, scope, chainIds, expiresAt } = approval;
  if (typeof approvalId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/.test(approvalId) || typeof scope !== 'string' || !isDense(chainIds) || !Number.isSafeInteger(expiresAt)) {
    return refuse('malformed approval record');
  }
  if (chainIds.some(isMainnet)) return refuse('approval names a mainnet', 'MAINNET_REFUSED');
  if (!Number.isSafeInteger(nowSeconds)) return refuse('no trusted time');
  if (d.enabledByDefault !== false || scope !== d.id) return refuse('approval is for another provider');
  if (!TESTNET_CHAIN_IDS.includes(chainId) || !chainIds.includes(chainId) || !d.chainIds.includes(chainId)) return refuse('approval does not cover this chain');
  if (expiresAt <= nowSeconds || expiresAt - nowSeconds > MAX_APPROVAL_SECONDS) return refuse('approval expired or valid for too long');
  if (d.maturity === 'test-double' && chainId !== LOCAL_CHAIN_ID) return refuse('test doubles run only on the local chain');
  return Object.freeze({ enabled: true, reason: 'owner approval in force', approvalId });
}

/** @throws SettlementError PROVIDER_DISABLED (no approval), ACTIVATION_REFUSED, MAINNET_REFUSED. */
export function assertActivated(d: ProviderDescriptor, chainId: number, approval: OwnerApprovalRecord | undefined, nowSeconds: number): ActivationDecision {
  const decision = evaluateActivation(d, chainId, approval, nowSeconds);
  if (!decision.enabled) fail(decision.code ?? 'ACTIVATION_REFUSED', `provider not active: ${decision.reason}`);
  return decision;
}
