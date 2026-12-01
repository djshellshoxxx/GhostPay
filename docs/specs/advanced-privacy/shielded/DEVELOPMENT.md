# Shielded route developer implementation specification

Baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883`, 2026-12-01. Proposed tasks below are **not implemented or tested by this documentation change**. They implement [SP2 requirements](ENGINEERING.md); consult [research pins](RESEARCH.md) before any dependency change. One feature target at a time; parallel workers may review or qualify disjoint parts of that target.

## Recovery before rebuilding

Freshly read on 2026-12-01:

| Existing work | Exact head | Use |
| --- | --- | --- |
| [#816](https://github.com/djshellshoxxx/GhostPay/pull/816) browser proving and encrypted recovery consolidation | `53682bf34a0da7c3caaba217d8bd701659b9ddf0` | Primary implementation candidate; compare complete diff to then-current main and donor heads |
| [#817](https://github.com/djshellshoxxx/GhostPay/pull/817) refuse already-spent change authority | `0607a4255246ea8dbbb4dd5b5cdeaf6e5fe8f963` | Child of #816; preserve regression while qualifying recovery lineage |
| [#799](https://github.com/djshellshoxxx/GhostPay/pull/799) cancellable browser workers | `339b9c5077a1e6d0e1c45d636999112e8a802224` | Donor comparison; do not stack a duplicate worker implementation over #816 |

All were open when read; this is metadata, not code review, current CI approval or merge authority. Acquire a narrow path claim from the integration coordinator before touching these files. Review any additional browser fixture/oracle PRs referenced by those heads and their tests; do not import unrelated stopped-feature changes. Update this table after integration so the next developer starts at the actual baseline.

## Existing contracts to preserve

| Owning paths | Current API / invariant | Change policy |
| --- | --- | --- |
| `packages/pool-circuits/INTERFACE.md`, `circuits/{withdraw,commitment,merkleTree}.circom` | Frozen public-signal order, BN254 field/range rules, LeanIMT witness layout | No alteration in browser/recovery repair; a circuit change requires a new version and ceremony/verifier qualification |
| `packages/pool-sdk/src/notes.ts`, `inputs.ts`, `withdrawal.ts`, `wire.ts` | Versioned seed derivation; `contextOf` ABI encoding; expected signals and Solidity conversion | Preserve golden vectors and all old backup derivations |
| `packages/pool-sdk/src/{sync,recover,store,flows}.ts` | Event mirror, derivation scan, encrypted note/seed format, withdrawal plan | Extend via versioned metadata and explicit completeness; preserve valid v1 import |
| `packages/pool-prover/src/{prover,worker}.ts` | `ProverArtifacts`, `ProveRequest`, `ProveResult`, `handleWorkerRequest` | Reuse donor browser exports/client if accepted; retain Node tools through separate entry point |
| `packages/pool-contracts/src/GhostPayShieldedPool.sol` | Context includes entire withdrawal and SCOPE; shared spent-nullifier set; depositor-only ragequit | No deployment/contract edit in this task; test current contract as oracle |
| `packages/external-pools/src/{types,planner,vault,recovery}.ts` | Explicit route, `ExternalPoolAdapter`, encrypted vault and incomplete-scope handling | Never substitute one route/protocol behind an existing note's identity |
| `packages/external-pools-railgun/src/types.ts` | `RailgunWalletPort` is injected, real SDK glue absent | Real glue is a later independently gated feature, not a mock replacement in an end-to-end test |

Paths are repository-relative. Proposed new files below are candidate names; rename to accepted donor equivalents when they already implement the same contract. Do not duplicate APIs to match this document's spelling.

## Task graph and review units

`SP-D0 -> SP-D1 -> SP-D2 -> SP-D3 -> SP-D4 -> SP-D5 -> SP-D6` is the native route sequence. `EP-D1` starts only after native accounting/recovery qualification; `EP-D2` remains a separate later route. Evidence review and deterministic fixture design may run in parallel; value-moving implementation integration remains sequential.

### SP-D0 — freeze the recovered baseline

Files: existing PR-owned code, this research addendum and an implementation-specific handoff/claim (new owner). Produce an exact changed-path map with accepted donor commit, superseded overlap, schema delta, tests and unresolved findings. Read current main `AGENTS.md`, stop directive, active claims and integration lease. Re-run affected donor tests rather than inheriting their prose claims. Exit when one coherent browser/recovery candidate is source-pinned and there is a single owner for each changed runtime path.

### SP-D1 — browser-safe prover boundary

Candidate paths: `packages/pool-prover/src/browser.ts`, `browser-client.ts`, existing `worker.ts`, `prover.ts`, package `exports`, plus package tests. Recover exact donor equivalents first.

Requirements: browser import graph contains no reachable Node builtins, ambient `Buffer`, CLI startup or network activity at module import; dynamic loading remains lazy. Artifact loader accepts only manifest-approved URLs through injected transport, enforces status/redirect policy and declared/actual byte limits, verifies digests and rejects mismatches before wasm execution. Pin vkey together with wasm/zkey. Validate all worker requests and response identifiers; cap input shape before allocation; one proof per client. Never send raw engine errors to UI.

Worker client lifecycle: allocate request ID + generation -> install listeners -> dispatch -> settle exactly once -> remove listeners -> terminate. Abort before dispatch allocates no worker; abort during download/proof terminates it; late responses or worker errors after close are ignored. Lock invalidates all generations and rejects local work. Termination does not cancel an already submitted transaction.

Acceptance: real browser proves fixture and verifies it; fake engine tests exercise error/cancel races without being counted as real proving. A malicious worker result with correct shape but changed signal fails. A clean static Pages subpath build loads artifact URLs without enabling remote-script or unsafe CSP exceptions. Verify single-thread/witness options against installed `snarkjs@0.7.6` source; do not assume Context7 examples apply to every version.

### SP-D2 — durable note reservation and bounded import

Candidate paths: `pool-sdk/src/store.ts`, new `intent-store.ts`, `reservation.test.ts`, `store.bounds.test.ts`; the proposed intent store is an adapter over the accepted existing transactional vault/journal, not a second vault, cipher or independent key hierarchy. Agree transaction semantics with that owner first. Apply explicit maximum input bytes, record counts, KDF bounds, IV/salt lengths, integer/index ranges and authenticated schema at the existing import boundary. Preserve valid native note-store v1 reads; any necessary record-schema extension is a separate copy-on-write migration within the accepted vault, with old backup/decoder retained until verified restore. Never auto-rewrite the only backup.

Proposed storage port, semantics rather than final public API:

```ts
// Conceptual types inherited from COMMON.md and COMPOSITION.md, not runtime imports.
interface ShieldedCapability extends CapabilityDescriptorV1 {
  readonly moduleId: 'P14' | 'P15';
}
interface PendingIntent extends ReviewedOperationV1 {
  readonly intentId: string;
  readonly scope: string;
}
interface IntentStore {
  reserve(ctx: OperationContext, expectedRevision: number, intent: PendingIntent):
    Promise<{ revision: number; changeIndex: number }>;
  update(ctx: OperationContext, intentId: string, expectedRevision: number, patch: IntentPatch): Promise<number>;
  readScope(ctx: OperationContext, scope: string): Promise<ScopeSnapshot>;
}
```

`reserve` atomically advances a monotonic index and records intent, or fails without mutation. `PendingIntent`/`IntentPatch` are proposed internal adapters carrying the method-specific fields in ENGINEERING.md, not a second authorization schema or existing exported symbols. Reuse [COMMON.md](../../../future/modules/COMMON.md) `OperationContext` and `CapabilityDescriptorV1` plus [COMPOSITION.md](../COMPOSITION.md) `ReviewedOperationV1`; capability evidence and reviewed intent digests must match the execution context. COMMON's numeric session epoch remains authoritative: if a composition adapter carries its textual semantic representation, use a checked canonical decimal round trip within the safe-integer bound, never an unchecked cast or independently incremented epoch. Do not persist live context, `AbortSignal` or secret handles. Stale revisions/epochs fail closed before and after awaits. Fencing tokens persist across tab ownership changes; Web Locks alone is insufficient when unavailable. Decide an IndexedDB transaction implementation or equivalent durable single-writer mechanism before feature wiring; absence of safe durability means capability unavailable. Local fencing cannot exclude another restored browser/device. Do not invent a home-grown distributed lock.

Acceptance: two tabs racing from the same revision produce one successful reservation; crash before/after every storage await leaves recoverable state. Partial, zero-value and failed-plan changes never reuse indices while authoritative durable reservations remain intact. After a stale/ambiguous restore, all new allocation remains disabled, including change allocation; neither a rescan nor a snapshot's high-water mark proves abandoned off-chain reservations absent. Test two independently restored copies: they cannot become eligible for new allocation from local locks or identical restored revisions. Closing this gate requires an accepted nonreuse policy with separate qualification. Wrong passphrase, oversized KDF, non-integer index, negative/out-of-field amount, truncated/corrupt record and valid authenticated but invalid schema all reject within bounded resources. JS zeroization claims remain qualified.

### SP-D3 — canonical sync and complete reconstruction

Paths: `pool-sdk/src/sync.ts`, `recover.ts`, their tests and fixtures. Recover #817 first. Extend the RPC/checkpoint port with block hash/parent information; include backward-compatible serialization. A trusted deployment identity anchors genesis/initial checkpoint. Resume verifies hash, finds common ancestor or starts an explicitly bounded complete rescan. Request chunks advance only after successful validation; interrupted ranges do not advance completeness. Detect duplicate/conflicting logs and inconsistent provider head.

Return reconstruction status with notes, reserved high-water mark where independently available, scanned index/range, verified checkpoint and incomplete reasons. The existing numeric `maxIndex=200` is a resource limit, not evidence of an unused next index. Preserve already consumed zero-change indices. Match change commitments to parent value/label, verify the child's own spent status and terminate cycles/duplicates within explicit work limits. Reject forged/malformed event collections before treating a note as spendable. Unknown completeness blocks deposit allocation and new spend plans; recovery tooling may extend a user-approved bounded scan. Even a complete canonical rescan cannot recover abandoned off-chain reservations or prove another restored copy inactive: stale/ambiguous restores stay recovery-only with new index allocation disabled pending the separately accepted policy.

Acceptance: fixture lineage `deposit(100) -> withdraw(30), change70 -> withdraw(20), change50 -> withdraw(50), zeroChange` yields spent ancestors, no spendable zero leaf and no index reuse. Repeat with second independent deposit, shuffled/duplicate logs, spent intermediate authority and spent final change. Reorg each boundary; clear app storage and reconstruct same canonical live set. A withheld/missing event or scan cap produces incomplete status rather than success. No mainnet or third-party attack testing.

### SP-D4 — orchestrated spend and reconciliation

Paths: `pool-sdk/src/flows.ts`, `relayerClient.ts` plus a narrowly scoped orchestration adapter; no broad `Pay.tsx` edits before claim/review. Build frozen intent from integer amount, recipient, quote, context, chain/pool and manifest revision. Reserve before proof/sign/submit; recheck consent and epoch after each await, including failure/reconciliation branches. Call existing `prepareWithdrawal`, compare **all** expected signals and verify pinned proof before disclosure. Recheck canonical root and nullifier immediately before submit. Never mutate recipient/fee or regenerate proof as an invisible retry.

Classify errors into local validation, capability, consent revoked, locked, artifact integrity, proof failure, stale chain/root, already spent, quote expired, user rejected, transport-before-send, broadcast unknown, observed revert and recovery incomplete. Map raw provider errors to these codes with sanitized messages. Retry matrix: only local reads/proving without new disclosure may repeat under unchanged consent; changes to quote/provider/submitter require updated review. A `timeout` after dispatch always becomes unknown until canonical reconciliation proves otherwise.

Acceptance: deterministic fake clock/transport schedules plus local-chain lost-response test prove exactly-once invoice credit; competing tabs cannot spend one note twice; lock after quote/proof/start-of-submit blocks future unauthorized calls but truthfully displays any transaction already dispatched. RPC receipt checks route through the same approved transport as initial reads. Source review of the existing pipeline consent audit must inform integration; a planner's validation does not establish executor consent.

### SP-D5 — encrypted independent recovery and privacy UX

Paths: accepted donor recovery export/client paths; existing `pool-sdk/src/store.ts`, `recover.ts`; app entry component only after narrow owner agreement. Present actual key roles and backup dependencies. User must prove a backup can be reopened and show independent recovery instructions before first deposit; this does not imply automatic upload/sync. Public emergency exit is a separate explicit action with recipient/public linkage/gas disclosures; never auto-trigger it on a relayer timeout. Keep depositor signer references while any note lineage requires them.

Acceptance: fresh browser profile, all app storage removed, restore exported bundle using separate approved public event/RPC source and reconstruct every live change. Exercise native public ragequit using original signer plus genuine proof with operator services denied. A normal local-chain withdrawal allocating change is tested only after the accepted restore/nonreuse policy establishes eligibility; otherwise verify the recovery-only gate and provide the reviewed existing-note emergency path with no new derivation. Failure remains recoverable/unknown with precise missing prerequisites. Test offline artifact package, stale backup after abandoned off-chain reservation, two independently restored copies, wrong seed/chain/pool, incomplete ranges and signer unavailable. No secrets in screenshot artifacts or committed fixtures.

### SP-D6 — native route qualification and default-off integration

Paths: `privacy-profiles` capability data and pipeline drivers **only after** their owners' consent/review, specific app route/config binding, narrow e2e and artifact guards. Capability starts `unavailable` until all G0–G5 evidence matches exact code/artifacts. A profile label does not activate a driver. Preserve existing direct payment behavior and archived-module dormancy; no new default route. Keep pool SDK/prover out of the default beta bundle unless an approved static build explicitly includes a qualified experimental capability.

Acceptance: full non-publishing Pages artifact validation, feature-specific unit/integration/regression suites, local real-proof E2E, independent audit, user-visible limitation copy/accessibility, selected mobile/Tor/browser matrix. Stop/lock/background/resume on every stage. Any failed gate leaves capability disabled and preserves note recovery paths. Integrate only with exact-head CI and actual lease ownership; no force push or check bypass.

### EP-D1 — qualify the existing Privacy Pools v1-style adapter separately

Paths: `external-pools-privacypools/src/{adapter,state,sdk-crypto,relayer,abi}.ts`, `external-pools/src/{manifest-data,recovery,vault}.ts` and dedicated tests. Pin exact upstream source/tarball integrity, compatible deployment/implementation/code hashes, artifact set, ASP and relayer protocols. Do not use current v2 documentation as a v1 API reference. Preserve adapter schema and note route identity. Unsupported/unverified deployment has `unknown` health and refuses entry.

Before enabling: resolve full transitive license closure; inspect exact emitted browser SDK and its endpoint use; ensure every upstream fetch is injectable/blocked by policy. Separate software account reconstruction from “no notes” outcomes; test incomplete scope status after persist/reopen. Validate receipt emitter, tx intent, credited amount, fee and scope; a decoded event alone is insufficient. Keep full-note-only capability explicit. Genuine local proof + native and ERC20 adapter E2E are required, with transfer-tax/rebasing assets rejected unless independently supported. Demonstrate original-depositor emergency exit after deleting caches and denying ASP/relayer/indexer access.

### EP-D2 — implement RAILGUN glue only after feasibility decision

Candidate new files: `external-pools-railgun/src/wallet-port.browser.ts`, `engine-worker.ts`, `artifact-store.ts`, `encrypted-db.ts`, `broadcaster.ts`; scope each package addition separately. Choose exact versions from inspected manifests/releases, not old prose. Inspect `postinstall`, transitive licenses, wasm/native branches, GraphQL/quick-sync defaults, PPOI endpoints and broadcaster discovery. Browser example logging defaults are unsafe to copy unchanged.

Map each `RailgunWalletPort` method to a reviewed upstream symbol at a pinned release; record exact signature, errors and network effects. Confirm root entropy/mnemonic/shield-key derivation and recoverability across wallet implementations. Do not call a post-shield `ownsShield` check preventive: funds have already moved; validate intended recipient keys before approval. Carry provider quote expiry/commitment through the port; the current local 60-second window is not authoritative. Persist PPOI balance bucket, incomplete engine scan and version/migration identity without relabeling pending/blocked funds as spendable.

The critical exit test uses only exported keys, verified artifacts and independent chain data while quick-sync/PPOI/broadcaster services are denied. If a private or public exit still depends on unavailable services, document the exact liveness dependency and block new entry rather than promising operator independence. A self-broadcast transaction is publicly associated with its gas-paying address. This track remains gated until real browser/resource/storage and complete proof/contract tests succeed. A fabricated port or populated fixture is insufficient.

## Test and fuzz specification

### PF-D1–D3 — private fee output implementation gates

These are a separate later feature after a selected P14 provider; they do not authorize edits to existing fee policy or deployment. Preserve P17's `PrivateFeeProvider.prepare/verify/capability` contract and FEE01's sole authority over accepted quotes. Candidate new paths, **not existing modules**: `packages/private-fee-outputs/src/{types,quote-binding,provider,verify}.ts` with narrow tests. First inspect the future catalog's common contracts and accepted fee-policy branch; do not create a competing quote schema by guesswork.

**PF-D1, design/fixtures (ready for isolated specification work):** produce a protocol capability matrix for private recipient output, public/private input shape, per-asset conservation, output encryption/authentication, replay/nullifiers, exact quote binding and independent recovery. Specify canonical serialization/test vectors for an accepted quote and operation binding without choosing a new hash/commitment scheme. Record whether the protocol already provides those commitments; reject any unsupported field binding. Review tiny-fee guessing and later public redemption. Exit artifact: approved ADR, independent vectors and explicit protocol limits; no runtime feature enabled.

**PF-D2, local adapter (blocked on PF-D1 and fee-policy decision):** implement only an adapter to the reviewed protocol's existing proof/output APIs. Keep fee keys separate from customer keys. Validate exact amount/asset/recipient policy; zero fee emits no output. Bind the same accepted quote to proof and executed settlement, using the protocol's reviewed domain separation. Native `pool-sdk` currently has no suitable confidential fee output; return unavailable rather than reusing `relayerFee`. Add independent model tests for wrong asset/amount/recipient, omitted/extra output, overflow/rounding, zero fee, repeated authorization, expired key/policy and altered proof context.

**PF-D3, qualification (blocked on real provider):** execute genuine local proof/settlement with principal/change/fee outputs; restore both customer and publisher outputs from their separate backups; prove publisher keys cannot access customer fixtures. Crash and reorg every stage and verify no duplicate fee credit. Measure public shape/timing and redemption leakage; document operator correlation even when amounts are private. Independent crypto/contract/client review and owner-approved exact fee policy are required before activation. No contract extension, fee rate or recipient is supplied by this document.

| Layer | Required cases / oracle |
| --- | --- |
| Cryptographic interface | All 9 withdrawal signals independently mutated; 4 commitment signals; field `P-1/P`, value `0/1/2^128-1/2^128`; Merkle depth `0/1/31/32/33`; odd tree widths, absent siblings, wrong true index; forged known-answer inputs rejected by real verifier |
| Accounting model | Bounded property sequences deposit/partial/full/ragequit/reorg; model conservation `sum(initial deposits) = canonical withdrawals + canonical live balances` with fees separated; no negative or duplicate live authority; zero leaves consume indices |
| Storage/import | Invalid JSON/base64/schema/KDF/bounds; authenticated bad records; stale backup/revisions; interrupted write/export/import; quota exceeded, private mode and IndexedDB eviction |
| Concurrency | Two tabs reserve/prove/submit; stale worker callback after lock, user switch, chain switch, teardown, timed-out quote and cancellation; old run cannot mutate new vault/session |
| RPC/adapter | Out-of-order/duplicate/missing/conflicting logs, wrong emitter/chain/code, deep reorg, stale known root, provider range cap, blacklisted asset, wrong fee/credit, token receiver failure |
| Network privacy | Canary secrets plus request capture for artifact/ASP/quote/submit/reconcile; fail-closed transport; redirects/provider fallback; none/direct explicit controls; zero unexpected endpoints |
| Browser/E2E | Genuine proof and contract execution; Pages subpath+CSP; cold/warm cache; Chromium/Firefox/WebKit; mobile memory pressure; background freeze/tab close; selected Tor Browser unsupported settings reported honestly |

Use seeded, bounded synthetic fuzzing first; record seed, operation count, wall time, maximum resources and minimized failures. Increase budgets only after stable targeted runs and resource measurement; no live-service load or third-party attack. Keep model oracle independent of implementation code. Save failing seeds as regression fixtures without spending keys. Separate mocked, real-proof, real-browser and local-chain evidence in the report; skipped optional proof tests are not passes.

## Commands and evidence contract

Inspect package scripts at the accepted head before execution. Expected native qualification includes `npm run typecheck -w @ghostpay/pool-sdk`, package lint/build/test for `pool-sdk` and `pool-prover`, corresponding circuits tests/build/check-verifiers, and `forge test` in `packages/pool-contracts` with its real-proof fixtures/toolchain configured. Adapter qualification includes both shared `external-pools` and the specific adapter; run anvil integration only with its documented explicit environment. Never relax tests or skip gates to make a donor green.

The final ledger records base/head/artifact hashes, exact commands/tool versions, passed/failed/skipped counts, fuzz seeds/budgets, device/browser versions and resource measurements, audit scope/findings, migration/recovery exercises, CI URLs and integration owner. No such runtime command or audit was executed for these research documents. Open protocol/ceremony/license/deployment/performance decisions remain gates, not a reason to mark runtime functionality complete.
