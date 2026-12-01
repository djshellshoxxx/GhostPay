# Advanced private retrieval and network privacy: developer solution specification

Date: 2026-12-01; implementation baseline `0934ea094cb1db90293b74d2d1e9d9324e09a883`. Read [ENGINEERING.md](ENGINEERING.md) first. This is a future implementation plan with explicit decision boundaries. **No source changes, dependency installation, protocol test execution or browser qualification were performed by this research lane.** Proposed filenames below are additions, not claims that they exist.

## 1. Preserve the actual integration seam

The app already integrates stage 1 in [apps/web/src/lib/scanPrivacy.ts](../../../../apps/web/src/lib/scanPrivacy.ts). Preserve `planScan -> openScanClients -> {base, scan}` and the existing `runScan` verification/reconciliation pipeline. Keep `base` for chain/receipt checks and use `scan` only for approved announcement retrieval. The worker's viewing-key matching is distinct from the network source; do not serialize transport objects, operator credentials or key material into network configuration.

Do not implement the imported wiring guide's broad replacement of `scanClient.ts` with `createScanSource`. The existing scanner has later reorg, receipt, malformed-event, open-lane budget, replay and encrypted checkpoint behavior that the old guide does not describe. First wrap a new source as the existing `RpcClient.getLogs` seam, preserving the other RPC methods and the current `createIndexerScanClient` behavior. Claim affected hunks with the current recovery/scanning owner before a runtime change.

| Existing file or package | Responsibility to preserve | Proposed change owner |
| --- | --- | --- |
| `apps/web/src/lib/scanPrivacy.ts` | Saved intent, route checks, fixed windows, indexer translation, disclosures | App adapter owner; small integration after package gates |
| `apps/web/src/lib/scanClient.ts` | Payment verification, reconciliation, replay, checkpoints, scanner worker | Existing owner; no broad rewrite |
| `apps/web/src/lib/workerFactory.ts`, `scanner.worker.ts` | Worker lifecycle/local matching | Change only if a separately reviewed source-message contract requires it |
| `packages/scan-source/src/types.ts`, `evidence.ts` | Source/evidence interfaces; no completeness inflation | Retrieval interface owner |
| `packages/scan-source/src/pir2.ts`, `light.ts`, `quorum.ts` | Pure factories and injected boundaries | One owner per adapter |
| `packages/pir-two-server/src/client.ts`, `http.ts`, `manifest.ts`, `pages.ts`, `xor.ts` | XOR protocol, bounded manifest/page parse, HTTP linking | PIR owner |
| `packages/net-transport/src/browser.ts`, `fetchTransport.ts`, `fetchAdapter.ts` | Browser-only exports, bounded requests | Transport owner |
| `packages/net-transport/src/ohttp.ts`, `bhttp.ts`, `profiles.ts` | Current unqualified OHTTP framing/Node profile implementation | Preserve as dormant PoC; do not expose package root to web |
| `packages/net-harness/src/` | Loopback fault fixtures | QA owner; never imported by the app |
| `apps/web/src/views/Settings.tsx` and locale files | Current settings and disclosure UI | UI owner after stable API, keeping Circuit Drift Labs styling |

## 2. Proposed interfaces

Keep `PublicLogSource.fetch(FetchRequest, AbortSignal?) -> FetchResult` as the source boundary. Keep current `ScanEvidence` axes. Inherit `OperationContext` and `CapabilityDescriptorV1` from [COMMON.md](../../../future/modules/COMMON.md) and the reviewed-operation bindings in [COMPOSITION.md](../COMPOSITION.md). The scope below is an internal network adapter view of those shared contracts, not a competing operation or capability schema. Its generation maps to the shared session/profile epoch and its policy revision binds the same reviewed operation. Introduce no new runtime framework merely to match this sketch; names must be checked for overlap at implementation time:

```ts
type ReadPurpose = 'scan' | 'head' | 'receipt' | 'key-config' | 'manifest';
type Generation = number;

interface ReadPermit {
  readonly generation: Generation;
  readonly policyRevision: string;
  readonly destination: string; // normalized approved destination, never logged
  readonly purpose: ReadPurpose;
  readonly chainId: number;
  readonly maxBytes: number;
  readonly deadlineMs: number;
}

interface OperationScope {
  readonly generation: Generation;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  authorize(purpose: ReadPurpose, destination: string): ReadPermit;
  assertPermit(permit: ReadPermit): void;
}

interface RetrievalEvidence {
  readonly blockIdentity: 'unverified' | 'cross-checked' | 'verified';
  readonly recordInclusion: 'unverified' | 'verified';
  readonly intervalCompleteness: 'unverified' | 'verified';
  readonly authority: 'provider' | 'replica-manifest' | 'verified-receipts';
}
```

