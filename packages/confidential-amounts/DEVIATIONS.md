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
- **P13-14 Lead review of #844 (2026-12-03).** (a) `update` makes a recorded `evidence.txHash` permanent: later evidence
  carries it forward and a different hash is refused (`P13_TRANSITION`), so import (A1) no longer counts a legitimate
  submitted -> verified/reverted progression as a conflict. (b) The import record cap counts growth only; an import that
  inserts nothing is allowed in an over-cap store. (c) The SDK port refuses a manifest `relayerUrl` that is not the
  disclosed HTTPS relayer origin (empty only on the local chain). (d) `interpretEvidence` does not derive its pins: callers
  must supply router/token from the reviewed manifest and stealth/handle from the stored plan (documented, not enforced
  in this dormant module). (e) A6 regressions assert structurally that no descriptors are built for oversized input;
  wall-clock bounds are sanity checks only.

## P13 FHE + ZK qualification, phase C (2026-12-03)

Research decisions (docs under `docs/future/modules/P13-confidential-amounts/`): verifiable FHE (vFHE) is a no-go for
this phase and no hybrid FHE + ZK mode is built; three modes stay (standard, confidential-fhe, shielded-zk).

- **P13-15 CT-1 evidence qualification (structural) [E].** `backends/zama-proof.ts` mirrors the pinned verifiers
  without cryptography. Handle: `hash21 | index[21] | chainId u64 BE [22..29] | type[30] | version[31]`, euint64 = 5,
  version 0, computed index 0xff (`@fhevm/host-contracts` 0.10.0 `FHEVMExecutor.sol:779-802`, `shared/FheType.sol`,
  `shared/Constants.sol:4`; `@fhevm/sdk` 0.13.2 `handle/FhevmHandle.js:46-51`). Input proof (`payConfidential`):
  one handle, `1 <= numSigners <= 32`, length exactly `35 + 65 * numSigners`, extraData exactly `0x00`
  (`coprocessor/encrypt.js:7`), embedded handle equals the returned handle, each signature `v` in {27, 28},
  `0 < r < n`, `0 < s <= n/2`, no byte-identical duplicates (`InputVerifier.sol:239-328, 442-521`; OZ `ECDSA.sol`).
  Decryption proof (`finalizeUnwrap`): `1 <= numSigners <= 32`, same signature rules, extraData empty (KMS v0) or
  `0x01 || contextId` with contextId != 0 (v1); v2 refused (SDK 0.13.2 does not emit it). `ZamaBackend` applies these in
  `encryptAmount`/`buildPayCalldata` (`INPUT_PROOF_INVALID`), `finalizeUnwrap` (request id must be a computed euint64
  handle of the chain, `INVALID_INPUT` before any session; proof and cleartext range `DECRYPTION_PROOF_INVALID`) and
  `userDecrypt` (handle must be a euint64 of the chain; result outside `[0, 2^64)` is `DECRYPT_FAILED`). **Not done:**
  signature recovery, signer-set or threshold checks, ZK proof-of-knowledge verification (it never reaches GhostPay;
  on-chain the input is a coprocessor threshold attestation), binding the cleartext to the KMS signature, detecting two
  different signatures by one signer. A proof that passes here can still revert on-chain. The 32-signer bound is a
  reviewed policy value (the format allows 255); the live Sepolia signer counts and KMSVerifier version are [U] and must
  be rechecked at live qualification (if Sepolia emits more than 32 signatures every pay/finalize fails closed).
- **P13-16 Cleartext runtime refused for payments.** The SDK cleartext runtime appends the plaintext amount to the input
  proof extraData (`modules/encrypt/mock.js:102-103`), which would put the amount in calldata, so CT-1 with runtime
  `cleartext` (31337) can no longer build `payConfidential` (`INPUT_PROOF_INVALID`). Decryption on 31337 still works.
  `@fhevm/mock-utils` 0.4.2 builds decryption proofs with extraData `0x00`, which is refused; it is not on the adapter
  path (the adapter uses `@zama-fhe/sdk` -> `@fhevm/sdk`).
