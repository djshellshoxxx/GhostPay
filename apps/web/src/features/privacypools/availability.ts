/** Fail closed: anything that cannot be established turns deposits and relayed withdrawals off (D3, D4). */
import { findEntry, type PoolManifest } from '@ghostpay/external-pools';
import type { PrivacyPoolsAdapter } from '@ghostpay/external-pools-privacypools';
import type { MessageKey } from '../../i18n/catalog';
import { SEPOLIA } from './review';

export type Availability =
  | { readonly status: 'blocked'; readonly reason: MessageKey }
  | { readonly status: 'ready'; readonly deposits: boolean; readonly relayedExit: boolean; readonly notice?: MessageKey };

export async function poolAvailability(input: {
  readonly manifest: PoolManifest;
  readonly chains: readonly { readonly chainId: number }[];
  /** Absent when Settings has no usable Sepolia RPC. */
  readonly adapter: Pick<PrivacyPoolsAdapter, 'health'> | undefined;
}): Promise<Availability> {
  if (!input.chains.some((c) => c.chainId === SEPOLIA)) return { status: 'blocked', reason: 'privacyPools.unavailable.chain' };
  if (findEntry(input.manifest, 'privacy-pools', SEPOLIA)?.status !== 'verified') return { status: 'blocked', reason: 'privacyPools.unavailable.manifest' };
  if (input.adapter === undefined) return { status: 'blocked', reason: 'privacyPools.unavailable.rpc' };
  const lifecycle = await input.adapter.health(SEPOLIA).then((h) => h.lifecycle, () => 'unknown' as const);
  if (lifecycle === 'active') return { status: 'ready', deposits: true, relayedExit: true };
  if (lifecycle === 'sunset') return { status: 'ready', deposits: false, relayedExit: true, notice: 'privacyPools.unavailable.sunset' };
  // Returning funds to the depositing address stays available: it does not depend on the Entrypoint (D4, D9).
  return { status: 'ready', deposits: false, relayedExit: false, notice: 'privacyPools.unavailable.deployment' };
}
