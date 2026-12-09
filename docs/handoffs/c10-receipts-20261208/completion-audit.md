# C10 completion audit and remaining gates

This is an engineering source/acceptance audit of the C10 candidate, not an independent professional security audit.
Baseline main: `71c839a071dd6d10291ed3cbeb7c11f7413599c1`. Signed codec repair:
`e6c828322d60d7c786649d27231e036e99c0fad1`; unsigned verifier repair:
`ecbea241a8637525ad71b3adc40c6a160a059466`. Final diagnostic follow-up and reviewed candidate:
`97e9bf6b9ffcb04b9d33307aa46729ba840dec2e`, containing current main `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`.

Reviewed production blobs:

- `packages/invoice-schema/src/receipts.ts`: `7e3a2d345662c9a7bb97654252e0f72cca1cc1b5`.
- `packages/ux-receipts/src/verify.ts`: `5fa563d7fa667d2e4fb69f037ca5255611db9b21`.

## Production paths and guarantees

`apps/web/src/lib/receipts.ts` imports and re-exports the shared schema codec; it is not a second implementation.
Its localized wrapper uses the unchanged error-code union. `ReceiptPanel` calls that codec only after the current
session and eligible scan checks, and requires signed-invoice binding in the lean profile. Full-profile manual-digest
mode remains explicitly unbound. The field format, signature domain, canonical vector, uint256 amounts and asset
address representation are unchanged.

`Pay.importReceiptText` requires disclosure consent, bounds file size, parses locally, checks invoice and operation
revisions, binds invoice/chain/asset/net amount/signer, and adds local transaction/recipient expectations when known.
Its resulting state is a receipt notice; it never calls payment verification, changes a balance or marks an invoice paid.
An invalid new import clears the transient notice and displays refusal; it does not overwrite archived evidence.
Changing invoice, trust key or consent invalidates the result. Existing component tests and native tests remain necessary
because a passing codec test alone cannot establish these caller properties.

`ReconciliationVault.archiveReceipt` copies and validates receipt fields before its first asynchronous write. Independent
review found that its boolean verification and later copy still read the original caller object separately; descriptor/property
differences can therefore defeat that API snapshot assumption. The actual panel supplies frozen signed output, but this does
not qualify every public archive entry point. The same condition remains in #873 head `080d22b35e15aa3593f420cbdf7b698b538533dc`.
Its duplicate key is the receipt signature. Export re-verifies every archived receipt. Matching and amount comparison use observation
records, not archived receipts. Imported history remains untrusted until live verification. The current source tests cover
duplicate handling, storage refusal, session guards, reorg invalidation and late-payment decisions, but the #873 recovery
composition remains unqualified here.

The existing CLI receipt commands use the same codec. Inspect/verify output explicitly says `paymentVerified:false` or
that recipient ownership/on-chain payment is not independently verified. CLI creation has separate fresh canonical RPC
checks. This audit inspected those callers without changing or claiming full CLI qualification under this browser mission.

`@ghostpay/ux-receipts` is an unmounted unsigned digest utility. Its `chain_confirmed` result means an injected adapter
corroborated the reported fields; `digest_not_signature` remains present. No seller identity, exact-token-contract
settlement, invoice credit or UI activation is inferred from that utility. P12 remains a separate dormant proof protocol.

## Functional requirement matrix

The denominator is the 18 functional groups established in the initial mission matrix. It is an acceptance checklist,
not a code-volume estimate. **13/18 groups have current-candidate evidence; five remain partial (72% of this checklist).**
The earlier 14/18 assessment is revised after the independent archive-boundary finding. This does not make the feature release-qualified.

| Group | Current disposition | Evidence or precise remaining work |
| --- | --- | --- |
| Seller generation | Verified on current candidate | ReceiptPanel tests; full/lean Firefox signed-invoice journey |
| Cryptographic signing | Verified | Fixed protocol vector, real signatures, unchanged domain and low-S checks |
| Export/import | Verified | Schema/component tests; native file upload and download; repeated signed cycles |
| Local signature verification | Verified | Existing vectors, 27 boundary tests, mutation campaigns |
| Signed invoice binding | Verified | Wrong invoice/digest refusals; detached verified evidence |
| Trusted signer | Verified | Explicit pin requirement; no invoice-key fallback; literal boolean invoice-signature check |
| Exact chain/asset | Verified | Address-based signed bindings; native correctly signed mismatch refusals |
| Exact amount/recipient | Partial | Current checks pass; #796 fee-boundary and #886 recipient/scan composition remain required |
| Transaction hash | Verified | Optional local expected hash bound exactly; replay and wrong-hash regressions |
| Partial payments | Verified on current candidate | Existing reconciliation tests; partial sums never derive credit from imported receipts |
| Late/expired invoice behavior | Partial | #886 timestamp/expiry changes remain unmerged; stale user-guide wording also needs its owner |
| Duplicate receipt lifecycle | Partial | Current signature dedup tests pass; #873 durable restore/recovery composition remains required |
| Imported history isolation | Verified on current candidate | Existing vault tests exclude history and receipt attestations from fresh payment evidence |
| Reorg/unconfirmed/unavailable | Verified on current candidate | Existing vault tests and bounded lookup-failure campaigns; no unavailable-evidence success |
| Invoice/account/session isolation | Partial | Current guards/tests pass; required #885/#886 combined authorization/key-role acceptance remains open |
| Invalid evidence preservation | Partial | Pay imports do not write history and bound evidence is immutable; #873 must repair or qualify verification of the exact snapshot stored by public archive admission |
| Privacy and URL handling | Verified | Fixed errors, chain/hash-only utility queries, local URL parsing, native no-fetch assertions |
| Parsing/resource bounds | Verified within measured limits | 110,000 generated cases; 20,000 stress operations; byte/integer bounds and recorded memory observations |

