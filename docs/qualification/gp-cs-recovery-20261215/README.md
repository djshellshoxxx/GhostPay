# GP-CS-RECOVERY-02: encrypted restoration boundaries

Source baseline: `d428dffc57472149bf64bfced016965a972e3b7a` (2026-12-15).
This is a dormant non-FHE recovery increment. Confidential settlement and
application activation remain **NO-GO**.

## Delivered behavior

The [CS-02 finding](../gp-cs-01/AUDIT.md) identified writes outside the cleanup
block in `Vault.importBundle`. A rejected second write left a partial target and
prevented a same-target retry. The repair includes every attempted write in
cleanup, including a backend that persists before rejecting. It attempts every
deletion and verifies an empty target. Uncertain cleanup returns a fixed
`VAULT_CORRUPT` error requiring that disposable target to be discarded. Original
backend/passphrase errors remain intact after confirmed cleanup.

This is best-effort cleanup on an exclusively owned disposable backend. It is
not a transaction or durable crash rollback.

The additive `restoreVaultSnapshot` interface separates validation from
publication. It stages a v1 encrypted bundle in private memory, authenticates
the existing header and scopes, requires an explicit trusted application
validator, locks the staging key, then publishes the exact original encrypted
string through an injected atomic compare-and-swap port. The destination must
be empty. Lost acknowledgements, invalid results and mismatched readback become
`RESTORE_PUBLICATION_UNKNOWN`; no retry, overwrite, delete or keywise fallback
occurs. A success receipt cannot authorize a payment.

No new cryptographic algorithm, third-party dependency, data format, contract,
database, service, RPC call or application integration is introduced.

## Document map

- [Interface and protocol](RESTORE_PROTOCOL.md): public API, trust assumptions,
  errors, resource budgets, deterministic acceptance vectors and Rust mapping.
- [Threat model](THREAT_MODEL.md): protection added, inherited limitations and
  remaining confidential-payment gates.
- [Upstream reuse](UPSTREAM_REUSE.md): pinned Faceless/ShadowWire assessment and
  Trail of Bits tooling/provenance.
- [Evidence](EVIDENCE.md): exact commands, source hashes, results and limitations.
- [Continuation](HANDOFF.md): active owners, dependency order and next work.

## Architecture

```mermaid
flowchart TD
  B["Encrypted v1 bundle"] --> L["Resource and strict format checks"]
  L --> S["Private staging and header authentication"]
  S --> V["Trusted read-only record validation"]
  V -->|reject| R["Lock staging and refuse"]
  V -->|accept| K["Lock staging key"]
  K --> P["Atomic publish to empty destination"]
  P -->|conflict| C["Preserve existing destination"]
  P -->|uncertain| U["Reconcile publication outcome"]
  P -->|matching readback| D["Published snapshot; payment use blocked"]
```

The atomic target is a required host capability. No durable implementation is
shipped or selected here. A `VaultStorage` with four keywise methods does not
meet that contract.

## Scope across the confidential-payment system

| Boundary | Existing or proposed status | This change |
| --- | --- | --- |
| Cryptography and proof verification | Existing pool circuits/prover; BN254, ceremony and exact artifacts remain gated | Read-only assessment; no proof-system change |
| Invoice creation and signatures | Existing invoice schema; #963/#897 retain envelope ownership | No signature implementation adopted |
| Authorization and consent | #1003 provides local fixture-only review | No authorization or fee change |
| Wallet and signing | Existing wallet/application owners | No signing path or wallet call |
| Blockchain and RPC | Existing guarded adapters | No network access in restoration |
| Shielded rails | #945/#996/#926 retain implementations | No provider selection or activation |
| Fee calculation | Exact offline accounting exists; owner policy decisions remain | No policy selected |
| Encrypted recovery | Existing v1 vault | Interrupted-import cleanup and staged publication contract |
| Receipts | Existing payment receipts; new restore receipt is local state only | Fixed non-sensitive receipt; `canSpend: false` |
| Metadata protection | Ciphertext snapshots and fixed helper errors | No record identifiers or amounts in receipt |
| Browser integration | Portable code is evaluated in local browser engines | No UI wiring, storage adapter or Tor acceptance |
| Offline tools | #1004 and journal owners retain standalone reader work | Reusable library boundary, no duplicate reader |

## Critical qualification distinction

An authenticated header is not proof of a complete or current backup. v1 lacks
an authenticated whole-bundle manifest and revision. Note/cache slots hash
identifiers; caches have no enumerable index; a purged signer can retain an
index tombstone. The host validator needs independently known identifiers and
recovery requirements. Unknown ciphertext is preserved, not silently dropped.
Even a successful publication needs journal and chain reconciliation before
payment use. The helper's frozen receipt retains that requirement.

## Integration status

Prepare one isolated review PR. Do not merge while any required check remains
unverified. The baseline general CI still schedules the canceled FHE stress
workspace. Keep this submission's hosted checks pending rather than launching
that suite; the handoff identifies the CI-owner dependency. Local checks are
scoped to non-FHE packages. Required security/release gates are not waived.
