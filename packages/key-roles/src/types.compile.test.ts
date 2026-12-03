// Compile-time role validation (P06 section 3 requirement R3). Every `@ts-expect-error` line below must fail to
// compile: `npm run typecheck -w @ghostpay/key-roles` reports an unused directive if a misuse starts compiling.
// Runtime checks remain authoritative for untrusted values; these types only stop typed misuse earlier.
import { describe, expect, it } from 'vitest';
import type { KeyGrantV1 } from './grant.js';
import { checkAnnouncementOp, signInvoiceOp, signReceiptOp, verifyStealthControlOp, type ScopedKeyOperation } from './operations.js';
import type { KeyRoleProvider } from './provider.js';
import type { ModuleResult, OperationContext, SecretHandle } from './result.js';
import type { RoleOfPurpose } from './roles.js';

declare const provider: KeyRoleProvider;
declare const ctx: OperationContext;
declare const viewHandle: SecretHandle<'view'>;
declare const spendHandle: SecretHandle<'spend'>;
declare const signHandle: SecretHandle<'invoice-sign'>;
declare const erasedHandle: SecretHandle;
declare const viewOp: ScopedKeyOperation<unknown, 'scan.check-announcement'>;
declare const spendOp: ScopedKeyOperation<unknown, 'sweep.verify-control'>;
declare const invoiceOp: ScopedKeyOperation<unknown, 'invoice.sign'>;
declare const receiptOp: ScopedKeyOperation<unknown, 'receipt.sign'>;

const EXPIRES = '1800000060000';

/** Never called: the body only has to type-check (or fail exactly where marked). */
export function compileOnly(): void {
  // Matching role, purpose and operation compile.
  void provider.use(viewHandle, 'scan.check-announcement', viewOp, ctx);
  void provider.use(spendHandle, 'sweep.verify-control', spendOp, ctx);
  void provider.use(signHandle, 'invoice.sign', invoiceOp, ctx);
  void provider.use(signHandle, 'receipt.sign', receiptOp, ctx);

  // @ts-expect-error a view (scan-only) handle cannot run a spend operation
  void provider.use(viewHandle, 'sweep.verify-control', spendOp, ctx);
  // @ts-expect-error a view handle cannot sign invoices
  void provider.use(viewHandle, 'invoice.sign', invoiceOp, ctx);
  // @ts-expect-error an invoice-sign handle cannot spend
  void provider.use(signHandle, 'sweep.verify-control', spendOp, ctx);
  // @ts-expect-error a spend handle cannot sign receipts
  void provider.use(spendHandle, 'receipt.sign', receiptOp, ctx);
  // @ts-expect-error the purpose must equal the operation's purpose
  void provider.use(signHandle, 'receipt.sign', invoiceOp, ctx);
  // @ts-expect-error a role-erased handle must come from a typed grant before it can be used
  void provider.use(erasedHandle, 'scan.check-announcement', viewOp, ctx);

  // Factories carry their purpose, so a wrong handle is caught without annotations.
  const scan = checkAnnouncementOp({});
  if (scan.ok) {
    void provider.use(viewHandle, 'scan.check-announcement', scan.value, ctx);
    // @ts-expect-error scan operation under an invoice-sign handle
    void provider.use(signHandle, 'scan.check-announcement', scan.value, ctx);
  }
  const sweep = verifyStealthControlOp({});
  // @ts-expect-error spend operation under a view handle
  if (sweep.ok) void provider.use(viewHandle, 'sweep.verify-control', sweep.value, ctx);
  const inv = signInvoiceOp({});
  // @ts-expect-error invoice operation under a spend handle
  if (inv.ok) void provider.use(spendHandle, 'invoice.sign', inv.value, ctx);
  const rec = signReceiptOp({});
  if (rec.ok) void provider.use(signHandle, 'receipt.sign', rec.value, ctx);

  // A typed grant yields a role-typed handle.
  const grant: KeyGrantV1<'view'> = {
    version: 1,
    role: 'view',
    allowedPurposes: ['scan.check-announcement'],
    expiresAt: EXPIRES,
    profileScope: 'seller-main',
  };
  const acquired: ModuleResult<SecretHandle<'view'>> = provider.acquire(grant, ctx);
  if (acquired.ok) {
    const asView: SecretHandle<'view'> = acquired.value;
    void asView;
    // @ts-expect-error a view handle is not a spend handle
    const asSpend: SecretHandle<'spend'> = acquired.value;
    void asSpend;
  }
  const wrongPurpose: KeyGrantV1<'view'> = {
    version: 1,
    role: 'view',
    // @ts-expect-error a grant cannot list another role's purpose
    allowedPurposes: ['invoice.sign'],
    expiresAt: EXPIRES,
    profileScope: 'seller-main',
  };
  void wrongPurpose;

  const owner: RoleOfPurpose<'invoice.sign'> = 'invoice-sign';
  // @ts-expect-error each purpose belongs to exactly one role
  const notOwner: RoleOfPurpose<'invoice.sign'> = 'view';
  void owner;
  void notOwner;
}

/** Reserved roles have no handle type at all. */
// @ts-expect-error reserved roles cannot parameterize a handle
export type ReservedHandle = SecretHandle<'service-authorize'>;

describe('compile-time role validation', () => {
  it('is enforced by the typecheck; the type-only module loads', () => {
    expect(typeof compileOnly).toBe('function');
  });
});
