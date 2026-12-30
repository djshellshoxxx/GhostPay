/** The adapter, its providers and the session, wired to the app's RPC client and fetch. */
import type { RpcClient } from '@ghostpay/chain-adapters';
import { findEntry, type ExitTransport, type ManifestEntry, type PoolManifest, type Vault } from '@ghostpay/external-pools';
import { OxbowAsp, PrivacyPoolsAdapter, PrivacyPoolsSession, type PpChainReader, type PrivacyPoolsCrypto, type PrivacyPoolsDeps } from '@ghostpay/external-pools-privacypools';
import type { FetchFn } from '../../lib/relayerClient';
import { rpcChainReader } from './chain';
import { SEPOLIA } from './review';

/** Where the approval list, state leaves and deposit history come from. */
export type PoolSources = Pick<PrivacyPoolsDeps, 'asp' | 'stateSource' | 'history'>;

export interface EngineInput {
  readonly manifest: PoolManifest;
  readonly rpc: Pick<RpcClient, 'chainId' | 'request'>;
  readonly fetchFn: FetchFn;
  readonly nowMs: () => number;
  readonly crypto: PrivacyPoolsCrypto;
  /** Default: the 0xbow ASP, whole lists only (D6). */
  readonly sources?: (chain: PpChainReader) => PoolSources;
}

export interface PoolEngine {
  readonly entry: ManifestEntry | undefined;
  readonly adapter: PrivacyPoolsAdapter;
  session(vault: Vault, relayerUrl?: string): PrivacyPoolsSession;
}

export function poolEngine(i: EngineInput): PoolEngine {
  const chain = rpcChainReader(i.rpc);
  const transport: ExitTransport = { fetch: ((url, init) => i.fetchFn(url instanceof Request ? url.url : String(url), init ?? {})), now: i.nowMs };
  const oxbow = (): PoolSources => {
    const asp = new OxbowAsp({ manifest: i.manifest, chain, transport });
    return { asp, stateSource: asp, history: asp };
  };
  const deps: PrivacyPoolsDeps = { manifest: i.manifest, chain, transport, crypto: i.crypto, ...(i.sources?.(chain) ?? oxbow()), clock: i.nowMs };
  return {
    entry: findEntry(i.manifest, 'privacy-pools', SEPOLIA),
    adapter: new PrivacyPoolsAdapter(deps),
    session: (vault, relayerUrl) => new PrivacyPoolsSession({ ...deps, vault, ...(relayerUrl === undefined ? {} : { relayerUrl }) }),
  };
}
