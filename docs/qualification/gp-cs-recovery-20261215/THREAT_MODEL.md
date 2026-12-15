# Recovery threat model and qualification boundaries

Baseline `d428dffc57472149bf64bfced016965a972e3b7a`. Scope is the legacy import
cleanup repair and the new staged snapshot publication helper. This is
defensive engineering review, not a professional cryptographic audit.

## Assets and trust boundaries

Assets: note recovery material, spending/viewing-key separation, signer
derivation references, proof-input caches, unresolved payment state, incomplete
scan guards, private amounts and identifiers, and the user's original encrypted
backup. No secret is intentionally sent to a network or destination adapter.
The destination receives only the original encrypted bundle.

Untrusted data: imported JSON, declared resource costs, encrypted record contents
and destination acknowledgements. Host configuration receives runtime shape
validation. Trusted capabilities: the platform cryptography, existing vault
implementation, explicitly supplied record validator, and target adapter's
atomicity/durability/visibility contract. The latter two require separate
application integration and qualification. Calling them trusted states an
assumption; it does not prove their implementation correct.

The restore helper holds a passphrase argument while doing local work. It does
not log it, return it, include it in errors, or send it to the publication port.
Strings and caller-held data are not reliably erasable in JavaScript. The
existing `SecretBox` provides scoped best-effort key disposal; the staging key
is locked before publication and after rejected validation.

## Threat and control matrix

| Threat | This increment's control or evidence | Remaining limit / release gate |
| --- | --- | --- |
| Key compromise | Staging keys lock on every post-open exit; read-only view cannot publish or mutate | Same-origin hostile code and retained plaintext remain outside isolation guarantees; wallet/key-role qualification required |
| Malicious RPC | Restore makes no RPC call | Later reconciliation needs authenticated chain/state checks and disclosed providers |
| Compromised wallet | No wallet/signing capability exists in helper | Existing wallet owners must qualify transaction binding and user consent |
| Proof manipulation | Original proof cache ciphertext preserved; no proof is accepted by helper | Actual proof/artifact verification belongs to prover/rail owners |
| Replay and double-spending | Receipt says `canSpend: false`, `requiresReconciliation: true`; no automatic retry | Backup freshness, intent ownership and chain/journal reconciliation are mandatory |
| Nullifier correctness | No nullifier mutation or spend path | Selected rail's nullifier semantics and reservation model remain unqualified |
| Transaction linkability | No chain transaction or identifying result fields | Public entry/exit, timing, fee correlation and provider observations remain rail-specific |
| Invoice metadata leakage | Helper errors and receipt exclude invoice/note/amount data | Caller validator receives plaintext and must not log/export it; original encrypted metadata leakage remains unchanged |
| Fee privacy leaks | No amounts, fees or rates added to receipt | Preserve #1003's four-field payment-review result; confidential fee enforcement still undecided |
| Browser storage compromise | Atomic ciphertext-snapshot port, no keywise publication fallback | No durable browser adapter ships; ciphertext can still be deleted/replayed and page compromise remains outside scope |
| Interrupted import | Tracks attempted writes, continues cleanup, verifies empty target before ordinary retry | Crash/power loss may bypass cleanup; use unpublished disposable staging |
| Corrupt or incomplete recovery | Strict v1 parser and header/scope authentication; explicit expected-record validator required | v1 cannot prove whole-bundle completeness/freshness; missing/unmapped record coverage must be disclosed |
| Cross-tab concurrency | Correct CAS target permits only one absent-to-present publication | Per-tab mutex or read-then-write adapter is insufficient; native durable multi-context tests still required |
| Chain reorganizations | Helper cannot authorize spend; reconciliation flag retained | Chain finality/reorg behavior belongs to existing payment/journal owners |
| Supply-chain compromise | Locked existing dependencies; no new runtime dependency; exact tool/source provenance | Registry audit is advisory evidence only; signature/provenance and artifact gates remain |
| Malicious dependency updates | No lockfile or dependency change | Any later SDK/prover update requires its own pinned qualification |
| Incorrect crypto parameters | Existing KDF constraints preserved; explicit per-call preflight budget | Resource admission is not crypto-strength selection; BN254 and setup questions are unaffected |
| Timing/side channels | No new custom cryptography; bounded input before KDF | No constant-time claim for JS validation, passphrases, runtime GC or browser scheduling |
| Failed publication acknowledgement | `RESTORE_PUBLICATION_UNKNOWN`, no second CAS or rollback | Human/application reconciliation of exact durable state required before retry |
| Host API misuse | Own data-only limits; mandatory throw-or-undefined validator; exact boolean CAS result | A lying validator or target cannot be repaired by a wrapper; same-origin arbitrary JS is not sandboxed |

## Legacy compatibility and completeness

The v1 format cannot support a universal complete-record validator using only
its ciphertext slots. `slot(kind,id)` hashes the lowercased identifier, while
note/cache AAD uses the original identifier. Cache IDs have no index and may
refer to IDs without notes. An interrupted note insertion can leave an orphan
before the note-index update. Purging a signer intentionally leaves an index
tombstone. `listNotes` skips missing indexed records. Header and scan-scope
authentication alone cannot discover deletion of a whole note/index group or
replacement with a prior authentic backup.

Therefore this change preserves the v1 byte format and unknown ciphertext.
Applications must use independently trusted expected identifiers and state.
A future authenticated encrypted manifest/revision design needs a separate
backward-compatible specification, migration, recovery and privacy review.
Do not silently reject every signer tombstone or drop unenumerated caches.

## Review disposition

CS-02's caught-write-failure cleanup defect is repaired and regression-tested.
The broad CS-02 requirement for crash-safe, semantically complete, durable
application recovery remains open pending a qualified target and validator.
The new portable contract makes those requirements explicit rather than
inferring them from a successful `Vault.open`.

Two review observations were repaired before delivery: unsafe limit inspection
could expose caller exception text, and JavaScript/unsafe-cast validator results
needed explicit rejection. These are host-boundary robustness findings, not
evidence of a deployed compromise or of isolation from arbitrary same-origin code.

No high/critical unresolved defect was identified in the bounded changed-code
review. This does not qualify the broader payment system. BN254, ceremony,
artifact/license provenance, approved asset/deployment, confidential recipient/
fee/change enforcement, durable intent/recovery, full browser/Tor acceptance,
professional audit and owner activation remain NO-GO gates.
