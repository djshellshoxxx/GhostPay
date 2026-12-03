/**
 * Provenance of opened invoices (internal; not exported from the package entry point).
 *
 * Purpose: `assessPaymentEligibility` accepts only result objects that a provider `open` produced in this realm, so a
 * copied, JSON-parsed or hand-built `OpenedInvoiceV1` can never be judged eligible. Registered objects are deep-frozen
 * by the provider. This is a misuse guard, not an isolation boundary: same-realm code can always call the provider.
 * Licence: UNLICENSED (GhostPay).
 */
const AUTHENTIC = new WeakMap<object, () => boolean>();

/**
 * Records an opened result produced by the provider.
 *
 * @param isLive Reports whether the artifact, provider generation and session epoch behind the result still hold.
 */
export function markAuthenticOpened(opened: object, isLive: () => boolean): void {
  AUTHENTIC.set(opened, isLive);
}

/** `live` only for the exact object a provider `open` returned whose artifact and session are still current. */
export function openedProvenance(value: unknown): 'live' | 'stale' | 'unknown' {
  if (typeof value !== 'object' || value === null) return 'unknown';
  const isLive = AUTHENTIC.get(value);
  if (isLive === undefined) return 'unknown';
  return isLive() ? 'live' : 'stale';
}