- **P13-17 Backend-neutral proof guard.** `assertProofBytes` / `MAX_PROOF_BYTES` (65,536): `encodePayConfidential` and
  `encodeFinalizeUnwrap` refuse empty, odd-length, non-hex, non-string or oversize proofs with `INVALID_INPUT` (before:
  a raw viem `TypeError`, or an accepted empty proof, which `FHE.fromExternal` treats as reuse of an already-allowed
  handle). CT-M 32-byte fake proofs are unaffected.
- **P13-18 FHE key pinning (K-1) [E for the code path, U live].** `ZamaSdkPortOptions.fheKey` takes sha256 pins of the
  FHE public key and CRS plus a loader; the port loads once, checks both digests (`MANIFEST_MISMATCH` on mismatch) and
  injects the verified bytes as `fheEncryptionKey` (`@zama-fhe/sdk` 3.7.1 `RelayerOptions`; CRS capacity 2048).
  Outside chain 31337 `encrypt` refuses with `BACKEND_UNAVAILABLE` when no pins are given, so the adapter never fetches a
  relayer-named, unpinned key. No pin values exist yet: the real key bytes have not been downloaded or reviewed. The
  SDK key cache is process-global and keyed by relayer URL (an entry cached earlier by other code would win); the
  adapter itself never fills it unpinned. Session open also compares the SDK chain preset with the manifest (id,
  gatewayChainId, ACL, KMS verifier, input verifier, wrappers registry, and executor on 31337; `MANIFEST_MISMATCH`).
  K-2 (disclosure only): `@fhevm/sdk` always sends `zama-sdk-version` / `zama-sdk-name` headers; `telemetry: false`
  removes only the `x-zama-sdk-*` headers.
- **P13-19 Privacy modes and signed terms (dormant, internal).** `future/p13/modes.ts` describes exactly three modes
  (protected, public, technology, external parties, recovery, fees and performance, behaviour when unavailable,
  expandable details); `selectableModes` returns `standard` only and no gate value can widen it. `future/p13/terms.ts`
  adds a seller-signed `ghostpay.confidential-terms/v1` object (domain `GhostPay/confidential-terms/v1\n`, canonical
  JSON, keccak-256, secp256k1 low-s ECDSA via `@noble/curves`/`@noble/hashes` 2.4.0, the receipts pattern) bound to the
  invoice by `invoiceDigest`, chain and signer key; the invoice schema is unchanged. Absent terms mean standard;
  present terms that fail never resolve to standard; `assertSettlementMode` refuses an unavailable bound mode and any
  offered mode that differs (no downgrade or substitution of present terms). Absent terms are not authenticated: the
  invoice does not commit to terms existing, so removing them in transit makes the invoice standard (ADR-0030 gate 11,
  owner decision D3). Terms do not check invoice expiry, the pinned manifest digest
  or the approved asset: callers compose those checks. The P13 import boundary now allows these two noble subpaths in
  `terms.ts` only. `@fhevm/sdk` 0.13.2 is an exact dev dependency (differential reference for the KAT tests).
- **P13-20 Not executed (blocked).** The Hardhat suite, the empty-proof replay test (A1 R-1) and the on-chain
  differential corpus need solc 0.8.28; running the downloaded, sha256-verified binary was refused by the session's
  permission policy. R-1 stays unverified: by reading `FHE.sol`, `fromExternal` is an internal library call, so in the
  empty-proof branch `msg.sender` is the router's caller and a replay should revert `SenderNotAllowedToUseHandle`.

## P13 FHE + ZK qualification, phase D (2026-12-03)

- **P13-21 Qualification-scale property runs.** `src/qual.testutil.ts` (`qualRuns`, `qualAssert`) lets the critical
  properties run at `P13_QUAL_RUNS` and write a ledger row per property; default CI counts are unchanged.
  `scripts/p13-qual-fuzz.mjs` runs them at 100,000 and refuses a ledger below 100,000 per critical property or
  1,000,000 in aggregate (rows collapsed by name, never summed). Evidence:
  `docs/future/modules/P13-confidential-amounts/evidence/fuzz-ledger-20261203.md`.
