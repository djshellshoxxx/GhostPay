// Compile-time references pin the inventory to existing package exports without loading them.
type CoreOperation = keyof Pick<typeof import('@ghostpay/core-crypto'), 'checkAnnouncement' | 'deriveStealthSecret'>;
type PolicyOperation = keyof Pick<typeof import('@ghostpay/policy-scheme'), 'checkScheme2Announcement' | 'deriveScheme2OwnerKey'>;
type InvoiceOperation = keyof Pick<typeof import('@ghostpay/invoice-schema'), 'signInvoice' | 'signReceipt'>;
type ExistingOperation = CoreOperation | PolicyOperation | InvoiceOperation;

const view = Object.freeze(['checkAnnouncement', 'checkScheme2Announcement'] as const);
const spend = Object.freeze(['deriveStealthSecret', 'deriveScheme2OwnerKey'] as const);
const invoiceSign = Object.freeze(['signInvoice', 'signReceipt'] as const);
const none = Object.freeze([] as const);

/**
 * Describe existing seller-session operations. These names are source inventory only.
 * A check uses a viewing secret and a public spending key. Either recipient-secret
 * derivation requires both secrets. Invoices and receipts use the independent signer.
 * The identity-sign, device-auth and service-authorize roles have no entry here.
 *
 * Role names match `KEY_ROLES` / `SECRET_ROLES` in `packages/key-roles/src/roles.ts` of the isolated P06 proposal
 * (PR #830, `future/p06-key-role-isolated` b449b9b8; owner review pending, not on main). That module reserves the
 * same three roles. Keep both lists aligned if #830 is accepted; this inventory adds no authorization.
 */
export function existingSellerOperations(role: unknown): readonly ExistingOperation[] {
  switch (role) {
    case 'view': return view;
    case 'spend': return spend;
    case 'invoice-sign': return invoiceSign;
    default: return none;
  }
}
