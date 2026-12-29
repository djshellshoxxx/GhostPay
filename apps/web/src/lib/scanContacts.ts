import { validateRpcUrl } from '@ghostpay/chain-adapters';
import type { MessageDescriptor } from './errors';
import type { ScanPlan } from './scanPrivacy';
import type { Settings } from './settings';

/** One provider that pressing Start scan would contact, named by role and origin. */
export interface ScanContact {
  readonly party: MessageDescriptor;
  /** Scheme, host and port only. */
  readonly origin: string;
}

type ScanContactUrls = Pick<Settings, 'rpcUrls' | 'rpcUrlsSecondary'>;

/**
 * Show the origins reachable from Start scan, without opening a client. The active tab's
 * settings can include a session-only RPC or differ from storage after a rejected save.
 * Check used slots before omitting paths and queries, which can contain provider keys.
 */
export function scanContacts(
  plan: ScanPlan,
  urls: ScanContactUrls,
  chainId: number,
  saved?: { readonly baseline: ScanContactUrls; readonly current: ScanContactUrls },
): ScanContact[] {
  if (plan.kind !== 'ready') return [];
  const id = String(chainId);
  // Start refuses a changed saved route even before its storage event arrives. Compare only
  // slots this path uses. The saved snapshot is a guard, never an alternative destination.
  if (saved !== undefined) {
    const { current, baseline } = saved;
    if (plan.endpoint === undefined && current.rpcUrls[id] !== baseline.rpcUrls[id]) return [];
    if (plan.useSecondary && current.rpcUrlsSecondary[id] !== baseline.rpcUrlsSecondary[id]) return [];
  }
  const primary = plan.endpoint ?? urls.rpcUrls[id];
  const secondary = plan.useSecondary ? urls.rpcUrlsSecondary[id] : undefined;
  if (primary === undefined) return [];

  const allowOnionHttp = plan.allowOnionHttp === true;
  const first = rpcOrigin(primary, allowOnionHttp, plan.allowLoopbackHttp);
  if (first === undefined) return [];
  const contacts: ScanContact[] = [{
    party: { key: plan.allowLoopbackHttp ? 'scanPrivacy.disclosure.proxyParty' : 'scanPrivacy.disclosure.rpcParty' },
    origin: first,
  }];
  // Start opens both configured roles even if they share an endpoint.
  if (secondary !== undefined) {
    const second = rpcOrigin(secondary, allowOnionHttp, false);
    // Scan opens the primary before rejecting a legacy secondary, but never reaches the indexer then.
    if (second === undefined) return contacts;
    contacts.push({ party: { key: 'scanPrivacy.disclosure.secondParty' }, origin: second });
  }
  // planScan already validated the indexer against this transport.
  if (plan.indexerUrl !== undefined) {
    contacts.push({ party: { key: 'scanPrivacy.disclosure.indexerParty' }, origin: new URL(plan.indexerUrl).origin });
  }
  return contacts;
}

function rpcOrigin(raw: string, allowOnionHttp: boolean, allowInsecureLocalhost: boolean): string | undefined {
  try {
    return new URL(validateRpcUrl(raw, { allowOnionHttp, allowInsecureLocalhost })).origin;
  } catch {
    return undefined;
  }
}
