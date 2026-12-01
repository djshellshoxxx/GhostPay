# Confidential amounts and sponsorship: developer work packages

Baseline: GhostPay `0934ea094cb1db90293b74d2d1e9d9324e09a883`, inspected 2026-12-01. This is an implementation and qualification plan for [ENGINEERING.md](ENGINEERING.md), **not an instruction to enable, deploy, import a new dependency or change contracts now**. [RESEARCH.md](RESEARCH.md) records pinned inputs. Tests below are required future work unless explicitly described as source inspection; none was executed for this documentation task.

## 1. File and interface map

| Existing path from repository root | Reuse / constraint |
| --- | --- |
| `packages/confidential-amounts/src/types.ts` | `ConfidentialBackend`, `CtEncryptedInput`, `CtPayParams`, `CtTx`, scoped `StealthSigner`; encrypt/build/setOperator/userDecrypt/transfer/unwrap/finalize boundary |
| `packages/confidential-amounts/src/backends/zama.ts` | Zama session port and CT-1 adapter; testnet refusal remains mandatory |
| `packages/confidential-amounts/src/backends/zama-sdk.ts` | Lazy real SDK port; `MemoryStorage`, telemetry disabled; transport support must be verified on actual SDK |
| `packages/confidential-amounts/src/backends/cleartext.ts`, `ledger.ts` | Explicit no-privacy fixture; not evidence of actual coprocessor correctness |
| `packages/confidential-amounts/src/{manifest,metadata,payment,decrypt}.ts` | Manifest gates, handle codec, delivered-amount classification and owner-scoped decryption queue |
| `packages/confidential-amounts/src/future/p13/{asset,plan,gate,record,lifecycle,store,cipher,secret}.ts` | Existing unexported P13 planning, disclosure-bound gate, encrypted CAS records, epoch handling; do not duplicate |
| `packages/confidential-amounts/manifest/confidential.testnet.json` | Reviewed placeholder manifest; null hash/router/token entries cannot become eligibility |
| `packages/confidential-contracts/contracts/GhostPayConfidentialRouter.sol` | Testnet router prototype; allowed-token list and encrypted fee epoch semantics |
| `packages/confidential-contracts/contracts/GhostPayTestConfidentialToken.sol` | Local/testnet token prototype; no production deployment authorization |
| `packages/payer-sponsor/src/{index,modes,manifest,routerTargets,chainGuard}.ts` | Existing PH builders + Node-capable exports; create an approved browser boundary before consuming in web |
| `packages/payer-sponsor/src/{relay,eip7702,erc4337,freshWallet}/` | Protocol-specific existing builders; nonce/hash/delegation differences stay explicit |
| `packages/payer-sponsor/src/sponsor/{types,service,viemChain,http,wire,keys,log}.ts` | Retained service prototype, not a browser service or authorized operator program |
| `packages/payer-hiding-contracts/src/` | Existing relay/delegate/account/factory/paymaster and RouterCall validation; no rewrite from current ERC prose |
| `apps/web/src/lib/{txGuard,transactionOutcome,relayerClient}.ts` | Existing review, uncertain outcome and limited relayer behavior; coordinate their owners before later wiring |
| `apps/web/src/views/{Pay,CreateInvoice,Scan,Sweep}.tsx` | Future composition points only; no current confidential route inferred |

Paths containing brace notation above are grouped existing paths, not literal new filenames. Check ownership/current PR heads before any implementation slice. Preserve original exported protocols and schema parsing; new fields or entry points need explicit compatibility review.

## 2. Contracts to implement around existing source

P13 currently has `prepareConfidentialPlan`, `reviewPlan`, `authorizePlan` (refuses settlement), `cancelPlan`, `interpretEvidence`, `guarded`, and `ConfidentialRecordStore`. Keep the local fixture flow valid and keep settlement disabled while implementing evidence/transport/persistence in isolation. Design new ports in a dedicated internal file only after the common owner agrees on types; do not create circular package dependencies.

