/** The adapter, its providers and the session, wired to the app's RPC client and fetch. */
import type { RpcClient } from '@ghostpay/chain-adapters';
import { findEntry, type ExitTransport, type ManifestEntry, type PoolManifest, type Vault } from '@ghostpay/external-pools';
import { OxbowAsp, PrivacyPoolsAdapter, PrivacyPoolsSession, type PpChainReader, type PrivacyPoolsCrypto, type PrivacyPoolsDeps } from '@ghostpay/external-pools-privacypools';
import type { FetchFn } from '../../lib/relayerClient';
import { rpcChainReader } from './chain';
import { SEPOLIA } from './review';
import { bindPoolVault } from './sender';

/** Where the approval list, state leaves and deposit history come from. */
export type PoolSources = Pick<PrivacyPoolsDeps, 'asp' | 'stateSource' | 'history'>;

export interface EngineInput {
  readonly manifest: PoolManifest;
  readonly rpc: Pick<RpcClient, 'chainId' | 'request'>;
  readonly fetchFn: FetchFn;
  /** Throws while the pool services may not be contacted directly. Asked before each request and before a withdrawal leaves. */
  readonly assertMayConnect?: () => void;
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

/** Also checks right before a withdrawal leaves: refusing there is known not to have sent it, a failed post is not. */
class GatedSession extends PrivacyPoolsSession {
  public constructor(deps: ConstructorParameters<typeof PrivacyPoolsSession>[0], private readonly assertMayConnect?: () => void) {
    super(deps);
  }

  public override exit(...[noteId, quote, assertCurrent]: Parameters<PrivacyPoolsSession['exit']>): ReturnType<PrivacyPoolsSession['exit']> {
    return super.exit(noteId, quote, () => {
      this.assertMayConnect?.();
      assertCurrent?.();
    });
  }
}

export function poolEngine(i: EngineInput): PoolEngine {
  const chain = rpcChainReader(i.rpc);
  const transport: ExitTransport = {
    // No await before the request: a withdrawal's last check and its post stay in one step.
    fetch: (async (url, init) => {
      i.assertMayConnect?.();
      return i.fetchFn(url instanceof Request ? url.url : String(url), init ?? {});
    }),
    now: i.nowMs,
  };
  const oxbow = (): PoolSources => {
    const asp = new OxbowAsp({ manifest: i.manifest, chain, transport });
    return { asp, stateSource: asp, history: asp };
  };
  const deps: PrivacyPoolsDeps = { manifest: i.manifest, chain, transport, crypto: i.crypto, ...(i.sources?.(chain) ?? oxbow()), clock: i.nowMs };
  return {
    entry: findEntry(i.manifest, 'privacy-pools', SEPOLIA),
    adapter: new PrivacyPoolsAdapter(deps),
    session: (vault, relayerUrl) => {
      bindPoolVault(vault);
      return new GatedSession({ ...deps, vault, ...(relayerUrl === undefined ? {} : { relayerUrl }) }, i.assertMayConnect);
    },
  };
}
