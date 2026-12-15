# Encrypted snapshot restore contract, revision 1

## Public API and dependencies

Exports from `@ghostpay/external-pools`:

```ts
restoreVaultSnapshot(target, bundle, passphrase, validate, limits?)
  : Promise<VaultRestoreReceipt>
```

Types: `AtomicVaultRestoreTarget`, `VaultRestoreView`,
`VaultRestoreValidator`, `VaultRestoreLimits`, `VaultRestoreReceipt`,
`VaultRestoreErrorCode`. Runtime exports include `VaultRestoreError` and
`DEFAULT_VAULT_RESTORE_LIMITS`.

Runtime dependencies are the existing vault implementation and its error
module. The implementation has no Node imports, DOM calls, UI framework,
RPC client, transport, persistent-storage choice or GhostPay application
dependency. It reuses the existing reviewed-library integration for scrypt,
AES-GCM and `SecretBox`; it adds no cryptographic primitive or key format.

### Destination capability

```ts
interface AtomicVaultRestoreTarget {
  read(): Promise<string | undefined>;
  compareAndSwap(expected: undefined, bundle: string): Promise<boolean>;
}
```

This port stores one complete encrypted bundle. `undefined` means absent;
every string, including an empty string, means occupied. The host must enforce
atomicity and consistent visibility across every relevant writer. `true`
means the full string was durably committed. `false` means nothing was written.
A rejection may happen before or after commit. `read` must be fresh and
consistent. A read followed by an ordinary write is not an implementation of
compare-and-swap. No mutex confined to one tab establishes cross-tab atomicity.

The helper never replaces an occupied destination. Two competing publishers
can both pass their first read, but a correct target permits only one CAS.
No destination-delete API is exposed, so an uncertain outcome is retained for
reconciliation. The original backup remains with the caller.

The final readback checks snapshot fidelity at that instant. It cannot prevent
a later authorized writer, establish durability on a lying adapter, or prove
the snapshot's completeness or freshness.

### Validator capability

The mandatory validator receives only frozen method bindings for:

- `getNote(id)` and `listNotes()`;
- `getSignerRef(address)`;
- `getCache(id)`;
- `assertDepositAllowed(scope)`.

It receives no write, delete, export, unlock or publish method. It must throw
or reject unless the host's expected records and recovery state are acceptable.
Accept by returning `undefined`, synchronously or asynchronously. Predicate
booleans and any other return value are refused. Arbitrary callback error text
is replaced with a fixed `RESTORE_VALIDATION_FAILED` message.

The host must implement this validation; a no-op callback is not a verifier.
Validate expected identifiers from independently trusted recovery material,
unresolved notes, required signer references and proof-input caches. Do not
infer completeness from `listNotes`: the legacy method omits missing indexed
notes. Valid signer tombstones must remain compatible. No claim is made about
unknown/unmapped ciphertext; it is retained byte-for-byte.

The staging key locks in `finally`, including validation rejection. It locks
before any destination I/O. Retained view methods subsequently reject with
`VAULT_LOCKED`. Best-effort key disposal is not a guarantee that the JavaScript
engine, caller-held plaintext or compromised page contains no copies.

### Resource admission

The fifth argument, when provided, must contain exactly these five own data
properties. All bounds are positive safe integers. Accessors, missing,
inherited or additional fields are rejected; structural exceptions are
sanitized. The bounds are captured before asynchronous work.

| Field | Default | Meaning |
| --- | ---: | --- |
| `maxBundleChars` | 8,388,608 | JavaScript string code units, not UTF-8 bytes |
| `maxRecords` | 4,096 | Number of encrypted record slots |
| `maxScryptN` | 131,072 | Maximum declared N |
| `maxScryptR` | 8 | Maximum declared r |
| `maxScryptP` | 1 | Maximum declared p |

Upper configuration bounds for N/r/p remain 1,048,576/16/4, matching the
existing vault's allowed parameter family. A host can use stricter admission.
A stronger existing backup may be restored only after the host deliberately
permits its work; the helper never lowers its KDF parameters. These are input
bounds, not a measured memory/time guarantee for a particular device. Browser
hosts still need a resource policy and a controlled worker lifecycle.

Budget JSON parsing is only preflight. The existing strict parser still checks
duplicates, forbidden keys, types, format version and KDF validity before
cryptography. Preflight never grants publication authority.

## Receipt and error schema

The exact frozen success shape is:

