import { CHAINS, createClient } from '@ghostpay/chain-adapters';
import { IdbTagStore } from './idbStore';
import { loadBundledManifest } from './manifest';
import { BUNDLED_MANIFESTS } from './bundledManifests';
import { RELEASE_PUBLIC_KEYS } from './releaseKeys';
import { localCheckpointStore } from './scanClient';
import { torAwareRpcOptions } from './scanPrivacy';
import type { Services } from './services';
import { TagVault, MemoryTagStore, type TagStore } from './tags';
import { discoverWallets } from './wallet';
import { createBrowserScanWorker } from './workerFactory';
import { IdbReconciliationVaultStore } from './reconciliationVault';
import { purgeLegacyPrivateScanHistory } from './privateScanLifecycle';

function safeStorage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function makeStore(): TagStore {
  // Probing the value can throw in a restricted browser. Defer access to
  // IdbTagStore so denial fails the vault operation, not app startup, and
  // can't be mistaken for a new, empty in-memory profile.
  return 'indexedDB' in globalThis ? new IdbTagStore() : new MemoryTagStore();
}

/** Default app policy: same-origin deployments need a signature from a key compiled into this bundle. */
export function loadDefaultManifest(
  chainId: number,
  source: Readonly<Record<string, string>> = BUNDLED_MANIFESTS,
  releaseKeys: readonly string[] = RELEASE_PUBLIC_KEYS,
) {
  return Promise.resolve(loadBundledManifest(chainId, source, releaseKeys));
}

export function createDefaultServices(): Services {
  purgeLegacyPrivateScanHistory(safeStorage());
  return {
    nowMs: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    fetchFn: (u, i) => fetch(u, i),
    loadManifest: (id) => loadDefaultManifest(id),
    // Only a page served from a canonical v3 .onion origin may reach http://*.onion RPCs (authenticated by the onion key
    // inside Tor), with Tor-aware timeouts; on clearnet pages this adds nothing and the https-only default stays.
    createRpc: (chain, url, options) => createClient(chain, url, { ...torAwareRpcOptions('direct'), ...options }),
    discoverWallets: () => discoverWallets(window),
    createScanWorker: createBrowserScanWorker,
    // Only injected test/legacy clients use this interface. Never write plaintext cursors in the application.
    checkpoints: localCheckpointStore(undefined),
    privateScanStore: new IdbReconciliationVaultStore(),
    vault: new TagVault(makeStore()),
    baseUrl: () => `${window.location.origin}${window.location.pathname}`,
    // Views open on the first chain: list those with a bundled manifest first (the sort keeps the rest in order).
    chains: CHAINS.filter((c) => c.enabled).sort((a, b) => Number(Object.hasOwn(BUNDLED_MANIFESTS, b.chainId)) - Number(Object.hasOwn(BUNDLED_MANIFESTS, a.chainId))),
  };
}

