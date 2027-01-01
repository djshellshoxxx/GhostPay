// The local config of the anvil capture that the settlement-railgun test kit replays. Synthetic data, chain 31337 only.
import { RAILGUN_PROVIDER_ID, RAILGUN_PROVIDER_VERSION, railgunDeploymentDigest } from '@ghostpay/settlement-railgun';
import { CAPTURE } from '../../../../../../packages/settlement-railgun/src/fixtures.testutil';
import { NOW, TOKEN, syntheticDeployment } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';

export type RawConfig = Record<string, unknown> & { deployment: Record<string, unknown>; approval: Record<string, unknown>; assets: Record<string, unknown>[] };

/** A new, writable object as `serve/local-stack.mjs` writes it. */
export async function rawLocalConfig(over: Record<string, unknown> = {}): Promise<RawConfig> {
  const deployment = syntheticDeployment();
  return JSON.parse(JSON.stringify({
    format: 'ghostpay.railgun-local/v1', chainId: 31337, rpcPath: '/rpc', deploymentBlock: 3, deployment,
    approval: {
      approvalId: 'synthetic-local-31337', scope: RAILGUN_PROVIDER_ID, chainIds: [31337], issuedAt: NOW - 60, expiresAt: NOW + 86_400,
      deploymentDigest: await railgunDeploymentDigest(deployment), providerVersion: RAILGUN_PROVIDER_VERSION,
    },
    assets: [{ address: TOKEN, symbol: 'TST', decimals: CAPTURE.token.decimals }],
    ...over,
  })) as RawConfig;
}