```json
{"version":1,"status":"published","canSpend":false,"requiresReconciliation":true}
```

It exposes no amount, rate, invoice, note, signer, provider or destination
identifier. It is local application state, not a signed settlement receipt or
proof of a durable atomic implementation. It cannot authorize spending or retry.

`VaultRestoreError` has a stable string `code` and fixed message. It contains
no original callback/provider exception or attached cause.

| Code | Meaning / response |
| --- | --- |
| `RESTORE_VALIDATOR_REQUIRED` | Supply a trusted application validator; no default exists |
| `RESTORE_INVALID_LIMITS` | Correct the host's explicit admission configuration |
| `RESTORE_RESOURCE_LIMIT` | Keep the original backup; review device budget before deliberate retry |
| `RESTORE_VALIDATION_FAILED` | Required record validation failed or returned an unsupported verdict |
| `RESTORE_TARGET_NOT_EMPTY` | Preserve the occupied target; a failed CAS is a conflict |
| `RESTORE_TARGET_UNAVAILABLE` | Initial consistent read failed or violated its return contract |
| `RESTORE_PUBLICATION_UNKNOWN` | Do not automatically retry; inspect and reconcile destination state |

Existing `ExternalPoolError` codes still describe invalid v1 bundles, invalid
KDF parameters and bad passphrases. They are not transformed into success.

## Deterministic acceptance vectors

These behavioral vectors accompany executable public-interface tests. Seeded
property tests record their seed separately. Encryption uses actual secure
randomness; no deterministic production entropy hook is added.

| Input/state | Expected observation |
| --- | --- |
| Valid synthetic bundle, known records accepted, absent target, CAS true, identical readback | Exact receipt above, one publication, original ciphertext unchanged |
| Required scope is `incomplete` | Validator can observe `SCOPE_INCOMPLETE`; snapshot preserves the guard |
| Wrong passphrase | `VAULT_BAD_PASSPHRASE`; zero destination writes |
| Duplicate top-level `v` key | `VAULT_CORRUPT` despite permissive preflight JSON parsing |
| Bundle length = configured maximum + 1 | `RESTORE_RESOURCE_LIMIT` before KDF/validator/publication |
| Declared p = 2, default max p = 1 | `RESTORE_RESOURCE_LIMIT` |
| Same valid p=2 bundle, explicit max p=2 | Admitted without modifying ciphertext/KDF |
| Validator throws or returns false | `RESTORE_VALIDATION_FAILED`; staging locks; zero publication |
| Existing empty-string target | `RESTORE_TARGET_NOT_EMPTY`; original value preserved |
| Both publishers observe absence; one CAS loses | One success and one conflict with a correct atomic port |
| CAS persists then rejects | `RESTORE_PUBLICATION_UNKNOWN`; committed snapshot retained; no second CAS |
| CAS returns true but readback differs or fails | `RESTORE_PUBLICATION_UNKNOWN`; no rollback/delete |
| Imported write persists then rejects; every cleanup succeeds | Original import failure retained; staging is empty and can be retried |
| Any cleanup deletion fails or emptiness cannot be confirmed | Fixed `VAULT_CORRUPT`: discard disposable target |

## Porting guidance

Rust can map the receipt to a versioned struct with literal-enforced status,
false `can_spend` and true `requires_reconciliation`, errors to a stable enum,
and the target to an async trait with `Option<String>` for absence. Preserve
the original encrypted string; do not reinterpret bigint amounts through
floating point. JavaScript's character budget is UTF-16 code units; a Rust
implementation must reproduce that count or explicitly version the budget
semantics. v1 encrypted record strings and existing AEAD/KDF semantics remain
unchanged. No Rust implementation or cross-language cryptographic qualification
is claimed by this mapping.

## Reproducible package checks

From the repository root, install the locked scoped dependencies, then run:

```sh
npm ci --ignore-scripts --no-audit --no-fund -w @ghostpay/external-pools -w @ghostpay/secret-box
npm run build -w @ghostpay/external-pools
npm run typecheck -w @ghostpay/external-pools
npm run lint -w @ghostpay/external-pools
npm test -w @ghostpay/external-pools -- --maxWorkers=1
```

The package's existing Anvil test needs an approved local Anvil binary to avoid
a skip. No network/deployment is required by the new restore suites. Refer to
the evidence document for what was actually run, rather than treating these
instructions as execution evidence.
