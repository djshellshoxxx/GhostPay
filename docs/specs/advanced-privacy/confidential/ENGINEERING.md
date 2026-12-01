# Confidential amounts and gas sponsorship: engineering specification

Status: researched design and qualification backlog; **no settlement or sponsorship activation authorized by this document**. Inspected GhostPay baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883`, 2026-12-01. This addendum preserves the older specifications and records their drift. Companion documents: [developer work packages](DEVELOPMENT.md) and [research/source notes](RESEARCH.md).

## 1. Scope and decisions

There are two independent tracks. CT conceals supported confidential-token transfer values under a selected protocol. PH/P09 reduces a payer's need to fund a separate native-gas balance. Neither track conceals the public payment graph by itself. A product may offer either only when its actual capabilities, recovery conditions and observations are disclosed.

The recommendation is to qualify the existing CT-1 adapter before building another confidential backend, and to qualify a browser-safe P09 adapter around one existing sponsored mode before adding another account abstraction version. Preserve CT-2/CT-3 comparison spikes as alternatives, rather than integrate three incompatible permission systems at once. These are sequencing recommendations, not a decision to accept a provider, operate a sponsor or deploy contracts.

| Track | Source at baseline | Next admissible milestone | Gate before user-value operation |
| --- | --- | --- | --- |
| CT-M | Cleartext ledger plus internal P13 prepare/review model | Reproduce local semantic equivalence against actual mock contracts | Fixture-only; never represents confidentiality |
| CT-1 Zama | Client adapter, confidential router/token prototype, unpinned manifest | Dependency compatibility and real-SDK browser/local fixture qualification | Protocol/asset ADR, exact deployments, recovery, independent review, explicit testnet eligibility |
| CT-2 Fhenix | Proposed in old spec; no adapter directory | Isolated SDK/permission/asset comparison, synthetic inputs | Independent backend qualification; no CT-1 handle conversion |
| CT-3 Inco | Proposed in old spec; no adapter directory | Establish accessible source, licensing, attestation and recovery model | Independent backend qualification; no FHE equivalence claim |
| PH-1 | Fresh-wallet derivation/funding/lint library | Key-role and recovery integration qualification | Token/gas source disclosure; no identity-hiding claim |
| PH-2 | Permit relay builders/contracts and sponsor core | Exact-intent browser adapter/local-chain qualification | Accepted service, fees, contracts, permit token and recovery path |
| PH-3 | EIP-7702 builders/delegate and sponsor core | Authority lifecycle and wallet/RPC compatibility qualification | Persistent-delegation decision, code pins, chain capabilities |
| PH-4 | ERC-4337 v0.7 builders/account/paymaster prototype | Counterfactual simulation and sponsorship-liability qualification | Version-specific bundler validation, paymaster funding/risk policy |

All ten owner-stopped products remain excluded. P09 gas adapters and P13 confidential settlement are future-module identifiers; they do not reinstate GhostPOS, GhostStore, GhostID, device sync or multichain routing. No mainnet, new chain, hosted GhostPay service or new deployment follows from these specifications. The [owner directive](../../../ai/STOP_WORK_20261125.md) remains binding.

## 2. Existing-spec audit and requirement precedence

1. [October confidential specification](../../../remote/privacy-specs/confidential-tokens.md) says “spec only”; code now exists. Its candidate version table is not the installed dependency set. The client pins `@zama-fhe/sdk` **3.7.1**; source comments/deviation notes still mention 3.7.0. The contract manifest pins OpenZeppelin confidential contracts **0.5.3**, `@fhevm/solidity` **0.11.1**, Hardhat **2.29.2**, plugin **0.4.2**, and legacy relayer SDK **0.4.1**. Re-resolve the whole tested compatibility set; do not independently upgrade to upstream HEAD.
2. [October payer specification](../../../remote/privacy-specs/payer-hiding.md) proposes `packages/payer-hiding` and `apps/payer-sponsor`. The implementation is `packages/payer-sponsor`, combining browser-intended builders and Node-capable service exports. There is no service process entry point. Importing that broad package into the Pages app requires a proven browser boundary.
3. [P13 specification](../../../future/modules/P13-confidential-amounts/SPEC.md) and [implementation record](../../../future/modules/P13-confidential-amounts/IMPLEMENTATION.md) already define a later, narrower phase. `src/future/p13/gate.ts` permits only inspection/export/recovery while off; fixture preparation/review requires local-chain consent; **all settlement operations remain disabled in every configuration**. The directory is not exported by the package entry point. Preserve these facts.
4. [P09 branch specification at immutable commit](https://github.com/djshellshoxxx/GhostPay/blob/36c5f3579b55f1e71117b8cc6546176392a112c7/docs/future/modules/P09-noncustodial-gas-services/SPEC.md) supplies the later quote/fee/intent and uncertainty contract. Its specification-only status is not superseded by older retained sponsor code. This addendum refines qualification, not authorization.
5. Proposed `amountVisibility` invoice fields in the old wiring note are absent from current P13. Its local preparation supports unchanged `fixed_token` invoices and exact assets only. Do not mutate invoice v1 or reinterpret a signed public-token request as permission to wrap it.
6. Contract deviations are material: fixed allowed token list; fee epoch begins with the first payment; relay accounting uses entry/exit **deltas** to tolerate unsolicited donations; PH-4 deploys a full account rather than an EIP-1167 clone. Preserve them or justify replacements with regressions.

Historical test counts and tool reports in `DEVIATIONS.md` are past evidence, not newly executed qualification. This research changed documentation only.

## 3. Threat and observation model

| Observer | CT transfer | Sponsorship | Required disclosure/constraint |
| --- | --- | --- | --- |
| Public chain observer | Addresses, token, calls, timing, gas and public wrap/unwrap boundaries remain observable | Payer/account, token source, intent/calls, fee/sponsor are observable | No anonymity, graph-hiding or zero-linkage score |
| RPC / wallet provider | Submitted calls and queried interests, network metadata | Payer, simulation, authorization and account metadata | P02 endpoint policy and external wallet disclosure apply independently |
| Confidential protocol operators | Requests/handles, authorization and timing; access governed by the selected protocol | Not removed by gas sponsorship | Document threshold/operator/collusion and liveness assumptions from the approved protocol |
| Sponsor / bundler / paymaster | Must not receive private invoice text or decryption credentials | Sees the supported operation and can censor; may possess an executable signature | Exact authority/fee bounds; uncertain outcome after dispatch |
| Same-origin hostile script | Can observe unlocked plaintext/keys despite encryption at rest | Can request signing or read executable payloads | Static supply-chain/CSP integrity and scoped key access remain prerequisites |
| Storage thief / rollback writer | Encrypted records require vault key; old authentic records may be replayed | Old quote/signature may remain executable until protocol expiry | Authenticated envelopes, CAS, epoch invalidation; separate rollback and revocation claims |

ERC-7984 is currently **Draft**, and its pointers deliberately leave cryptographic implementation to the token/protocol. Protocol interchangeability does not follow from the interface. See the [normative proposal](https://eips.ethereum.org/EIPS/eip-7984). Gas sponsorship changes who pays gas, not which account supplies the payment tokens; [ERC-2612](https://eips.ethereum.org/EIPS/eip-2612), [EIP-7702](https://eips.ethereum.org/EIPS/eip-7702), and [ERC-4337](https://eips.ethereum.org/EIPS/eip-4337) provide different authorization models.

## 4. CT data and authority contracts

**CTE-01 Asset identity.** An approved asset is the tuple `(protocolId, chainId, confidentialToken, underlyingToken, decimals, conversionRate, manifestDigest)`. Resolve its approved exact representation before review. Native ETH, fee-on-transfer/rebasing underlying tokens, unknown wrapper rates and unsupported assets refuse. Integer conversion must be exact: no silently truncated dust and no floating point. CT-1 uses bounded `euint64` inputs; value zero is not a payment. A future backend's range is independently advertised and validated.

**CTE-02 Manifest integrity.** Bind protocol contracts, GhostPay router, tokens, verifier/ACL/input verifier, SDK/runtime artifacts and observed upgrade/proxy identity to a versioned digest. Before preparation and again before authorization, verify chain identity and reviewed deployment evidence. A code hash on a proxy alone does not pin implementation or operator policy: record implementation slots/beacons and upgrade authority where applicable. An unverifiable or changed deployment becomes unavailable. Current `confidential.testnet.json` has null protocol code hashes, null GhostPay router and no GhostPay tokens; `requirePinned: false` cannot confer eligibility.

**CTE-03 Secret boundaries.** Keep amounts in `SecretAmount`/opaque references until a minimal local display, protocol encryption or evidence comparison needs them. Public summaries contain no plaintext amount, invoice identifier, permit, transport key or signer. `StealthSigner.withKey` scopes access; strings/BigInts/GC heaps cannot promise perfect zeroization. Close SDK sessions on settlement, error, lock, cancellation and stale completion; erase controllable byte buffers and references as best effort.

**CTE-04 Permission distinction.** Spending operator, handle ACL access, decryption permit and public-disclosure authority are distinct reviewed permissions. Inspect their actual composition: a temporary grant can enable further grants under protocol rules. Do not describe a short operator TTL as proof of confidential-data revocation. No default observer/delegate, public reveal, broad allowance or shared decryption credential. A delegate/reveal action requires a separate explicit authorization and disclosure.

**CTE-05 Decryption.** Resolve one owner and minimal handles per job through approved endpoints; do not batch unrelated stealth identities. A handle is public metadata, not proof of ownership, nonzero value or settlement. Authenticate the protocol response and its relationship to the exact canonical transfer before trusting the amount. `DecryptScheduler.isolate` does not itself isolate an SDK's hidden fetches; if required transport cannot be applied to every RPC/relayer/worker request, report that capability unavailable. Timing gaps are a heuristic, not proof against correlation.

**CTE-06 Invoice intent.** Validate fixed-token invoice signature, asset, expiry, expected gross/net/fees and recipient before constructing a confidential plan. Asset wrapping, operator grant, gas buffer, transfer and unwrap are separate public effects, separately reviewable. A new invoice extension needs a versioned schema/compatibility decision and fixtures; it is not required for the first local qualification slice.

**CTE-07 Payment evidence.** A successful receipt or announcement is insufficient. Verify chain, exact router/token, transaction/log identity, recipient, canonical block, confirmation depth and **actual delivered decrypted net** against authorized expectations. An encrypted-zero “successful” transfer is unpaid. Underpayment, absent decryption or unavailable canonical evidence stays unknown. Explicitly distinguish overpayment from sufficient exact payment per accepted invoice policy; never silently adjust fees to fit observed delivery.

**CTE-08 Wrap/unwrap.** Public asset conversion reveals value; present that before authorization. Persist an unwrap request identifier and its canonical origin before waiting for public decryption/finalization. Reconcile completion and underlying balance/event evidence; a timeout is unknown, not permission for a second request. Protocol unavailability may prevent decryption or finalization even with the spending key; no offline recovery promise may hide that dependency. An asset with unacceptable outage exit behavior is ineligible, not “recoverable by backup.”

**CTE-09 Fees.** All exact fees and public effects belong to reviewed fee policy. Encrypted fee aggregation does not guarantee unlinkability; small traffic, fee epochs, first/last payment, flush and unwrap can expose correlations. No new fee recipient or pricing is invented here. Reject unknown fee policy before authorization.

## 5. Lifecycle and persistence

Capability states (`unavailable`, `fixture-only`, `testnet-qualified`) are distinct from an operation state. Proposed state progression:

```text
prepared -> reviewed -> authorized -> submitted -> verified
    |           |            |           |          |
 cancelled   cancelled     unknown <-----+       unknown (reorg)
                                        +-----> reverted
