# @ghostpay/settlement-provider

Provider-neutral, capability-based contract for **confidential settlement providers** (RAILGUN, Privacy Pools v1/v2,
test doubles). `private`, `UNLICENSED`, ESM, TypeScript, **zero runtime dependencies**, browser-safe (no `node:*`,
no `Buffer`, no `process`; WebCrypto only).

Status: **experimental, disabled by default, no independent audit.** Testnets and synthetic fixtures only;
every listed mainnet id is refused. `apps/web` uses it only in `src/features/railgun`, which is behind a build flag that is
off, and which the lean build refuses. Nothing here signs, submits, proves, stores keys or opens a network connection.
It defines the types, gates and checks a provider adapter (for example `packages/settlement-railgun`) must pass
before any value moves. Written for GP-RAILGUN-01 (2026-12-16) and changed by three review rounds; see [DEVIATIONS.md](DEVIATIONS.md).

## Modules

| Module | Purpose | Main exports |
|---|---|---|
| `errors.ts` | Closed error-code enum | `SettlementError`, `SETTLEMENT_ERROR_CODES`, `fail`, `isSettlementError` |
| `provider.ts` | Descriptor, capabilities, guarantees, provider interface, binding gate | `SettlementProvider`, `OBSERVERS`, `LOCAL_OBSERVERS`, `validateDescriptor`, `validateCapabilityMatrix`, `validateGuarantees`, `requireCapability`, `requireOperation`, `assertPreparedOperation`, `assertNoForbiddenClaims` |
| `network.ts` | Chain/asset policy, exact amounts | `createNetworkPolicy`, `resolveAsset`, `assertChainAllowed`, `canonicalAddress`, `canonicalRecipientAddress`, `parseAmount`, `formatAmount`, `assertAmountInBounds`, `UINT120_MAX` |
| `fees.ts` | Fee disclosure, conservation, summary, re-quote check | `validateFeeDisclosure`, `assertFeeConservation`, `assertDisclosureComplete`, `feeFromBps`, `renderFeeSummary`, `assertQuoteUnchanged`, `feeDisclosureDigest` |
| `eligibility.ts` | Fail-closed eligibility (PPOI, ASP) | `authorizes`, `assertEligible`, `eligibilityRequirement` |
| `lifecycle.ts` | Intent, canonical digest, keyed content tag, state machine, abandon evidence | `createIntent`, `validateIntent`, `encodeIntent`, `intentDigest`, `intentContentKey`, `digestFields`, `sha256Digest`, `transition`, `transitionTo`, `reconciliationPath`, `validateAbandonEvidence`, `lifecycleInvariantViolation`, `classifyInterruption`, `classifyRecord`, `assertRetryAllowed`, `TRANSITIONS` |
| `journal.ts` | Duplicate-submission guard over an injected journal port | `IntentJournalPort`, `InMemoryIntentJournal`, `SettlementGuard` (`records()` R1 integration, `replacePayload()` AB2-NEW-03), `payloadContext` (R2) |
| `recovery.ts` | Recovery requirements and spend gate | `validateRequirements`, `checkRecoveryInventory`, `assertRecoverySafeguards` |
| `runtime.ts` | Browser capability detection | `detectRuntime`, `detectRuntimeAsync`, `assertRuntime`, `explainMissing`, `RUNTIME_PROFILES` |
| `activation.ts` | Default-off activation policy | `evaluateActivation`, `assertActivated`, `evaluateBoundActivation`, `assertBoundActivation`, `encodeApprovalRecord`, `DEFAULT_ACTIVATION` |
| `conformance.ts` | Framework-agnostic conformance suite | `runProviderConformance`, `CONFORMANCE_CHECK_IDS` |
| `mock.ts` | Synthetic provider and portable fixtures | `createMockProvider`, `SYNTHETIC_FIXTURES`, `SYNTHETIC_TUSD` |
| `input.ts` | Internal: dense-array guard for untrusted arrays | `denseArray`, `isDense` |

Validators return a frozen copy or throw a `SettlementError`; in seeded fuzzing with arbitrary values (not getters or
proxies) no other error type escaped (`robustness.test.ts`). Arrays with holes are refused, never skipped.

## Provider models (they are not the same)

