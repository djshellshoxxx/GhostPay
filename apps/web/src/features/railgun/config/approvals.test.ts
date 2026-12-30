import { describe, expect, it } from 'vitest';
import { evaluateBoundActivation } from '@ghostpay/settlement-provider';
import { SEPOLIA_CANDIDATE, railgunDeploymentDigest } from '@ghostpay/settlement-railgun';
import { NOW } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { activationOf } from './activation';
import { RAILGUN_OWNER_APPROVALS } from './approvals';
import { rawLocalConfig } from './config.testutil';
import { railgunDescriptor } from './descriptor';
import { parseLocalConfig } from './local-config';

describe('owner approval', () => {
  it('RT-A03: no approval is committed, and the Sepolia candidate stays refused even with a well-formed one', async () => {
    expect(RAILGUN_OWNER_APPROVALS).toEqual([]);
    expect(Object.isFrozen(RAILGUN_OWNER_APPROVALS)).toBe(true);
    const d = railgunDescriptor(SEPOLIA_CANDIDATE);
    const deploymentDigest = await railgunDeploymentDigest(SEPOLIA_CANDIDATE);
    const binding = { deploymentDigest, deploymentStatus: SEPOLIA_CANDIDATE.status };
    expect((await evaluateBoundActivation(d, 11155111, RAILGUN_OWNER_APPROVALS[0], NOW, binding)).enabled).toBe(false);
    const forged = { approvalId: 'forged-1', scope: d.id, chainIds: [11155111], issuedAt: NOW - 1, expiresAt: NOW + 60, deploymentDigest, providerVersion: d.version };
    expect((await evaluateBoundActivation(d, 11155111, forged, NOW, binding)).enabled).toBe(false);
  });

  it('activates the local deployment only inside the time of its approval and for exactly this deployment', async () => {
    const c = await parseLocalConfig(await rawLocalConfig());
    expect((await activationOf(c, NOW)).enabled).toBe(true);
    expect((await activationOf(c, c.approval.expiresAt)).enabled).toBe(false);
    expect((await activationOf(c, (c.approval.issuedAt ?? 0) - 1)).enabled).toBe(false);
    const raw = await rawLocalConfig();
    raw.approval['deploymentDigest'] = `sha256:${'0'.repeat(64)}`;
    expect((await activationOf(await parseLocalConfig(raw), NOW)).enabled).toBe(false);
  });
});