- **P13-22 Mutation killers.** `scripts/mutate-security.mjs` mutates the CT-1/P13 security assertions one at a time;
  `src/security.mutants.test.ts` and `src/future/p13/security.mutants.test.ts` kill every non-equivalent mutant
  (233 mutants, 13 argued equivalent). Several killers assert the fixed error messages, so a reworded message must be
  updated with its killer. No production code changed.
- **P13-23 Local TFHE ZK-PoK benchmark.** `bench/` measures proving and verification with the SDK's tfhe wasm on
  locally generated synthetic keys (Node and Chromium); it is not part of the test suite and contacts no network.
- **P13-24 Copy wording.** `P13_MODE_FHE_PARTIES_3` says "The Zama relayer, run by Zama" instead of "The hosted Zama
  relayer" (docs wording rules); `modeDisclosureDigest` for the FHE mode changes accordingly. No acknowledgement is
  stored anywhere, so nothing is invalidated.

## P13 FHE + ZK qualification, phase E review fixes (2026-12-03)

AI-assisted review with adversarial verification of each finding (not an independent professional audit); finding
ids refer to the review record in `docs/handoffs/P13_FHE_ZK_QUALIFICATION_20261203.md`.

- **P13-25 FHE key handling (E1-crypto-01/-02/-05, E6-arch-02, E3-bughunt-5/-6).** Pinned key and CRS bytes are
  always copied into fresh memory (a Node `Buffer.slice` used to alias them). `ZamaSdkPort.open` takes an optional
  purpose: `decrypt` sessions (user decryption, unwrap finalisation) never load or inject the key and refuse to
  encrypt, so a key-host outage no longer blocks decryption; an absent or unknown purpose is an encrypting session
  (fail closed). Before the first encrypt of a pinned session the port reads back, through the SDK's public
  `relayer.fetchFheEncryptionKeyBytes`, the key and CRS the SDK will actually use and refuses with
  `MANIFEST_MISMATCH` unless both match the pins; this detects the process-global SDK key cache holding another key.
  The read-back has only been exercised with fakes. The preset-versus-manifest check also compares the two gateway
  EIP-712 verifying contracts, which the manifest now records (copied from the `@zama-fhe/sdk` 3.7.1 presets); the
  pinned CT-1 manifest digest changed accordingly.
- **P13-26 Bounded waits and session close (E3-bughunt-4/-7).** `port.open` (`openTimeoutMs`, default 5 min) and the
  pin loader (`loadTimeoutMs`, default 4 min) have deadlines and fail with `BACKEND_UNAVAILABLE`; a session that opens
  late is closed. `close()` may return a promise; it is awaited, its failure is swallowed without raw text, and a close
  that never settles is abandoned after 10 s. Calls on an open session rely on the SDK's own request timeout.
  The encryption path's "no handle returned" is now `BACKEND_UNAVAILABLE`, not `DECRYPT_FAILED` (E3-bughunt-10).
- **P13-27 Public types (E6-arch-01).** `ZamaSdkModules` is a local structural type, so the published declarations no
  longer import the optional `@zama-fhe/sdk`; a compile-time test keeps the real SDK modules assignable to it. The new
  option types and default deadlines are exported.
- **P13-28 Signed terms use only the verified copy (E1-crypto-03, E4-security-2, E2-protocol-3).** Terms are decoded
  and verified once into a deep-frozen plain copy; binding, resolution, export and parsing use and return only that
  copy, so a Proxy cannot change the mode or asset after verification. `assertSettlementMode` settles only a mode that
  the caller lists and the catalogue's own `selectableModes()` offers, so a caller list can only narrow (today only
  `standard` passes). Absent terms still mean standard and are not authenticated (P13-19, ADR-0030 gate 11).