The permit is an internal policy object, not a bearer token, signature protocol or network field. Construction must be private to the operation/policy boundary. A caller cannot gain authority by fabricating a structurally similar object. Use a closure or opaque class rather than trusting arbitrary TypeScript interfaces. Revision identity covers chain, endpoints, purpose/fallback allowances, transport, epoch policy and disclosure version. Compare current saved settings before dispatch, retries and accepting replies, including cross-tab changes. The check must reach the underlying transport so a transport's internal retries cannot bypass it.

Do not add `intervalCompleteness: verified` to any current adapter. If a future implementation establishes completeness, its evidence producer and proof-verifier tests must be reviewed together; a caller-supplied flag is insufficient. Serialize public evidence and provenance with accepted intervals only after the app's own verification passes. Do not persist pending operation permits or request bodies.

## 3. Task graph and reviewable slices

`N-D01 -> N-D02 -> {N-D03, N-D04, N-D05} -> N-D06 -> N-D07`.

The three adapter spikes are complementary research/qualification lanes; one primary adapter is integrated at a time. A spike may conclude “unavailable” and still produce useful evidence. No integration task treats an unresolved external gate as a passed test.

### N-D01: baseline capture and regression inventory

Own additions `docs/qualification/network/<date>/BASELINE.md` and a claim entry. Record exact main/source head, current active PRs, relevant source blobs and the test/Node/browser versions. Preserve donor work before editing.

Inspect and run the existing `scanPrivacy*.test.ts`, `Settings.scanPrivacy.test.tsx` and browser build export restrictions. Verify blocked/unreadable settings, local-proxy secondary suppression, route changes between requests, stale delayed reply rejection, fixed-window bounds, indexer omissions/rejected/posted records, receipt lookups and recovery scanning. These are existing tests to run, not tests claimed passed here. Acceptance: a compact result ledger separating baseline failures from new failures, with no weakened assertion.

### N-D02: operation/evidence boundary

Proposed additions: `apps/web/src/lib/scanOperation.ts`, `scanOperation.test.ts`; minimal reviewed changes to `scanPrivacy.ts`. Consume the existing policy API from P02 if recovered/qualified; do not build a rival provider registry. Add per-request purposes while preserving current guard behavior. Read-only operations may be retried only within the same generation and disclosure. Prohibit duplicate policy wrappers that disagree on endpoint normalization.

Regression-first acceptance:

1. Revoke consent while a chain check is pending; late completion produces no next request.
2. Revoke between manifest A and B; no second call dispatches.
3. Change policy during transport retry; the retry is refused below the client layer.
4. Corrupt saved private preferences; no network request, default downgrade or checkpoint write occurs.
5. Stop then immediately start another run; old worker/source responses cannot write new-run state.
6. A source with `verifiesLogs=true` and real block hashes but forged/omitted logs remains unverified.

### N-D03: OHTTP standards and browser spike

Proposed additions: `packages/net-transport/src/ohttpBrowser.ts`, `ohttpBrowser.test.ts`, `ohttp.interop.test.ts`, and loopback-only fixtures under `packages/net-harness/src/`. Keep the existing public browser entry unchanged until review. Dependency selection is decision N-Q1 below.

Evaluate pinned upstream `@hpke/ohttp` standard encoding behind the app's byte-transport interface; compare with the independently implemented `ohttp-ts` oracle. Inspect both actual encoding/response-key code and tests. Do not assume HPKE JS's test suite proves GhostPay integration. Import a fixed compatible suite, self-host bundled artifacts, and pin exact packages/integrity/transitives with license entries after selection. No CDN runtime imports from README examples.

Required fixture corpus: RFC 9458 Appendix A request/response; RFC 9180 primitive vectors for selected suite; RFC 9292 legal length/framing examples; malformed/oversized/duplicate key configs; unsupported suites; all request/response truncation boundaries; bad tags; response from another context; redirected relay; stale key; wrong content type; a key-fetch route that tries to identify the client directly to gateway. A second implementation must decrypt/encrypt standard messages both directions. Record original sources and fixture licensing; do not relabel synthetic random round trips as standards vectors.

The production candidate supports bounded buffered messages first. Reject streaming-draft negotiation and unexpected encodings until separately qualified. Inject a fake relay/gateway locally with distinct test origins and record all outer/inner headers. The fixture must show only approved relay traffic from the client and no cookie/referrer leak. A local split-origin fixture establishes routing behavior, not real operator noncollusion.

Acceptance: independent interop plus adverse browser journeys on selected engines, precise dependency review and no Node root import in emitted app artifacts. A missing qualified operator pair/key-distribution path blocks activation without blocking completion of the local evaluation.

### N-D04: immutable two-server epoch and cancellation spike

