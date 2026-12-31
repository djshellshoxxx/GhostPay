/** The assets offered (D3) and the pool's own terms, read on chain so the disclosure shows real numbers (D12). */
import type { RpcClient } from '@ghostpay/chain-adapters';
import type { AssetId, ManifestEntry } from '@ghostpay/external-pools';
import { NATIVE_ASSET, entrypointAbi } from '@ghostpay/external-pools-privacypools';
import { decodeFunctionResult, encodeFunctionData, type Hex } from 'viem';
import { formatUnits } from '../../lib/format';
import { USDC_SEPOLIA } from './review';

export interface AssetInfo {
  readonly id: AssetId;
  readonly symbol: string;
  readonly decimals: number;
}

export const ETH: AssetInfo = { id: 'native', symbol: 'ETH', decimals: 18 };
export const ASSETS: readonly AssetInfo[] = [ETH, { id: USDC_SEPOLIA, symbol: 'USDC', decimals: 6 }];
export const assetInfo = (asset: AssetId): AssetInfo => ASSETS.find((a) => a.id.toLowerCase() === asset.toLowerCase()) ?? ETH;

export interface PoolTerms {
  readonly vettingFeeBps: number;
  readonly minAmount: bigint;
  readonly maxRelayFeeBps: number;
}

export async function poolTerms(rpc: Pick<RpcClient, 'request'>, entry: ManifestEntry, asset: AssetId): Promise<PoolTerms> {
  const data = encodeFunctionData({ abi: entrypointAbi, functionName: 'assetConfig', args: [asset === 'native' ? NATIVE_ASSET : asset] });
  const raw = await rpc.request('eth_call', [{ to: entry.contracts['entrypoint'], data }, 'latest']) as Hex;
  const [, minAmount, vetting, maxRelay] = decodeFunctionResult({ abi: entrypointAbi, functionName: 'assetConfig', data: raw });
  return { vettingFeeBps: Number(vetting), minAmount, maxRelayFeeBps: Number(maxRelay) };
}

export const percent = (bps: number): string => formatUnits(BigInt(bps), 2);