Proposed refinement, not a current export:

```ts
interface CtEvidencePort {
  inspectAttempt(
    ref: { operationId: string; planDigest: string; transactionRef: string },
    ctx: OperationContext,
  ): Promise<ModuleResult<{
    canonical: boolean;
    confirmations: number;
    receipt: 'missing' | 'success' | 'reverted';
    deliveredRef?: SecretHandle;
    evidenceDigest: string;
  }>>;
}
```

`transactionRef` resolves encrypted local evidence; it is not permission to read an address at an arbitrary provider. Implementation validates router/token/recipient/log origin and matches delivered net before invoking P13 interpretation. A provider's `canonical: true` is insufficient by assertion alone: the adapter must retain the actual canonical-block evidence and its confidence under P02. Stale results must be discarded before store/display; preserve an attempt needing later reconciliation.

The existing `ConfidentialBackend` omits an operation context/AbortSignal and its `CtTx` omits chain identity. Do not silently alter that public interface. Initially put context, chain, manifest and plan guards in an internal orchestration adapter and test liveness before/after every awaited call. An uncancellable SDK request can continue remotely; the adapter must suppress its late result, dispose sessions, and label cancellation accurately. A later interface version requires explicit consumer migration.

P09's proposed `GasServiceProvider` contract remains authoritative for quote/authorize/submit separation. Persist a pre-dispatch attempt under a single `(chain, account, nonce-domain)` lease. At dispatch, recheck consent/fee/manifest/quote/epoch/deadline against the reviewed digest. Do not represent `signing cancelled locally` as revoked remotely.

## 3. Ordered work packages

“Ready” below means a bounded engineering task can be assigned under a later implementation scope without an unresolved architectural choice. It does not waive path ownership, current owner instructions or CI. “Gated” names the missing decision/evidence. Build one milestone at a time; use parallel workers for its independent tests/review, not simultaneous protocol rewrites.

### CT-W0 — Baseline reconciliation and fixtures (ready as analysis/test design)

Read current manifests, lockfile and installed package metadata. Record exact SDK/core/plugin/host-contract/OZ/Hardhat/compiler versions and tarball integrity; compare current source comments with 3.7.1 and Hardhat 2.29.2 pins. Read all existing `*.test.ts`, browser harness and contracts deviation records before adding tests. Write a version compatibility table; separate retained source, mocked, real local, browser and public-testnet evidence. Acceptance: every proposed API/deployment assertion maps to immutable source and no previous test count is relabeled as a new run.

### CT-W1 — Local semantic equivalence (ready for a scoped qualification task)

Targets: `src/backends/ledger.ts`, `calldata.test.ts`, `payment.ts`, actual mock contracts/test harness. Add a differential harness passing the same generated wrap/pay/flush/unwrap actions to CT-M and Hardhat fhEVM mock, comparing authorized/actual gross/net/fees, failure and operator state. Start with semantic fixtures that would detect a zero-delivery receipt treated as paid or donation-sensitive accounting. Include ABI mismatch as a required failure rather than a skipped success. Keep test actions synthetic and bounded. Acceptance: no unexplained divergence; reproduce test seed, source pins and mock limitation in report. The test is not a proof of real KMS equivalence.

### CT-W2 — Deployment and SDK/browser qualification (gated CT-D1/D2/D4)

Targets: `manifest.ts`, `backends/zama-sdk.ts`, `browser/harness.ts`, `browser/run.mjs`, optional new internal runtime test. Use an agreed exact SDK version; assess moving from 3.7.1 to a reviewed release as a **separate** change with contract compatibility fixtures. Hash and verify every relevant runtime/artifact; fail on missing code or implementation drift. Run real initialization/encrypt/decrypt-permission denial/session teardown under emitted CSP with all outbound requests captured. Reject a fixture that only mocks SDK module loading as browser qualification. No public-network calls, deployment or funded signing without their separate authorization.

### CT-W3 — Evidence, uncertainty and reorg adapter (gated protocol/transport contract)

