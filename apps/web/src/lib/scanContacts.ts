import type { MessageDescriptor } from './errors';
import type { ScanPlan } from './scanPrivacy';

/** One provider that pressing Start scan would contact, named by role and origin. */
export interface ScanContact {
  readonly party: MessageDescriptor;
  /** Scheme, host and port only. */
  readonly origin: string;
}

/** The saved Settings RPCs the scan can fall back on (the plan decides whether it does). */
export interface ScanContactUrls {
  readonly rpcUrls: Readonly<Record<string, string>>;
  readonly rpcUrlsSecondary: Readonly<Record<string, string>>;
}

/**
 * P14 RPC provider disclosure: the providers a scan of `chainId` would contact, derived from the same plan the scan
 * itself uses (planScan) and the saved Settings RPCs. Pure and synchronous: it opens no client and sends nothing.
 *
 * Only origins are returned. A provider key in an RPC path or query (`/v2/<key>`, `?apikey=`) is never shown on screen.
 * An entry that does not parse as a URL is left out: the scan itself refuses it before any request.
 * Mirrors Scan.tsx: no Settings RPC means no scan (scan.error.noRpc), so nothing is named then.
 */
export function scanContacts(plan: ScanPlan, urls: ScanContactUrls, chainId: number): ScanContact[] {
  if (plan.kind !== 'ready') return [];
  const id = String(chainId);
  const settingsRpc = originOf(urls.rpcUrls[id]);
  const contacts: ScanContact[] = [];
  if (plan.endpoint !== undefined) {
    const endpoint = originOf(plan.endpoint);
    if (endpoint !== undefined) {
      contacts.push({ party: { key: plan.allowLoopbackHttp ? 'scanPrivacy.disclosure.proxyParty' : 'scanPrivacy.disclosure.rpcParty' }, origin: endpoint });
    }
  } else if (settingsRpc !== undefined) {
    contacts.push({ party: { key: 'scanPrivacy.disclosure.rpcParty' }, origin: settingsRpc });
  } else if (urls.rpcUrls[id] === undefined || urls.rpcUrls[id] === '') {
    return [];
  }
  if (plan.indexerUrl !== undefined) {
    const indexer = originOf(plan.indexerUrl);
    if (indexer !== undefined) contacts.push({ party: { key: 'scanPrivacy.disclosure.indexerParty' }, origin: indexer });
  }
  if (plan.useSecondary) {
    const second = originOf(urls.rpcUrlsSecondary[id]);
    if (second !== undefined) contacts.push({ party: { key: 'scanPrivacy.disclosure.secondParty' }, origin: second });
  }
  return contacts;
}

function originOf(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  try {
    const { origin } = new URL(raw);
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}
