# P13 browser SDK, WASM and network-dependency analysis (Worker E)

Date 2026-12-09. Research only; no code or manifest changed. Evidence: installed `node_modules` (`@zama-fhe/sdk` 3.7.1,
`@fhevm/sdk` 0.13.2, `@zama-fhe/relayer-sdk` 0.4.1), the GhostPay adapter, and a depth-1 clone of `zama-ai/sdk`
(HEAD `19873b2e`, 2026-12-04, `packages/sdk` version 3.9.2, newer than the pinned 3.7.1; not diffed). Nothing was run against
a live relayer, RPC or KMS: every network behaviour below is read from source, not observed. Paths are relative to
`node_modules/@fhevm/sdk/` unless stated (`F:` = `@fhevm/sdk/core`).

## 1. Dependency shape (what actually carries the network code)

- `@zama-fhe/sdk` 3.7.1 is a thin layer (`dist/esm/index.js` 40,177 B). It depends on `@fhevm/sdk` 0.13.2 (exact pin), `viem`, `zod`
  (`@zama-fhe/sdk/package.json`). All relayer HTTP, key fetch and WASM loading is in `@fhevm/sdk`.
- `@zama-fhe/relayer-sdk` 0.4.1 is NOT a dependency of `@zama-fhe/sdk`; GhostPay's client does not import it (grep of
  `packages/confidential-amounts/src/backends/zama-sdk.ts`: imports only `@zama-fhe/sdk`, `/viem`, `/chains`, `/node`, `/web`).
  It ships its own, different WASM (see section 4) and belongs to the Hardhat/mock side (`confidential-contracts`). Independent
  check: only `packages/confidential-contracts/package.json` declares it, and no `.ts/.tsx/.js/.mjs` source under `packages/` or
  `apps/` (excluding `node_modules`, `dist`) names it, so no workspace pulls it into a browser bundle today.
- Runtime = `web()` gives a relayer that can offload encryption to a Worker (`@zama-fhe/sdk/dist/esm/web/index.js`,
  `offloadEncrypt` default `'auto'`; `encrypt.worker.js` 4,843,142 B, 2,845,896 B gzip -9).

## 2. Every endpoint the SDK can contact