Proposed owned additions: `src/future/p13/evidence-port.ts` and its focused test after interface approval. Reuse `lifecycle.ts` interpretation; fetch bounded receipt/log/block evidence through policy; authenticate handle and selected owner's decryption; match exact output. Add canonical-to-reorg transition and stale epoch regressions before implementation. Commit regression tests first. Acceptance: all CT-Q evidence cases below; no balance change or event alone advances paid status; no unconsented reads in start/resume/cancel/error paths.

### CT-W4 — Recovery and vault integration (gated CT-D3/D5)

Targets by coordinated P05/P06 ownership: internal record/store/cipher adapter and existing vault export/import API; no new device-sync implementation. Derive/wrap the record key under the accepted profile/key-role design. Specify backup schema/migration, cap import before allocations and stage validation atomically. Restore on a fresh browser from backup without GhostPay-held secrets; verify key/asset/attempt/unwrap reconstruction and unknown outcomes. Simulate unavailable KMS and document exactly what can and cannot be recovered. Acceptance: restored read/reconcile/recovery works while new settlement is disabled; sole-copy data never removed automatically. Cross-session anti-rollback remains blocked until an accepted design exists; do not claim CAS solves it.

### CT-W5 — CT-2 alternative spike (gated source/license/provider ADR)

Do not create a production adapter yet. Use pinned `FhenixProtocol/cofhesdk` sources in an isolated evaluation workspace with lifecycle-safe cleanup. Verify `/web` imports, consuming-contract binding, batch handle/proof layout, ACP/session permissions, handle domains, unit ranges, expiry/revocation semantics, denied authorization, network endpoints and resource use. Compare with `ConfidentialBackend`: every method either has a verified native implementation or advertises unsupported. Do not transcode Zama handles or pretend Zama tokens operate on CoFHE. A proposed `confidential-amounts-fhenix` package is a future path, currently absent. Acceptance: a local synthetic encrypted round trip plus explicit compatibility/recovery matrix, or a documented no-go; no new chain or hosted dependency.

### CT-W6 — CT-3 alternative spike (gated accessible SDK source/license/attestation ADR)

Current accessible Lightning Rod is a template/DDK, not the complete audited protocol or evidence that current JS SDK source is public. Resolve exact package tarballs, per-file license and provenance; verify TEE attestation chain, code/config/version measurement, signer set, freshness/replay protection, session authorization and compromised/revoked attestation behavior. Inspect what the TEE/operator can see and how outage recovery works. Reject unverifiable attestation or missing implementation rather than emulate confidentiality with a cleartext API. A proposed `confidential-amounts-inco` package remains absent. Acceptance: independently reviewable trust/recovery design and bounded local fixtures; no implementation recommendation until source/licensing gaps close.

### PH-W0 — P09 contract, authority and service decision (gated PH-D1/D2/D4)

Reconcile the pinned P09 proposal with current PH contracts and requirements PHE-01..07. Choose one mode/version, provider, exact fee policy and recovery method. PH-3 is unavailable until the persistent delegation conflict is resolved. PH-4 is unavailable while counterfactual execution and aggregate liability remain unqualified. Acceptance: authority table states every signer/caller/asset owner and externally executable payload lifetime; approved quote schema and fee cap; no mainnet/address guesses.

### PH-W1 — Browser-only exports and quote parser (gated accepted P09 contract)

Targets: `packages/payer-sponsor/package.json`, separate proposed `src/browser.ts`, builder imports and focused artifact tests. Explicitly exclude sponsor/http/Node/private-key operator surfaces from the browser export. Test actual bundler resolution, not only `sideEffects: false`. Implement strict quote validation in the agreed adapter owner package: canonical decimal integers, bounded sizes, single unit convention, unknown-version rejection, intent/fee/service binding and earliest expiry. Keep old consumers unchanged. Acceptance: PH-Q parser/package tests below and static lean artifact excludes the still-disabled feature.