Capabilities are reported per chain; each offered operation lists the submission modes it accepts. A provider MUST
report unsupported operations as `unsupported` and omit the method; nothing is a silent no-op.

| Capability | RAILGUN (expected adapter report) | Privacy Pools v1 (expected adapter report) |
|---|---|---|
| `deposit` | shield from the user's public 0x wallet; `self-submission` only | `Entrypoint.deposit` from the depositor address; `self-submission` only |
| `private-transfer` | 0zk to 0zk transfer with a change note; self or broadcaster | **unsupported** (no in-pool transfer) |
| `withdrawal` | unshield to a 0x address; self or broadcaster | ASP-gated withdrawal with a Groth16 proof, partial withdrawals leave a change commitment; relayer or self-relay |
| `exit-to-origin` | [UNVERIFIED] self-broadcast unshield back to the original shielder during an incomplete PPOI period | `ragequit` from the depositor address, needs neither ASP nor owner |
| `eligibility-check` | PPOI status from PPOI aggregator nodes (`requires-external-service`) | ASP approval set (`requires-external-service`) |
| `relayed-submission` | Waku broadcaster network (`broadcaster`, `p2p-network`) | relayer HTTP API (`relayer`) |

Sources: RAILGUN facts from `docs/qualification/gp-railgun-01/RESEARCH.md` sections 5, 8, 9 (W1, 2026-12-16,
read from `@railgun-community/wallet@11.3.5`, `engine@9.9.1`, `shared-models@8.2.3` tarballs); Privacy Pools facts
from [`packages/external-pools-privacypools/README.md`](../external-pools-privacypools/README.md) (upstream
`0xbow-io/privacy-pools-core` `d494b63e`) and its `Withdrawn(..., _newCommitment)` event ABI. **Privacy Pools v2 is
not characterized here [UNVERIFIED]**; the `privacy-pools-v2` family exists so an adapter can report its own matrix.
These rows describe what an adapter is expected to report; this package implements no adapter.

Guarantees are declared per operation and submission mode (`PrivacyGuarantees`): what the protocol's cryptography
hides from public chain observers (`hiddenOnChain`), what anyone reading the chain sees (`publiclyObservable`), and
what each external party sees (`visibleTo`: RPC provider, broadcaster, relayer, eligibility service, indexer, P2P
network, artifact host, recipient). The optional `atRest` (R1 integration, RG-PRIV-02) lists what is stored in
plaintext on the user's own device (`LocalObserver` `'local-device'`, `LOCAL_OBSERVERS`), for example an engine
database another site script, extension or person with access to the browser profile could read. `local-device` is
not an `Observer`: it cannot appear in `visibleTo`, which stays the list of parties outside the device. `OBSERVERS`
lists both. An item cannot be both hidden and public. Every text field passes
`assertNoForbiddenClaims`, which refuses anonymity, untraceability and unlinkability claims, negated phrasings and the
phrase "anonymity set" included (write "other users of the same pool, asset and chain"). Tor compatibility is not
on-chain confidentiality; self-submission links the user's public wallet to the transaction.

## Interface contracts

**Descriptor.** `id` (`^[a-z0-9][a-z0-9-]{0,62}$`), `family`, `version` (`x.y.z`), `interfaceVersion: 1`,
`maturity` (`test-double` | `research` | `testnet-candidate`; there is no production value), `enabledByDefault: false`
(literal; anything else is `ACTIVATION_REFUSED`), testnet `chainIds`, `maxAmount` (RAILGUN: `UINT120_MAX`),
`eligibilityNotRequiredOn`, required `runtime` features, `requiredFeeKinds` per operation, `provenance`.

**Capability gate.** `requireOperation(provider, chainId, op, submission, acknowledged)` checks: chain allowlisted and
not a mainnet, descriptor valid and lists the chain, matrix complete and well formed, status not `unsupported`
(`CAPABILITY_UNSUPPORTED`) or `blocked` (`CAPABILITY_BLOCKED`), every external service of a
`requires-external-service` capability acknowledged by the user (`CONSENT_REQUIRED`), method present, and the
operation accepts that submission mode.

**Prepared operation binding.** `assertPreparedOperation(prepared, intent, digest, descriptor, now)` requires the
provider output to carry the reviewed intent's digest, operation and submission mode; a complete, conserving,
unexpired fee disclosure whose asset and `grossAmount` equal the intent's; a `broadcaster` fee component when relayed;
guarantees for the same operation and mode; at least one described step; string-only `providerData`.

