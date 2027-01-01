# Deviations from the GP-RAILGUN-01 W2 brief

Intentional departures and additions, each with the reason. The brief is the coordinator's task text of 2026-12-16.

| # | Brief | Implemented | Reason |
|---|---|---|---|
| 1 | Amount bound "<= 2^120" for RAILGUN | `UINT120_MAX = 2^120 - 1`, configurable per provider via `descriptor.maxAmount` (1..2^256-1) | 2^120 does not fit a `uint120` note value; matches `MAX_UINT120` in `external-pools-railgun/src/abi.ts` |
| 2 | `PrivacyGuarantees` per operation | Per operation **and** submission mode | Self-submission reveals the user's public wallet; relayed submission reveals data to the broadcaster or relayer. One table per operation would hide that difference |
| 3 | Capabilities as an enum with a report | Operation reports also carry `submissionModes` | A RAILGUN shield or a Privacy Pools deposit/ragequit cannot be relayed; a withdrawal can. Without it the contract would imply identical transaction models |
| 4 | Operation names shield/unshield/ragequit | Neutral names `deposit`, `private-transfer`, `withdrawal`, `exit-to-origin` | Provider-neutral contract; the README maps each provider's terms. `exit-to-origin` only reports a path; exit transactions stay with `@ghostpay/external-pools` |
| 5 | Fee kinds list | Unchanged list; `broadcaster` also covers Privacy Pools relayer fees; a relayed operation must disclose a `broadcaster` component | Keeps the closed list the brief gave while never letting a relayed fee go undisclosed |
| 6 | `exactness` field on fee components | The amount union's `kind` (`exact` / `bounded` / `unknown`) is the exactness | One source of truth; a separate field could contradict the amount |
| 7 | — | `grossAmount` of a fee disclosure must equal the intent amount and asset | Binds the reviewed amount to the provider's quote |
| 8 | Eligibility `authorizes()` | Also requires a fresh result (`now`, `maxAge`) and refuses future-dated results | A verified status can go stale (lists change); fail closed |
| 9 | Journal codes | Added `JOURNAL_UNAVAILABLE` | A storage failure must stop the flow, distinct from a version conflict |
| 10 | "release only on terminal states" | `release` marks a terminal record released; the digest can never be acquired again | One authorization per digest, ever; a retry is a new intent |
| 11 | Activation record `{approvalId, scope, chainIds, expiresAt}` | Plus: at most 90 days validity, test doubles only on 31337, any mainnet in the record refuses it | Prevents a silently permanent approval and synthetic providers on public testnets |
| 12 | Asset status values | Non-local chains require `owner-approved` to resolve; `synthetic` and `testnet-candidate` resolve only on 31337 | No asset is approved for any public testnet (GP-CS-01 D2) |
| 13 | Checksummed address format check | Lowercase canonical; mixed or upper case only with an injected `ChecksumValidator` | No keccak in this package (no custom cryptography, zero dependencies) |
| 14 | Module list | Added `mock.ts` (MockProvider, fixtures) and internal `input.ts` (dense-array guard) | Keeps `conformance.ts` framework-only; holes in untrusted arrays were silently skipped before the guard (found by `robustness.test.ts`) |
| 15 | `ProviderMaturity` | `test-double`, `research`, `testnet-candidate`; no production value | Describes GhostPay's integration, which is pre-audit and dormant |
| 16 | Wording | `assertNoForbiddenClaims` refuses anonymity, untraceability and unlinkability claims, including negations and "anonymity set" | Repo invariant: never claim anonymity; a keyword filter cannot tell negation apart |
| 17 | `SettlementProvider` "methods" | Function-valued properties (no `this`) | Providers are plain objects; avoids unbound-method hazards (lint rule) |
| 18 | — | Lifecycle owns the `OPERATIONS` and `SUBMISSION_MODES` vocabulary | Breaks a runtime import cycle (`portability.test.ts` checks for cycles) |
| 19 | — | No authorization orchestrator | Out of the brief's module list; the README gives the gate order for adapters |
| 20 | Source size target < ~1500 lines | 1,741 lines including JSDoc; 1,276 code lines (non-blank, non-comment) | Doc comments carry the security contract; code itself is within target |

