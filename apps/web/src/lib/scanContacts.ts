import { validateRpcUrl } from '@ghostpay/chain-adapters';
import type { MessageDescriptor } from './errors';
import type { ScanPlan } from './scanPrivacy';
import { sameRpcUrl, type Settings } from './settings';

/** One provider that pressing Start scan would contact, named by role and origin. */
export interface ScanContact {
  readonly party: MessageDescriptor;
  /** Scheme, host and port only. */
  readonly origin: string;
}

/**
 * Show the origins reachable from Start scan, without opening a client. The active tab's
 * settings can include a session-only RPC or differ from storage after a rejected save.
 * Compare full URLs before redacting paths and queries, which can contain provider keys.
 */
export function scanContacts(plan: ScanPlan, urls: Pick<Settings, 'rpcUrls' | 'rpcUrlsSecondary'>, chainId: number): ScanContact[] {
  if (plan.kind !== 'ready') return [];
  const id = String(chainId);
  const primary = plan.endpoint ?? urls.rpcUrls[id];
  const secondary = plan.useSecondary ? urls.rpcUrlsSecondary[id] : undefined;
  if (primary === undefined || sameRpcUrl(primary, secondary)) return [];

  const allowOnionHttp = plan.allowOnionHttp === true;
  const first = rpcOrigin(primary, allowOnionHttp, plan.allowLoopbackHttp);
  if (first === undefined) return [];
  const contacts: ScanContact[] = [{
    party: { key: plan.allowLoopbackHttp ? 'scanPrivacy.disclosure.proxyParty' : 'scanPrivacy.disclosure.rpcParty' },
    origin: first,
  }];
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
