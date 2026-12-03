# P06 integration contract and proposal

**Not implemented in production.** This document proposes how the dormant `@ghostpay/key-roles` provider could be
adopted. Each step needs its owner's review, regression tests and separate integration approval. Nothing here changes
`apps/web`, the Pages profiles, persisted formats or release gates.

## 1. Adapter contract (delivered)

`packages/key-roles/src/port.ts` defines `KeyMaterialPort`:

- `profileScope` (non-secret local label), `epoch()` (changes on install/replace/clear/lock/suspend, never reused),
  `publicKey(role)`, and `lend(roles, fn)` which lends temporary copies of exactly `roles` and wipes them afterwards.
- `createBoxedKeyMaterial` is the reference implementation; its tests are the port conformance suite.

## 2. Proposed production adapter (owner: session/keystore lane)

Add, in a separately reviewed change to `apps/web/src/lib/session.ts`, a role-narrowed lender next to
`withSessionSecrets`:

```ts
// Proposal only. Opens only the requested SecretBoxes; same wipe and guard semantics as withSessionSecrets.
export function withSessionRoleSecrets<T>(roles: readonly SecretRole[], fn: (s: LentSecrets) => T): T;
export function sessionKeyEpoch(): number; // sessionRevision, plus a suspension component
```

`sessionKeyEpoch` must change on suspension as well as on revision, because `captureSessionGuard` already rejects work
across both. The adapter then satisfies `KeyMaterialPort` without moving keys out of `session.ts`.

### 2a. Obligations for any production consumer

1. **One provider per port.** `busy` is per provider (bug hunt H18), so two providers over one session port could
   run concurrently. Create a single provider for the session and share it.
2. **Explicit user action before spend.** The provider caps spend handles (single use, 60 s) but cannot see the UI.
   Acquire a spend grant only from a direct user action on the reviewed sweep screen (review I2).
3. **Do not retry post-run refusals.** `STALE_RESULT` and a post-run `ABORTED` are `retryable: false`. Re-review with
   the user instead of re-running, because a spend operation may already have run.
4. **Recheck before external effects.** `use()` rechecks binding when its promise settles. Anything the consumer does
   after that, such as broadcasting or storing, needs the consumer's own `captureSessionGuard` check (COMMON.md).
5. **Typed grants.** Build grants as `KeyGrantV1<'view'>` and similar, so that handles are role-typed and misuse fails
   to compile. Grants parsed from untrusted data yield role-erased handles, which typed `use()` calls reject.
6. **Invoice signing pays the owner.** An invoice-sign handle signs only invoices whose `metaAddress` is the
   session's own (spend and view public keys), which matches `invoiceCreate.ts` today (review F1).
7. **Descriptor sharing.** Descriptors are public, but their epoch and fingerprints are linkable. Do not publish them
   where linkage across personas or sessions matters.

## 3. Proposed consumer migration order (one reviewed PR each)

| Order | Consumer | Operation | Removes |
|---|---|---|---|
| 1 | `invoiceCreate.ts:172` | `signInvoiceOp` under an `invoice.sign` grant | spend and view exposure from invoice signing |
| 2 | `ReceiptPanel.tsx:161,189` | public keys from `getSessionPublic`; `signReceiptOp` | all secret exposure from receipt binding |
| 3 | `PolicyReceive.tsx:278` | a future reviewed scheme-2 view operation | spend and invoice exposure from scheme-2 matching |
| 4 | `sweep.ts:51` | a future reviewed spend operation that signs the exact sweep intent inside the provider | invoice exposure; one-time key never leaves the provider |

Spec 18 export (`paymentKeyExport.ts`) stays a deliberate, separately reviewed flow outside P06 handles. The scan
worker hand-off (`revealViewingKey` → `scannerCore.ts`) is the documented exception and stays until a worker-side port
exists.

## 4. Dependencies on other modules (not edited here)

| Module | Dependency | Status |
|---|---|---|
| P04 encrypted authenticated invoices | owns the invoice format and envelope; P06 only calls the existing `signInvoice`/`signReceipt` | no P04 change required |
| P05 local encrypted records and backup | owns durable key storage, idle/sleep lock and backups; P06 consumes lock via `revokeAll` and the port epoch | lock wiring needs P05/session owner; finding P06-F1 (local records keyed from the viewing key) needs a P05 migration design before any view delegation |
| P14 | issue #284 P14 (shielded payments) would need its own note keys as a new role with a reviewed spec; conversational P14 (RPC disclosure) has no key dependency | no change |
| Spec 18 / requirement 3q | owns key export and recovery | unchanged; P06 never exports |

## 5. Open owner decisions

1. Cryptographic domain labels for any new P06-defined signature (none defined here).
2. Grant durations beyond the spec's 60 s spend cap (this package caps other roles at 15 minutes).
3. Whether view delegation/export is ever offered, and if so how P06-F1 is resolved (re-key local records or disclose).
4. Definitions for identity-sign, device-auth and service-authorize keys.