```

`authorized` means a signature may already exist outside the browser; it cannot always be cancelled. A network exception after signing or dispatch requires reconciliation of account nonce/intent/receipt, not a fresh payment. A cancellation before authorization prevents signing; after possible submission it stops local waits while preserving public attempt evidence. The existing P13 guard refuses all paths that would reach settlement in this phase.

Persist a journal attempt **before dispatch** with operation ID, plan/manifest/fee/disclosure digests, chain, account/nonce lane, epoch, request kind and safe transaction reference. Confidential payloads, signed requests and recovery material are encrypted under the profile vault; export no raw amount in logs or file names. A nonce/hash is supporting evidence, never a paid status. Reconcile on reload through consented endpoints with an epoch guard around every asynchronous boundary.

Reuse `ConfidentialRecordStore` over an atomic `KvPort`; do not create a second storage system. Its GPC1 envelope authenticates namespace, record ID and revision, and CAS prevents silent concurrent overwrite. It does **not** supply cross-session rollback resistance. Preserve all unknown/submitted records and sole recovery material. Migration is append/read-versioned and nondestructive; unknown versions are exportable without being executed. Any schema/key migration requires original-backup restore fixtures before replacement.

Vault backup qualification must include private intent/amounts, asset and deployment descriptions, derivation/key-role version, operation and unwrap references, decoder/artifact identification and enough public scan anchors for independent reconciliation. Importing a backup rechecks current network/code/consent and invalidates old reviews; it never resubmits. Do not synchronize devices as part of this manual backup work.

## 6. Sponsorship-specific engineering requirements

**PHE-01 Quote binding.** Bind service ID, supported protocol/version, chain, account, router/deployment, asset, recipient, exact calls, nonce domain, gas/fee maxima, fee recipient, policy/disclosure digests and earliest expiry. JSON atomic amounts and expiry values are canonical bounded decimal strings; protocol seconds/milliseconds conversion cannot extend lifetime. A quote signature authenticates a service statement, not its honesty or inclusion.

**PHE-02 Authorization.** Review the exact decoded calls and allowance reset before signing. ERC-2612 permit changes allowance; it does not by itself bind a payment recipient. Retain the separate EIP-712 relay intent and strict calldata-to-intent validation. Reject unknown token permit domains, nonces, altered calldata and `gross + sponsorFee` overflow. Sponsor competition or permit front-running cannot authorize a different payment.

**PHE-03 EIP-7702.** Delegation persists after the call, even if the call fails; clearing delegation is another authorization and leaves historical linkage. Never use chain ID zero, assume a fresh nonce, or reuse a delegation signature as a payment intent. Read the authoritative pending nonce through the approved policy, account for self-executing versus externally sponsored transactions, and invalidate on races. Check delegate runtime identity and post-transaction code. No default persistent owner/delegate authority; P09's prohibition on persistent owner delegation requires a specific accepted exception or leaves PH-3 unavailable. The old “abandon fresh address” default is not a revocation or recovery solution. [EIP-7702 security considerations](https://eips.ethereum.org/EIPS/eip-7702#security-considerations)

**PHE-04 ERC-4337.** Version-pin the entire packed operation/hash/EntryPoint/factory/account/paymaster/bundler tuple. Current GhostPay code targets **v0.7**, fresh account nonce zero; current ERC text is not a byte-compatible v0.7 implementation guide. Do not accept a v0.8+ domain/hash under a v0.7 manifest. Simulate counterfactual account execution and paymaster validation with version-appropriate tooling before signing sponsorship. Test actual bundler validation rules separately from an EOA calling `handleOps`.

**PHE-05 Sponsor liability.** Existing deviations acknowledge a PH-4 gap: an authorized operation may be self-bundled and consume paymaster deposit on an inner failure outside the service's receipt-loss accounting. This is a qualification blocker, not a newly reproduced exploit. A future accepted simulation/reservation/risk design must bound aggregate outstanding liability across clients, instances, time and non-service submission. Per-quote limits alone are insufficient to prove a total deposit bound. Operator funding/pricing and denial policy are separate owner decisions.

**PHE-06 Independent recovery.** Before a user funds a fresh address or smart account, export a verified recovery description: key derivation version, owner, factory/salt, EntryPoint version, account code, nonce, signed-attempt status and independent execution procedure. Sponsor outage must not grant the sponsor custody or leave the publisher responsible for funding recovery. External gas funding needed for self-recovery remains a truthful public-link cost. Preserve existing account funds and allowance/delegation review when the feature is disabled.

**PHE-07 Service transitions.** No automatic sponsor change, paid fallback, public-mempool fallback, nonce replacement or reuse after timeout. New service/version/fees require new review. Quote expiry while a wallet prompt is open prevents dispatch. Lock/account/chain/key changes invalidate outstanding local consent; already issued executable signatures remain live under their protocol terms.

## 7. Composition and static browser constraints

CT-1 currently composes with neither generic transparent-token sponsorship nor native pool/hop/amount-shaping paths. Do not treat `ConfidentialBackend` or P09 as proof that existing contracts accept the new asset. Start with one approved asset and one transfer path; require an explicit compatibility matrix for each added combination. A no-silent-downgrade rule applies across asset, transport, settlement, sponsor, permissions and privacy wording.

Pages serves static code. No private sponsor key, backend process, provider secret or browser-supplied service credential belongs in the shipped artifact. Keep CT and Node sponsor code absent from the lean production entry while unqualified. A future browser entry has explicit package exports and dependency scans; tree-shaking declarations alone are insufficient.

Qualify single-thread WASM under the actual Pages headers/CSP and mobile memory constraints; do not require custom cross-origin-isolation headers or a service worker workaround to make a promised beta path work. Capture all SDK fetches, worker creation and remote dependencies. Bind external artifact bytes where possible, assess CDN/protocol-updated keys and retain provenance. No broad `unsafe-eval`, wildcard network allowance or unreviewed remote executable script is a routine workaround. SDK upstream documentation is a test input, not proof that current GhostPay CSP/SDK pins work.

## 8. Acceptance and release gates

The [developer test matrix](DEVELOPMENT.md#4-qualification-matrix) is normative for proposed work. Minimum closure evidence is: one exact pinned protocol/asset; complete dependency/license disposition; local semantic parity; browser artifact/network capture; wrong-chain/code/permission/replay tests; crash/reorg/unknown-outcome tests; fresh-browser independent backup recovery; measured resource budgets; fee/consent/localization/accessibility review; independent security review of exact runtime and contracts; required exact-head CI; legitimate integration ownership.

Open decisions remain blocking:

| Decision | Owner/evidence needed | Default |
| --- | --- | --- |
| CT-D1 Protocol/asset, source and deployed version | Protocol ADR + threat/availability assessment | CT-1 unavailable |
| CT-D2 License/patent/third-party provenance | File and artifact notices + owner disposition; no blanket testnet exemption | No newly copied/imported code |
| CT-D3 KMS/operator failure and independent exit acceptance | Demonstrated recovery limits and asset eligibility | No wrap/deposit |
| CT-D4 SDK transport/CSP/mobile support | Exact artifact captures/measurements | No required-private claim |
| CT-D5 Vault key role, backup and rollback strategy | P05/P06 owner agreement + restore evidence | No settlement persistence integration |
| PH-D1 Mode/version/service and bounded authority | P09/P02/P06/FEE01 accepted contract | No sponsored authorization |
| PH-D2 7702 persistent delegation vs P09 authority restriction | Explicit accepted design, clearing/recovery behavior | PH-3 unavailable |
| PH-D3 PH-4 simulation and aggregate liability | Counterfactual/bundler and deposit-loss qualification | No paymaster signing |
| PH-D4 Pricing, limits, fee recipient and sponsor operator | Owner-approved fee/service policy | No paid service |

“Specification complete” means the design and its unresolved decisions are explicit. It does not mean these gates have passed or that the feature is ready for funds.
