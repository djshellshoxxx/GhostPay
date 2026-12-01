# Advanced private retrieval and network privacy: engineering specification

Date: 2026-12-01. GhostPay source baseline: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
Status: reviewed source and research proposal; **advanced adapters are not qualified or activated**. Implementation tasks and decision gates are in [DEVELOPMENT.md](DEVELOPMENT.md); inspected upstream artifacts and research limits are in [RESEARCH.md](RESEARCH.md). Requirements prefixed `N-` below are proposed acceptance requirements, not executed-test claims.

## 1. Scope and decisions

Preserve the existing static, noncustodial browser client and its private-scanning baseline. Add advanced retrieval only through injected browser-safe ports after bounded qualification. Do not introduce a GhostPay-operated indexer, OHTTP relay/gateway, PIR service, desktop application, contract, mainnet path or new supported chain through this specification. A loopback test harness is evidence tooling, not a production service design. [AGENTS.md](../../../../AGENTS.md) and the [owner directive](../../../ai/STOP_WORK_20261125.md) govern scope.

The proposed order is: preserve stage 1 and its recovery semantics; strengthen evidence contracts; evaluate a maintained OHTTP implementation; qualify two-server PIR on immutable synthetic epochs; evaluate a real light-client adapter; consider computational PIR only if measured mobile cost and operator constraints justify it. Tor Browser support remains an ambient user-controlled path. I2P/Nym are separate research options, with no beta activation implied.

| Track | Existing baseline | Remaining qualification or decision | Readiness |
| --- | --- | --- | --- |
| N0 stage 1 | `scanPrivacy.ts` wires RPC/indexer, fixed windows, jitter, transport notices and route guards | Preserve existing regressions when adding sources; exact checkpoint/receipt disclosure remains | Source present; no new runtime qualification in this research |
| N1 OHTTP | Recalled-framing PoC, injected HPKE; fake crypto in local tests | Select upstream adapter, interop, authenticated shared key distribution, independent operators, browser bounds | Local evaluation tasks can be specified; activation gated |
| N2 two-server PIR | XOR pages/client/server and `createPir2Source`; not selected by current app settings | Epoch manifest protocol, completeness evidence policy, independence assessment, cancellation, mobile/traffic measurements | Synthetic qualification only until gates pass |
| N3 light-client verification | Injected `LightClient` interface and header comparison | Pinned real implementation, trusted checkpoint policy, per-result evidence, resource/network qualification | Adapter evaluation gated; no log-completeness claim |
| N4 computational PIR | No selected replacement | Scheme/parameter review, authenticated databases, browser build, hint churn, benchmarking | Research only |
| N5 Nym/I2P/onion extension | PoC profiles; ambient Tor/browser subset exists | Versioned library/operator decisions and browser capability matrix | Research only; no automatic profile availability |

## 2. Audit of the existing specifications

The [2026-10-21 network spec](../../../remote/privacy-specs/network-privacy.md) correctly separates network privacy from on-chain privacy, forbids direct fallback, and records noncollusion, wallet traffic and browser limitations. Its top-level “spec only” status is stale: the four packages exist. The [scan-source wiring guide](../../../remote/privacy-specs/wiring/scan-source.md) and [PIR wiring guide](../../../remote/privacy-specs/wiring/pir-two-server.md) are incomplete as current wiring inventories: advanced PIR/light/quorum remain unwired, but stage-1 indexer and window integration already exist in [scanPrivacy.ts](../../../../apps/web/src/lib/scanPrivacy.ts). Do not replace this file with the earlier generic factory proposal.

The [stage-1 spec](../../10-feature5-stage1-private-scanning.md) remains the baseline for local matching and truthful disclosures. The app stores its privacy preferences in `ghostpay.scanPrivacy.v1`, separately from general settings. Unreadable saved privacy intent blocks scanning rather than silently selecting defaults. `planScan`, `openScanClients`, `guardScanClient`, and the transport guard check the route before network calls and discard stale replies. Under a required local proxy the app does not silently contact a direct secondary. The current disclosure explains that exact checkpoint/block reads and matched router receipt reads still expose interest. Preserve these details.

The original spec's term `integrity: proof` is too coarse to drive user claims. Existing [evidence.ts](../../../../packages/scan-source/src/evidence.ts) already distinguishes block identity, returned-record inclusion, and interval completeness. Every current source leaves interval completeness unverified. The existing [light source](../../../../packages/scan-source/src/light.ts) deliberately ignores `verifiesLogs` as proof evidence. A genuine block hash plus an arbitrary record carrying that hash is not an authenticated log. A proof for one returned log does not prove that another log was not omitted.

