# C10 completion audit and remaining gates

This is an engineering source/acceptance audit of the C10 candidate, not an independent professional security audit.
Baseline main: `71c839a071dd6d10291ed3cbeb7c11f7413599c1`. Signed codec repair:
`e6c828322d60d7c786649d27231e036e99c0fad1`; unsigned verifier repair:
`ecbea241a8637525ad71b3adc40c6a160a059466`.

Reviewed production blobs:

- `packages/invoice-schema/src/receipts.ts`: `175aaa8e2667539d06a5108f3953bd15dd9edd69`.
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

`ReconciliationVault.archiveReceipt` copies and validates receipt fields before its first asynchronous write. Its duplicate
key is the receipt signature. Export re-verifies every archived receipt. Matching and amount comparison use observation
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
not a code-volume estimate. **14/18 groups have current-candidate evidence; four require dependency/composition work.**
This does not make the feature release-qualified.

| Group | Current disposition | Evidence or precise remaining work |
| --- | --- | --- |
| Seller generation | Verified on current candidate | ReceiptPanel tests; full/lean Firefox signed-invoice journey |
| Cryptographic signing | Verified | Fixed protocol vector, real signatures, unchanged domain and low-S checks |
| Export/import | Verified | Schema/component tests; native file upload and download; repeated signed cycles |
| Local signature verification | Verified | Existing vectors, 24 new boundary tests, mutation campaigns |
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
| Invalid evidence preservation | Verified on current candidate | Invalid imports do not write history; immutable bound evidence; archive refuses invalid data |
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
5. **Native QA gate:** Firefox passes both profiles. WebKit's reused broader journey has a CSP assertion failure before
   the signing stage; diagnosis and final exact counts are in `browser-qualification.md`. Chromium's pinned download is
   blocked by HTTP 403. Neither issue is waived.
6. **Independent review gate:** automated independent review attempts stopped with a service content-filter error before
   returning a verdict. No independent signed-code or whole-feature approval is claimed. Root's review of the separately
   authored unsigned repair is complete, but does not substitute for the missing whole-feature review.

### Proposed timing guidance for the guide owner

Matching uses the payment's canonical block timestamp, verified with its block header. A payment made before invoice
expiry can still match when scanned later. Payments at or after expiry require the existing explicit late-payment review.
Records without a verified block timestamp remain review-only; local observation time does not establish when payment
occurred. Imported history and backups do not become current chain evidence merely because they contain a timestamp.

## Qualification checklist

| Gate | Status |
| --- | --- |
| Regression-first repairs and production-consumer tests | Passed on the recorded source |
| Seeded fuzz and deterministic stress | Passed on the recorded source |
| Complete affected-package coverage/typecheck/lint/build | Passed on the recorded source; original thresholds unchanged |
| Full and lean application builds | Passed |
| Chromium/Firefox/WebKit full and lean native QA | Incomplete: Chromium unavailable; WebKit CSP failure under investigation |
| Independent whole-feature review | Unverified: no completed independent verdict |
| Dependencies, current combined CI and integration authority | Held: dependencies open, hosted checks pending, coordinator lease externally held |

Recheck all live heads before integration. Main advanced to `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3` during this run
with #887 request-file hardening. A read-only merge simulation found only the additive `ACTIVE_WORK.md` conflict; no
production-file conflict. Preserve both ownership entries when updating the candidate. No main merge or lease takeover
is authorized by an expired lease timestamp.
