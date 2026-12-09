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
  It ships its own, different WASM (see section 4) and belongs to the Hardhat/mock side (`confidential-contracts`). UNVERIFIED
  that no other workspace pulls it into a browser bundle (not searched beyond the adapter).
- Runtime = `web()` gives a relayer that can offload encryption to a Worker (`@zama-fhe/sdk/dist/esm/web/index.js`,
  `offloadEncrypt` default `'auto'`; `encrypt.worker.js` 4,843,142 B, 2,845,896 B gzip -9).

## 2. Every endpoint the SDK can contact

| # | Endpoint | When | Data sent | Source |
|---|---|---|---|---|
| E1 | `GET {relayerUrl}/v2/keyurl` | init/first encrypt, ONLY if no `fheEncryptionKey` injected | nothing but headers `zama-sdk-version`, `zama-sdk-name` | `F:modules/relayer/module/fetchFheEncryptionKeySource.ts:25-52` (URL built line 41) |
| E2 | `GET <publicKey url>` and `GET <CRS url>` (hosts named by E1's JSON: `fheKeyInfo[0].fhePublicKey.urls[0]`, `crs[2048].urls[0]`) | same as E1 | none (plain GET; no integrity check by the SDK) | `F:key/fetchFheEncryptionKeyBytesWithSource.ts:16-65`; URL choice `fetchFheEncryptionKeySource.ts:~86-100` |
| E3 | `POST {relayerUrl}/v2/input-proof`, then poll `GET {url}/{jobId}` | every encrypt | `ciphertextWithInputVerification` (hex ciphertext + ZK proof), `contractAddress`, `contractChainId`, `extraData`, `userAddress` | `F:modules/relayer/module/fetchCoprocessorSignatures.ts:23-40`; POST `RelayerAsyncRequest.ts:1225-1236`, poll `:1300-1313` |
| E4 | `POST {relayerUrl}/v3/user-decrypt` (+ poll) | user decrypt (V2 permit path) | per handle `ctHandle` + contract address, `userAddress`, `allowedContracts`, permit `startTimestamp`/`durationSeconds`, the transport `publicKey` (ephemeral ML-KEM/TKMS key), `extraData`, EIP-712 `signature` | `F:modules/relayer/module/fetchUserDecryptV2.ts:17-65` (URL line 50) |
| E5 | `POST {relayerUrl}/v2/user-decrypt` (legacy V1), `/v2/delegated-user-decrypt` | legacy and delegated decrypt | same class of fields | `fetchUserDecryptV1.ts:72`, `fetchDelegatedUserDecryptV1.ts:51` |
| E6 | `POST {relayerUrl}/v2/public-decrypt` (+ poll) | public decrypt / unwrap finalisation | `ciphertextHandles[]`, `extraData` (no address, no signature) | `fetchPublicDecrypt.ts:17-34` (URL line 29) |
| E7 | JSON-RPC to the caller-supplied RPC (viem `http`/EIP-1193) | init, encrypt, decrypt | contract addresses and handles in `eth_call`; the RPC sees them and the client IP | `F:modules/ethereum/types.ts:125` (`readContract`); callers under `F:host-contracts/*-p.ts` and `F:actions/host/isAllowedForDecryption.ts:35` |
| E8 | WASM and worker assets | init | none (GET of own assets), or none at all when embedded | `F:base/wasm.ts:41` (`fetch(wasmUrl)`), `:25` (`fetch('data:...')`, local) |

Notes.
- E7 reads (functionName list from `F:host-contracts`): `getACLAddress`, `getFHEVMExecutorAddress`, `getInputVerifierAddress`,
  `getHCULimitAddress`, `eip712Domain`, `getVersion`, `getHandleVersion`, `getCoprocessorSigners`/`getThreshold`,
  `getKmsSigners`/`getThreshold`, `getCurrentKmsContextAndEpoch`, `isAllowedForDecryption`, `persistAllowed`,
  `isHandleDelegatedForUserDecryption`, `decryptionResultTypehash`, `eip712InputVerificationTypehash`. Which of these a given
  encrypt/decrypt call actually issues was not traced per call (UNVERIFIED); the set is an upper bound.
- No gateway or KMS endpoint is contacted directly: `gateway` and KMS-verifier addresses in the manifest are EIP-712 verifying
  contracts and signer sets; the relayer fronts the gateway and KMS (E3-E6). Gateway chain RPC is never called by this SDK
  version (no `gateway` RPC option found; UNVERIFIED by exhaustive grep).
- Hard-coded hosts in `@fhevm/sdk` core: `relayer.testnet.zama.org`, `relayer.mainnet.zama.org`, `relayer.dev.zama.cloud`
  (chain presets). `@zama-fhe/sdk` chains preset also embeds public RPC `ethereum-rpc.publicnode.com` for mainnet
  (`dist/esm/chains-BwlDI944.js`); GhostPay overrides the network with the user's own RPC (`zama-sdk.ts` `chain = {...preset, network, relayerUrl}`).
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
  `analytics`: only the four `fetch(` sites (`RelayerAsyncRequest.ts:1242,1313`, `base/wasm.ts:25,41`, `base/fetch.ts:231,275`);
  no XHR, WebSocket, beacon or third-party analytics vendor. No fonts or remote scripts.
- `@zama-fhe/sdk` usage telemetry is a header-only mechanism: `dist/esm/telemetry-CBSzrmab.js` builds `x-zama-sdk-version`
  (`3.7.1`), `x-zama-sdk-layer`, `x-zama-sdk-runtime`, `x-zama-sdk-operation`; `fhevm-relayer-BEQ31nmT.js` adds them to relayer
  request headers only when a telemetry state exists (`#c(e){... this.#a===void 0?n:{...n,headers:{...}}}`). It is disabled by
  config `telemetry: false` (set in `zama-sdk.ts` `createConfig`) or env `ZAMA_SDK_TELEMETRY=0|false`. No separate telemetry endpoint.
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
| `@zama-fhe/sdk` `encrypt.worker.js` (offload worker, bundles viem) | 4,843,142 (2,845,896 gz) | not hashed |
| `@zama-fhe/sdk` `index.js` / `fhevm-relayer-*.js` / `base-signer-*.js` / `web/index.js` | 40,177 / 16,321 / 30,772 / 872 (gz 11,342 / 5,893 / 9,699 / 494) | not hashed |
| Package dirs on disk (not what ships to a browser) | `@zama-fhe/sdk` 8.7 MB, `@fhevm/sdk` 78 MB (ESM+CJS+all WASM versions), `relayer-sdk` 16 MB | |

The two GhostPay-pinned WASM hashes and sizes match `ZAMA_SDK_PROVENANCE` in `zama-artifacts.ts` (re-verified here).
FHE public key + CRS size: GhostPay's source comment says ~50 MB (`zama-artifacts.ts` header); `MAX_FHE_ARTIFACT_BYTES` = 96 MiB.
UNVERIFIED: no live fetch possible, so the real sizes and hosts are unknown.
Minimum first-encrypt download for a web client = ~5.0 MB WASM (bundled with the app, or ~1.7 MB base64 in JS) + ~50 MB key/CRS.
A decrypt-only session needs only KMS WASM (639,056 B) plus small JSON; GhostPay never gives it the key (`snapshotRelayerPins`).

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
  cannot apply `_headers` at all. Result: single-threaded TFHE in the shipped web app, today and unless COEP is added
  (COEP `require-corp` would also need CORP on every cross-origin fetch, notably key hosts and the relayer, which must send CORS).
- CSP in that file: `script-src 'self'` (no `'wasm-unsafe-eval'`), `worker-src 'self'` (no `blob:`), `connect-src 'self' https: wss:`
  (no `data:`). Consequences, read from policy text and not browser-tested: browsers that gate `WebAssembly.compile` on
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
| Arithmetic on ciphertexts in browser | No: the pinned TFHE v1.5.3 WASM exposes no `FheUint64` arithmetic (verified earlier by the lead; not re-checked here) | coprocessor on-chain |
| Local mock (`cleartext` runtime, chain 31337) | Yes, no relayer, no key; cleartext only, provides no confidentiality (`zama-sdk.ts` `cleartext()`) | Hardhat node |

## 7. GhostPay adapter: pins and fences (summary, with citations)

- Key pinning (`backends/zama-artifacts.ts`): `CT1_FHE_KEY_PINS[11155111]` has `origins: []`, `publicKey: null`, `crs: null`
  (lines ~83-96), so `assertKeyPin` throws `ARTIFACT_UNPINNED` and no key is ever fetched. Sepolia encryption is therefore refused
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
- Fences (`zama-sdk.ts` `fencedSigner`): every JSON-RPC call from the SDK or viem calls `fence()` first; `eth_send*`, `eth_sign*`,
  `personal_*`, `wallet_*`, `eth_accounts`, `eth_requestAccounts` refused; EIP-712 signing fenced; `signMessage`/`signTransaction`
  refused; viem retries off. Fencing covers RPC and signing only: the relayer HTTP calls (E3-E6) and WASM/key fetches are not
  intercepted by it; they are bounded by the per-request `signal`/`timeout` only. The source docstring admits the SDK has no
  per-request transport hook, so CT-DEC-2 transport isolation must be process-level.
- Tests exist for these (`zama-artifacts*.test.ts`, `zama-sdk.pins.test.ts`, `zama-sdk.security-*.test.ts`); not re-run here.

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