Own proposed `packages/pir-two-server/src/epoch.ts`, `epoch.test.ts`, `client.abort.test.ts` and versioned fixture files; narrowly modify `client.ts`/`http.ts` after ownership review. Wire version N-Q2 must be settled before implementing a v2 protocol. Keep v1 test data readable and fail closed on unknown versions.

1. Snapshot and validate both manifests under byte caps before constructing masks/pages. Require identical chain/shard/encoding/epoch identity.
2. Bind every answer to the same accepted epoch. Test a rotation between A and B, a replica rollback and a valid root with a wrong shard/head.
3. Thread AbortSignal through manifest load, batch query, response decode, CPU loops and all next-call scheduling. The existing source passes a signal to `createHttpLink`; inspect every path rather than assuming the whole client is cancellable.
4. Allocate only after bounded integer/length checks. Refuse malicious `nPages * pageBytes` products and oversized full-leaf manifests before memory amplification.
5. Fetch fixed eight-page initial batches, including dummies; forbid real pages >= batch size as current code does. Chunk public windows deterministically for capacity, never based on local matches.
6. Retry a failed read only as a fresh bounded full batch, with new masks for real and dummy queries. No special request, diagnostic or proof URL names a real page.
7. Cross-check public chain anchors through separately consented sources, retaining unverified inclusion/completeness. Test a database that omits a valid event while publishing internally consistent manifests; it must not produce an authenticated-complete outcome.

Acceptance: synthetic privacy-shape and cancellation tests, deterministic seeded reproduction for faults, randomized masks in non-test code, bounded resource measurements and independent code review. Statistical tests detect obvious implementation bias but do not prove PIR privacy. Actual deployment/operator qualification is N-Q3 and outside this task.

### N-D05: real light-client evidence spike

Own proposed `packages/scan-source/src/lightHelios.ts`, `lightHelios.test.ts`, `light.proof-semantics.test.ts` only after dependency approval. Preserve the current `LightClient` interface's conservative behavior. Record exact source paths in the selected upstream that validate headers, receipts and filtered log responses; a README or RPC method table is not enough.

Use synthetic authenticated chain/receipt fixtures and mocked untrusted execution responses to test fabricated logs in real blocks, omitted receipt/logs, wrong receipt roots, reorgs, stale trusted checkpoints and unavailable proof material. A receipt inclusion proof verifies one item; a complete interval requires all relevant receipts/blocks or a separately reviewed completeness construction. If upstream exposes no suitable proof evidence, ship no “complete” claim and keep this adapter experimental/unavailable.

WASM must load same-origin under the existing CSP, with no hidden consensus endpoints, fallback lists or mainnet defaults. Require explicit configured testnet and checkpoint trust path. Stop must call the real upstream shutdown/disposal API, not merely drop a JS reference. Acceptance includes bounded resource traces after repeated open/stop/lock cycles. Upstream browser support is a research lead, not GhostPay compatibility evidence.

### N-D06: one adapter integration and settings migration

Own proposed `apps/web/src/lib/advancedScanSource.ts`, `advancedScanSource.test.ts`, narrow `scanPrivacy.ts` integration, and focused UI tests. Preserve the old settings record and create an additive versioned record for optional advanced configuration; exact storage key/schema is N-Q4. Do not repurpose the meaning of saved `source: rpc|indexer`.

Migration must distinguish absent preferences, valid older preferences and unreadable/unknown preferences. Imported endpoints remain a review preview. Unavailable/disabled adapter settings show a blocked state with export/recovery access. Rollback retains the new record for future recovery but never interprets it as permission for direct access. Make route invalidation work across both settings records atomically; record a shared revision after successful validation rather than reading inconsistent halves.

Choose the baseline seam in section 1: adapt an accepted `PublicLogSource` to `getLogs`, revalidate converted fields and preserve router/rejected/posted accounting. Use current fixed-window behavior exactly once; nested windowing must not multiply queries or skip coverage. Add direct comparison fixtures with the baseline source over the same synthetic announcement history and reorg schedule. If an advanced source cannot express the scanner's evidence/capacity rules, leave it unavailable rather than weakening those rules.

UI lists each observer, trust assumption and remaining leak. It must never say “verified Tor,” “complete scan” from a manifest root, or “anonymous.” Hiding an experimental control is insufficient: calls from restored/imported data and direct factory access must also refuse unqualified modes. No change activates hidden product modules or native/hosted programs.

### N-D07: independent qualification and integration record

Before merging, request independent review of policy dispatch, evidence generation, epoch/crypto contracts, memory bounds and recovery; run exact-head CI; check the emitted lean artifact and source ownership; respect the integration lease. The release record lists observed engines/versions, unavailable environments, commands, hashes, fixed findings and unresolved decisions. Runtime tests passing do not close operator governance, cryptographic assurance or architecture decisions.