**Fees.** Components: `protocol-shield`, `protocol-unshield`, `protocol-transfer`, `network-gas`, `broadcaster`
(also Privacy Pools relayer fees), `ghostpay-service`. Each has payer, asset, amount (`exact` | `bounded` | `unknown`),
optional bps (0..10000), `deductedFromAmount`, and source (`on-chain-read` | `quote` | `estimate`). Conservation is
exact bigint arithmetic in the settlement asset: `grossAmount = netAmount + sum(deducted)`; deducted components must
be exact and a stated bps must match floor or ceil of `grossAmount * bps / 10000`. `assertDisclosureComplete` refuses
authorization when any component is `unknown`, when `network-gas`, `ghostpay-service` or a provider-required kind is
missing, on non-conservation, or at/after `expiresAt`. The GhostPay service fee policy (GP-CS-001 D5) is open; it must
be disclosed explicitly, the mock uses exact 0. `renderFeeSummary` formats base units exactly, never with floats.
`assertQuoteUnchanged(reviewed, current, now)` (R1) checks a re-quote taken just before submission against the
disclosure the user reviewed: same asset, gross and net, no later expiry, same component set, and per kind the same
payer, asset, bps, deduction and source; an exact amount must be equal and a bounded one must stay inside the reviewed
bounds. Anything else is `QUOTE_CHANGED`: show the new disclosure and ask again. `feeDisclosureDigest` is a SHA-256 of a
canonical encoding (components in `FEE_KINDS` order) for recording what was reviewed.

**Eligibility.** Statuses `verified`, `pending`, `blocked`, `unavailable`, `unsupported`, `not-required`.
`authorizes(result, requirement, now, maxAge)` is true only for a fresh `verified`, or a fresh `not-required` when the
provider listed that chain in `eligibilityNotRequiredOn`. Stale, future-dated or malformed results are false.

| Upstream status | Maps to |
|---|---|
| RAILGUN `POIStatus.Valid`, balance bucket `Spendable` | `verified` |
| `ProofSubmitted`, `ShieldPending`, `Missing`, `MissingInternalPOI`, `MissingExternalPOI` | `pending` |
| `ShieldBlocked` | `blocked` |
| external-pools-railgun `PoiStatus` `valid` / `pending` / `blocked` / `unsupported` | same name (`valid` to `verified`); never `not-required` |
| Privacy Pools label in the ASP approval root / not yet / declined | `verified` / `pending` / `blocked` (ragequit only) |
| PPOI node or ASP unreachable | `unavailable` |

**Lifecycle.** Intent v1: random 128-bit `id` (`crypto.getRandomValues`, all-zero output refused), `providerId`,
`operation`, `submission`, testnet `chainId`, canonical `asset`, gross `amount`, `recipient`
(`[A-Za-z0-9:._-]{1,256}`), `createdAt`, `expiresAt`. A retry is always a new intent.

Canonical encoding v1 = UTF-8 of `JSON.stringify` of strings in fixed order
`["ghostpay.settlement-intent/v1", id, providerId, operation, submission, chainId, asset, amount, recipient, createdAt, expiresAt]`
(integers in base 10). All fields come from restricted ASCII alphabets, so no escaping occurs. Digest =
`sha256:` + hex of `crypto.subtle.digest('SHA-256', encoding)`. Test vector (`lifecycle.test.ts`, checked against
`node:crypto`): id `000102…0f`, `mock-synthetic`, deposit, self-submission, 31337, tUSD, 1000000, recipient
`0x7e57…aa`, 1800000000, 1800000600 gives
`sha256:3ce19744e8d97b3464ea85298746a086b442cabd6784a13e6d2fb96824ca7e29`. The random id makes the digest
unguessable from low-entropy fields such as amount and recipient.

| From | Legal next states (`*` needs `{ reconciled: true }`) |
|---|---|
| `draft` | `quoted`, `abandoned` |
| `quoted` | `authorized`, `expired`, `abandoned` |
| `authorized` | `proving`, `submitted` (no proof needed, e.g. deposits), `failed`, `expired`, `abandoned` |
| `proving` | `proved`, `failed`, `abandoned` |
| `proved` | `submitted`, `expired`, `abandoned` |
| `submitted` | `included`*, `failed`*, `abandoned`* (needs `abandonEvidence`) |
| `included` | `confirmed`*, `submitted`* (reorg), `failed`* |
| `abandoned` (only if `everSubmitted`) | `included`* (late inclusion), `failed`* |

