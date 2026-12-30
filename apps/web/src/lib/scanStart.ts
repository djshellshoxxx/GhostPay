import { parseQuantity, type DeploymentManifest, type RpcClient } from '@ghostpay/chain-adapters';

/**
 * The block the manifest's router was deployed in, from the receipt of its deploy transaction. `undefined` when the
 * receipt is missing, failed, names a different transaction or contract, or points past the head.
 * Throws when the RPC cannot be read or the block number is malformed.
 */
export async function routerDeploymentBlock(client: RpcClient, manifest: DeploymentManifest): Promise<bigint | undefined> {
  const receipt = await client.request('eth_getTransactionReceipt', [manifest.deployTx.router]);
  if (typeof receipt !== 'object' || receipt === null) return undefined;
  const { status, transactionHash, contractAddress, blockNumber } = receipt as Record<string, unknown>;
  if (transactionHash !== undefined && (typeof transactionHash !== 'string' || transactionHash.toLowerCase() !== manifest.deployTx.router.toLowerCase())) return undefined;
  if (status !== '0x1' || typeof contractAddress !== 'string' || contractAddress.toLowerCase() !== manifest.router.toLowerCase()) return undefined;
  const block = parseQuantity(blockNumber);
  return block <= await client.blockNumber() ? block : undefined;
}
