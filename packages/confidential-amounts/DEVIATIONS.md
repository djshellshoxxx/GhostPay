# Deviations and open points (@ghostpay/confidential-amounts)

Tags: [R] read, [E] executed here, [U] unverified.

1. **CT-M is an in-memory ledger, not a hardhat chain.** Spec test T5 says "against hardhat node". `CleartextLedger` re-implements router and wrapper semantics (fee `t/400`, silent zero transfer, operator expiry, per-handle ACL, fee epoch from `epochStart`) and executes the same calldata the real backend emits (decoded with viem). The calldata ABI is cross-checked against the compiled Hardhat artifacts in `calldata.test.ts` (skipped if `../confidential-contracts/abi` is missing), but **the TypeScript is not run against the real contracts**; the two implementations can drift. [E] for the ledger, [U] for equivalence beyond the cross-checked ABI and the shared test vectors (fee split, zero transfer).
2. **No manifest code hashes.** CT-PAY-4 asks for on-chain code-hash comparison. `verifyManifestOnChain` exists and is tested, but no RPC was reachable, so `codeHashes` are all `null` and the default `requirePinned: true` refuses every real chain until someone pins them (the first Sepolia smoke run should). `requirePinned: false` reports `unpinned` roles instead. GhostPay router and token addresses are `null` (nothing deployed), so `ZamaBackend` refuses every builder with the shipped manifest (item 14).
3. **Manifest values** are from `@fhevm/solidity` 0.11.1 `ZamaConfig.sol` and `@zama-fhe/sdk` 3.7.0 `chains` presets (read on 2026-10-21; the manifest `provenance` strings record that read); both agree, and a test asserts it against the currently pinned `@zama-fhe/sdk` 3.7.1 [E]. The spec's table lists `@fhevm/solidity 0.13.4` as current; the contracts package uses 0.11.1 because OpenZeppelin Confidential Contracts 0.5.3 pins it (see contracts `DEVIATIONS.md`). Local (31337) values are the mock's.
4. **SDK glue is unverified at runtime [U].** `createZamaSdkPort` is typed against the real 3.7.1 `.d.ts` (it compiles, which verified `createConfig`, `ZamaSDK.encrypt`, `decryption.decryptValues`, `decryptPublicValues`, `terminate`, `MemoryStorage`, `telemetry`, and the viem adapter shapes) and the real loader imports all pinned entry points (`node`, `web`, `cleartext`). Not verified: WASM/key download (~50 MB per the SDK docs), browser bundling, permit signing with a stealth key, relayer acceptance of a fresh EOA (spike S-2), `finalizeUnwrap` proof acceptance. The SDK's viem config requires a wallet, so sessions without a stealth key get a throw-away generated key.
5. **Transport isolation (CT-DEC-2) is only half done.** `DecryptScheduler` creates a per-job transport through `isolate()`, but `@zama-fhe/sdk` 3.7.1 `RelayerOptions` has no `fetch`/transport hook (only `timeout`, `debug`, `batchRpcCalls`, `fheEncryptionKey`, `moduleVersions`) [R], so the Zama glue cannot use it; isolation must happen at process level (separate Tor circuit per job). The scheduler's random gaps and one-owner-per-job rule do work.
6. **No persistence.** The glue passes `MemoryStorage`: the SDK default (IndexedDB) would store permits and transport keys keyed by the stealth address. Consequence: each decrypt re-signs a permit (no caching).
7. **`StealthSigner` is an interface** (`withKey(fn)`), not an import of `@ghostpay/secret-box`, to keep packages independent (privacy-specs README invariant 4). The wiring doc shows the adapter. CT-DEC-4 (zeroize after signing) is the adapter's job; the backend only guarantees the key is passed to one SDK session and that session is closed.
8. **`buildSetOperator` takes `nowSec`** (not in the spec signature) so CT-PAY-2 (`until <= now + 900 s`) is enforced without a hidden clock.
9. **Chain lists.** CT-1: `[11155111, 31337]` (31337 = local mock/cleartext executor, the SDK `hardhat` preset). Base Sepolia (84532) is refused for CT-1 because Zama's `ZamaConfig` does not support it [R]. Mainnet ids refused everywhere: 1, 10, 56, 137, 8453, 42161.
10. **Copy** (`CT_COPY`) is English only and has no i18n keys beyond the spec's names; wording avoids "private", "anonymous", "untraceable", "unlinkable", "mix*", "tumbl*", and the repo-banned claims "audited", "deployed", "mainnet-ready"/"mainnet ready" and "verified seller" (`findForbiddenWording`; a test enforces it on every `CT_COPY` string). The NOT-protected texts are my wording of spec section 2.
11. `createZamaSdkPort` and `loadZamaSdk` are exported from the index; the `@zama-fhe/*` imports inside are dynamic only, so a bundler can tree-shake the optional dependency away if they are unused. The bundle scan itself (`apps/web/scripts/scan-bundle.mjs`, test T8) was not run: nothing is wired.
12. **Not built:** CT-2 Fhenix and CT-3 Inco adapters (spikes S-3, S-4 not done: no network to the vendors' docs here). `packages/confidential-amounts-fhenix` and `-inco` do not exist.
13. `npm audit --omit=dev --audit-level=high` reports nothing for this package's tree; the high findings in the workspace come from other packages (`@0xbow/privacy-pools-core-sdk`, `ws`, `underscore`) [E].

## Hardening after the 2026-11-25 bug search [E]

14. **CT-1 builders are manifest-checked (fail closed).** `ZamaBackend(port, manifest = CT1_MANIFEST)` (and
    `getBackend('ct1-zama', { zamaPort, manifest })`) requires: `buildPayCalldata` router = pinned router and token
    pinned; `buildSetOperator` token pinned and operator = pinned router; `buildConfidentialTransfer`, `buildUnwrap`,
    `finalizeUnwrap` token pinned; `encryptAmount` contract = pinned router or a pinned token. Codes:
    `CHAIN_NOT_SUPPORTED` when the manifest pins no router (or no token) for the chain, which is the shipped state, so
    every CT-1 builder refuses on 11155111 and 31337; `MANIFEST_MISMATCH` when something is pinned but the address
    differs. Shape errors (`INVALID_INPUT`, `OPERATOR_WINDOW`) are reported before manifest errors. `userDecrypt`
    moves no funds and is not manifest-checked (chain guard only). `createZamaSdkPort` takes the same optional
    `manifest` for its relayer origin.
15. **`verifyManifestOnChain` covers GhostPay roles.** Besides the protocol contracts it checks `router` and one
    `token:<address>` role per pinned token (hash key case-insensitive). A null router or an empty token list is an
    `unpinned` role (`requirePinned` refuses with `UNPINNED_CODEHASH`); `fullyPinned` is false when no role was checked.
16. **Operator window clock.** `assertOperatorWindow` / `buildSetOperator` refuse a `nowSec` outside
    `[1_600_000_000, 2^32)` with `INVALID_INPUT`: a millisecond clock (`Date.now()`) or a near-uint48 value would
    otherwise pass the `(now, now + 900]` check and yield a near-unlimited on-chain operator approval.
17. **Zero values refused in the encoders.** Zero router, token, stealth, payer, operator, `from` and `to` addresses
    and zero handles (encrypted gross, transfer/unwrap amount, unwrap request id) are `INVALID_INPUT`; only
    `userDecrypt` accepts the zero handle (it decrypts to 0 without a request). `encodePayConfidential` applies the
    chain guard to `p.chainId` (mainnets `MAINNET_REFUSED`, chains no built backend supports `CHAIN_NOT_SUPPORTED`).
    `parseAddress` is strict: mixed case must carry a valid EIP-55 checksum; all-lowercase is still accepted.
18. **Fixed error messages from CT-1.** Every raw SDK, viem or port error is mapped, never propagated: session setup
    in `createZamaSdkPort` and encryption `BACKEND_UNAVAILABLE`, user decryption `DECRYPT_FAILED`, public decryption
    `PROOF_UNAVAILABLE`; `CtError`s pass through. viem's invalid-key error prints the key scalar in decimal, so this
    matters for a malformed stealth key. A throwing `close`/`terminate` is contained.
19. **`DecryptScheduler`.** `enqueue` never throws synchronously: a bad owner is a rejected promise
    (`INVALID_INPUT`), like `QUEUE_FULL`. A failing `isolate`, `sleep` or `random` rejects only that job and the queue
    keeps draining (no unhandled rejection). `cancelPending` also ends the current gap and clears the default
    timer, so no timer of up to `maxGapMs` outlives a cancel.
20. **`CleartextLedger` aligned with the Solidity.** `finalizeUnwrap` verifies the proof before consuming the request
    (on-chain the failed call reverts, so the request survives; the ledger has no rollback). `confidentialTransfer`
    and `unwrap` to the zero address revert `ERC7984InvalidReceiver`; `wrap` reverts `ERC7984InvalidReceiver` for the
    zero address and `ERC7984TotalSupplyOverflow` once the underlying held (wrap minus finalized unwraps, OZ
    `inferredTotalSupply` at rate 1) would exceed 2^64-1. Every token function and `flushFees` revert
    `non-payable function` on a non-zero value; plain ETH or an unknown selector reverts `NoDirectETH` (router) or
    `unsupported token function` (token) instead of a raw decoder error. `deployRouter` mirrors the router
    constructor: `ZeroAddress`, `InvalidStealth` (fee recipient = router), `InvalidTokenList` (0 or more than 8
    tokens, duplicates). The ERC-5564 announcer is not modelled.

## P13 client core (`src/future/p13/`, 2026-11-25)

Spec: `docs/future/modules/P13-confidential-amounts/SPEC.md`; record: `.../IMPLEMENTATION.md`.

- **P13-1 Internal only.** Not exported from `src/index.ts` or the `exports` map (a test enforces it); dist contains the
  files but no consumer can import them. The spec's `AmountSettlementProvider` is realised as functions
  (`p13Capabilities`, `prepareConfidentialPlan`, `interpretEvidence`); a chain-reading `verifyEvidence` adapter is not built.
- **P13-2 `ConfidentialAssetV1` extended** with `underlying` and `rate` (exact ERC-7984 wrapper units); `confidentiality`
  adds `'none'` so the cleartext fixture can never be described as `'fhe'`.
- **P13-3 COMMON types are local** (`ModuleResult`, `AssetRefV1`, capability descriptor): no shared owner package exists on main.
- **P13-4 New local envelope `GPC1`** (AES-256-GCM via WebCrypto, AAD = header + namespace). Same primitive and
  parameters as ADR-0005 and `@ghostpay/ux-vault`, but its own layout; key derivation, wrapping and vault-backup
  inclusion belong to the vault owner (P05) and are not done.
- **P13-5 Zero payment amounts are refused** (`EUINT64_DOMAIN.min = 1`): 0 is the silent-failure value of ERC-7984.
  Fees may be 0 (gross < 400).
- **P13-6 CT-1 preparation is unavailable** in every configuration (unpinned code hashes CT-08, mock-only evidence
  CT-10); only `ctm-cleartext` on 31337 can be prepared/reviewed. Settlement operations are always refused.
- **P13-7 Rollback detection is per session.** A storage writer can restore an older valid envelope across sessions;
  closing that needs an external monotonic counter (owner decision D6).
- **P13-8 Browser evidence is Chromium only** (`npm run test:browser`, not wired into CI); Firefox, WebKit and mobile
  are not qualified.
- **P13-9 No invoice-schema change.** The `amountVisibility` field proposed in `confidential-tokens.md` 5.2 is not added;
  P13 maps unchanged `fixed_token` invoices only (fiat-quoted, native ETH, other token/network refused).

## P13 audit follow-up (2026-11-25, `docs/audits/P13_CONFIDENTIAL_AMOUNTS_QA_20261125.md`)

- **P13-10 Evidence requires provenance.** `interpretEvidence` now takes the receipt `logs` and `pinned` router, token,
  stealth address and handle; without the pinned router's `ConfidentialPayment` and the pinned token's
  `ConfidentialTransfer(router, stealth, handle)` the result is `unknown/unverified-source` (finding B1).
- **P13-11 Record cap on writes.** `ConfidentialRecordStore` takes `{ maxRecords }` (default and maximum 10,000);
  `create` and `importBackup` refuse beyond it, reads tolerate twice the cap, and `exportBackupPages` splits exports
  into 1,000-record backups. Nothing deletes records yet: an archival design is still needed.
- **P13-12 Stricter lifecycle and inputs.** `authorized -> cancelled` is removed; `RecordPatch` has no `sessionEpoch`;
  inputs to `create`, `update`, `interpretEvidence` and `checkFeeRequest` are snapshotted once and type-checked.
- **P13-13 Provenance address rules match the manifest.** `verifyPaymentProvenance` refuses a pinned router, token or
  stealth address that is not a valid EIP-55 checksum or all-lowercase (all-uppercase is refused), and refuses the
  zero address, as `parseAddress`/`parseNonZeroAddress` do (independent review of #840, 2026-12-03).
- **P13-14 Lead review of #844 (2026-12-03).**
  (a) `update` makes a recorded `evidence.txHash` permanent: a different hash is refused (`P13_TRANSITION`), and
  non-terminal evidence (`unknown`) carries the recorded hash forward. When a hash was recorded on the record, verified
  or reverted evidence without it, or with another hash, is refused; a record submitted without a hash takes the first
  terminal hash (pinned by a test; lead decision 2026-12-03, no behaviour change in this dormant module).
  `interpretEvidence` echoes the `txHash` the caller supplies on terminal verdicts (shape-validated, not derived from
  the receipt). Hashes must be lowercase `0x` + 64 hex (`record.ts` `TX_HASH_RE`); callers lowercase before supplying.
  A replacement (speed-up or cancel) cannot be recorded on the same record (fail-closed). Backups written before this fix whose later evidence dropped the hash import as conflicts
  (the local copy is kept); recover by re-interpreting evidence locally (#844 review V10 LOW-2).
  (b) The import record cap counts growth only; an import that
  inserts nothing is allowed in an over-cap store. (c) The SDK port refuses a manifest `relayerUrl` that is not exactly
  the disclosed HTTPS relayer origin string (no path, trailing slash or other spelling; empty only on the local chain). (d) `interpretEvidence` does not derive its pins: callers
  must supply router/token from the reviewed manifest and stealth/handle from the stored plan (documented, not enforced
  in this dormant module). (e) A6 regressions assert structurally that no descriptors are built for oversized input;
  wall-clock bounds are sanity checks only.
- **P13-15 Duplicate plans are the caller's concern (#844 review V10 INFO-3).** `ConfidentialRecordStore.create` accepts
  a second record with the same `planDigest`/`invoiceDigest` under a new `recordId`; the store does not deduplicate
  replacements into new records. By design for this dormant module; plan-digest uniqueness is a later owner question.
- **P13-16 SDK relayer snapshot (#844 review V10 LOW-1).** `createZamaSdkPort().open()` reads `relayerUrl` and `name`
  from the manifest entry once, validates that snapshot and passes only it to the SDK, so an entry changed while the
  SDK loads cannot redirect it.
- **P13-17 P13-07 qualification adapter (2026-12-04).** Record: `docs/future/modules/P13-confidential-amounts/P13-07-QUALIFICATION.md`.
  Status IMPLEMENTED_UNQUALIFIED for the adapter controls; BLOCKED for real execution (no approved protocol, no
  reviewed key pin, no network route, review gate open). Added `src/backends/zama-artifacts.ts` (SDK provenance, FHE key
  pins that are all `null`, verified pinned download, handle/proof checks) and `src/qualification/` (`SessionAuthority`,
  `GuardedZamaPort`, `createQualificationComposition`). Neither is exported. New `CtErrorCode`s: `ARTIFACT_UNPINNED`,
  `ARTIFACT_MISMATCH`, `RESPONSE_INVALID`, `STALE_RESULT`, `TIMEOUT`, `SESSION_LOCKED`, `CAPABILITY_REFUSED`.
  `ZamaSession` methods take optional `{ signal, timeout }`. `createZamaSdkPort` takes optional `relayer` pins and
  always passes `debug: false`.
- **P13-18 Transport isolation refused.** Item 5 above stays true for 3.7.1: no SDK transport hook. The qualification
  composition reports `perJobTransportIsolation: 'refused'` and throws `CAPABILITY_REFUSED` on request. The
  `DecryptScheduler` `isolate` hook is not wired to the Zama port.
- **P13-19 SDK key cache is process-global (Q-ART-2).** `@fhevm/sdk` 0.13.2 caches the supplied key per runtime and
  relayer URL, and the first write wins. A pinned key is only effective in a fresh page/process.
- **P13-20 Review fixes on #853 (2026-12-04, independent AI-assisted review on `b98f80c4`).** (1) Lazy SDK init: the
  guarded port now counts unsettled SDK work (open and each request) and releases the lease only once the session is
  closed and that work has settled. (2) `fetchRetries` removed: the pinned SDK ignores it, and the record now says
  that network retries and 429 throttling retries apply (Q-REQ-1). (3) The disclosure names the RPC's ACL reads that
  pair handles with the user and contract during user decryption. The composition requires `disclosureDigest`
  consent to that list. Also: a queued request is never granted after its deadline; decrypt handles are checked
  before any request; key artifacts must come from the pin's explicit `origins`.
- **P13-21 Re-review fixes on #853 (2026-12-04, independent AI-assisted re-review on `61f65ec2`).** (1) Disclosure v2
  names the RPC's ACL read during public decryption and states relayer retries as total attempts (3 = 2 further).
  `qualificationDisclosureDigest` now covers the exact RPC URL, relayer URL and key origins, so a changed endpoint
  needs new consent. (2) Fencing inside one operation: with `open({ fence })`, the SDK port hands the SDK one fenced
  EIP-1193 provider (viem `retryCount: 0`; send, sign and wallet methods refused) and a local account whose EIP-712
  signing checks the fence and whose transaction and message signing is refused. `Lease.checkpoint` also fails on an
  elapsed deadline before its timer runs. (3) `ZamaSdkPort.checkHandle`: `ZamaBackend` checks a non-zero handle's
  chain, type and version before unsealing the stealth key or opening a session. (4) The SDK's own relayer redirects
  and unbounded response parsing are disclosed as Q-NET-2, not enforced.

- **P13-22 December 4 continuation.** Source base `068a010881627ce41faa75cd5e2f77de5d0aae12` (#853).
  Backend operations and queued SDK startup now use scalar snapshots so validation and execution cannot see
  different caller-mutated terms. Revoked leases are checked before effect startup, and re-unlock aborts stale
  active/queued authority while retaining the active SDK lease until its underlying work settles.
- **P13-23 Recovery integrity.** Accepted backup imports now advance the session revision watermark without
  letting discarded divergent backups poison it. Record decoding requires `delivered` evidence for `verified`
  and `reverted` evidence for `reverted`. Matching legacy terminal records without hashes remain supported;
  corrupt ciphertext is kept and exportable. This does not provide cross-session rollback protection.
- **P13-24 Bounded provenance.** Receipt verification reads only required own data fields, bounds receipt/topic
  counts, and checks exact existing ABI event sizes before decoding. Accessor fields and malformed entries cannot
  throw raw errors or prevent later genuine logs from being checked. This primitive still trusts the caller's
  source/receipt/finality inputs; it is not the missing integrated settlement-evidence provider.
- **P13-25 Local qualification verdict.** The real-TFHE runner now fails for false or missing mandatory Node/browser
  verification instead of exiting successfully with a false browser result. Five acceptance-policy regressions
  run before the normal Vitest suite. Fresh local Node/Chromium crypto and recovery evidence, parallel AI review,
  compatibility limits, and unchanged live-execution gates are recorded in
  [`P13_FHE_CONTINUATION_20261204.md`](../../docs/handoffs/P13_FHE_CONTINUATION_20261204.md).

- **P13-26 Artifact pin binding follow-up.** Lower-level artifact helpers now capture known descriptor fields,
  both key artifacts and metadata before validation and before any download awaits. Both downloads retain the
  original fetch function and live abort signal. Changing a caller's URL, size, digest, CRS, metadata or options
  cannot rewrite the verified request; capture errors are fixed-message failures. Eighteen new regressions failed
  before repair; both artifact suites then passed 54/54 with two additional request-accessor controls. The normal
  qualification composition already freezes its configuration. This repair supplies no network key/CRS pin,
  does not qualify a real SDK session, and leaves the settlement gate disabled.

- **P13-27 Offline SDK artifact verification (Q-ART-3 partial).** A representative isolated SDK browser graph now
  has an offline build/verifier under `qualification/browser-artifacts/`. It verifies actual emitted gzip/base64
  WASM and embedded thread-worker bytes against existing provenance pins, with separate main/offload requirements,
  build-source inventories, bounded decompression and corruption/removal negatives. Seventeen Node regressions run
  in the package test command; `qualify:browser-artifacts` runs the real local build and its eight output negatives.
  Fourteen emitted files and ten embedded payloads verified. This is not the actual app build or live SDK execution;
  runtime selection, cache isolation, workers, transport and settlement remain unqualified. The report retains
  alternate bundled versions and the browser-externalization warning rather than suppressing them.

- **P13-28 Dormant HE-standard parameter table (2026-12-06).** `src/future/p13/he-params.ts` copies the 132 rows of
  the HomomorphicEncryption.org 2018 standard table as printed in OpenFHE (`openfheorg/openfhe-development` commit
  `b59e1f291965f14fbee5172cd83a20f5b856204f`, v1.6.1, `src/core/lib/lattice/stdlatticeparms.cpp` lines 124-260),
  with the file's BSD-2-Clause notice and copyright lines kept in the header. The rows were generated by script from
  the C++ and diffed against the evaluation table: 132/132 identical [E]. Lookups (`maxLog2Q`, `minRingDim`,
  `checkParams`) return `null` or a reason outside the table instead of OpenFHE's 0 or "twice the largest" fallback.
  The 65536 and 131072 rows (error and ternary only) are flagged `extended: true`: the source does not document their
  origin and they are not in the 2018 table as recalled [U], so they count as outside the table unless the caller
  passes `allowExtended`. Source quirk copied as is: uniform/128_classic/32768 = 880, below ternary 881 and error 883;
  no test asserts an ordering for the uniform rows. This is a table lookup, not a lattice estimate; newer estimator
  runs may differ, and result text never calls parameters protective. No cross-check against the standard document
  or SEAL was available here [U]. Current relevance is low: the CT-1 Zama backend fixes its own parameters and
  GhostPay never selects RLWE parameters; the check would matter only for a future backend that declares ring
  dimension and modulus. Not exported from `src/index.ts`, not wired into UI, manifest or gate; no dependency added.
  Record: `docs/future/modules/P13-confidential-amounts/OPENFHE-EVALUATION.md`.

- **P13-29 Review fixes on main `3d233bc0` (2026-12-06, AI-assisted review).** (1) `importBackup` with no local
  entry now applies the same rules as against a local copy, to the last envelope this session observed for the id
  (kept as ciphertext only, reopened when needed): an older revision, an equal revision with different bytes, another
  plan under the same id, a branch that drops a possible on-chain effect, or one that loses or changes a recorded
  transaction hash is a conflict and nothing is written. Before, storage loss plus a divergent backup could turn an
  `authorized` record into `cancelled` within one session. Cross-session rollback is still P13-7. (2) `assertKeyPin`
  requires `tfhe`/`kms` to equal `ZAMA_SDK_PROVENANCE` at runtime, not only by type. (3) A non-string `relayerUrl`
  is a fixed-message `INVALID_INPUT` `CtError`, not a raw `TypeError`; the relayer origin is still checked against the
  chain only by the SDK. Regressions in `store.recovery-integrity.test.ts` (4 failed before the fix) and
  `zama-artifacts.test.ts` (2 failed before the fix). P13 stays dormant; gate and pins unchanged.

- **P13-30 Fuzz and stress tests; he-params hardening (2026-12-06).** New seeded `*.fuzz.test.ts` files (he-params,
  store model, zama-artifacts, authority, composition) fill gaps left by `fuzz.test.ts`/`stress.test.ts`; they run in
  the package's normal vitest config. The he-params fuzz found two small defects in the dormant lookups, fixed with
  regressions that failed before: (1) `allowExtended` was read through the prototype chain, so an inherited or
  `Object.prototype`-polluted `allowExtended: true` opted in to the `extended` rows; it is now read only as an own data
  property (accessors are never invoked, a throwing proxy means "not opted in"). (2) `checkParams` let a throwing
  accessor or proxy on its input escape as a raw error (possibly carrying text from the caller); it now returns
  `{ ok: false, reason: 'parameters could not be read' }`. Table data and results for plain inputs are unchanged.
  The store model fuzz found a third: `ConfidentialRecordStore.create` for an id this session had already seen, after
  its stored entry disappeared, committed a fresh revision-1 `prepared` record over a possible effect and only then
  threw `P13_RECORD_ROLLBACK` (storage changed although the call failed). `create` now refuses such an id with
  `P13_RECORD_CONFLICT` before writing; the id can only come back through `importBackup`, whose rules apply. Regression
  in `store.recovery-integrity.test.ts` (failed before). Across sessions P13-7 still applies.
  The artifact fuzz (`zama-artifacts.fuzz.test.ts`) found four more, each fixed with a regression that failed before
  (the fuzz properties themselves): (a) a response object whose own accessor or stream threw (a non-conforming `fetch`
  result) escaped `fetchPinnedBlob` as a raw error; it is now `ARTIFACT_MISMATCH` (or `CANCELLED` when aborted), and a
  stream chunk that is not a `Uint8Array` is refused instead of leaving the byte count `NaN` and the read loop endless.
  (b) A non-string pinned `url` (a `URL` object or an object with a changing `toString`) passed validation and was
  handed to `fetch` as an object, so the request URL could differ from the one validated; `url` and `sha256` must now
  be strings. (c) `assertKeyPin` with a non-object `publicKey`/`crs` threw a raw `TypeError`; it is now
  `ARTIFACT_UNPINNED` (the `loadVerifiedFheKey` snapshot path already refused it). No pin was added or relaxed.
  The composition fuzz (`src/qualification/composition.fuzz.test.ts`) found a fifth: `createQualificationComposition`
  let a config that is not plain data, a throwing accessor or proxy, or a field of the wrong type escape as a raw
  `TypeError`/`DOMException`/caller error (a throwing getter's text, e.g. the RPC URL, reached the caller), and checked
  `config.marker` on the live object before the snapshot. All validation up to the consent check now runs on the
  snapshot inside one boundary that turns any non-`CtError` into `INVALID_INPUT` "qualification config is invalid";
  the marker is checked on the live object and again on the snapshot. A missing `manifest` still falls back to the
  shipped CT1 manifest (no router pinned, every operation refused); the router/token shape is checked by `ZamaBackend`
  at use, not when the composition is built (unchanged).
- **P13-31 Terminal reason dropped on reorg (2026-12-06, QA A09 follow-up).** The new behavioural scenario test
  (`lifecycle.scenario.test.ts`) showed that `store.update` carried a record's whole `evidence` forward, so a
  `verified` record re-filed as `submitted` after a reorg kept `reason: 'delivered'` (and `reverted` kept
  `reverted`): a verdict about the old chain view stayed on a pending record. Leaving `verified` or `reverted` now
  keeps only the recorded `txHash` unless the patch supplies evidence. Regression failed before the fix. Summaries
  never carried evidence and `interpretEvidence` was not affected; no pin, rule or threshold was changed.
- **P13-32 P13-TFHE-QA qualification infrastructure, evidence reconciliation, and runner hardening (2026-12-08).**
  Without modifying `src/**`, contracts, or apps, the TFHE local qualification runner under `qualification/tfhe-*.mjs` was
  hardened to schema `ghostpay.p13.tfhe-local-qualification/v2` with SHA-256 receipt integrity, commit/lockfile/WASM
  provenance binding, atomic round checkpointing, lock-guarded resumability, sanitized diagnostics, deterministic PRNG IDs,
  Chromium/Firefox/WebKit real-WASM execution, Tor Browser explicit unqualified status, and an offline CI workflow
  (`.github/workflows/p13-tfhe-qualification.yml`). Five confirmed in-scope defects were reproduced and fixed by TDD:
  (1) `tfhe-reconcile.mjs` failed in shallow CI git checkouts (`git log` ambiguity); fixed by checking
  `git rev-parse --is-shallow-repository` and degrading commit-log provenance cleanly to `null` instead of fabricating SHAs.
  (2) Fuzzing (`tfhe-fuzz-padded-proof-finding-20261208.json`, seed `20261208a1b2c3d4e5f60718293a4b5c`, iterations 85–89)
  exposed upstream `@fhevm/sdk`/`tfhe` v1.5.3 `ProvenCompactCiphertextList.safe_deserialize` silently ignoring trailing bytes
  (`proof || pad`, 1–4,096 B). Fixed in qualification verification via canonical `deserializeStrictProvenList` (requiring
  round-trip `safe_serialize` length/byte equality) and added `paddedProof` as an eighth mandatory negative check; upstream
  non-canonical acceptance is reported to P13 production owners in `docs/handoffs/P13_TFHE_QA_20261208.md`.
  (3) Concurrent worker threads and HTTP server keep-alive sockets prevented natural Node process exit in `tfhe-runner.mjs` /
  `tfhe-browser.mjs`; fixed via explicit `parentPort.close()`, `worker.terminate()` on batch settle, and
  `server.closeIdleConnections()`/`closeAllConnections()`.
  (4) Sequential synchronous WASM execution starved `SIGTERM`/`SIGINT` delivery (`exit 0` instead of `143`/`130` under fault
  injection); fixed with macrotask signal yields before/between round stages and in negative checks.
  (5) Budget stops (`--duration-seconds`) via `postMessage({ type: 'stop' })` alone did not interrupt synchronous multi-round
  worker loops; fixed by propagating an atomic `SharedArrayBuffer` `stopFlag` into `tfhe-worker.mjs` alongside 15 ms inter-stage
  event-loop yields. An independent AI-assisted source audit on commit `1ed9a726` identified seven further hardening items
  (requiring `paddedProof` in `REQUIRED_NEGATIVE_CHECKS_V2`, adding an exclusive `.recover` guard to close stale-lock TOCTOU
  races, rejecting vacuous zero/empty counts in fuzz/stress CLIs, pinning `@fhevm/sdk` integrity and rejecting conflicting
  `--require-clean`/`--allow-dirty`, latching `maxRssMB` stops, rethrowing `TypeError` in `refusedWithDiagnostic` + logging
  validation failures, and rejecting proxies/non-enumerable keys/oversized checkpoints/non-executable browser binaries), and PR `#888`
  Graphify P2 review fixes closed the remaining interrupt-recovery resume kind/count validation, concurrent fuzz/stress writer locking,
  and incomplete-run stale report cleanup gaps, all resolved with Red-Green tests (`83/83` Node qualification tests). On
  2026-12-09 (post-`#888` merge `608fad6f`), launching the 2-hour soak with `--max-rss-mb 6000` exposed `ReferenceError: rssPeakMB is not defined`
  in `tfhe-runner.mjs`; fixed by hoisting `let rssPeakMB` before `budgetExceeded()` with Red-Green test (`b49ac28c`, `84/84` Node tests),
  followed by a verified `245`-round resumable real TFHE soak (`tfhe-soak-2h-20261209.json`, digest `76a5d913…`, `8,037 s` / `2.23 h`
  active across `15` slices incl. `4` host `SIGKILL` recoveries at `589.4–590.0 s`, `881–904 MB` RSS, `8/8` neg, Chromium `159.0.8154.6`).
  Subsequent 2026-12-09 adversarial security/QA audit remediation (Waves A–C on PR `#936`, AI-assisted review only; does not satisfy
  `P13-07-A05`) hardened fail-closed provenance/dirty-tree checks, pinned TFHE JS asset hashing, deterministic test IDs, negative
  polarities, lock recovery, context egress/Host/Tor-symlink checks, and strict fuzz/stress/reconcile CLI parsers (`91/91` Node
  qualification tests and `6/6` committed v2 receipts verified `--require-clean`).
  All runs used disposable keys and 64-bit local CRS only; Tor Browser remains unqualified, uninterrupted single-process 2h soak stays
  `partial` (`590 s` container ceiling), and P13 settlement stays disabled (`P13_SETTLEMENT_DISABLED`).
- **Port onto main, 2026-12-09.** Items P13-33 to P13-49 re-apply the fixes of the earlier phase C-F branch (ref
  `backup/p13-phaseF-20261203`, last commit `5cba3062`; that branch's numbers P13-15 to P13-33 are different items from
  main's P13-15 to P13-31 and are not used here) on top of main's verified-key, fence and relayer-pin design. P13-32 is
  taken by open PR #888, so re-check the numbers against main before merging. Each ported property has a test that failed
  on the pre-port tree. P13 stays dormant: nothing here is exported from `src/index.ts`, no gate, pin value or threshold
  was changed except as stated in P13-38.
- **P13-33 CT-1 evidence structure is checked in `ZamaBackend` on every port.** The shared checks in
  `src/backends/zama-artifacts.ts` (`assertSdkHandle` with kinds `input`, `computed` and `any`, `assertInputEvidence`,
  `assertDecryptionProof`, `assertUint64`) run in `encryptAmount`, `userDecrypt` and `finalizeUnwrap`, and the
  qualification port uses the same ones. Encrypt evidence: an euint64 handle (version 0, input index 0) of the session
  chain; an input proof with exactly one handle equal to the returned handle, 1..32 coprocessor signatures with `v` in
  {27, 28}, `0 < r < n`, `0 < s <= n/2` and no duplicates, total length `35 + 65 * signers`, `extraData` exactly `0x00`.
  KMS public-decryption proof: 1..32 signatures with the same rules and `extraData` empty (v0) or `0x01` followed by a
  non-zero context id (v1); v2 is refused. Decrypted values must be in the uint64 range. A bad SDK response is
  `RESPONSE_INVALID`. A caller-supplied handle for another chain or type is `INVALID_INPUT`, before any session opens, so
  the stealth key is not unsealed for it; an unwrap request id must be a computed handle (index `0xff`). These checks are
  structural only: signatures are not verified against the signer sets, which stays on-chain, and a proof that passes can
  still revert. If live Sepolia uses more than 32 signers or a v2 KMS `extraData` (neither observed), every pay and
  finalize fails closed. The qualification adapter's caller-handle errors are now `INVALID_INPUT` (before, a handle for the
  wrong chain reached the guarded port). Known-answer vectors: `src/backends/fixtures/ct1-kat.json`, generated from the
  pinned `@fhevm/sdk` 0.13.2 with public test-mnemonic keys; tests in `src/backends/zama-evidence.test.ts`.
- **P13-34 Cleartext-runtime proof refused.** The SDK's cleartext runtime (chain 31337) writes the plaintext amount into
  the input proof's `extraData`. The input-proof rule above requires `extraData` to be exactly `0x00`, so
  `encryptAmount` refuses that evidence with `RESPONSE_INVALID` and it cannot reach `payConfidential` calldata. The
  cleartext runtime still works for operations that need no proof.
- **P13-35 Proof bytes in calldata.** `calldata.ts` `assertProofBytes` refuses any proof argument that is not a string, is
  empty, not whole-byte `0x` hex or longer than `MAX_PROOF_BYTES` (64 KiB), with `INVALID_INPUT`, in
  `encodePayConfidential` and `encodeFinalizeUnwrap`, whatever backend produced the proof.
- **P13-36 Encrypt fails closed without a verified key; key metadata is bound to chain and relayer.** In
  `createZamaSdkPort`, an encrypting session on a chain other than 31337, with a non-cleartext runtime, and without a
  `loadVerifiedFheKey` result in `ZamaRelayerPins` refuses `encrypt` with `ARTIFACT_UNPINNED`; before, the SDK fetched
  whatever key the relayer named. A verified key whose metadata names another chain or relayer than the manifest is
  `ARTIFACT_MISMATCH` at open. The qualification composition refuses a key pin whose `relayerUrl` differs from the
  manifest's with `ARTIFACT_MISMATCH` before anything is downloaded. Pinned key bytes are copied into plain fresh
  `Uint8Array`s at open (a non-byte value is `INVALID_INPUT`).
- **P13-37 SDK chain preset is compared with the manifest at open.** `assertPresetMatchesManifest` compares, case
  insensitively, the preset's chain id, gateway chain id, ACL, KMS verifier, input verifier, wrappers registry, both gateway
  verifying contracts and, on 31337 only, the executor, with the manifest snapshot taken at open. A difference is
  `MANIFEST_MISMATCH` before any signer is created. Before, the preset was spread into the SDK config unchecked and only a
  static test compared it with the shipped manifest.
- **P13-38 Gateway block in the manifest; pinned manifest digest changed.** `CtChainManifest` gains
  `gateway: { decryption, inputVerification }`, filled in `manifest/confidential.testnet.json` from the
  `@zama-fhe/sdk` 3.7.1 presets (Sepolia `0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478` and
  `0x483b9dE06E4E4C7D35CCf5837A1668487406D955`; 31337 `0x5ffdaAB0373E62E2ea2944776209aEf29E631A64` and
  `0x812b06e1CDCE800494b79fFE4f925A504a9A9810`), with a provenance line. Because the manifest bytes changed, the pin
  `PINNED_MANIFEST_DIGESTS['ct1-zama']` in `src/future/p13/asset.ts` changed from
  `sha256:be131b2fcdfd0b0ad3edd5dea760ba9ca9326f7ae18e21b13f25af0eebd32c9e` to
  `sha256:570c59a0f5ddf7f1911ba603bb826620e860abd992cae5782fcbec7a66da2251`. The new value was computed from the new
  manifest by the porting worker, not reviewed against an external source; the owner should confirm it. No pinned code hash
  or key pin value was added (`codeHashes` stay `null`, `CT1_FHE_KEY_PINS` stays unpinned).
- **P13-39 Key read-back before the first encrypt (residual).** The SDK key cache ignores a supplied key when an entry
  for the relayer already exists, so the verified key says nothing about the key in use. On the first encrypt of a session
  the port reads `relayer.fetchFheEncryptionKeyBytes()` and compares the public key and CRS byte for byte with the verified
  key: a failed read is `BACKEND_UNAVAILABLE`, an unexpected shape `BACKEND_UNAVAILABLE`, a difference `ARTIFACT_MISMATCH`.
  A failed check is not remembered, so the next encrypt checks again. Residual: the check covers only the first encrypt
  of a session and relies on the SDK's process-global cache (P13-19), so a cache entry that changes later is not seen.
  The read-back compares the pinned bytes with what the SDK serializes from its in-memory key; if a future SDK
  serializes a deserialized key differently, encrypt fails closed with `ARTIFACT_MISMATCH`. That costs availability only;
  wrong key material is never accepted silently. Exercised with fakes only; nothing was read from a live relayer.
- **P13-40 Decrypt sessions carry no key (lazy key load in the composition not ported).** `ZamaSessionPurpose`
  (`'encrypt' | 'decrypt'`): `userDecrypt` and `finalizeUnwrap` open with purpose `decrypt`; such a session is opened
  without the FHE key in its relayer pins and refuses `encrypt` with `BACKEND_UNAVAILABLE` ("session was opened for
  decryption only"). An absent or unknown purpose is an encrypting session. The guarded port forwards only `decrypt`.
  **Not ported:** a lazy, per-purpose key load in `createQualificationComposition`. The composition still downloads and
  verifies the key before it returns a backend, so during a key-host outage the qualification composition cannot be built
  and decryption is blocked with it, although a decrypt session itself no longer needs the key.
- **P13-41 Encrypt result count.** An encryption that returns no handle is `BACKEND_UNAVAILABLE` ("encryption returned no
  handle"); main used `DECRYPT_FAILED`. More than one handle is `RESPONSE_INVALID`. Residual: the plain `ZamaBackend` has
  no deadline on session open; bounded open and request time comes only from the lease, fence and `guarded()` path of the
  qualification composition.
- **P13-42 Published declarations name no optional-SDK type.** `ZamaSdkModules`, `ZamaSdkInstance` and `ZamaRelayerConfig`
  are structural types, because `@zama-fhe/sdk` is an optional dependency; the implementation still uses the real SDK
  types internally, and a compile-time assignability test keeps the two matching. After `npm run build`, no `.d.ts` in
  `dist` imports `@zama-fhe/*`.
- **P13-43 Three privacy modes; only `standard` selectable (dormant).** `src/future/p13/modes.ts` lists exactly
  `standard`, `confidential-fhe` and `shielded-zk`; there is no hybrid mode. `selectableModes()` returns only `standard` for
  any argument, and unavailable modes are never listed for display. Every displayed line is a P13 copy key checked by
  `findForbiddenWording`; `modeDisclosureDigest` covers the exact wording. The copy names the unwrap dependency on a live
  Zama decryption service, the pause, block, upgrade and signer powers, and the relayer and RPC provider exposure. To pass
  the package wording guard, two FHE lines say "amount ciphertext" (`P13_MODE_FHE_PROTECTS_1`, `P13_MODE_FHE_PARTIES_3`),
  which changes their disclosure digests; no acknowledgement is stored anywhere. Design record: ADR-0030 and
  `docs/future/modules/P13-confidential-amounts/PRIVACY_MODES.md`. Internal: not exported from `src/index.ts` (P13-1).
- **P13-44 Seller-signed confidential terms; verified-copy use.** `src/future/p13/terms.ts`: domain
  `GhostPay/confidential-terms/v1\n`, canonical JSON, keccak256, low-s secp256k1 ECDSA (`@noble/curves` and
  `@noble/hashes`), bound to the invoice by signer, `invoiceDigest` and chain; the invoice format is unchanged. Terms are
  decoded once into a frozen verified copy and binding and export read only that copy. `assertSettlementMode` settles only
  the bound mode, only if both the caller's list and the catalogue's own `selectableModes(undefined)` offer it, and never
  substitutes, downgrades or upgrades. Present terms that fail are refused (`P13_TERMS_INVALID`, `P13_TERMS_MISMATCH`,
  `P13_MODE_UNAVAILABLE`, `P13_MODE_MISMATCH`), never read as standard. **Limit:** absent terms are not authenticated;
  removing terms in transit makes the invoice standard, and a seller who signs two sets of terms for one invoice lets the
  forwarder choose (ADR-0030 gate 11, owner decision D3).
- **P13-45 One transaction hash settles at most one record per namespace.** `ConfidentialRecordStore.update` refuses
  `verified` or `reverted` without a transaction hash (`P13_TRANSITION`), and `create` refuses a record that already carries
  one (`P13_RECORD_INVALID`). The first record to record a hash claims it by compare-and-set on a non-record key
  `<ns>/tx-<digest>`; any other record is refused with `P13_RECORD_CONFLICT` (not retryable), in `update` and in
  `importBackup` (counted as a conflict). A hash carried while a reorg leaves a verdict is not re-claimed, and
  re-verifying re-claims idempotently, also from a reloaded store. A claim is written before the record compare-and-set and
  never released, so a write that loses a later race leaves a claim that only refuses other records; this is the one
  exception to "a failed operation changes no storage". A legacy verified or reverted record without a hash is still
  imported and claims nothing (P13-23 recovery). Claim keys are not records: they are not listed, counted, exported or
  capped. Claims do not survive storage loss, unlike the session's revision watermark, so a wiped namespace can claim a
  hash again. The model fuzz test now asserts that no hash appears on two stored records and that claim and salt keys are
  never overwritten.
- **P13-46 Salted claim keys; a lost salt fails closed.** The claim digest is sha256 over `GhostPay/p13/tx-claim/v2\n`, a
  random 32-byte per-namespace salt, the namespace and the hash. The salt is sealed with the record sealer under
  `<ns>/claim-salt`, so readers of key names cannot test candidate public hashes (the number of claims stays visible). The
  salt is read on every claim: if the key is absent and the store holds a salt, the same salt is put back with
  compare-and-set and never replaced; another envelope of the same salt is accepted. A different, unreadable, wrong-length or
  moved salt fails closed with `P13_RECORD_CONFLICT` ("claim salt unreadable"), and so does a store that holds no salt and
  finds claim keys without one. Such a namespace has no in-app recovery path: verdicts stay blocked until the claim keys are
  removed by hand or a store holding the original salt restores it. Records stay readable and exportable. This fixes a
  cached-salt design of the earlier branch that, after an in-session wipe, wrote claims under a salt that was not stored.
- **P13-47 Wording guard also refuses "break(s/ing) the (on-chain) link".** `findForbiddenWording` (`src/copy.ts`) now
  refuses claims that two on-chain events cannot be matched, in addition to the rules listed in item 10 of this file
  (that item is not rewritten here). The shielded-pool summary says the deposit is hidden among the deposits of a small
  test crowd and does not claim the link is broken.
- **P13-48 Exact runtime pins for `@noble/curves` and `@noble/hashes` 2.4.0.** Declared in `package.json` for
  `future/p13/terms.ts` (already used elsewhere in the repository at that version); `boundary.test.ts` now requires every
  bare production import to be an exactly pinned runtime dependency and allows noble subpaths only from `terms.ts`.
  `THIRD_PARTY.md` lists the package as a user of both.
- **P13-49 Partially resolved (2026-12-10); items (2)–(4) remain.** (1) Executed on `solc 0.8.28` + `@fhevm/hardhat-plugin`: `packages/confidential-contracts/test/r1-replay.test.ts` (verifies `finalizeUnwrap` rejects empty `'0x'` and corrupted proofs before consumption without consuming the pending request, rejects post-consumption empty-proof and replay attacks, and `payConfidential` rejects empty/truncated `inputProof`, cross-sender replay, and post-ACL-grant `'0x'` empty-proof handle reuse) and `packages/confidential-contracts/test/differential.test.ts` (boundary errors + `12` seeded multi-actor traces across Hardhat fhEVM and `CleartextLedger` verifying decrypted balance, fee, conservation, underlying, and ACL parity), alongside `npm run test:quick -w @ghostpay/confidential-contracts` (with `chainGuard.test.ts` pending when Foundry `anvil` is absent locally). (2) The earlier branch's differential test against the `@fhevm/sdk` 0.13.2 parsers and
  its generator script (`scripts/gen-ct1-kat.mjs`) were not ported: `@fhevm/sdk` is not a declared dependency of the
  package, so only the generated vectors are used. (3) Open timeouts on the plain `ZamaBackend` (see P13-41). (4) The
  earlier fuzz ledger, mutation and benchmark evidence is not carried over; it was measured against different code.

- **P13-50 Property and fuzz ledger.** The critical CT-1, SDK-port, terms, mode-catalogue and settlement-claim
  invariants are qualified by fast-check properties in dedicated `qual.*` test files, each compared with an independent
  oracle restated in the test. They run at small fixed defaults in CI and at the qualification bar through
  `scripts/p13-qual-fuzz.mjs`. A property counts only executed cases; the ledger keeps one row per property name, never
  sums repeats, and treats a name used in two files as an error. The script refuses malformed arguments before running,
  decides its verdict before writing evidence, and on any failure or shortfall writes nothing and exits non-zero.
  Evidence: `docs/future/modules/P13-confidential-amounts/evidence/fuzz-ledger-20261209.*` (19 properties at 100,000
  each, 1,900,000 total). Known residual: a valid claim-salt envelope copied from another store of the same namespace is
  adopted by a fresh store, which then cannot see claims made under the original salt; a store that already holds a salt
  refuses it.
- **P13-51 Mutation testing.** `scripts/mutate-security.mjs` runs only against a separate disposable git worktree and
  refuses any file inside the checkout holding the script, and any file inside a git main working tree whichever copy
  of the script runs (audit SB-03; linked worktrees and plain non-git copies stay allowed). One exact single-match mutant at a time, restored on exit,
  signal or crash; a mutant is killed only by a failed test, and collection failures, timeouts and invalid anchors fail
  the run. Every survivor must be declared equivalent with a written argument. Fixed refusal messages are part of the
  contract and are pinned by killer tests in `security.mutants.test.ts`. Final run: 291 mutants, 283 killed, 8 declared
  equivalent, 0 undeclared, 0 errors (`evidence/mutation-20261209.*`).
- **P13-52 Browser storage checks.** The browser qualification asserts the exact IndexedDB key classes (record keys,
  settlement-claim keys and the sealed claim salt only), that the key store holds only the record key, and that the paid
  transaction hash appears in no stored key or value in either letter case. `P13_BROWSER_STRESS` must be a positive
  decimal integer from 1 to 10,000 (the store record cap) or the run is refused before any build; the stress phase
  exports and restores every backup page (audit QA-02). Residuals: the leak check has no committed planted-leak negative
  control, and it looks for the hash as hex text only (not raw bytes, base64 or UTF-16; audit QA-03, no leak found).
- **P13-53 Dormant settlement verification library (GP-P13-CV).** `src/future/p13/settlement/` is not exported and no
  app imports it. It implements `docs/future/modules/P13-confidential-amounts/SETTLEMENT-VERIFICATION.md`: fee terms,
  the payer statement and seller expectation, an input-proof parser and attestation check, payer and seller evidence
  verifiers and a sealed local registry. Differences from the entries above: (a) P13-33: the module has its own
  input-proof parser with the same 1..32 signer bound, `v`/`r`/`s` rules, duplicate refusal and `extraData` exactly
  `0x00`, and it also checks signatures against pinned signers when the pins carry a signer set; (b) P13-37/P13-38:
  settlement pins are a second reviewed input for what the manifest lacks (router, token, announcer, fee recipient,
  signer set, threshold), and the pin values the manifest has (gateway chain id, input-verification contract,
  coprocessor, ACL, and a GhostPay router or tokens once pinned) must equal it, so a later change to those manifest
  values makes statements locked under the old pins fail verification with `P13_MANIFEST_MISMATCH` (manual review);
  (c) P13-45: the registry keeps its own `(chainId, txHash)` uniqueness beside the
  record store's per-namespace claim; (d) P13-52: the registry key `p13-settle:<namespace>/registry` is a fourth key
  class, so wiring it into the same IndexedDB store needs that class added to the browser key-class check, or a
  separate store; (e) statement, expectation and registry use the core `keccak256:` invoice digest. D5 randomized fees
  are BLOCKED on CT-1 (spec section 8). Not audited; the reviews were AI-assisted.

## P13 audit fixes (2026-12-09, `docs/future/modules/P13-confidential-amounts/AUDIT_20261209.md`, AI-assisted)

- **P13-54 Input, pins and copy.** (1) `validatePayParams` requires `bufferWei` to be a bigint in uint256 and `deadline`
  a bigint, before any encryption or input proof (SA-01). (2) `MAINNET_CHAIN_IDS`, `BACKEND_CHAINS`, `CT1_MANIFEST` and
  the key-pin `origins` are deep-frozen (SA-03); pinned digests are unchanged. (3) `createZamaSdkPort` refuses
  `moduleVersions` other than the `ZAMA_SDK_PROVENANCE` WASM pins with `INVALID_INPUT` before loading the SDK (SA-05).
  (4) New NOT-protected copy key `CT_NP_FEE_RECIPIENT` (spec R-4); `CT_NP_DECRYPTORS` and `CT_HIDES_AMOUNT_ONLY` name
  the fee recipient (SA-06). The router NatSpec now states the single-payment residual too (comment only, approved by the
  owner 2026-12-09; no logic change). (5) `findForbiddenWording` normalises (NFKC, format characters removed),
  bans derived forms (`anonym*`, `untraceab*`, `unlinkab*`, `private*`, `mix*`, `encrypted-amount`) and reports any
  non-ASCII character other than typographic punctuation (SB-02, QA-01). `hosted` is still not banned: the relayer
  disclosure uses it; owner decision.
- **P13-55 Stealth key unsealed only under a lease.** `ZamaSdkPort` may declare `opensWithSigner`; `ZamaBackend` then
  passes the signer instead of an unsealed key. `GuardedZamaPort` unseals only after its lease is granted and checked,
  re-checks the lease after unsealing, and holds the key until the session closes. A signer failure maps to
  `DECRYPT_FAILED` with a fixed message (SA-04). Plain ports, including `createZamaSdkPort`, keep the old path.
- **P13-56 Store concurrency.** (1) A successful create or update compare-and-set only raises the high-water mark; a
  read below it re-reads once before reporting `P13_RECORD_ROLLBACK` (FZ-02, FZ-03). `list` still reports a genuine
  rollback as `corrupt`. (2) The configured record cap is best-effort under concurrent tabs; reads are bounded by
  `MAX_READ_RECORDS` (2 x 10,000), so an overshoot never locks out list, export, import or reconcile (FZ-04).
  (3) A claim re-reads the claim salt after its claim write and fails closed with `P13_RECORD_CONFLICT` if it changed;
  the claim is left in place (FZ-01). This narrows but does not close the race. If the salt key is deleted from outside
  the app while two fresh tabs claim, the second tab's check of existing claims can be out of date, and both records
  can commit one hash (`salt-removal-race`, case 866 of 100,000). The "lost salt fails closed" rule of P13-46 holds only
  for a store that already holds the salt. Owner decision 2026-12-09: accepted as a residual for now and tracked as a
  blocker before settlement activation. It must be closed together with the settlement verification library (P13-53) and the
  external monotonic store (P13-7 / D6), not by a claim-format change made here. A deleted claim key is still the documented P13-45 storage-loss residual
  (`residual.audit-FZ-01.test.ts`). (4) Only states with a possible effect may record a transaction hash: `update`
  refuses with `P13_TRANSITION`, and `importBackup` counts such an entry as a conflict and never claims it (SB-01).
  Stored records of the old shape still load.

- **P13-57 Payer delivery requires a pinned input attestation.** Revision 4 of the dormant settlement verifier reports `unknown/unverified-source` when the payer’s input signer pins are missing. Fetching more confirmations or retrying decryption cannot supply the missing trust data. Reorganized receipts still yield `reorged` so the registry can return a bound entry to submitted. Definitive payment failures retain their reason. The seller’s receipt checks and the settlement activation gate retain their existing behavior.