| # | Endpoint | When | Data sent | Source |
|---|---|---|---|---|
| E1 | `GET {relayerUrl}/v2/keyurl` | init/first encrypt, ONLY if no `fheEncryptionKey` injected | nothing but headers `zama-sdk-version`, `zama-sdk-name` | `F:modules/relayer/module/fetchFheEncryptionKeySource.ts:25-52` (URL built line 41) |
| E2 | `GET <publicKey url>` and `GET <CRS url>` (hosts named by E1's JSON: `fheKeyInfo[0].fhePublicKey.urls[0]`, `crs[2048].urls[0]`) | same as E1 | none (plain GET; no integrity check by the SDK) | `F:key/fetchFheEncryptionKeyBytesWithSource.ts:16-65`; URL choice `fetchFheEncryptionKeySource.ts:~86-100` |
| E3 | `POST {relayerUrl}/v2/input-proof`, then poll `GET {url}/{jobId}` | every encrypt | `ciphertextWithInputVerification` (hex ciphertext + ZK proof), `contractAddress`, `contractChainId`, `extraData`, `userAddress` | `F:modules/relayer/module/fetchCoprocessorSignatures.ts:23-40`; POST `RelayerAsyncRequest.ts:1225-1236`, poll `:1300-1313` |
| E4 | `POST {relayerUrl}/v3/user-decrypt` (+ poll) | user decrypt (V2 permit path) | per handle `ctHandle` + `contractAddress` + `ownerAddress`, `userAddress`, `allowedContracts`, permit `startTimestamp`/`durationSeconds`, the transport `publicKey` (ephemeral ML-KEM/TKMS key), `extraData`, EIP-712 `signature` | `F:modules/relayer/module/fetchUserDecryptV2.ts:17-65` (URL line 50) |
| E5 | `POST {relayerUrl}/v2/user-decrypt` (legacy V1), `/v2/delegated-user-decrypt` | legacy and delegated decrypt | same class of fields | `fetchUserDecryptV1.ts:72`, `fetchDelegatedUserDecryptV1.ts:51` |
| E6 | `POST {relayerUrl}/v2/public-decrypt` (+ poll) | public decrypt / unwrap finalisation | `ciphertextHandles[]`, `extraData` (no address, no signature) | `fetchPublicDecrypt.ts:17-34` (URL line 29) |
| E7 | JSON-RPC to the caller-supplied RPC (viem `http`/EIP-1193) | init, encrypt, decrypt | contract addresses and handles in `eth_call`; the RPC sees them and the client IP | `F:modules/ethereum/types.ts:125` (`readContract`); callers under `F:host-contracts/*-p.ts` and `F:actions/host/isAllowedForDecryption.ts:35` |
| E8 | WASM and worker assets | init | none (GET of own assets), or none at all when embedded | `F:base/wasm.ts:41` (`fetch(wasmUrl)`), `:25` (`fetch('data:...')`, local) |

Notes.
- E7 reads (functionName list from `F:host-contracts`): `getACLAddress`, `getFHEVMExecutorAddress`, `getInputVerifierAddress`,
  `getHCULimitAddress`, `eip712Domain`, `getVersion`, `getHandleVersion`, `getCoprocessorSigners`/`getThreshold`,
  `getKmsSigners`/`getThreshold`, `getCurrentKmsContextAndEpoch`, `isAllowedForDecryption`, `persistAllowed`,
  `isHandleDelegatedForUserDecryption`, `decryptionResultTypehash`, `eip712InputVerificationTypehash`; the independent check
  found three more `readContract` sites in `F:host-contracts`: `getCurrentKmsContextId`, `getContextSignersAndThresholdFromExtraData`,
  `getUserDecryptionDelegationExpirationDate`. Which of these a given encrypt/decrypt call actually issues was not traced per
  call (UNVERIFIED); the corrected set is an upper bound for non-cleartext paths (the cleartext mock adds its own reads).
- No gateway or KMS endpoint is contacted directly: `gateway` and KMS-verifier addresses in the manifest are EIP-712 verifying
  contracts and signer sets; the relayer fronts the gateway and KMS (E3-E6). Gateway chain RPC is never called by this SDK
  version (no `gateway` RPC option found; UNVERIFIED by exhaustive grep).
- Hard-coded hosts in `@fhevm/sdk` core: `relayer.testnet.zama.org`, `relayer.mainnet.zama.org`, `relayer.dev.zama.cloud`
  (chain presets). `@zama-fhe/sdk` chains presets also embed default public RPCs (`dist/esm/chains-BwlDI944.js`), including
  `https://ethereum-sepolia-rpc.publicnode.com` for the `sepolia` preset (11155111) and `https://ethereum-rpc.publicnode.com` for
  mainnet (plus Polygon, Hoodi, BSC-testnet and Zenith presets). GhostPay overrides the network with the user's own RPC
  (`zama-sdk.ts` `chain = {...preset, network, relayerUrl}`), so the Sepolia publicnode default is not used by the adapter;
  any other caller of the preset would send reads there. `encrypt.worker.js` also contains `4byte.sourcify.dev`, `ipfs.io`,
  `arweave.net` from bundled viem (an error-message link and ENS-avatar gateway defaults); not expected on the encrypt path
  (ENS avatar resolution is not an SDK operation), but not traced exhaustively (UNVERIFIED).
- Redirects and size: the SDK uses plain `fetch` with `fetchWithRetry` (3 retries on network errors only, 1000 ms delay, HTTP 4xx/5xx
  not retried; `F:base/fetch.ts:~190-240`). Global request deadline defaults to 1 hour (`RelayerAsyncRequest.ts:164`, 3,600,000 ms).
  GhostPay forwards only `timeout` and `debug` (Q-REQ-1).

### Data exposed to the relayer, by operation

- Encrypt: stealth/recipient `userAddress`, router/token `contractAddress`, chain id, the ciphertext with ZK proof. Plaintext never leaves.
- User decrypt: `userAddress` (the stealth address), handles, allowed contracts, permit window, EIP-712 signature (a public proof of
  key control for that address), and a one-time transport public key. The relayer therefore learns "address A looked at handle H
  at time T" and links all handles one session decrypts. The private transport key stays local.
- Public decrypt: only handles; reveals interest in those handles, not an address.
- Request headers on every relayer call: `zama-sdk-name: @fhevm/sdk`, `zama-sdk-version: 0.13.2` (`RelayerAsyncRequest.ts:1229-1230,
  1301-1302`; `fetchFheEncryptionKeySource.ts`; `_version.ts:2-3`). These are unconditional in `@fhevm/sdk` and are NOT removed by
  GhostPay's `telemetry: false`.

## 3. Telemetry, remote scripts, fonts

- Grep of `@fhevm/sdk` `core/` and `wasm/*.js` for `fetch(`, `XMLHttpRequest`, `WebSocket`, `sendBeacon`, `posthog`, `sentry`,
  `analytics`: only six `fetch(` call sites in three files (`RelayerAsyncRequest.ts:1242,1313`, `base/wasm.ts:25,41`, `base/fetch.ts:231,275`);
  no XHR, WebSocket, beacon or third-party analytics vendor. No fonts or remote scripts.
- `@zama-fhe/sdk` usage telemetry is a header-only mechanism: `dist/esm/telemetry-CBSzrmab.js` builds `x-zama-sdk-version`
  (`3.7.1`), `x-zama-sdk-layer`, `x-zama-sdk-runtime`, `x-zama-sdk-operation`; `fhevm-relayer-BEQ31nmT.js` adds them to relayer
  request headers only when a telemetry state exists (`#c(e){... this.#a===void 0?n:{...n,headers:{...}}}`). It is disabled by
  config `telemetry: false` (set in `zama-sdk.ts` `createConfig`), or by env `ZAMA_SDK_TELEMETRY=0|false` in the `node()` runtime
  only (`dist/esm/node/index.js` reads `globalThis.process.env`; `web/index.js` has no env check). No separate telemetry endpoint.
  Residual fingerprint: the `zama-sdk-*` headers above plus ordinary TLS/IP metadata.
- `fetch('data:application/octet-stream;base64,...')` is used to decode embedded WASM (`base/wasm.ts:25`); needs CSP
  `connect-src data:` or falls back to `atob` (`base/fetch.ts:~262-275` smoke test).

## 4. Sizes (measured with `stat`, `sha256sum`, `gzip -9`)

| Artifact | Bytes | sha256 |
|---|---|---|
| `@fhevm/sdk/wasm/tfhe/v1.5.3/tfhe_bg.wasm` (GhostPay pin) | 4,997,890 | `dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec` |
| `.../tfhe/v1.5.3/tfhe_bg.wasm.base64.js` | 1,748,051 | not hashed |
| `.../tfhe/v1.5.3/tfhe.js` / `startWorkers.js` / `tfhe-worker.mjs` | 876,046 / 60,946 / 26,294 | not hashed |
| `@fhevm/sdk/wasm/tkms/v0.13.10/kms_lib_bg.wasm` (GhostPay pin) | 639,056 | `31cfb31392445ae2630f560b961edd21c72e40d58cb20c455f9fc4d4750bb9a0` |
| `tfhe/v1.6.2/tfhe_bg.wasm` (alternate, allowed by `ZamaRelayerPins.moduleVersions`) | 5,131,530 | `ecd1841ad42226629c1a665ba784e073f2e780137f7986b00088c9227acb9760` |
| `tfhe/v1.6.0-dev/tfhe_bg.wasm` | 1,348,195 | `c75b046a99f7e96fd4a14ab44162a51c363685a2c6f6af4249ee0ed5467a4a37` |
| `tkms/v0.13.20-0/kms_lib_bg.wasm` | 612,148 | `be54c8f11daf048b897b41cf6e6735895490cdca77f2a01c01be0d6fbf369c81` |
| `@zama-fhe/relayer-sdk` 0.4.1 `lib/tfhe_bg.wasm` (different build, not GhostPay's pin) | 4,746,902 | `0327cfc48dd89111e600115a3c28455016706717399c789273a2ef240d2fe2d6` |
| `@zama-fhe/relayer-sdk` 0.4.1 `lib/kms_lib_bg.wasm` | 648,861 | `c1265d30e56654118c76f648fc8c92b8bcc0c2a80f0c207512335f9629cf4a29` |
| `@zama-fhe/sdk` `encrypt.worker.js` (offload worker, bundles viem AND two gzip+base64 TFHE WASM blobs that decode to the 1.5.3 and 1.6.2 files above, sha256 `dd349c2e...` and `ecd1841a...`; independent check) | 4,843,142 (2,845,896 gz) | not hashed |
| `@zama-fhe/sdk` `index.js` / `fhevm-relayer-*.js` / `base-signer-*.js` / `web/index.js` | 40,177 / 16,321 / 30,772 / 872 (gz 11,342 / 5,893 / 9,699 / 494) | not hashed |
| Package dirs on disk (not what ships to a browser) | `@zama-fhe/sdk` 8.7 MB, `@fhevm/sdk` 78 MB (ESM+CJS+all WASM versions), `relayer-sdk` 16 MB | |

The two GhostPay-pinned WASM hashes and sizes match `ZAMA_SDK_PROVENANCE` in `zama-artifacts.ts` (re-verified here).
FHE public key + CRS size: GhostPay's source comment says ~50 MB (`zama-artifacts.ts` header); `MAX_FHE_ARTIFACT_BYTES` = 96 MiB.
UNVERIFIED: no live fetch possible, so the real sizes and hosts are unknown.
Minimum first-encrypt download for a web client = ~5.0 MB WASM (bundled with the app, or ~1.7 MB of gzip+base64 in JS:
`tfhe_bg.wasm.base64.js` holds a 1,310,766 B gzip stream that decompresses to the identical 4,997,890 B module, sha256
`dd349c2e...`, independent check) + ~50 MB key/CRS.
A decrypt-only session needs only KMS WASM plus small JSON; GhostPay never gives it the key (`snapshotRelayerPins`).
Which WASM versions load depends on `moduleVersions`: with GhostPay's optional pin (`tfhe 1.5.3`/`kms 0.13.10`) the sizes are
4,997,890 B and 639,056 B; without it, `F:runtime/HyperWasmSolver-p.ts:69-112` auto-selects by the on-chain protocol version, and
for protocol >= 0.13.0 the canonical choice is TFHE 1.6.2 (5,131,530 B) and the prerelease KMS 0.13.20-0 (612,148 B). With
`checkCompatibility:'throw'`, a pubKey/CRS version >= 1.6.0 makes TFHE 1.5.3 incompatible (only 1.6.2 allowed).

## 5. Threads, workers, SharedArrayBuffer

- Multi-threaded TFHE uses wasm-bindgen-rayon style pool (`initThreadPool` x6 in `encrypt.worker.js`; `startWorkers.js`,
  `tfhe-worker.mjs` in the WASM dir). Thread count defaults to `navigator.hardwareConcurrency`
  (`F:modules/encrypt/module/init-p.ts:365`).
- `threads()` from `wasm-feature-detect` gates it (`init-p.ts:370`); without `SharedArrayBuffer` (needs
  `crossOriginIsolated`) it logs a console warning and falls back to single thread (`:371-378`). A blob/eval worker block also
  degrades to single thread (`:379-390`). So missing COOP/COEP is non-fatal but slower; ZK proof of one euint64 single-threaded
  was not benchmarked here (UNVERIFIED).
- GhostPay deployment: `apps/web/public/_headers` sets `Cross-Origin-Opener-Policy: same-origin` but NO `Cross-Origin-Embedder-Policy`,
  so the page is not cross-origin isolated and SAB is unavailable even on Cloudflare/Netlify; the file's header says GitHub Pages
  cannot apply `_headers` at all. Result: at best single-threaded TFHE in the shipped web app unless COEP is added
  (COEP `require-corp` would also need CORP on every cross-origin fetch, notably key hosts and the relayer, which must send CORS).
  Correction from the independent check: under the current CSP, Chromium refuses WebAssembly compilation outright (below), so
  TFHE would not run at all; "single-threaded" applies only after a CSP change adds `'wasm-unsafe-eval'`. The same CSP directives
  are also in the `<meta http-equiv="Content-Security-Policy">` of `apps/web/index.html`, which does apply on GitHub Pages.
- CSP in that file: `script-src 'self'` (no `'wasm-unsafe-eval'`), `worker-src 'self'` (no `blob:`), `connect-src 'self' https: wss:`
  (no `data:`). Consequences, read from policy text (independently confirmed in headless Chrome 158.0.8127.88 on a synthetic
  same-origin page with this exact CSP plus COOP: `WebAssembly.compile` CompileError citing CSP, `fetch('data:...')` blocked, blob
  Worker blocked by `worker-src 'self'`, `crossOriginIsolated=false`, `SharedArrayBuffer` undefined; a control page adding
  `'wasm-unsafe-eval'`, `blob:` and `data:` passed all three; Firefox/Safari/Tor Browser not tested): browsers that gate `WebAssembly.compile` on
  `script-src` (Chromium) would refuse the SDK WASM; blob workers (`wasmAssetLoadMode` auto/embedded) are blocked, forcing
  single-thread or a same-origin worker URL; `data:` WASM decode falls back to `atob`. Any P13 web activation needs a reviewed CSP change.
- No `confidential-amounts` import exists in `apps/web` (grep): dormant, consistent with the stated status.

## 6. Offline vs infrastructure-dependent

| Function | Offline with local data? | Needs |
|---|---|---|
| WASM load, TFHE init | Yes (assets bundled or self-hosted) | own hosting |
| Local keygen of an FHE keypair | Present in the WASM (tfhe-rs) but the SDK does not expose it and the chain's keys are KMS-generated; a local key is useless on Zama's network | n/a |
| Encrypt + ZK proof (`build_with_proof_packed`) with a supplied key | Yes, offline once key+CRS bytes are in hand (`fheEncryptionKey` injection, `zama-sdk.ts` `relayerOptions`) | key from Zama KMS (E1/E2 once, cacheable) |
| Input-proof (coprocessor signatures) | No | relayer `v2/input-proof`; also RPC reads of signer sets |
| User decrypt | No | relayer, KMS threshold; RPC ACL check; EIP-712 signature local |
| Public decrypt + proof | No | relayer/KMS |
| Arithmetic on ciphertexts in browser | No: the pinned TFHE v1.5.3 WASM exposes no `FheUint64` arithmetic (re-checked independently: `tfhe.d.ts:2461-2473` lists only encrypt/decrypt/(de)serialize; `tfhe.js` exports only `fheuint64_{encrypt_*,decrypt,decompress,(safe_)(de)serialize,free}`) | coprocessor on-chain |
| Local mock (`cleartext` runtime, chain 31337) | Yes, no relayer, no key; cleartext only, provides no confidentiality (`zama-sdk.ts` `cleartext()`) | Hardhat node |

## 7. GhostPay adapter: pins and fences (summary, with citations)

- Key pinning (`backends/zama-artifacts.ts`): `CT1_FHE_KEY_PINS[11155111]` has `origins: []`, `publicKey: null`, `crs: null`
  (lines 76-86; `assertKeyPin` at 91-100), so `assertKeyPin` throws `ARTIFACT_UNPINNED` and no key is ever fetched with the default
  pin table (`loadVerifiedFheKey` does accept a caller-supplied `pins` override). Sepolia encryption is therefore refused
  outside the cleartext mock until a reviewer records URL, id, size, sha256 (Q-ART-1). `fetchPinnedBlob` (~l.172-208) uses
  `redirect:'error'`, `credentials:'omit'`, `cache:'no-store'`, `referrerPolicy:'no-referrer'`, rejects any length/digest mismatch,
  `MAX_FHE_ARTIFACT_BYTES` 96 MiB, sequential downloads.
- SDK pins: `ZAMA_SDK_PROVENANCE` (SDK 3.7.1 lock integrity, engine 0.13.2, TFHE 1.5.3 / KMS 0.13.10 WASM size+sha256);
  `moduleVersions` with `checkCompatibility:'throw'` (`zama-sdk.ts`); `debug:false`; `telemetry:false`; in-memory storage so permits
  are never persisted; relayer URL must equal the disclosed `https://relayer.testnet.zama.org` (`assertDisclosedRelayer`);
  SDK chain preset is compared to the manifest address-by-address (`assertPresetMatchesManifest`).
- Residual gaps visible in code: SDK key cache is process-global, first write wins (mitigated by `assertKeyInUse` read-back);
  no retry setting forwarded, so SDK defaults apply (3 network retries; 429 retried until the 1 h default unless `timeout` is passed)
  (Q-REQ-1); `manifest.codeHashes` are all `null` and `ghostpay.router/tokens` empty (no live deployment).
- Added by the independent check: `@zama-fhe/sdk` 3.7.1 builds its own internal viem `publicClient` for protocol reads
  (`fhevm-relayer-BEQ31nmT.js`: `createPublicClient({transport: typeof network=='string' ? http(network) : custom(network)})`, no
  `retryCount`), so viem's default retryCount 3 applies to those reads even though GhostPay's own transports set `retryCount: 0`.
  Measured with viem 2.57.13: `custom(provider)` without `retryCount` made 4 provider calls for one failing `getChainId`;
  with `retryCount: 0`, 1. In the fenced path every attempt still calls `fence()` first, so revocation still holds; the
  `zama-sdk.ts` docstring "viem's own retries are off" is accurate only for GhostPay's own clients.
- Fences (`zama-sdk.ts` `fencedSigner`): ONLY when the caller passes `fence` to `open()` (optional in `ZamaSdkPort.open`;
  supplied today by `qualification/composition.ts:221-226`). Then every JSON-RPC call from the SDK or viem calls `fence()` first;
  `eth_send*`, `eth_sign*`, `personal_*`, `wallet_*`, `eth_accounts`, `eth_requestAccounts` refused; EIP-712 signing fenced;
  `signMessage`/`signTransaction` refused; GhostPay's own viem transports use `retryCount: 0` (but see the SDK-internal client
  note above). Without `fence`, `openSession` uses plain `viem.http(rpcUrl)` (default retries) and an unfenced local account
  (`zama-sdk.ts:432-436`). Fencing covers RPC and signing only: the relayer HTTP calls (E3-E6) and WASM/key fetches are not
  intercepted by it; they are bounded by the per-request `signal`/`timeout` only. The source docstring admits the SDK has no
  per-request transport hook, so CT-DEC-2 transport isolation must be process-level.
- Tests exist for these (`zama-artifacts*.test.ts`, `zama-sdk.pins.test.ts`, `zama-sdk.security-*.test.ts`); not re-run by the
  original worker. Independent check re-ran `zama-artifacts.test.ts`, `zama-sdk.pins.test.ts`,
  `zama-sdk.security-acceptance.test.ts` (`npx vitest run ... --coverage=false`): 3 files, 105 tests passed. The SDK tests mostly
  inject fake module sets (over the real `@zama-fhe/sdk/chains` presets; one test loads the real `cleartext` modules), so they do
  not exercise the real SDK-internal viem client against a relayer network noted above.

## 8. Tor and traffic implications

- Linkability: user-decrypt exposes the stealth address and handles to Zama's relayer; E7 exposes the same to the user's RPC. Anyone
  with one IP sees both unless transport is separated. GhostPay's rule: separate Tor circuit per decrypt job (CT-DEC-2), enforced
  only by the process owner. A browser SDK cannot choose circuits per request; Tor Browser gives one circuit per first-party site.
- Volume: ~50 MB key+CRS (unverified) is a one-time download per device if cached; over Tor that is slow and fingerprintable by size
  (a near-constant 50 MB download identifies "using FHE" to an exit/guard observer). Caching bytes locally and verifying against the
  pin avoids repeats; GhostPay's loader sets `cache:'no-store'`, so persistence is the caller's job and none exists yet.
- Tor Browser disables WebAssembly threads/SAB behaviours variably and often runs at "Safest" with WASM disabled (UNVERIFIED: not
  tested here); a P13 web client must detect missing WASM and refuse rather than fall back to a hosted encryptor.
- Timing: the polling of `GET {url}/{jobId}` makes request counts and cadence depend on relayer load; a 1 h default deadline means a
  stalled request can hold a session open for an hour unless the `timeout` pin is set (GhostPay passes it when configured).
- Relayer/RPC availability is a liveness and censorship dependency for encrypt (input proof), decrypt and unwrap finalisation;
  there is no offline path for these. This matches the owner stop-work rule: do not add a hosted dependency; P13 stays dormant.

## 9. Recommendations (research only)

1. Keep P13 dormant; record the Zama relayer/KMS and the key host as disclosed third parties in any future activation copy.
2. Before any Sepolia encrypt: obtain a reviewed key+CRS pin (Q-ART-1) and self-host or cache the bytes; verify against sha256.
3. Add COOP+COEP (and CORP/CORS audit) only if multi-threaded proving is needed; otherwise document single-thread cost after benchmarking.
4. Review CSP (`wasm-unsafe-eval`, worker source, `data:`) in a browser test before enabling WASM on the web app.
5. Decide whether to mask `zama-sdk-*` headers (a custom `fetch` wrapper is not offered by 3.7.1; would need an SDK change) and record that they cannot be disabled today.
6. Compare 3.7.1 with upstream 3.9.2 before any version bump; the clone is available but was not diffed.

## Verification log (independent check)

Date 2026-12-09. Re-checked against installed `node_modules` in this checkout (`@zama-fhe/sdk` 3.7.1, `@fhevm/sdk` 0.13.2,
`@zama-fhe/relayer-sdk` 0.4.1, viem 2.57.13), the GhostPay sources, and the `zama-ai/sdk` clone. No live relayer, RPC or key host
was contacted. Corrections above are marked "independent check".

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | Relayer paths `v2/keyurl`, `v2/input-proof`, `v3/user-decrypt`, legacy `v2/user-decrypt`, `v2/delegated-user-decrypt`, `v2/public-decrypt` at the cited lines | confirmed | `grep` of `F:modules/relayer/module/*.ts`: keyurl :41, input-proof :33, v3 user-decrypt :50, v2 user-decrypt :72, delegated :51, public-decrypt :29 |
| 2 | E1-E6 payload fields | confirmed with one omission corrected | E4 also sends `ownerAddress` per handle (`fetchUserDecryptV2.ts:31-35`); E2 key-host GETs send no headers (`fetchFheEncryptionKeyBytes.ts:24-31`) and are fetched in parallel (`Promise.all`, `fetchFheEncryptionKeyBytesWithSource.ts:21-24`) with no hash check in `F:key/` |
| 3 | RPC reads go to the caller RPC; no direct gateway/KMS contact | confirmed with correction | `FhevmGatewayChain` has only `id` and `contracts` (no URL); SDK-internal `publicClient` uses `chain.network`, which GhostPay overrides. Correction: the `sepolia` preset defaults to `https://ethereum-sepolia-rpc.publicnode.com` (not only mainnet). Read list was incomplete: three more `readContract` functions added |
| 4 | No XHR, WebSocket, beacon, analytics vendor | confirmed | 0 files match `XMLHttpRequest`, `WebSocket`, `sendBeacon`, `EventSource`, `posthog`, `sentry`, `analytics`, `mixpanel`, `amplitude`, `importScripts` across `@fhevm/sdk` `core`, `_esm`, `_cjs`, `wasm` |
| 5 | "only the four `fetch(` sites" | refuted (count) | six call sites in three files; the listed locations were right, the number was wrong; corrected |
| 6 | `zama-sdk-name`/`zama-sdk-version` headers unconditional | confirmed | `RelayerAsyncRequest.ts:1229-1230,1301-1302`, `fetchFheEncryptionKeySource.ts:33-34`, `_version.ts:2-3` (`0.13.2`, `@fhevm/sdk`) |
| 7 | `x-zama-sdk-*` telemetry disabled by `telemetry:false` or env | confirmed with correction | `base-signer-ClrhHzbm.js`: `n.telemetry===!1?void 0:{layer:'core'}`; `fhevm-relayer-BEQ31nmT.js` `#c` adds headers only when state exists; env `ZAMA_SDK_TELEMETRY` is read only by `node/index.js`, not `web/index.js`; GhostPay sets `telemetry: false` (`zama-sdk.ts:447`) |
| 8 | Pinned WASM sizes and sha256 match `zama-artifacts.ts` | confirmed | `stat`/`sha256sum`: tfhe 1.5.3 4,997,890 B `dd349c2e...`, kms 0.13.10 639,056 B `31cfb313...`; equal to `ZAMA_SDK_PROVENANCE` (`zama-artifacts.ts:48-66`); `sdkLockIntegrity` equals `package-lock.json` integrity for `@zama-fhe/sdk` 3.7.1 |
| 9 | Other WASM sizes/hashes (1.6.2, 1.6.0-dev, 0.13.20-0, relayer-sdk tfhe/kms) and JS sizes/gzip | confirmed | all seven `sha256sum` values and byte counts match; JS byte and `gzip -9` sizes match; `du -sh` 8.7M / 78M / 16M match |
| 10 | Base64 WASM "~1.7 MB" | confirmed, clarified | gzip+base64; decodes to a 1,310,766 B gzip that decompresses to the identical 4,997,890 B module (`dd349c2e...`). The file's own header comment `SHA-256: 22c670f4...` matches neither the gzip nor the raw module (not explained; noted only) |
| 11 | `encrypt.worker.js` "bundles viem" | confirmed, incomplete | it also embeds two gzip+base64 TFHE modules decoding to 1.5.3 (`dd349c2e...`) and 1.6.2 (`ecd1841a...`) |
| 12 | Decrypt-only session needs only KMS 0.13.10 (639,056 B) | confirmed only with GhostPay's `moduleVersions` pin | `HyperWasmSolver-p.ts:69-112`: unpinned, protocol >= 0.13.0 selects KMS `0.13.20-0` (612,148 B) and TFHE 1.6.2; base-client init (`_initBase` -> `ensureFrozenContext`) does not fetch the key, so decrypt sessions do not call `v2/keyurl` |
| 13 | Threads need SAB; fallback to single thread with console warning | confirmed | `init-p.ts:365-390`; blob-worker degrade only when `wasmAssetLoadMode === 'auto'` (`:379`); `isBlobWorkerSupported` runs a real probe worker (`isomorphicWorker.ts:259-266`) |
| 14 | COOP set, COEP absent, GitHub Pages cannot apply `_headers` | confirmed | `apps/web/public/_headers` lines 1 and 10; `index.html` meta CSP carries the same `script-src`/`worker-src`/`connect-src` and applies on GitHub Pages |
| 15 | CSP lacks `wasm-unsafe-eval`, `blob:` workers, `data:` connect | confirmed, now browser-tested (Chromium only) | headless Chrome 158.0.8127.88, synthetic page with the same CSP + COOP: WASM compile, `data:` fetch and blob Worker blocked; `crossOriginIsolated=false`; control with relaxed CSP passed. Consequence corrected: TFHE would not run at all in Chromium under today's CSP |
| 16 | Sepolia pin null, empty origins, `ARTIFACT_UNPINNED`, encrypt refused | confirmed | `zama-artifacts.ts:76-86`, `assertKeyPin:91-100`; `zama-sdk.ts:457` refuses encrypt without a key outside 31337. Line citation corrected (was ~83-96) |
| 17 | Fence covers RPC and signing only, not relayer HTTP | confirmed with scope correction | fence is optional (`zama.ts:77`; only `qualification/composition.ts:221-226` passes one); unfenced sessions use plain `viem.http(rpcUrl)` (`zama-sdk.ts:432-436`) |
| 18 | "viem retries off" | refuted in part | SDK-internal client `custom(network)` without `retryCount`; local experiment: 4 provider calls (default) vs 1 (`retryCount: 0`) for one failing request. Each attempt passes `fence()` |
| 19 | 1 h default relayer deadline; `fetchWithRetry` 3 retries / 1000 ms, HTTP errors not retried | confirmed | `RelayerAsyncRequest.ts:164` (3,600,000 ms), `:170` `FETCH_RETRY = 3`; `base/fetch.ts:222-242` |
| 20 | Relayer allowed only at `https://relayer.testnet.zama.org` | confirmed | `zama-sdk.ts:340-353` exact string match |
| 21 | `codeHashes` null, `router`/`tokens` empty | confirmed | `manifest.ts:51,78-79,94-95` |
| 22 | No `confidential-amounts` import in `apps/web` | confirmed | `grep` over `apps/web` sources and all `apps/*/package.json` |
| 23 | `@zama-fhe/relayer-sdk` not pulled into a browser bundle (was UNVERIFIED) | confirmed | only `packages/confidential-contracts/package.json` declares it; no source file names it |
| 24 | Upstream clone HEAD `19873b2e`, 2026-12-04, `packages/sdk` 3.9.2 | confirmed | `git rev-parse HEAD` = `19873b2eb9aaae026683947ae06e5afe75cd11c3`, commit date `2026-12-04T18:58:59+01:00`, `packages/sdk/package.json` version 3.9.2 |
| 25 | Pinned TFHE 1.5.3 WASM has no `FheUint64` arithmetic | confirmed | `tfhe.d.ts:2461-2473`; `tfhe.js` `fheuint64_*` exports have no add/sub/mul |
| 26 | Adapter tests exist | confirmed | 3 files re-run, 105 tests passed (`zama-artifacts.test.ts`, `zama-sdk.pins.test.ts`, `zama-sdk.security-acceptance.test.ts`) |
| 27 | Real key+CRS size (~50 MB), live relayer behaviour, Tor Browser WASM, per-call RPC read set | unverified | no network to key hosts/relayer, no Tor Browser; the ~50 MB figure is only a GhostPay source comment (`zama-artifacts.ts:12`) |
| 28 | Tor Browser circuit isolation per first-party site; Safest/Safer WASM behaviour | unverified | not tested; stated from general knowledge |
