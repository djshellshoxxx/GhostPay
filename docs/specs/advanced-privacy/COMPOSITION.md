# Privacy composition: engineering and developer contract

Status: proposed integration addendum, 2026-12-01. Source baseline `0934ea094cb1db90293b74d2d1e9d9324e09a883`. Inherits [COMMON.md](../../future/modules/COMMON.md), canonical [spec 18](../18-stealth-keypair-export.md), and owner exclusions. API sketches below are requirements for adapters, not existing exports. No runtime, contract, deployment or setting is changed here.

## Existing implementation and concrete gaps

The imported [chaining spec](../../remote/privacy-specs/chaining.md) is materially more advanced than its “not built” header suggests: `packages/privacy-pipeline/src/` already has types, step catalog, validation, profiles, planner, reducer, serializer and an injected-port executor. `privacy-profiles/src/rules.ts` already encodes method incompatibilities. Preserve these and their requirement IDs rather than fork them into a second orchestrator.

`StepDriver` in `ports.ts` already supplies quote/prepare/submit/reconcile/outputs/emergencyExits. `HoldingRef` is an opaque reference, not a secret. `PipelineStore` is injected: the caller owns authenticated encryption. `serializeRun()` produces JSON; its name and `SealedRun` type do not encrypt the body. Lineage identifiers, holdings, transaction/job references, selected providers, timestamps and linkage metadata are sensitive even when they contain no secret scalars.

Source-level qualification candidates, not newly executed exploit findings:

- `executor.ts` asks CP-5 before in-flight reconciliation in `resume()`, while `start`/`advance`/`abort` and submission-error reconciliation need the same disclosure invariant verified. A neighboring worker has also identified this path family; coordinate before any repair.
- `quoteAndSimulate()` calls injected `quote` and `prepare`. The planner being pure does not make those driver calls local or harmless. Drivers must declare network purposes and meet consent before any external call.
- `sanitizePipeline()` uses defaults for missing/invalid layer values. That may be suitable for a preference import but cannot authorize a degraded persisted execution plan. Persisted security policy needs strict decoding and comparison with authenticated original policy.
- An in-process per-run lock is not cross-tab exclusion or durable intent idempotency. A signed/broadcast effect may happen before the response or next local save. Driver reconciliation must close that uncertainty without assuming the transaction failed.

These observations require regression reproduction and independent review before being reported as fixed. No source or behavior was modified in this documentation task.

## Threat and trust model

Protect local keys, private invoice/history/note linkage and exact authorized fund movement against malformed peer/provider data, stale quotes, hostile or inconsistent RPC/indexers, service refusal, crash/reload, tab concurrency, lock/profile changes and honest user mistakes. Assume that a fully compromised active origin/browser can observe plaintext used there. WebCrypto, workers, CSP, passkeys and local encryption cannot remove that assumption.

Describe protection per observer: public chain, wallet, RPC, indexer, relayer/sponsor, association provider/decryption service, host/CDN, link recipient and local-device user. An enabled capability is neither proof of noncollusion nor a quantitative anonymity guarantee. Combining methods accumulates dependencies and leaks; assess the composite transcript rather than summing privacy scores. Unsupported evidence is unknown, not safe.

## Normative acceptance contracts

| ID | Requirement | Required observable oracle |
| --- | --- | --- |
| C01 | Capability claims bind protocol/version, approved chain/asset, environment and qualification evidence. Mock/cleartext modes cannot satisfy a private capability. | A fake driver with only a matching name is unavailable; an evidence/version mismatch blocks prepare and sign. |
| C02 | Consent binds the exact plan, recipient/asset/fees, network purposes, provider identities, trust changes, disclosure revision and session/profile epoch. | Change each field after approval; old approval authorizes zero calls/signatures. |
| C03 | Check consent before every external path, including quote, health, simulation, prepare, reconciliation, abort, recovery and errors. No silent direct fallback. | Instrument every port; decline/missing/stale consent produces zero newly authorized external calls. |
| C04 | Authenticate sensitive durable state; restore it atomically with its referenced recovery data. A cursor is a hint, never proof of completeness. | Tamper/reorder/truncate/import a wrong-domain record; reject without deleting old records or advancing trusted cursors. |
| C05 | Unknown submission remains unknown/pending until canonical, method-specific evidence resolves it. Local retry counters cannot prove absence. | Broadcast succeeds then response is lost; restart performs no duplicate payment/charge and exposes recovery options. |
| C06 | Preserve per-asset exact conservation, intent binding and output ownership through fan-out/change. No implicit join/consolidation. | Every step has an accounting oracle and output ownership check; wrong asset, fee, amount, change or destination rejects. |
| C07 | Lock/cancel/profile switch invalidates operation epochs, pending signature grants, plaintext views and late results. Cancel cannot undo broadcast. | Resolve each deferred operation after revocation; zero stale renders/saves/signatures, while an existing submitted intent remains recoverable. |
| C08 | Recovery is available without a GhostPay account, publisher server, original browser database or optional operator. Distinguish cryptographic control from protocol liveness. | Fresh-device drill inventories needed secrets, public artifacts and chain data, and demonstrates the permitted exit or records a blocking dependency. |
| C09 | Rollback keeps parsers and exits needed for previously created holdings. Stopping new actions never deletes recovery material. | Disable/rollback build after partial execution; existing holdings still export/reconcile/exit within their accepted protocol assumptions. |