## R1 remediation (W6 findings, fix worker A)

Behaviour changes and owner decisions from the R1 remediation. Tests: `src/remediation-r1.test.ts` (named by finding id).

| Id | Change | Residual / owner decision |
|---|---|---|
| R1-W6-04 | `submitted -> abandoned` is legal with `{ reconciled: true, abandonEvidence }` (`validateAbandonEvidence`); `abandoned` (only if `everSubmitted`) -> `included`* / `failed`*; such a record is `watch-late-inclusion` and is never released. `lifecycle.test.ts` table updated (the old test pinned the bug) | ACCEPTED-RESIDUAL: a signed transaction held by a wallet or broadcaster has no deadline, so a retry after abandoning can pay twice (deposits) or race (spends; nullifiers make only one spend win). Evidence `chainId`/`operation` are not bound to the intent by this package: the adapter must pass the intent's own values |
| R1-W6-13 | `lifecycleInvariantViolation`; `transition`, `transitionTo`, `assertRetryAllowed`, `classifyRecord` and the journal reader refuse or reconcile inconsistent records | — |
| R1-W6-09 | `intentContentKey` (HMAC-SHA-256, caller secret) and `acquire(digest, payload, { contentKey, exclusive })` | Opt-in so existing callers keep working; the adapter must pass it. ACCEPTED-RESIDUAL: atomic only as far as the journal port is linearizable; at most one of two racing tabs proceeds, both may refuse. A Web Lock around authorization is stricter. Secret storage is the adapter's (e.g. the vault key) |
| R1-W6-07 | `OwnerApprovalRecord` optional `issuedAt`, `deploymentDigest`, `providerVersion`, `signature`; `evaluateBoundActivation` binds the approval to the provider version and one exact deployment digest; off 31337 only deployment status `owner-approved` activates | OWNER DECISION: what goes into the deployment digest (contract addresses, artifact hashes, RPC and POI node set, broadcaster policy) is the adapter's; `testnet-candidate` deployments are refused off 31337 in bound mode |
| R1-W6S-10 | Off 31337 `evaluateBoundActivation` requires an injected `ApprovalVerifier` over `encodeApprovalRecord` bytes; a throw or non-`true` refuses | OWNER DECISION: signature scheme and pinned key (no cryptography here beyond WebCrypto hashing). ACCEPTED-RESIDUAL: legacy `evaluateActivation`/`assertActivated` stay unbound and unauthenticated for compatibility until adapters switch |
| R1-RG-REC-05 | `reconciliationPath`, `transitionTo`, `SettlementGuard.advanceTo` apply a recommended state via legal steps (`submitted -> included -> confirmed`) | — |
| R1-W6-08 | `QUOTE_CHANGED`, `assertQuoteUnchanged`, `feeDisclosureDigest` | The adapter must re-quote just before submission and call it |
| R1-W3 | Error codes `DEPENDENCY_UNAVAILABLE`, `RECIPIENT_INVALID`; `canonicalRecipientAddress`; `fixtures.recipients` per operation; `guarantees(operation, submission, chainId?)` | Additive: existing providers and fixtures are unchanged. `canonicalAddress` keeps `ASSET_INVALID` for assets |
| R1-W5 | `detectRuntimeAsync` instantiates WebAssembly and runs a blob worker; `strict-csp-like` profile | ACCEPTED-RESIDUAL: synchronous `detectRuntime` still reports `webassembly: true` under a CSP without `'wasm-unsafe-eval'` (pinned by test); it is documented as a hint. Real browser CSP behaviour [UNVERIFIED] |
| R1-floor | `MIN_PUBLIC_TESTNET_CONFIRMATIONS = 12` for abandon evidence off 31337 | OWNER DECISION: the floor value; deployments may pin more |

## R1 integration (worker R1-INT)

Additions made while wiring the RAILGUN adapter to the recovery package. Tests: `src/integration-r1.test.ts`.