Existing [PIR manifests](../../../../packages/pir-two-server/src/manifest.ts) bind pages to the manifest publisher's chosen hashes. Matching replicas and a third-source hash for the shard's last block do not bind every page, every record, or every omitted event to the chain. The source's `integrity: unverified` is therefore appropriate. The old blanket claim that any malicious server is detected must be narrowed to inconsistent reconstructed bytes relative to an accepted manifest; a mutually consistent malicious database can still omit payments.

Related branch-only module specs were inspected via immutable local Git objects: P01 `25017e720df43d371f956830ba7fd6cb5f81590f`, P02 `a453777b5b66933571294da3d9aa7be6843070a4`, P03 `ccfd4c225505ca9ed2ef1ecc6fa5d962a8f1f464`, P10 `8cd3f30f38006668ec6544f88d05084a1d68f369`. They already cover separate hosting, purpose-based consent, local retrieval and explicit private submission contracts. This addendum supplies retrieval/transport detail and does not supersede their explicit activation restrictions. See the pinned links in [RESEARCH.md](RESEARCH.md).

## 3. Threat model and claims

Assume a hostile RPC/indexer, one hostile PIR operator, an observing relay, an observing static host and a curious wallet/provider. Distinguish that model from two colluding PIR operators, a colluding OHTTP relay/gateway, a compromised browser, and a global traffic observer; the proposed mechanisms do not promise protection against these stronger cases.

| Mechanism | Narrow intended property | Still visible or trusted |
| --- | --- | --- |
| Full aligned range plus local matching | Avoid telling the source which public announcement matched | Source sees IP unless separately routed, ranges, timing, announcer interest and later targeted reads |
| Ambient Tor Browser | Browser routes supported app traffic through its configured Tor path | Page cannot attest the path; endpoint sees content; wallet traffic and timing remain separate |
| OHTTP | Separate client network origin at relay from plaintext request at gateway | Requires independent relay/gateway; content, configuration uniqueness and traffic can correlate requests |
| XOR two-server PIR | Either replica alone does not learn selected page index from its query share | Requires noncollusion and fresh randomness; IP, epoch/shard, counts/timing remain; database correctness separate |
| Quorum | Detect disagreement among selected observations | Common upstream/operator or identical lies defeat agreement; no automatic proof upgrade |
| Light client | Authenticate the chain facts the adapter actually verifies | Bootstrap trust/checkpoints, implementation correctness and query disclosure; log completeness needs separate evidence |

OHTTP's standardized construction and key-authentication requirements are defined by [RFC 9458](https://www.rfc-editor.org/rfc/rfc9458.html); binary HTTP and HPKE are separate formats/primitives in [RFC 9292](https://www.rfc-editor.org/rfc/rfc9292.html) and [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180.html). GhostPay must not implement new primitives or infer anonymity from a successful round trip. These are design constraints and proposed tests, not a claim that the current PoC conforms.