## Proposed operation and evidence adapter

Reuse `OperationContext` and `CapabilityDescriptorV1` from COMMON.md. Introduce no runtime package until an owning slice needs it. Map equivalent fields to existing types where possible.

```ts
// Proposed semantic fields; not an exported or cryptographically specified wire format.
interface PrivacyEvidenceRefV1 {
  schema: 'ghostpay.privacy-evidence/v1';
  protocolId: string;
  protocolVersion: string;
  sourceCommit: string;
  qualificationDigest: string;
  chainId: string;
  assetId: string;
  environments: readonly ('browser' | 'tor-browser')[];
  mode: 'fixture-only' | 'testnet' | 'qualified';
}
interface ReviewedOperationV1 {
  planDigest: string;
  disclosureDigest: string;
  capabilityDigest: string;
  profileEpoch: string;
  sessionEpoch: number;
  purposes: readonly string[];
  providerPolicyDigest: string;
  expiresAtMs: number;
}
```

These references authenticate no service by themselves. The app chooses a reviewed capability manifest through its release policy; an untrusted provider cannot nominate its own verification key or qualification record. Digest encoding, domain/version and canonical field semantics must be specified before a new persisted format is implemented; prefer existing reviewed format/canonicalization functions. No new cryptographic construction is specified by this sketch.

`sessionEpoch` maps to COMMON.md's `OperationContext.sessionEpoch` number; it is not a separately serialized string epoch. Local numeric epochs and `expiresAtMs` must be finite nonnegative safe integers, with milliseconds explicitly distinguished from protocol seconds; reject overflow, fractions, NaN and Infinity before work. Persist through the owning existing format's canonical encoding, not a second implied wire format. `profileEpoch` is an opaque profile-revision identifier whose mapping must be specified by the state owner before persistence; never derive it from private labels.

Grant scope is the narrowest operation/purpose/provider needed. A scope change requires renewed review. Local-only preview requires zero egress; externally assisted quote/simulation must be explicitly labeled before it starts. Consent is a local capability, distinct from a wallet signature and distinct from a fee-service entitlement. None substitutes for another.

## Execution, journaling and recovery

Retain the current reducer states in `machine.ts`; adapt method-specific states rather than discard them. The following boundaries must be observable and durable:

| Boundary | Durable prerequisite | Recovery behavior |
| --- | --- | --- |
| Draft → reviewed | Strictly decoded plan, current capabilities, exact disclosure | Revalidate on any plan/provider/session/economics change. |
| Reviewed → preparing | Valid scoped grant; authenticated recovery prerequisites available | Preparation must not strand value or silently persist witnesses. |
| Preparing → signing | Frozen canonical intent; durable intent identity/reservation; fresh chain/expiry/fee checks | A crash after a signature may be ambiguous even before a transaction hash is known. |
| Signing → submitted | Exact approved payload; method-specific submission rules | Persist returned public ref when available; an exception does not prove nonbroadcast. |
| Submitted → reconciled | Canonical block/hash/receipt or protocol evidence; finality policy | Pending/unknown/reorged must not be credited or duplicated. |
| Reconciled → outputs committed | Consistent input-spent and all owned outputs/change with recovery metadata | Atomic database transaction or recoverable journal boundary; never erase old spend secrets first. |
| Any stage → locked/cancelled | Epoch revocation and narrow status record | Stop new work; retain pending effect identity and safe recovery/export paths. |

Use durable compare-and-swap or an existing transactional vault journal for cross-tab ownership. Record a fencing token/generation with writes; stale owners cannot commit. Web Locks can coordinate a live supported browser but are not the sole persistence oracle. External methods still require nonce/nullifier/intent reconciliation; a browser lock alone cannot promise exactly-once network execution.