`TRANSITIONS` is the authority. Terminal: `confirmed`, `failed`, `expired`, `abandoned`. **Write-ahead rule:**
`submitted` must be persisted before a signed transaction or proof leaves the device, so `authorized`, `proving` and
`proved` mean nothing was sent. Leaving `submitted`, `included` or a submitted-then-abandoned record requires
`{ reconciled: true }` (chain evidence: receipt, nullifier or commitment); a submitted intent can never become
`expired`.

**Abandon after submission (R1, W6-04).** A submitted intent that never lands (dropped, replaced, never broadcast)
can be abandoned only with `{ reconciled: true, abandonEvidence }`. `validateAbandonEvidence` requires `receiptFound:
false`, at least `minConfirmations` blocks between `submittedAtBlock` and `checkedAtBlock` (at least
`MIN_PUBLIC_TESTNET_CONFIRMATIONS` = 12 off 31337), `nullifiersUnspent: true` for spends (`null` for deposits),
`userAcknowledged: true` (else `CONSENT_REQUIRED`) and an allowed testnet chain. The record keeps
`everSubmitted: true`, is classified `watch-late-inclusion` and is **never released**: a signed transaction may still
be mined, so it can move to `included` and `confirmed`, or to `failed`, on later chain evidence. A deposit has no
nullifier, so "unspent" proves nothing; a user who retries after abandoning a deposit may pay twice if the old
transaction is mined later. The adapter must show this before asking for the acknowledgement.
`searchIncomplete: true` (R2, REG-08; deposits only) records that the adapter could not search the whole range for the
deposit: its absence is then not shown, and the acknowledgement also covers that it may already be on chain.
`matchingDeposit: true` (AB2-NEW-07; deposits only) records that a deposit with the same note, token and amount is on chain in a
transaction the adapter cannot bind to the intent. It is most likely this one, and the acknowledgement also covers that.

**Abandon after a bound revert (R1 integration, W6-04 follow-up).** `RevertedReplayableAbandonEvidence`
(`receiptFound: 'reverted-bound'`, `revertedAtBlock`) covers a spend whose own transaction reverted at depth while its
nullifiers are still unspent: the proof inside it stays valid and can be replayed in another transaction. It is
accepted only for spends, with the revert at least `minConfirmations` deep at `checkedAtBlock` and not after it, and
`nullifiersUnspent: true`; a deposit or any other receipt is `RECONCILIATION_REQUIRED`. `validateAbandonEvidence`
returns `SubmittedAbandonEvidence` (one of the variants). The record stays watched as above. This package does not bind
the evidence to a receipt or to the intent: **the adapter must** check that the receipt is the intent's own
transaction, and must refuse a retry that does not spend at least one of the same notes (so at most one of the old
proof and the retry can be included) and any retry once the old nullifiers are spent.

**Abandon of a payment that may have been made (AB2-R3-02).** `PossiblyPaidAbandonEvidence`
(`receiptFound: 'spender-unattributed'`, `spentAtBlock`, `nullifiersUnspent: false`, `possiblyPaid: true`) covers a spend whose
notes were spent by a transaction at least `minConfirmations` deep that the adapter can neither bind to the intent nor tell
apart from it, because its own record of the payment was lost. The proof can never be included again, so waiting does not
help, but the payment may already have been made and the acknowledgement covers exactly that. Spends only; the record stays
watched. **The adapter must** use it only when it cannot give a better answer, must show the transaction to the user, and
must ask again before it pays the same content a second time.

**Invariants (R1, W6-13).** `lifecycleInvariantViolation` rejects an unknown state, `everSubmitted` on a pre-submission
state or `expired`, a missing `everSubmitted` on `submitted`/`included`/`confirmed`, `released` on a non-terminal
state, and a released submitted-then-abandoned record. `transition` refuses an inconsistent record
(`RECONCILIATION_REQUIRED`) and the journal refuses to read one (`INVALID_INPUT`).