### PH-W2 — Single mode local qualification (gated PH-W0/W1)

PH-2 first candidate: bind permit owner/spender/domain/value to relay intent and decoded router fields; exact fee/allowance reset and entry-balance delta. PH-3 alternative: distinguish authorization nonce from payment nonce and self executor; verify persistent/cleared code and delegate state across failures/re-delegation. PH-4 alternative: pin v0.7 exact hash/layout, CREATE2 address, owner and EntryPoint; simulate account validation and inner calls before sponsor authorization and actual bundler acceptance. Preserve mode-specific tests; do not copy a broad upstream sample account with upgrade/module authority.

### PH-W3 — Liability and recovery qualification (gated PH-D3 and recovery contract)

Build bounded **local** scenarios where a signed authorization is submitted through a path other than the service, concurrent quotes exist, a service restarts, chain state changes, and execution fails. Account aggregate outstanding cost before issuing authorizations, not just after service-observed receipts; reconcile expiration/inclusion before releasing reservations. Exact design is an owner-reviewed operator concern, not an instruction to operate a service. Restore funded owner/account state on a fresh browser and demonstrate independent spending procedure without the sponsor. Acceptance: no unbounded unaccounted authorized liability within the modeled assumptions and truthful residual-risk statement.

### CT/PH-WFinal — UI, independent review and integration (gated all relevant work)

Only after feature-specific evidence is complete, coordinate web owners for minimal optional composition, exact review/disclosure/i18n/accessibility and default-off eligibility. No generic checkbox wraps or delegates automatically. Independent reviewer checks exact final commit, runtime graph, crypto/provider assumptions, recovery and artifact captures; required CI and legitimate merge ownership gate integration. Feature flags alone do not constitute qualification. Runtime implementation is a later task; this research does not modify these paths.

## 4. Qualification matrix

| ID | Synthetic/controlled scenario | Required result |
| --- | --- | --- |
| CT-Q01 | Wrong chain/mainnet, null hash/router, altered proxy implementation | Refuse before encryption/permission/signing; no background fallback |
| CT-Q02 | Gross 0, 1, 399, 400, 401, `2^64-1`, `2^64`; invalid decimals/rate | Exact accepted arithmetic or typed refusal; no truncation/overflow |
| CT-Q03 | Success receipt plus actual encrypted zero, wrong owner, wrong token/log/recipient | Never confirmed; unknown/unpaid reason, no automatic retry |
| CT-Q04 | Same input script through CT-M and real mock contracts | Equivalent semantics or investigated failure, never skipped ABI parity |
| CT-Q05 | Malformed/replayed/cross-contract/cross-chain input proof or handle | Rejected by correct backend; no handle interchange |
| CT-Q06 | Expired operator/decrypt permit, public reveal/delegation, changed ACL | Exact authority verified; no claim that local clear revokes exfiltrated capability |
| CT-Q07 | Cancel/lock/account/chain switch at every await and worker completion | Stale result cannot persist/display/sign; resources close; prior attempts retained |
| CT-Q08 | Relayer/KMS timeout, malformed proof, network failure after possible dispatch | Unknown/reconcile; no direct or public fallback |
| CT-Q09 | Crash before/after unwrap request, public decrypt, finalize, receipt and reorg | One logical attempt; restore/reconcile exact request; no duplicate burn/withdraw |
| CT-Q10 | Cross-profile record swap, tamper, truncation, old revision, two-tab CAS race | Authentication/size/version refusal; no silent overwrite; rollback limits explicit |
| CT-Q11 | Fresh-browser restore with SDK/KMS unavailable, then restored | Recovery data remains readable/exportable; protocol-dependent actions honestly unavailable |
| CT-Q12 | Unrelated stealth decrypt jobs, SDK hidden fetch, shared storage/transport keys | Network capture proves claimed isolation or feature unavailable; no false Tor/circuit claim |
| PH-Q01 | Modified calldata, asset, recipient, router, fee recipient/max, domain/service | Signature/intent/refusal before authorization; exact original review preserved |
| PH-Q02 | Noncanonical integer, exponents, negative/overflow, ms/sec confusion, rollback clock | Strict parser refusal or expired/review required; never lifetime extension |
| PH-Q03 | Permit front-run, allowance already consumed, donated relay balance | No changed payment, unauthorized transfer or donation DoS; exact deltas |
| PH-Q04 | 7702 stale/pending nonce, chainId0, skipped invalid tuple, revert, re-delegation | No implicit success; code/intent/nonce rechecked; persistent authority disclosed |
| PH-Q05 | v0.7 versus v0.8 hash/layout/EntryPoint, wrong factory/salt/owner | Unknown combination refused; no accidental compatibility |
| PH-Q06 | Self-bundled failed inner call, concurrent quotes/restart/expired reservation | Aggregate operator liability accounted under explicit design; gap blocks signing |
| PH-Q07 | Quote expires during wallet prompt; uncertain dispatch; sponsor changes | Fresh consent required or unknown; no replacement/fallback/submission retry |
| PH-Q08 | Sponsor outage after fresh-account funding | Independent owner recovery remains possible with documented gas/linkage costs |
| COMMON-Q01 | SDK/service absent from lean build; all enabled experimental traffic captured | No Node/operator secrets or unexpected endpoint/code loading |
| COMMON-Q02 | Chromium, Firefox, WebKit/mobile and Tor Browser relevant restrictions | Measured eligibility by platform; honest unavailable state if unsupported |

