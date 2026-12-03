# P06 key-role separation: threat model

**Scope:** the dormant `@ghostpay/key-roles` workspace on branch `future/p06-key-role-isolated`. It is not wired into
`apps/web`, the Pages build or any other consumer. Source review and local tests only; not a professional audit.

## Assets

1. Spending secret (moves funds; with the viewing secret, derives every one-time key).
2. Viewing secret (discovers payments; also keys local encrypted records, finding P06-F1).
3. Invoice-signing secret (authenticates invoices and receipts; proves control of that key only, not identity).
4. One-time stealth keys (spendable; with the viewing secret, reveal the spending secret, audit B-1).
5. Public descriptors and fingerprints (public keys, local profile/persona labels, epoch): linkage metadata.

## Trust boundaries

| Boundary | Inside | Outside |
|---|---|---|
| Provider ↔ consumer | role/purpose/epoch checks, closed operation registry | consumer code; receives handles and public results only |
| Provider ↔ key-material port | `lend(roles)` of exactly the needed roles | port implementation (production: session adapter, not yet written) |
| Page ↔ persistence/network | nothing: P06 has no storage or network API | storage, RPC, workers, other tabs |

## Adversaries and failure modes

| Adversary / failure | What it can attempt | P06 treatment | Residual risk |
|---|---|---|---|
| Buggy or over-broad consumer | use an invoice handle to scan or spend; reuse a scan handle to sign | role, purpose and closed-operation checks refuse before any secret is lent (P06-A02, A06) | a consumer with direct `withSessionSecrets` access bypasses P06 until integration |
| Purpose/role substitution | present a purpose from another role, a receipt operation under an invoice-only grant | each purpose belongs to exactly one role; grant purposes must be on the role allowlist; op purpose must equal the call purpose | none in-package |
| Forged or cloned handle | build `{}` or clone a handle, serialize it to storage | handles live in a module `WeakMap`; `toJSON` throws; `structuredClone` fails; forged objects are unknown (A03) | same-realm code can still call `use` on a genuine handle it obtained |
| Stale async consumer | deliver a result after key replacement, lock or abort | epoch, public-key snapshot, revocation, abort and deadline are rechecked after the operation; late results are withheld (A04, A05) | consumers must still recheck before their own effects (COMMON.md section 3) |
| Lock / idle / sleep | continue signing after lock | `revokeAll` plus port epoch change invalidate every handle | the production lock wiring is an integration task |
| Hostile input | proxies, accessors, sparse arrays, oversized or duplicate-key JSON, non-canonical numbers | single-read snapshots, size check before parse, strict JSON, fixed refusal codes | fuzzing is bounded (see REQUIREMENTS.md evidence) |
| Secret leakage via results/errors | return a secret, throw a message containing input | results must be plain JSON-like public data (no typed arrays, functions, thenables); errors map to fixed codes; no message is propagated | JavaScript cannot guarantee erasure: engines copy buffers; strings and bigints cannot be wiped |
| Cross-role key reuse | load the same scalar as two roles; publish a descriptor set that reuses a key | reference port and descriptor-set validation refuse `ROLE_KEY_REUSE` | existing session already refuses reuse at install |
| Viewing delegate | holds the viewing secret | P06 issues no export or delegation; view handles cannot reach the spending secret | a delegated viewing key would decrypt local records (P06-F1) and, with any one-time key, spend (B-1) |
| Active-origin compromise | run arbitrary code while unlocked | short handle lifetimes, single-use spend handles | no containment is possible against same-origin code; P06 makes no such claim |
| Network observer | learn keys or usage | P06 makes no requests (A07 test stubs fetch, XHR, WebSocket, sendBeacon) | consumers' own traffic is out of scope |

## Explicit non-goals

No guardian, social recovery, publisher key, remote recovery or remote key upload (A10). No new derivation or
cryptographic domain label (owner decision, spec section 11). No reserved-role keys (identity-sign, device-auth,
service-authorize) until separately reviewed specifications exist; service-authorize can never authorize transfers,
invoices or arbitrary signatures (A11). No claim that a revoked local handle revokes an exported key or on-chain authority.
