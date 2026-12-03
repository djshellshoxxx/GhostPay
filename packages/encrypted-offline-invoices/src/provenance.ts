/**
 * Provenance of opened invoices (internal; not exported from the package entry point).
 *
 * Purpose: `assessPaymentEligibility` accepts only result objects that a provider `open` produced in this realm, so a
 * copied, JSON-parsed or hand-built `OpenedInvoiceV1` can never be judged eligible. Registered objects are deep-frozen
 * by the provider. This is a misuse guard, not an isolation boundary: same-realm code can always call the provider.
 * Licence: UNLICENSED (GhostPay).
 */
const AUTHENTIC = new WeakSet<object>();

/** Records an opened result produced by the provider. */
export function markAuthenticOpened(opened: object): void {
  AUTHENTIC.add(opened);
}

/** True only for the exact object reference a provider `open` returned. */
export function isAuthenticOpened(value: unknown): boolean {
  return typeof value === 'object' && value !== null && AUTHENTIC.has(value);
}