- **P13-29 One transaction settles at most one record (E3-bughunt-1).** In the P13 record store, `verified` and
  `reverted` need a recorded transaction hash, and per namespace a hash can be held by one record only: the first
  record to record it claims it by compare-and-set on a claim key (a digest of namespace and hash; value sealed with
  the record key). Another record is refused with `P13_RECORD_CONFLICT`; the same record may re-observe its hash after
  a reorg; `importBackup` applies the same rule. Claims are never released, so a claim left by a failed write can only
  refuse a different record (fails closed). This is local bookkeeping, not proof of on-chain settlement.
- **P13-30 Mode copy states real dependencies (E2-protocol-2/-4, E4-security-4).** The confidential-amount mode now
  says that unwrapping needs a live Zama decryption service, that the encryption contracts' owner and pause accounts
  can pause them, block an address, upgrade them and change decryption signers, that only a handle is on-chain, what
  the relayer receives when paying, revealing and unwrapping, that an RPC provider is involved, and that paying
  approves the router for at most 15 minutes. The shielded-pool summary no longer says the on-chain link is broken, and
  the forbidden-wording filter now refuses "break(s/ing) the (on-chain) link". Mode disclosure digests changed; no
  stored acknowledgement exists. This supersedes the relayer wording described in P13-24.
- **P13-31 Qualification scripts fail closed (E6-arch-03/-04, E4-security-5).** `p13-qual-fuzz.mjs` and
  `mutate-security.mjs` reject unknown flags, missing values and non-positive or non-integer counts (exit 2) before
  any run or evidence write; threshold checks treat a missing count as a miss. The mutation harness restores the
  mutated file on SIGINT, SIGTERM, SIGHUP, an uncaught exception or exit, and refuses to write inside the checkout that
  holds the script (SIGKILL cannot be handled; discard such a copy). Tests: `src/qual-scripts.test.ts`.
- **P13-32 Re-qualification fixes (R3-01, R3-03; 2026-12-03).** A fresh AI-assisted review of the phase E fixes found
  two low issues, both fixed fail-first. (R3-01) The claim key of P13-29 was an unkeyed digest of public data, so anyone
  able to list storage key names could test which public transactions were recorded. It is now
  `<ns>/tx-` + sha256(domain v2, claim salt, namespace, hash), where the claim salt is 32 random bytes created on first
  need, sealed with the record key under the fixed key `<ns>/claim-salt` (compare-and-set, so racing tabs converge on
  one salt). An unreadable salt, or a missing salt while claim keys exist, fails closed with `P13_RECORD_CONFLICT` and
  is never regenerated. The salt hides which hashes were recorded only from readers of key names without the record
  key, not the number of claims. Claims written by earlier builds (claim domain v1; nothing deployed) are not seen.
  An import refused by the record cap may already have created the salt (harmless). (R3-03) With the open deadline of
  P13-26, a late `port.open` could still use the stealth key after `StealthSigner.withKey` ended. `ZamaSessionOptions`
  now carries an `AbortSignal`; on the deadline the open is aborted and the call waits up to 10 s more for the late
  open to settle and closes its session before rejecting, so a timed-out call can take up to 10 s longer.
  `createZamaSdkPort` checks the signal before it derives an account from the stealth key; a third-party port that
  ignores the signal keeps the earlier exposure. Mutation: `evidence/mutation-phaseE-20261203.md` (addendum).
- **P13-33 Residual: key read-back after the first session (R3-02, disputed, not changed).** The SDK key cache is
  process-global and first-write-wins, and after the first encrypt it holds the deserialized key; later read-backs
  return a re-serialization, not the pinned file. The P13-25 check then holds only if serialize(deserialize(pinned
  file)) is byte-identical to the pinned file. If not, every later encrypting session in the process fails with
  `MANIFEST_MISMATCH` (availability only; a wrong key is never used), and each re-hashes tens of MB. Not measured: no
  real key is available offline. Needs a live-key round-trip measurement in a separately authorized testnet phase.
