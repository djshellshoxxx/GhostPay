/**
 * Asset lookup for activity rows, backed by the existing chain and token registries in `@ghostpay/chain-adapters`
 * (the same allowlist ReconciliationLedger.tsx uses). An asset the registry does not list has no symbol and no decimals
 * here: callers must show raw base units rather than guess.
 */
import { findChain, findToken } from '@ghostpay/chain-adapters';

export interface AssetInfo {
  readonly symbol: string;
  readonly decimals: number;
}

/** `assetKey` is `native` or a lowercase 0x ERC-20 address. */
export type AssetResolver = (chainId: number, assetKey: string) => AssetInfo | undefined;

export const registryAssetResolver: AssetResolver = (chainId, assetKey) => {
  if (assetKey === 'native') {
    const chain = findChain(chainId);
    return chain === undefined ? undefined : { symbol: chain.nativeSymbol, decimals: chain.nativeDecimals };
  }
  const token = findToken(chainId, assetKey);
  return token === undefined ? undefined : { symbol: token.symbol, decimals: token.decimals };
};
