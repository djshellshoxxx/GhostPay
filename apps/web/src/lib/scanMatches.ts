import { claimPairKey } from '@ghostpay/chain-adapters';
import type { ScanMatch } from './scanClient';

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}

function isMatchLike(value: unknown): value is ScanMatch {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  if (typeof o['stealthAddress'] !== 'string') return false;
  const a = o['announcement'];
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return false;
  const ann = a as Record<string, unknown>;
  return typeof ann['id'] === 'string' && typeof ann['ephemeralPublicKey'] === 'string';
}

/**
 * The one-time address and ephemeral key of a match (a replay copies both). Not a payment identity: two router
 * records may share it (F1). Same format as `claimPairKey` in `@ghostpay/chain-adapters`.
 */
export function paymentKeyOf(m: Pick<ScanMatch, 'stealthAddress' | 'announcement'>): string {
  return claimPairKey(m);
}

/**
 * Where a match reported by `runScan`'s `onMatch` goes in the displayed list; the same rule as runScan's own result.
 *
 * @remarks F1: the GhostPay router is stateless, so anyone can announce through it with a copied one-time address and
 * ephemeral key plus a dust transfer, and that front-run lands before the genuine payment. Every router record is
 * therefore its own entry (identity: the announcement id); each was verified on its own. The first router record of a
 * payment replaces an earlier non-router (public replay) entry in place; later router records are appended; a
 * non-router record is skipped once the payment has any entry. The same announcement again updates its entry.
 *
 * @returns The index to overwrite, `'append'`, or `'skip'`.
 */
export function placeScanMatch(list: readonly ScanMatch[], m: ScanMatch): number | 'append' | 'skip' {
  if (!isArrayValue(list) || !isMatchLike(m)) return 'skip';
  const key = paymentKeyOf(m);
  const idLower = m.announcement.id.toLowerCase();
  const same = list.findIndex((x) => isMatchLike(x) && x.announcement.id.toLowerCase() === idLower && paymentKeyOf(x) === key);
  if (same >= 0) return same;
  const first = list.findIndex((x) => isMatchLike(x) && paymentKeyOf(x) === key);
  if (first < 0) return 'append';
  if (!m.viaRouter) return 'skip';
  return list.some((x) => isMatchLike(x) && x.viaRouter && paymentKeyOf(x) === key) ? 'append' : first;
}

/**
 * One-time addresses that two or more router records name (lower-case). Expected only for a front-run or replay
 * (F1): the seller is told that each record was checked on its own and only received amounts count.
 */
export function sharedRouterAddresses(list: readonly ScanMatch[]): ReadonlySet<string> {
  if (!isArrayValue(list)) return new Set<string>();
  // The scan may deliver the same router announcement again with updated receipt status.
  // Only a different announcement ID can establish that two distinct router records named an address.
  const seen = new Map<string, string>();
  const shared = new Set<string>();
  for (const m of list) {
    if (!isMatchLike(m) || !m.viaRouter) continue;
    const address = m.stealthAddress.toLowerCase();
    const idLower = m.announcement.id.toLowerCase();
    const previousId = seen.get(address);
    if (previousId !== undefined && previousId !== idLower) shared.add(address);
    seen.set(address, idLower);
  }
  return shared;
}