**Applying a reconciliation result (R1, RG-REC-05).** `reconciliationPath(record, to)` returns the legal steps to a
recommended state (`[]` already there, `[to]` direct, `['included', 'confirmed']` from `submitted` or a watched
`abandoned`), or `null` when none exists. `transitionTo` applies it to a record; `SettlementGuard.advanceTo` applies it
with one compare-and-set per step.

`classifyInterruption`: `draft`/`quoted` discard; `authorized`/`proving`/`proved` resume or abandon;
`submitted`/`included`/unknown **reconcile chain before any retry**; terminal none. `classifyRecord` adds the record
context: `watch-late-inclusion` for a submitted-then-abandoned record and reconcile-chain for an inconsistent one.
`assertRetryAllowed` permits a new intent only after `failed`, `expired` or `abandoned`, and never for an inconsistent
record.

**Content tag (R1, W6-09).** Each intent has a random id, so the digest guard alone does not catch a double click or a
naive retry of the same payment. `intentContentKey(intent, secret)` is HMAC-SHA-256 (WebCrypto), with a 16..256-byte
caller secret, over `["ghostpay.settlement-content/v2", providerId, operation, chainId, asset, amount, recipient]`. The submission mode is
left out (R2, REG-02): self- and relayed submission of one payment are the same payment. The recipient is taken as
given, so an adapter whose addresses have several encodings must pass a canonical one. The tag is stored in clear in the journal, so it must be keyed: a plain hash of a low-entropy amount and
recipient could be brute-forced. `digestFields(tag, fields)` is a generic SHA-256 of a tagged string list (for example
for a deployment digest).

**Journal.** `IntentJournalPort` = `get`, `putIfAbsent`, `compareAndSet(digest, expectedVersion, next)`, `list`, all
atomic. Records hold the digest, version, state, `everSubmitted`, `released` and an opaque `payload` the **caller
encrypts** (for example with the existing vault/session key), so it fits beside the encrypted wallet-attempt journal
(`apps/web/src/lib/attemptJournalStorage.ts`: IndexedDB `readwrite` with `durability: 'strict'`, cross-tab Web Lock).
Map `putIfAbsent` to IndexedDB `add()` (fails with `ConstraintError` if present) and `compareAndSet` to read-compare-put
in one transaction. `SettlementGuard.acquire` allows exactly one authorization per digest, forever (released or not).
`acquire(digest, payload, { contentKey, exclusive })` (R1, W6-09) also refuses `DUPLICATE_AUTHORIZATION` while another
unreleased record with the same content tag is in progress, on chain or confirmed; `exclusive: true` refuses while any
other record is in progress (`DUPLICATE_AUTHORIZATION`) or may be on chain (`RECONCILIATION_REQUIRED`). The check runs
before and after the insert; when a conflicting record appears in between (another tab), the new record is moved to
`abandoned` and the call refuses, so at most one of two racing tabs proceeds and both may refuse. This needs
linearizable port methods; a Web Lock around authorization is stricter. `advance` applies the lifecycle table with
compare-and-set; `advanceTo` walks `reconciliationPath`; `release` only on terminal states and never on a
submitted-then-abandoned record; `open()` lists unreleased records with `classifyRecord` for start-up reconciliation
and refuses inconsistent records. `records()` (R1 integration, RG-REC-01) lists every record, released ones included,
as frozen copies, for a recovery inventory or journal view that must count them. Port failures become
`JOURNAL_UNAVAILABLE`: stop.
`InMemoryIntentJournal` is a non-durable reference for tests.

**Paying the same thing again (R2, REG-09).** A confirmed payment keeps blocking an identical one, so that a stale tab
cannot repeat it. When the user is told about the earlier payment and still wants to pay again, pass
`repeatAcknowledged: true` to `acquire`: confirmed records with the same tag then no longer refuse. Records in progress or
possibly on chain still do. `release` of the confirmed record also ends the block.