## Findings and dispositions

1. **Repaired:** signed verification, binding and export could observe different caller-controlled values. Own-data
   snapshots and frozen verified receipts prevent later reads from changing accepted evidence. Accessors are rejected
   before signing; reflection and invalid-point errors use the existing bounded error contract.
2. **Repaired:** the unsigned verifier could use changed time/skew/provider options after hashing. Its original values
   and lookup capability are captured for each operation. This does not deep-copy arbitrary provider internals or provide
   application session cancellation.
3. **Owned dependency:** #796 fee qualification, #873 archive/recovery, #885 authorization and #886 receiving/key-role/
   timestamp work are not completed by this PR. Their files and objectives are preserved.
4. **Owned documentation gap:** `docs/user/reconciliation-and-receipts.md` still says matching uses observation time,
   while current ADR-0026 and vault tests use canonical block time. Open #587 (`19a11f90db0bcf84c94a0b883a310e103ce8878a`)
   changes that guide and is not proven ancestral. No independent edit is made to its owned file. The coordinator should
   reconcile it with #886 and replace the obsolete timing paragraphs with the behavior below.
5. **Native QA gate:** Firefox passes both profiles. WebKit's reused broader journey fails its existing CSP assertion before
   signing. A minimal page reproduces the inline-style event on native select creation without GhostPay, React or axe.
   Diagnosis and exact source-pinned counts are in `browser-qualification.md`. Chromium's pinned download is blocked by
   HTTP 403. Neither gate is waived, and the narrower passing receipt round trip is not counted as a CSP pass.
6. **Completed independent review:** `final-review.md` records the fresh review of both changed modules and actual callers.
   It found and independently verified the repair for caller-supplied reflection diagnostics. No remaining concrete defect
   was identified in the changed APIs. The current archive admission boundary is an unresolved #873-owned condition;
   composed whole-feature acceptance remains held. Earlier service-filtered attempts still have no verdict, but do not
   negate this later completed review. `api-compatibility-review.md` also records the preserved full-payload signing input.
7. **Owned archive boundary:** #873 verifies imported backup entries, but its `archiveReceipt` still verifies the original
   argument before spreading it. `validateArchivedReceipt` checks the resulting payload/signature shape without checking
   that final combination cryptographically. The owner must verify and store the same detached snapshot. This is a
   source-level local API finding, not a demonstrated normal-UI exploit or settlement bypass. No owned vault file was changed.

### Proposed timing guidance for the guide owner

Matching uses the payment's canonical block timestamp, verified with its block header. A payment made before invoice
expiry can still match when scanned later. Payments at or after expiry require the existing explicit late-payment review.
Records without a verified block timestamp remain review-only; local observation time does not establish when payment
occurred. Imported history and backups do not become current chain evidence merely because they contain a timestamp.

## Qualification checklist

Final engineering evidence is in `final-validation.md` and `engineering-results.json`: 880 schema, 184 unsigned-package
and 182 production-consumer tests passed (1,246 distinct tests, zero failed/skipped). The stable final schema run includes
the 100,000 signed generated cases and 10,000 signed stress operations. Combined qualified mission workloads remain
110,000 generated cases and 20,000 stress verification operations, without adding reruns. Native distinct results remain
22 passed and two WebKit CSP failures; eight supplemental final-source full-profile repetitions passed. Chromium's
24 collected profile/project cases remain unverified. Final full/lean builds passed. No result overrides the holds below.

| Gate | Status |
| --- | --- |
| Regression-first repairs and production-consumer tests | Passed on the recorded source |
| Seeded fuzz and deterministic stress | Passed on the recorded source |
| Complete affected-package coverage/typecheck/lint/build | Passed on the recorded source; original thresholds unchanged |
| Full and lean application builds | Passed |
| Chromium/Firefox/WebKit full and lean native QA | Incomplete: Chromium unavailable; WebKit CSP gate failed |
| Independent whole-feature review | Partial: changed APIs/current callers reviewed; owned archive condition and dependency composition remain held |
| Dependencies, current combined CI and integration authority | Held: dependencies open, hosted checks pending, coordinator lease externally held |

Four of the seven qualification gate groups pass (57% of this explicit checklist). This is not a feature-completion percentage.
Recheck all live heads before integration. Main `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3` was merged into this branch in
`b6eb0e706817a30f59607e476d1b53a8e438243e`; both additive ownership entries were preserved. The refreshed changed-file
inventories overlap only in `ACTIVE_WORK.md`. Required main integration remains under the external generation-81 lease.
An expired lease timestamp does not authorize a takeover or merge.