| Id | Change | Residual / owner decision |
|---|---|---|
| R1-INT-JOURNAL | `SettlementGuard.records()` lists every record (released included) | Additive. The recovery inventory counts released records, which `open()` hides |
| R1-INT-RG-PRIV-02 | `LOCAL_OBSERVERS` (`'local-device'`), `OBSERVERS`, optional `PrivacyGuarantees.atRest` | `Observer` is **not** widened: the UI text table (`ui-model-text.ts`, `Record<Observer, string>`, owned by worker F) would stop compiling. OWNER DECISION / worker F: widen `Observer` and add the party text, or keep `atRest` separate |
| R1-INT-W6-04 | `RevertedReplayableAbandonEvidence` (`receiptFound: 'reverted-bound'`), `SubmittedAbandonEvidence`; `validateAbandonEvidence` returns the union; `TransitionOptions.abandonEvidence` takes it | Safe only with the adapter's retry rule (a retry must share a nullifier with the abandoned attempt and is refused once those are spent): the old proof stays valid, and the contract reverts the second of two transactions that spend one nullifier. This package cannot enforce that rule. OWNER DECISION: the stricter rule (no retry at all while the old proof could land) would strand notes until the user spends them some other way |

## R2 remediation (W6 pass 2)

Tests: `src/remediation-r2.test.ts`.

| Id | Change | Residual / owner decision |
|---|---|---|
| R2-REG-04 | `JournalRecord.sealedFor` and `payloadContext(record)`: a journal move that keeps the payload (`advanceTo`, `release`, the loser of an `acquire` race) records the version and state it was sealed for. A payload still never opens under another digest | Chosen over dropping version and state from the seal context. `sealedFor` is not authenticated: whoever can write the journal can already put back a whole older record. An adapter should refuse a submitted record whose payload was sealed before submission |
| R2-REG-02 | Content encoding v2 leaves out the submission mode; the W6-09 known-answer test was updated because this is the fix | Tags written with v1 no longer match. The package is dormant and no journal exists. OWNER DECISION: none expected |
| R2-REG-09 | `AcquireOptions.repeatAcknowledged` lets an identical payment follow a confirmed one | OWNER DECISION: confirmed payments keep blocking by default; the alternative (block only pending ones) would let a stale tab repeat a payment without any question |
| R2-REG-08 | `AbandonEvidence.searchIncomplete` (deposits only) | ACCEPTED-RESIDUAL: absence is not shown; a retry can shield twice |
| R2-FV2-02 | `validateIntent` reads each field once | — |
| R2-NEW-03 | `SettlementGuard.replacePayload`: a new payload without a state change, only for records that may still be on chain | The journal cannot check that the new payload is evidence of the same intent; the adapter must |
| R2-NEW-06 | Not changed: a record tagged with content encoding v1 is not recognized as the same payment under v2. After an abandon, a retry over other notes could pay twice | ACCEPTED-RESIDUAL: no such journal exists |
| R2-NEW-07 | `AbandonEvidence.matchingDeposit` (deposits only) | ACCEPTED-RESIDUAL: the deposit has most likely landed; only the user can decide to pay again |

## R3 remediation (third pass)

Tests: `src/remediation-r3.test.ts`.

| Id | Change | Residual / owner decision |
|---|---|---|
| AB2-R3-02 | `PossiblyPaidAbandonEvidence` (`receiptFound: 'spender-unattributed'`), a third variant of `SubmittedAbandonEvidence`. Additive: the other two variants and their checks are unchanged | ACCEPTED-RESIDUAL: the payment may already have been made; only the user can find out. The state is `abandoned`, not `failed`, so a payment that landed is never reported as failed |

## Unverified

- Privacy Pools v2 capabilities and transaction model: not characterized.
- RAILGUN `exit-to-origin` (self-broadcast unshield to the original shielder during an incomplete PPOI period): from docs
  quoted in W1 research only; enforcement in engine code not read.
- Whether RAILGUN self-submission can spend funds that are not PPOI-valid.
- Tor Browser behaviour per security level (WebAssembly, IndexedDB persistence, WebSockets).