**Payload context (R2, REG-04).** A payload may be sealed for its record version and state. `advance` with a new payload
expects it sealed for the version and state being written. `advanceTo`, `release` and an `advance` that passes the
stored bytes again keep the payload; the record then carries `sealedFor: { version, state }`, the context it was sealed
for. Always open with `payloadContext(record)`. A journal port must store `sealedFor` with the record; a record whose
`sealedFor` is malformed or not older than the record is refused (`INVALID_INPUT`).
`replacePayload(digest, expectedVersion, payload)` (AB2-NEW-03) writes a new payload without a state change. It is for a record
that may still be on chain (`submitted`, `included`, or abandoned after submission) when its payload does not open any more, or
when newer evidence of the same transaction replaces it. The payload must be sealed for the next version and the same state.
The old bytes are lost, so the adapter must first check that the sealer works and that the new payload belongs to this intent.

**Recovery.** Requirements have a kind (`secret-material`, `local-record`, `chain-state`, `external-service`),
`mandatory` and `offlineCapable` (always false for chain and service state). `checkRecoveryInventory` separates
offline-recoverable items from those needing chain or service access and refuses unknown ids (typos must not hide a
gap). `assertRecoverySafeguards` blocks spending until every mandatory item is `verified`.

**Runtime.** `detectRuntime(globals?)` reports `bigint`, `crypto-random`, `crypto-subtle`, `webassembly` (validated
with an empty module), `web-worker`, `shared-array-buffer`, `cross-origin-isolated`, `indexeddb`; throwing getters
read as false. It is synchronous and therefore a hint only: under a Content-Security-Policy without
`'wasm-unsafe-eval'` `WebAssembly.validate` still passes but compiling fails, and a `worker-src` without `blob:` blocks
blob workers. `detectRuntimeAsync(globals?, { blobWorker?, timeoutMs? })` (R1, W5) also instantiates the empty module
and, with `blobWorker: true` (default false), starts a one-line blob worker and waits for its reply (timeout per probe
default 3000 ms, 1..60000); any failure or timeout reads as false. Use it before authorization, with `blobWorker: true`
when the provider proves in workers. `assertRuntime` names each missing feature and why
it matters. `RUNTIME_PROFILES` are simulations: `tor-browser-safer-like` (WebAssembly disabled),
`static-hosting-like` (no COOP/COEP, so no SharedArrayBuffer) and `strict-csp-like` (validate passes, instantiate and
blob workers fail). Real Tor Browser and CSP behaviour per browser is [UNVERIFIED]; at the highest Tor Browser level
JavaScript itself is off.

**Activation.** `evaluateActivation` is disabled unless an `OwnerApprovalRecord {approvalId, scope, chainIds,
expiresAt}` names exactly this provider and this testnet chain, lists no mainnet, is unexpired and valid for at most
90 days (from `issuedAt` when given, which must not be in the future); test doubles only on 31337. This legacy form is
**unbound and unauthenticated**; it is kept for compatibility.

`evaluateBoundActivation(descriptor, chainId, approval, now, binding)` (R1, W6-07, W6S-10) is the form to use. The
record must also carry `issuedAt`, `deploymentDigest` (`sha256:<64 hex>` of the exact deployment configuration) and
`providerVersion` (`descriptor.version`), and both must match the running instance (`binding.deploymentDigest`).
Off 31337 the deployment status must be `owner-approved`, and `binding.verifier` is **required**: it gets the
canonical bytes from `encodeApprovalRecord` (`["ghostpay.owner-approval/v1", approvalId, scope, chainIds joined by ",",
issuedAt, expiresAt, deploymentDigest, providerVersion]`) and the record, and must return exactly `true`; a throw or
any other value refuses. The scheme (for example Ed25519 over the canonical bytes with a pinned release key) and the
key are an owner decision; this package has no cryptography beyond WebCrypto hashing and HMAC. Nothing in this package
creates an approval.

**Conformance.** `runProviderConformance(provider, fixtures)` returns `{ providerId, passed, checks[] }` with ids in
`CONFORMANCE_CHECK_IDS` (descriptor, capability matrix and method consistency, explicit unsupported refusals, blocked
refusals, guarantees, prepared-operation binding, mainnet/unsupported-chain/amount/foreign-intent/asset refusals,
eligibility, balance, availability, recovery). Details carry only check text or error codes, never provider messages.
Fixtures: chain 31337, unsupported chain 84532, synthetic 6-decimal `tUSD` at a made-up address, clock 1800000000.
`fixtures.recipients` (R1, W3) gives a recipient per operation for providers whose operations need different address
kinds (for example a 0zk address for a transfer and a 0x address for a withdrawal); the checks pass `fixtures.chainId`
to `guarantees(operation, submission, chainId?)`, which a provider uses when its disclosures differ per chain.