## 4. Qualification matrix

| Case family | Required injection and observable result | IDs |
| --- | --- | --- |
| No leakage | Sentinel key/tag/matched-address values in local fixtures never appear in URLs, bodies, errors, console/storage or worker configuration intended for network sources | N-01, N-09 |
| Policy race | Revoke/change at each await, on retry, cross-tab update and worker restart; zero later dispatch/late writes | N-02, N-03 |
| Input fuzz | Bounded synthetic bytes/JSON, integer overflow, duplicate positions, malformed event fields, length-prefix truncation; deterministic errors under caps | N-05 |
| PIR equivocation | Different valid manifests, different epochs, corrupt share, honest-looking omission, public-suffix domains, shared operator metadata | N-04, N-11 |
| OHTTP context | Wrong key, response context, tag/media type, duplicate/malformed key configs, redirect and oversized/truncated plaintext | N-02, N-05 |
| Reorg/recovery | Fork before/after checkpoint, gap, restored old backup, missing old service, fresh browser, provider disagreement | N-04, N-06, N-07 |
| Resource pressure | Huge manifest fields, full batch, slow/never-ending body, tab background/resume, repeated create/stop, CORS preflight failure | N-05, N-12 |
| Compatibility | Real browser network trace + CSP/worker/WASM/loopback behavior; lean artifact import and URL inventory | N-08, N-10 |

Property-based tests must record seeds and minimize counterexamples. Initial bounded plan: 1,000 schema/framing cases per adapter and 256 deterministic scheduling permutations per operation boundary; increase only where coverage/findings justify it. These counts are proposed engineering budgets, not measured assurance. Stress uses synthetic local endpoints only, with concurrency capped by the planned operation policy; no probing of third-party services.

## 5. Commands for the future implementer

These commands describe existing workspace scripts and were **not run for this documentation change**. Use the repository's current CI Node/tool versions and build prerequisites at the implementation head; do not install/upgrade opportunistically to make tests pass.

```powershell
npm run test -w @ghostpay/pir-two-server
npm run test -w @ghostpay/scan-source
npm run test -w @ghostpay/net-transport
npm run test -w @ghostpay/net-harness
npm run typecheck -w @ghostpay/scan-source
npm run typecheck -w @ghostpay/net-transport
npm run lint -w @ghostpay/scan-source
npm run lint -w @ghostpay/net-transport
npm run build -w @ghostpay/pir-two-server
npm run build -w @ghostpay/scan-source
npm run build -w @ghostpay/net-transport
```

Select app regressions using `apps/web/vitest.nocov.config.ts` and existing scripts rather than assuming a root command supports filters. Run `scanPrivacy*.test.ts`, `Settings.scanPrivacy.test.tsx`, scanner/reconciliation regressions and `apps/web/src/buildScripts.test.ts`; reinspect these paths at implementation time. Run real browser egress/recovery fixtures and artifact inspection separately; package tests cannot substitute for them. Report failures, skipped checks and baseline drift explicitly.

## 6. Decisions required before dependent tasks

| ID | Decision and owner | Concrete output needed | Does not block |
| --- | --- | --- | --- |
| N-Q1 | Transport/security reviewer: full upstream OHTTP adapter versus HPKE-only adapter | Exact source/release/package hashes, suite, license/transitive review, independent interop and maintenance/audit evidence; prefer reuse over owning framing | Baseline/evidence tests |
| N-Q2 | PIR interface/security reviewer: canonical epoch and compatibility format | Versioned bytes/schema, hash/identifier binding, rotation/rollback rules, limits and migration vectors | v1 adverse-input qualification |
| N-Q3 | Owner: whether any real external operator topology is acceptable | Assessed operator identities/control boundaries, key/manifest distribution, request-log policy and explicit scope approval; no GhostPay hosted-service assumption | Synthetic loopback tests |
| N-Q4 | App/recovery owner: advanced-settings and coverage format | Additive schema, atomic revision, export/redaction, unknown-version and rollback behavior | Pure adapters |
| N-Q5 | Security reviewer: acceptable discovery evidence and checkpoint semantics | Traceable distinction between observed coverage and proven completeness, omission/recovery UX, exact proof APIs if any | Narrow unverified test adapters |
| N-Q6 | Owner/QA: supported browsers and resource envelope | Recorded device/engine versions, measurements, chosen caps and unsupported-state UX | Documentation and local measurements |

Future computational PIR, Nym SDK, I2P and additional onion profiles require their own versioned dependency/operator decisions. They do not inherit approval from a working OHTTP/PIR fixture. Preserve branch-only P01/P02/P03/P10 contracts and request a new implementation decision if a task would expand chain, hosted infrastructure or stopped-product scope.
