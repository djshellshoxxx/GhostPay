/** What a browser provides to the view; tests replace it. */
import { TESTNET_MANIFEST, findEntry, type PoolManifest, type VaultKdf, type VaultStorage } from '@ghostpay/external-pools';
import type { PrivacyPoolsCrypto } from '@ghostpay/external-pools-privacypools';
import { createContext } from 'react';
import type { FetchFn } from '../../lib/relayerClient';
import { artifactProvider } from './artifacts';
import type { EngineInput } from './engine';
import { webCrypto } from './proverClient';
import { SEPOLIA } from './review';
import { asideStorage, poolVaultStorage } from './vaultStorage';

export interface PoolRuntime {
  readonly manifest: PoolManifest;
  createCrypto(fetchFn: FetchFn, pageUrl: string, getSignal?: () => AbortSignal): Promise<PrivacyPoolsCrypto>;
  storage(): VaultStorage;
  /** Where a replaced vault is kept: a new, empty store each time. */
  aside(): VaultStorage;
  readonly kdf?: VaultKdf;
  readonly sources?: EngineInput['sources'];
}

export const browserRuntime: PoolRuntime = {
  manifest: TESTNET_MANIFEST,
  async createCrypto(fetchFn, pageUrl, getSignal) {
    const pins = findEntry(TESTNET_MANIFEST, 'privacy-pools', SEPOLIA)?.artifactSha256 ?? {};
    const artifacts = artifactProvider(fetchFn, pageUrl, pins);
    const { createSdkCrypto } = await import('@ghostpay/external-pools-privacypools/sdk-crypto');
    return webCrypto(await createSdkCrypto(artifacts), artifacts, undefined, undefined, getSignal);
  },
  storage: () => poolVaultStorage(),
  aside: asideStorage,
};

export const PoolRuntimeContext = createContext<PoolRuntime>(browserRuntime);