**Recipients.** `canonicalRecipientAddress(address, checksum?)` (R1) is `canonicalAddress` for a public 0x recipient
but refuses with `RECIPIENT_INVALID` (not `ASSET_INVALID`): not 0x + 40 hex, the zero address (funds would burn),
`native`, or a bad checksum case.

## Suggested authorization sequence (for adapters)

1. `await assertBoundActivation(…, binding)` (default off) and `assertRuntime(descriptor.runtime, await detectRuntimeAsync())`.
2. `createIntent`, `resolveAsset(policy, descriptor, chainId, asset)`, `assertAmountInBounds(amount, descriptor.maxAmount)`.
3. `requireOperation(provider, chainId, op, submission, acknowledged)`.
4. Eligibility (when required): `assertEligible(await provider.checkEligibility(q), eligibilityRequirement(d, chainId), now, maxAge)`.
5. `assertPreparedOperation(await provider.prepare…(intent), intent, await intentDigest(intent), descriptor, now)`; show `renderFeeSummary` and the guarantees.
6. `assertRecoverySafeguards(provider.recoveryRequirements(), inventory)`.
7. `SettlementGuard.acquire(digest, encryptedPayload, { contentKey: await intentContentKey(intent, secret), exclusive: true })`, then
   just before sending `assertQuoteUnchanged(reviewed, await requote(), now)` and `advance(…, 'submitted')` **before** handing anything
   to a wallet, RPC or broadcaster.

## Error codes

| Code | Meaning | Thrown by |
|---|---|---|
| `INVALID_INPUT` | Malformed input or provider output (shape, holes, forbidden wording) | all validators |
| `CHAIN_NOT_ALLOWED` | Chain is not an allowlisted testnet | network, provider, lifecycle |
| `MAINNET_REFUSED` | Listed mainnet id, or an approval naming one | network, provider, activation |
| `PROVIDER_CHAIN_UNSUPPORTED` | Provider does not list the chain | network, provider, mock |
| `ASSET_INVALID` | Address not 0x + 40 hex, zero, bad checksum case, bad decimals/symbol/status, duplicate | network |
| `ASSET_UNKNOWN` | Asset not in the policy | network, mock |
| `ASSET_CHAIN_MISMATCH` | Asset belongs to another chain | network |
| `ASSET_NOT_APPROVED` | Non-local chain and asset status is not `owner-approved` | network |
| `AMOUNT_INVALID` | Amount text malformed or too precise; not a bigint | network, lifecycle |
| `AMOUNT_OUT_OF_BOUNDS` | Zero, negative, above the provider bound, or below fees | network, lifecycle, mock |
| `FEE_DISCLOSURE_INCOMPLETE` | Unknown or missing fee component | fees, provider |
| `FEE_CONSERVATION` | Gross is not net plus deducted fees; bps mismatch; wrong asset or amount | fees, provider |
| `QUOTE_EXPIRED` | Fee disclosure or intent expired | fees, provider |
| `ELIGIBILITY_NOT_MET` | Anything but a fresh `verified` (or declared `not-required`) | eligibility |
| `CAPABILITY_UNSUPPORTED` | Capability, method or submission mode not offered | provider, mock |
| `CAPABILITY_BLOCKED` | Capability exists but is blocked | provider, mock |
| `CONSENT_REQUIRED` | External services not acknowledged | provider |
| `ILLEGAL_TRANSITION` | Not in `TRANSITIONS`; released record; retry from a non-final state | lifecycle, journal |
| `RECONCILIATION_REQUIRED` | Leaving submitted/included without chain evidence; retry or release while on chain | lifecycle, journal |
| `DUPLICATE_AUTHORIZATION` | Digest already authorized once | journal |
| `JOURNAL_CONFLICT` | Compare-and-set version mismatch | journal |
| `JOURNAL_UNAVAILABLE` | Journal port failed; do not proceed | journal |
| `RECOVERY_SAFEGUARD_UNMET` | Mandatory recovery item missing or unverified | recovery |
| `RUNTIME_UNSUPPORTED` | Missing runtime feature or broken randomness/WebCrypto | runtime, lifecycle |
| `PROVIDER_DISABLED` | No owner approval (the default) | activation |
| `ACTIVATION_REFUSED` | Approval invalid, expired, out of scope; `enabledByDefault` not false | activation, provider |
| `QUOTE_CHANGED` | Re-quote differs from the reviewed fee disclosure; review again | fees |
| `DEPENDENCY_UNAVAILABLE` | For adapters: RPC, wallet engine, broadcaster, PPOI node or prover unreachable or timed out | adapters |
| `RECIPIENT_INVALID` | Recipient address malformed, zero, `native` or bad checksum case | network |