For each method, define how “not started” is proven and what evidence can be incomplete. Quorum agreement can share a compromised upstream. An indexer missing a transaction does not prove absence. Old backups may miss change or recent derivation indices: rescan/reconciliation must recover them or conservatively keep the holding unavailable. Do not build an infinite-retry loop over unknown submission.

Recovery inventory per holding must list: secret material, derivation range and gap policy, encrypted note/change data, protocol/circuit/key version, asset/chain/contracts, public artifact hashes and where independently obtainable, canonical scan starting point, current ambiguous intents, spent/nullifier evidence, exported format, decoder compatibility, and operator-dependent exits. Keep credentials/private endpoint URLs out of exports by default. Recovering a key does not itself prove a balance, a complete scan or an executable exit.

An old backup plus canonical chain scan cannot reconstruct unused indices/reservations created off-chain after the backup, or exclude a second restored writer. Therefore a stale/ambiguous restore is recovery-only: do not allocate new deterministic identities/notes from that namespace until an accepted allocation/restore policy establishes nonreuse. A local high-water counter, rewind window or larger arbitrary gap limit alone is insufficient. Preserve the ability to recover existing holdings while this decision is unresolved.

## Compatibility and data migration

Keep confidential holdings, native pool notes, external pool notes, ordinary ERC-20 and Bitcoin UTXOs typed separately. Preserve existing incompatibility rules for confidential/pool/hops/sponsored payer/amount shaping. A named preset is UI shorthand for a validated plan, never an authorization or evidence source. Unknown step/parameter/protocol/version rejects for execution.

Separate preference sanitization from execution decoding. Preferences may offer an explicit repair preview; imported in-flight runs must retain their authenticated security policy or refuse execution. A newer policy that rejects an old run must offer export and a separately reviewed recovery-only path; never reinterpret its holdings as ordinary funds.

Version schema, rule set and driver protocol independently. Migration is copy-on-write: decode old → validate all inputs → stage new encrypted records → verify round trip → atomically publish revision. Preserve rollback data until the user has a verified independent backup and no pending reference needs it. Unknown versions open read-only/export or return unsupported; do not guess.

## Developer work packages and dependencies

All paths below are current files unless explicitly marked proposed. Tests are planned, not run by this research.

| Slice | Owned implementation/test surface | Prerequisites and exit criteria |
| --- | --- | --- |
| CP-A source reconciliation | `privacy-pipeline/src/{ports,executor,machine,serialize,types}.ts`, existing tests; active donor ledgers | First reproduce consent, parser-policy and concurrency candidates independently; reuse a qualified donor where present. Record exact base/head and current active owner. |
| CP-B purpose-scoped call wrapper | Proposed tests beside `executor.test.ts`; narrow adapter around existing `StepDriver` | Table-drive all quote/health/prepare/submit/reconcile/outputs call sites, entry points and error branches; enforce C02/C03 without changing signing semantics. One owner for executor. |
| CP-C persistence adapter | Existing vault transaction/reconciliation APIs; proposed app adapter only after source review | Authenticated strict decode, CAS/fencing, recovery inventory, size caps, cross-tab races and crash injection meet C04–C09. No second vault format. |
| CP-D driver contract suite | Proposed shared test fixtures under the first driver package, not a generic runtime framework | Deterministic fault schedule exercises unknown submission, restart, wrong chain, quote drift, canonical reorg and output atomicity for each driver. |
| CP-E first shielded driver | Shielded track's exact file map; existing `StepDriver` interface | Native/external alternative selected; donor recovery complete; local fixture proves prepare/submit/reconcile/export/exit before any UI deposits. |
| CP-F app composition | Proposed adapter in `apps/web/src/lib/` plus one dormant view boundary | Core flows stay usable with every future provider unavailable. Real browser tests demonstrate static import boundaries, no Node/server bundle and truthful disclosure. |
| CP-G final qualification | Existing package scripts and exact artifact browser harness | Required CI, independent source/security review, fresh-device recovery, measured mobile/Tor budgets, approved release scope and legitimate merge coordination. |

Do CP-A before CP-B; CP-B/CP-C before CP-E/CP-F. Protocol research and CP-D fixture design can proceed alongside current core qualification. Implement and review one selected mechanism; avoid merging a large stack of optional mechanisms to obtain a first end-to-end test.

## Qualification and bounded stress/fuzz plan

Use existing test runners and property tooling; keep seed, count, timeout, source SHA, test command and failure corpus. Do not test against third-party/deployed systems. Tests must assert side-effect counts and exact state/accounting, not just a resolved promise.