Bounded property tests generate amounts, exact conversion rates, strict objects, deadlines, log sequences and operation schedules. Use fixed reproducible seeds and shrink failing traces. Maintain invariants: no value creation in the model; actual output governs paid status; no signing after epoch invalidation; no second submission from uncertainty; no deletion of sole recovery state; no secret in public DTO/log. Start with 1,000 generated bounded cases per pure property and 100 short fault schedules for qualification; increase only when failures or coverage justify it. These are proposed test budgets, not completed campaigns or cryptographic guarantees.

Performance qualification records device/OS/browser/CPU/memory/network/SDK/artifact hashes and cold/warm run count; report download bytes, peak memory where measurable, UI blocking, encrypt/decrypt/finalize latency, timeout behavior and cleanup after cancel. Set acceptance thresholds **before** the implementation measurement from the common UX budget; missing reliable mobile memory data cannot be replaced with a fabricated limit. Existing P13 input caps (64 KiB metadata, 1 MiB envelope, 1,000 backup records, eight assets) remain enforced. Private-required transport failure halts; performance limits cannot silently reduce privacy.

## 5. Commands and evidence record

Existing package scripts to run in a correctly provisioned implementation worktree, after build dependencies, under the CI-pinned runtime:

```powershell
npm run typecheck -w @ghostpay/confidential-amounts
npm run lint -w @ghostpay/confidential-amounts
npm run test -w @ghostpay/confidential-amounts
npm run test:browser -w @ghostpay/confidential-amounts
npm run compile -w @ghostpay/confidential-contracts
npm run test -w @ghostpay/confidential-contracts
npm run typecheck -w @ghostpay/payer-sponsor
npm run lint -w @ghostpay/payer-sponsor
npm run test -w @ghostpay/payer-sponsor
```

The contracts package uses Hardhat for FHE mocks, not Foundry. Payer-contract Foundry tests and actual web build/artifact/network tests are additional feature-specific obligations; inspect their current manifests/tooling before constructing commands. Do not call a mock-only test a live SDK/KMS test. Do not enable fixture keys in production builds to make a browser test pass.

For each work package record branch/base/final commit, owner and exact file diff, source/dependency pins, regression-first failure, executed command/outcome, seeds/artifact hashes, unavailable/skipped checks, independent review and unresolved acceptance IDs. Commit only the current qualified slice, preserve donor refs and respect current integration lease. A documentation checkpoint cannot close runtime feature status.
