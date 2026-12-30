/**
 * The adapter's chain reader over the app's RPC client, so pool reads use the RPC the user chose in Settings and keep
 * its URL checks. Shapes are validated again by the adapter's viem reader.
 */
import type { RpcClient } from '@ghostpay/chain-adapters';
import { createViemPpChainReader, type PpChainReader, type PpViemLike } from '@ghostpay/external-pools-privacypools';
import type { Address, Hex } from 'viem';

interface RawLog { address: Address; topics: Hex[]; data: Hex; logIndex: Hex; blockNumber: Hex; transactionHash: Hex }

export function rpcChainReader(rpc: Pick<RpcClient, 'chainId' | 'request'>): PpChainReader {
  const request = <T>(method: string, params: unknown[]): Promise<T> => rpc.request(method, params) as Promise<T>;
  const client: PpViemLike = {
    getCode: ({ address }) => request<Hex>('eth_getCode', [address, 'latest']),
    call: async ({ to, data, account }) => ({
      data: await request<Hex>('eth_call', [{ to, data, ...(account === undefined ? {} : { from: account }) }, 'latest']),
    }),
    getBlockNumber: async () => BigInt(await request<Hex>('eth_blockNumber', [])),
    request: ({ method, params }) => request(method, params),
    getStorageAt: ({ address, slot }) => request<Hex>('eth_getStorageAt', [address, slot, 'latest']),
    async getTransactionReceipt({ hash }) {
      const receipt = await request<{ status: Hex; logs: RawLog[] } | null>('eth_getTransactionReceipt', [hash]);
      if (receipt === null) throw new Error('no receipt');
      return {
        status: receipt.status === '0x1' ? 'success' : 'reverted',
        logs: receipt.logs.map((l) => ({ ...l, logIndex: Number(l.logIndex), blockNumber: BigInt(l.blockNumber) })),
      };
    },
  };
  return createViemPpChainReader((chainId) => {
    if (chainId !== rpc.chainId) throw new Error('RPC is for another chain');
    return client;
  });
}