Tor SOCKS connections require TCP access and careful remote DNS handling; the ordinary browser Fetch API does not expose a per-request SOCKS dialer. This architectural boundary follows the [Fetch API](https://fetch.spec.whatwg.org/#request-class) and [Tor SOCKS interface](https://spec.torproject.org/socks-extensions.html). Tor Browser's Safest mode disables JavaScript by default, so a script-based payment client must show a truthful compatibility limit rather than advertise all security levels as functional. [Tor security levels](https://support.torproject.org/tor-browser/features/security-levels/)

## 4. Security and fund-safety requirements

| ID | Requirement and acceptance boundary |
| --- | --- |
| N-01 | No spending/viewing key, derived view tag, matched address list, invoice identifier, decrypted note or local database key enters retrieval configuration, URLs, request bodies, diagnostics or operator logs. Public fixed announcer/router filters may remain as in stage 1. |
| N-02 | Every app-owned request, including chain probes, manifest/key retrieval, fallback, receipt checks, health checks and retries, passes current purpose/destination consent before dispatch and again before consuming its result. No automatic “what is my IP” probes. |
| N-03 | Changing or revoking a route invalidates in-flight generations, cancels future work and discards delayed results; cancellation cannot recall already sent bytes. It must never start direct traffic. |
| N-04 | “Nothing found” is distinct from “nothing exists.” Exhausted budgets, malicious/omitted input, unavailable epochs, disagreement and incomplete verification cannot advance a durable complete-coverage checkpoint. |
| N-05 | Treat source bytes as hostile. Bound bytes before decoding/allocation, reject duplicate/conflicting positions, validate chain/scheme/emitter/event fields, and preserve current posted/rejected accounting and router/open-lane distinctions. |
| N-06 | Commit a checkpoint only after the app's existing receipt/reorg/reconciliation rules accept its evidence and the current run is still valid. A new source never credits funds directly. |
| N-07 | An unavailable private source pauses. Recovery to another source is a separately previewed, explicit user choice with a new disclosure and consent; no retry policy weakens it. |
| N-08 | Unsupported chain, unknown policy version, stale manifest or unknown proof capability refuses before dispatch. Retain current testnet guards; no upstream example's mainnet default enters configuration. |
| N-09 | Route/policy fingerprints and public coverage may be stored; key material, page choices, masks, HPKE contexts and full request traces are ephemeral. Retain original encrypted recovery data and legacy checkpoints on failed migration. |
| N-10 | Build artifacts import the browser entry only; no `node:net`, Node SOCKS/connect agents, server listeners, remote runtime scripts or unqualified optional profile code enters the lean build. |
| N-11 | Privacy claims derive from verified per-result facts and configured assumptions. Different domains, different URLs, `verifiesLogs=true`, quorum agreement or a valid Merkle root alone are not qualification. |
| N-12 | Suspend/close/backgrounding stops the schedule; reopening starts a fresh generation and revalidates policy, chain and epoch before fetching. Static Pages makes no always-on scanning promise. |

## 5. State and data lifecycle

Proposed application adapter state:

`disabled -> configured -> review-required -> ready -> fetching -> validating -> checkpoint-eligible -> idle`.

Any nonterminal state can become `paused` (user stop/offline/budget), `route-invalidated` (policy change), `epoch-stale` (reorg/rotation), or `failed` (malformed/verification failure). Re-entering `ready` requires current consent, not merely a cached successful self-test. State transitions carry a monotonically increasing local run generation; callbacks from older generations have no write authority.

Persist only versioned nonsecret preferences and encrypted/public coverage records according to existing vault rules. A cursor is a performance hint scoped to chain identity, announcer/router, retrieval policy and a verified block anchor; it is not proof of balance or recoverability. Record coverage as intervals with source/evidence, not just one “last scanned” height. A gap remains a gap. On reorg invalidate affected intervals, preserve observed candidates as unverified historical records and rescan the existing safe overlap. An independent fresh browser must recover using exported keys/backups and an ordinary explicitly selected range source without a former PIR server, OHTTP key or cached hint.

Do not export operator API keys by default. A URL with a query token may itself be secret even if stored among preferences; credential-bearing endpoint support requires an explicit storage/redaction decision. Importing settings is a preview, never consent to contact the imported endpoints. Unknown-version settings remain recoverable and blocked rather than normalized into direct defaults.

## 6. Two-server PIR epoch contract

Reuse the current XOR protocol as a bounded research baseline, not a production scaling claim. A query scans all pages at each server; request masks scale with page count. Two separate origins are necessary policy inputs but do not prove separate ownership. The current last-two-DNS-label heuristic can misclassify public suffixes and cannot detect common control; require an independently maintained operator record before any real privacy claim.

Proposed epoch identity is the tuple `(version, chain identity, announcer, scheme, fromBlock, toBlock, headHash, pageBytes, nPages, root, encoding version)`. The exact canonical serialization and domain-separated hash must be agreed before a v2 wire format is implemented; retain v1 parsing for tests/inspection, not automatic promotion. Both replicas must serve identical immutable epoch bytes. A request binds explicitly to that epoch; an epoch rotation cannot combine answers from different databases. Unknown/mismatched epochs abort the whole batch. No selected page index or per-page proof path is fetched openly.

The current manifest includes all leaf hashes. Fetching the whole manifest avoids revealing one chosen proof path but adds public download and memory cost. An alternative succinct commitment must retain this query-privacy property. A matching head hash alone does not authenticate the database. Decide between (a) a narrow honest-publisher assumption plus ordinary independent recovery, clearly disclosed, or (b) an authenticated extraction/completeness construction from verified receipts for every covered block. Do not silently mark option (a) as cryptographic completeness.

The fixed batch size includes real and dummy pages, uses fresh CSPRNG masks for each page and attempt, and disallows overflow rather than changing batch shape based on discovered matches. Choose shard/batch schedules from public progress and user settings only. Never retry one failed real page differently from dummy pages. A retry is a fresh bounded batch on the same policy; count/latency leakage remains disclosed. Caches cannot skip requests based on secret matches.

## 7. OHTTP adapter contract

Evaluate upstream `@hpke/ohttp` and a second implementation as interoperability oracles; do not ship GhostPay's fake-HPKE test injector or manually maintained framing merely because a loopback test passes. Use standard buffered encoding first, bounded request/response sizes and an explicit supported suite. Streaming/chunked drafts require a separate protocol/version review and final-message authentication tests.

The relay and gateway must be different assessed operators, not just hostnames. Deliver a shared authenticated gateway key configuration without a direct identifying key fetch to the gateway. Pin the key-distribution trust path and expiry/rotation behavior; a unique key per browser is a correlation channel. Never treat relay-provided replacement keys as automatically trusted.

Outer requests omit credentials/referrer, reject redirects and go only to the approved relay. Inner requests omit ambient cookies, authorization, identity headers and user-controlled arbitrary destinations. Gateway target allowlisting is an operator prerequisite, not implemented infrastructure in this task. Each request uses a fresh client encapsulation/context; responses are accepted only against that context. An authentication failure, wrong media type, truncation, size overflow, unknown suite or stale key fails closed. At most one bounded key-refresh attempt may occur through the same authorized path; it must not reveal content or submit a transaction again.

## 8. Light-client and completeness contract

Current Helios has browser-oriented TypeScript/WASM bindings, but GhostPay has not integrated or qualified them. The inspected pinned upstream also documents trusted checkpoints and externally fetched fallbacks, which must be treated as explicit configuration/trust changes. A method listed in an upstream RPC table does not establish its exact proof behavior. [Pinned Helios documentation](https://github.com/a16z/helios/tree/77a88ee29cae45c9fdc7d9c776b58cb2fd78f8b5)

Specify evidence by axis: authenticated head/block identity; inclusion of each accepted announcement in an authenticated receipt; completeness of the interval. The development spike must trace actual upstream verification code for `eth_getLogs`/receipts and produce hostile omission tests. If completeness cannot be established, keep that axis unverified and preserve the existing unknown/incomplete UX. Do not upgrade the current `LightClient.verifiesLogs` boolean into evidence. Avoid duplicating consensus logic in GhostPay.

The checkpoint source, maximum accepted age, freshness failures, consensus/execution endpoints and every upstream fallback must fit the same purpose-based network policy. Dispose WASM/background tasks on stop, lock, route change and shutdown. No recovery path depends on keeping a light client running while the page is closed.

## 9. Resource and compatibility qualification

These are **proposed initial local spike limits, not measured results or privacy parameters**: one epoch fetch at a time; batch size fixed at eight pages unless a public policy version changes it; 4 KiB pages for initial synthetic datasets; manifests capped at 8 MiB at the app boundary; at most 32 MiB total decoded response data per operation; 30-second per-request and 120-second operation deadlines; bounded two-attempt read batches with explicit pause thereafter. Existing tighter limits win. Reject excessive manifest sizes before JSON parsing and before allocating mask/page arrays. Select final budgets only after measurements; mobile memory can be dominated by decoded objects rather than wire bytes.

Measure on Chrome/Chromium, Firefox, Safari iOS, Chrome Android and Tor Browser desktop/Android where available: startup bytes, WASM/JS heap peak, p50/p95 query latency, background throttling, long tasks, cancellation latency, battery/CPU sample, resumed-download behavior and endpoint traces. Proposed usability target: the UI acknowledges Stop within 100 ms and no new network dispatch occurs after invalidation; actual kernel/network cancellation is best effort. No browser result is inferred from Node unit tests.

CORS, preflight, HTTPS/mixed-content, loopback permission policies, CSP/worker/WASM policy and storage behavior require real browser fixtures. Do not relax CSP broadly or tell users to lower Tor's security level automatically. A missing browser capability makes the advanced option unavailable while preserving explicit baseline recovery. Nym/I2P need independent investigations of their own exits, API limitations and costs; wrapping `fetch` does not prove request unlinkability. [Nym official docs](https://nym.com/docs), [i2pd outproxy configuration](https://docs.i2pd.website/en/latest/user-guide/configuration/)

## 10. Release and rollback gates

Local engineering may proceed only on a claimed isolated scope with synthetic data. Before any adapter becomes selectable: close its decision records; pin and inspect dependencies/licenses/transitives; verify protocol vectors and independent interoperability; qualify malicious input, epochs/reorgs, recovery, cancellation and route changes; inspect exact browser artifacts; obtain independent source/security review and exact-head CI. Any hosted service, operator deployment, chain addition or mainnet proposal is a separate owner decision. Existing integration ownership/merge protections still apply.

Rollback disables the new adapter and preserves original encrypted records, settings exports, historic evidence and explicit recovery options. It does not turn on direct network traffic, mark incomplete intervals complete, rewrite existing observations as verified or strand funds behind a retired service. There is no release claim in this documentation checkpoint.