| Campaign | Required properties |
| --- | --- |
| Consent call graph | Every entry point × driver method × accept/decline/stale/revoked × success/reject/late resolve; no unapproved request or signature. |
| Persistence fuzz | Bounded malformed JSON, unknown enum/version, duplicate/sparse/prototype-shaped fields, integer boundaries, oversized references, changed policy, wrong authenticated domain; no default-to-weaker execution. |
| Reducer model | Generate bounded valid/invalid transitions; terminal funds cannot disappear, signatures never occur while waiting, fan-out has no implicit join, unknown cannot become paid without evidence. |
| Crash matrix | Crash before/after each durable write, sign, broadcast response and output commit; replay yields no duplicate value/fee and preserves a recoverable pending intent. |
| Concurrency | Two tabs and stale fencing owner race on same input/note/nonce; at most one locally authorized active intent, canonical evidence decides finality. |
| Privacy trace | Instrument fetch/XHR/WebSocket/beacon/navigation/worker requests and wallet calls; inspect URL/body/error/export/console with synthetic canary secrets. Verify policy per purpose, including failure/retry. |
| Lifecycle/resource | Lock/cancel/unmount/profile switch at every await, background suspension, clock rollback/advance, storage quota/eviction, worker failure, memory/time budget exceedance. |
| Recovery/rollback | Empty browser, backup only, older backup, missing local journal, publisher unavailable, operator refusing, key/artifact version mismatch, reorg including output change. |

Proposed engineering targets: foreground cancel/lock should suppress new work within the next task turn; pure local planning should stay responsive and move expensive work off the UI thread; proof/scan jobs must have finite configured budgets and a cancel path. These are design goals, not measured performance claims. Each lane must record exact supported device/browser versions, input scale, network conditions, p50/p95/worst latency, peak memory measurement method and agreed limits before release. Tor timing/memory fingerprinting tradeoffs need specific review; do not tune privacy knobs using identifying hardware telemetry.

For a changed package run its manifest test/typecheck/lint/build commands, affected consumer integration tests, lean static build and emitted-artifact checks. Broaden to app-wide qualification after core feature closure, as the owner requested. No runtime test suite was executed for this documentation-only change.

## Decision register

| ID | Decision needed | Recommended preparation / owner | Safe unresolved state |
| --- | --- | --- | --- |
| D01 | Native shielded protocol vs a particular external pool/version | Protocol engineer + independent cryptographic reviewer; compare actual recovery/control/circuit semantics | No new deposit UI or proof/contract deployment |
| D02 | Reusable code license and build distribution obligations | Owner/legal license review after exact source/dependency audit | Reference research only; no copying or runtime dependency addition |
| D03 | Approved artifact/circuit/verifier manifests and ceremony evidence | Cryptographic/release reviewers, reproducible source-to-artifact checks | Fixture-only proving; no real-value security claim |
| D04 | Protocol-specific reorg finality and evidence completeness | Chain/recovery owner; canonical block-hash tests | Pending/unknown, no credit or duplicate retry |
| D05 | PIR/OHTTP/transport service availability and independence | Owner approves any operator/hosted dependency separately; network reviewer verifies trust model | Existing user-selected baseline only; unavailable advanced mode |
| D06 | Maintained CT backend/version and decryption ACL/recovery model | CT/recovery/security reviewers | Dormant placeholder; no wrap/settlement activation |
| D07 | New proof statement/format/cryptography | Independent crypto review + interoperability vectors + accepted ADR | Existing honest checksum receipts; unsupported advanced claim |
| D08 | Supported mobile/Tor browser resource envelope | Reproducible benchmark + UX/accessibility reviewer | Oversize/unsupported device declines capability; no remote witness fallback |
| D09 | New fee outputs/policy/recipient authorization | Owner approved fee authority, compatible qualified settlement | Preserve current fee math; future output unavailable |
| D10 | Future release/activation and scope | Owner after exact-head CI, recovery, security and release evidence | Default-off; current beta protections preserved |
| D11 | Payer method authority and aggregate sponsor liability | Resolve [PH-D1–PH-D4](confidential/ENGINEERING.md): PH-3 persistent delegation conflicts with later P09 authority restrictions; PH-4 aggregate liability needs an accepted accounting oracle | Conflicting/unqualified payer modes unavailable; no persistent-owner authority introduced |
| D12 | Deterministic allocation after stale backup or concurrent restore | Recovery/key owner selects a reviewed nonreuse policy; prove off-chain reservation handling and multi-writer limits | Recovery-only; no new allocation in ambiguous namespace |

Historical statements that legal questions were deferred do not select a license, authorize copying, approve a hosted dependency or qualify a financial protocol. Preserve prior owner decisions and record exactly which new decision is needed; avoid generic blocking disclaimers where a bounded local task is already safe and authorized.