Messages are fixed text or public data (codes, chain ids, capability and state names, requirement ids).

## Version compatibility

- `interfaceVersion: 1` and intent encoding tag `ghostpay.settlement-intent/v1`. Changing field order, alphabets or
  the hash is a new encoding version; old digests stay valid only under their own version.
- Adding an error code, capability, fee kind, data item, external party or runtime feature is a minor change but makes
  older providers fail `validateCapabilityMatrix` (it requires every capability); bump `interfaceVersion` when the
  capability list changes. Removing or renaming anything is breaking.
- Tested with Node 22.24.0, TypeScript 5.9.3, vitest 5.0.5, fast-check 4.10.2 (dev only).

## Relation to `@ghostpay/external-pools`

This package does not edit, import or replace `@ghostpay/external-pools`. Exit transactions for pool notes stay with
`ExternalPoolAdapter.prepareEmergencyExit` and `ExitRouteInfo.independentExit`; `exit-to-origin` here only reports
whether a settlement provider offers such a path and what it discloses (an adapter may delegate to the existing
adapter). `FeeBreakdown` (bps or null) is a route summary; `FeeDisclosure` is a per-intent, exact-amount disclosure.
`ExternalPoolError` and `SettlementError` are separate enums. `reviewShieldedPayment` stays the review-only gate for
the GP-CS-01 fixture profile.

## Provenance

Written from scratch on 2026-12-16 for this repository. No upstream code was copied. Concepts reused from
`packages/external-pools` (`types.ts`, `errors.ts`, `manifest.ts`, `shieldedReview.ts`, `guard.ts`),
`packages/external-pools-railgun` (`types.ts`, `adapter.ts`, `abi.ts` `MAX_UINT120`) and
`apps/web/src/lib/{duplicateAttemptJournal,attemptJournalStorage}.ts`. Hashing is WebCrypto SHA-256 and HMAC-SHA-256
only; no other cryptography. Approval authentication is delegated to an injected verifier.

## Tests

`npm test -w @ghostpay/settlement-provider` (coverage thresholds 95/90/95/95). Unit, negative and boundary tests per
module; seeded fast-check properties and fuzzing (16,500 generated cases in the parser, state-machine, journal,
fee, eligibility and activation suites, plus 7,600 arbitrary-input robustness cases); a static check that runtime
sources import only sibling modules and have no import cycles. The results of 2026-12-16
are in `docs/qualification/gp-railgun-01/sources/reports/phase1-2.md`; the newest run is in `EVIDENCE.md` section 10 of the
same folder.
R1 remediation tests are in `remediation-r1.test.ts`, named by finding id, with 5,000 more seeded property cases
(evidence-gated state machine, journal invariants). R1 integration tests (journal view, `local-device` at-rest
disclosure, reverted-bound abandon evidence) are in `integration-r1.test.ts`. Later findings: `remediation-r2.test.ts`,
`remediation-r3.test.ts`.

## Limitations

- No provider adapter is included; RAILGUN and Privacy Pools rows above are expectations for adapters, not evidence.
- No signing, proving, submission, storage, network or chain reads. Chain reconciliation is the caller's job.
- Address checks are format-only. EIP-55 checksums need an injected validator; without one only lowercase is accepted.
- `MAINNET_CHAIN_IDS` is not exhaustive; the testnet allowlist is the actual control.
- `evaluateActivation` treats the approval record as unauthenticated data; only `evaluateBoundActivation` with a
  verifier authenticates it, and only as well as the injected verifier and its key. Eligibility results and capability
  reports are only as honest as the adapter; conformance checks consistency, not truth.
- The duplicate guard is only as atomic as the journal port. An abandoned deposit can still be mined later.
- Wording checks are a keyword filter, not a review.
