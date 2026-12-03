# @ghostpay/key-roles (P06, dormant)

Least-privilege key-role handles for GhostPay's existing spending, viewing and invoice-signing keys.
**Future module: not imported by `apps/web`, `apps/relayer` or any other workspace, not in the Pages build, not
audited.** Specification: P06 in `docs/future/modules/P06-key-role-separation/` (spec on branch
`future/p06-key-role-separation`); threat model, compatibility matrix, integration contract and requirement matrix
live beside it.

## What it does

- Roles: `spend`, `view`, `invoice-sign` (backed by existing seller secrets) and the reserved `identity-sign`,
  `device-auth`, `service-authorize` (always refused until separately specified).
- `validateGrant` checks an untrusted `KeyGrantV1`; `createKeyRoleProvider({ port })` issues opaque, non-serializable
  handles bound to role, purposes, profile, key epoch and expiry. Spend handles are single-use and expire within 60 s.
- `use(handle, purpose, operation, ctx)` runs one operation from a closed reviewed set (`checkAnnouncementOp`,
  `signInvoiceOp`, `signReceiptOp`, `verifyStealthControlOp`). The provider asks the key-material port for exactly the
  secrets that role needs: a view operation never receives the spending or invoice-signing secret.
- Invoice-sign handles only sign invoices that pay the owner's own meta-address.
- Results are public data only. Late results after lock, key replacement, revocation, abort or deadline are withheld,
  also when they change between `use()` and awaiting its promise.
- Types: `SecretHandle<R>`, `ScopedKeyOperation<T, P>` and `KeyGrantV1<R>` make typed role misuse a compile error;
  runtime checks repeat every rule for untyped or cast values.
- `KeyDescriptorV1` describes a public key (algorithm-tagged compressed key, local labels, epoch) with strict parsing,
  identity checks and cross-role reuse refusal.

## What it does not do

It creates, derives, exports and stores no keys, changes no address, scheme or signature domain, makes no network
request and adds no recovery path. Revoking a handle does not revoke an exported key or any on-chain authority.
JavaScript cannot guarantee memory erasure; wiping temporaries is best effort.

## Checks

```bash
npm run build -w @ghostpay/core-crypto -w @ghostpay/invoice-schema -w @ghostpay/secret-box
npm test -w @ghostpay/key-roles
npm run typecheck -w @ghostpay/key-roles
npm run lint -w @ghostpay/key-roles
npm run build -w @ghostpay/key-roles && npm run test:browser -w @ghostpay/key-roles   # local Chromium
```

Evidence and open gaps: `docs/future/modules/P06-key-role-separation/REQUIREMENTS.md`.
