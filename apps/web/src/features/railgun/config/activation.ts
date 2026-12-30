import { evaluateBoundActivation, type ActivationDecision } from '@ghostpay/settlement-provider';
import { railgunDescriptor } from './descriptor';
import type { LocalConfig } from './local-config';

/** Whether the approval of the local config is in force now, for exactly this deployment. The provider checks the same again in `authorize`. */
export function activationOf(c: LocalConfig, nowSeconds: number): Promise<ActivationDecision> {
  return evaluateBoundActivation(railgunDescriptor(c.deployment), c.deployment.chainId, c.approval, nowSeconds, { deploymentDigest: c.deploymentDigest, deploymentStatus: c.deployment.status });
}
