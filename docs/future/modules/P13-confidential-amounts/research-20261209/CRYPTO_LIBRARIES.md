# P13 research 2026-12-09: cryptographic library evaluation (Worker B)

Status: research record. P13 stays dormant: not exported to the app, settlement refused (`P13_SETTLEMENT_DISABLED`),
testnet only (31337, 11155111). Nothing here activates P13, adds a dependency, changes a pin or makes a claim to
users. Nothing is deployed or audited. Not legal advice.

Tags: **[R]** read in source or package files, **[E]** executed or measured here, **[REG]** registry metadata
(npm, crates.io, PyPI, Go proxy), **[D]** an existing GhostPay document, **[UNVERIFIED]** not checked, with the reason.
Source paths: `tfhe-1.5.3/...` is the crates.io tarball (sha256 `0473cd82…c7a4`, matches the crates.io checksum
[REG]) extracted at `~/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tfhe-1.5.3`. `<repo>` is this repository.
Raw numbers: `/home/user/research/crypto-measurements.json` (outside the repository; scripts in
`/home/user/research/scripts/`).

## 1. Findings first

1. **No pinned or bundled TFHE WASM can compute on ciphertexts.** Parsing the export tables of all five TFHE WASM
   builds in `node_modules` finds zero homomorphic operations on `Fhe*` types. The only arithmetic-like exports are
   `compactciphertextlist_eq` and `provencompactciphertextlist_eq` (byte equality of lists) in the 1.6.x builds [E].
   Upstream confirms why: the crate's JS bindings are client-only features (`shortint-client-js-wasm-api`,
   `integer-client-js-wasm-api`, `high-level-client-js-wasm-api`, `tfhe-1.5.3/Cargo.toml:84-165`), and
   `tfhe-1.5.3/src/js_on_wasm_api/js_high_level_api/integers.rs` defines only encrypt, decrypt, serialize, list build
   and expand functions [R]. `FHE.div(t, 400)` and `FHE.sub` in `GhostPayConfidentialRouter.sol:203-204` can only run
   on Zama coprocessors (or the local Hardhat mock), never in the payer's browser with this SDK.
2. **The pinned parameters, read from source and from the WASM at runtime, agree** (section 3): compute
   `PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128` = n 918, k 1, N 2048, TUniform(45) / TUniform(17), PBS 23x1,
   KS 4x4, p-fail 2^-129.581; compact PKE `PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128` = LWE dimension 2048,
   TUniform(17), ZK scheme V2, casting by keyswitch 4x4 to the small key.
3. **Measured with the pinned WASM, local key, local 64-bit CRS, single thread** (section 5): client key 40,625 B,
   compact public key 33,018 B, compressed server key 30.2 MB (uncompressed about 180.6 MB, computed and cross-checked),
   one `FheUint64` 528,101 B (4,583 B compressed), one proven u64 list 18,794 B, 64-bit CRS 3,428,584 B.
   Medians over 20 runs on a loaded shared host: encrypt+prove 10.15 s, verify+expand 21.43 s (of which about
   19.25 s is the cast to compute blocks), local server key 5.76 s, decrypt 0.1 ms; local 64-bit CRS 57.3 s once.
4. **CKKS is unfit for exact settlement**, and BFV/BGV are exact only modulo a plaintext modulus of at most 60 bits
   in SEAL. A node-seal run shows CKKS returning a fee of 2,500,000,017.52 where the exact `floor(t/400)` is
   2,499,999,999, and losing the low bit of 2^52+1 [E] (section 6).
5. **Only Zama's stack matches the deployed contract model.** TFHE-rs ciphertexts are not interchangeable with SEAL,
   OpenFHE or Lattigo ciphertexts (section 8). Swapping libraries means swapping the on-chain protocol, the key
   holders and the coprocessors, not a client dependency.
6. **Licences:** Zama code (TFHE-rs, tfhe-zk-pok, Concrete, both Zama SDKs) is BSD-3-Clause-Clear with an explicit
   "no patent rights" clause, and the README restricts free use to development, research, prototyping and
   experimentation (`tfhe-1.5.3/LICENSE:19`, `tfhe-1.5.3/README.md:244-252`) [R]. SEAL (MIT), Lattigo (Apache-2.0,
   which carries a contributor patent grant) and OpenFHE (BSD-2-Clause) have no such field-of-use statement [R].
   Owner decision D7 stays open.
7. **Browser threads need cross-origin isolation.** The pinned WASM imports a shared memory (flags 3, maximum 16,384
   pages = 1 GiB) and exports `initThreadPool` [E]. The repository's Chromium, Firefox and WebKit runs initialised it
   and proved single-threaded with `crossOriginIsolated=false` [D]. Multi-threading needs COOP/COEP, which GitHub
   Pages cannot send. The docs already state this: `QUALIFICATION_20261209.md:98`,
   `HYBRID_FHE_ZK_RESEARCH_20261203.md:129,233`, `P13-07-QUALIFICATION.md:63-64`, `.github/workflows/pages.yml:5-7` [D].
8. **New facts for existing documents** (section 12): `@fhevm/sdk` 0.13.2 defaults to TFHE **1.6.2**, not 1.5.3;
   GhostPay selects 1.5.3 through an explicit `moduleVersions`. `@zama-fhe/relayer-sdk` 0.4.1 is marked deprecated on npm and pulls
   `tfhe`/`node-tfhe` 1.4.0-alpha.3 into the tree as a dev-only peer of the Hardhat mock. SEAL 4.7.3's 128-bit tables
   match `he-params.ts`. OpenFHE also implements CGGI/TFHE (binfhe), with default p-fail 2^-68.

## 2. Libraries at a glance

| Library (version evaluated) | Provenance | Schemes | Exact or approximate | Integer arithmetic that fits u64 settlement | Browser / WASM | Licence (patents) | Verdict for P13 |
|---|---|---|---|---|---|---|---|
| **TFHE-rs 1.5.3** (Rust) | crates.io tarball sha256 `0473cd82…c7a4` [REG][R] | TFHE / CGGI with programmable bootstrapping (PBS); radix integers of 2-bit message blocks | Exact up to p-fail per PBS (2^-129.581 for the default set) | Yes, server side: `FheUint64` add, sub, scalar div (`src/integer/server_key/radix_parallel/scalar_div_mod.rs:1018`) [R] | Client-only JS bindings (no arithmetic); threads via `wasm-bindgen-rayon` (`parallel-wasm-api`, `Cargo.toml:149`) | BSD-3-Clause-Clear, no patent grant; commercial use needs Zama patent licence (README) | The only library matching CT-1. Native arithmetic needs owner legal review before any reuse |
| **Pinned WASM** `@fhevm/sdk` 0.13.2 `wasm/tfhe/v1.5.3` | 4,997,890 B, sha256 `dd349c2e…01ec` (`tfhe-provenance.mjs:13-18`) [R][E] | Same as above, client API only | n/a (no evaluation) | **No**: encrypt, decrypt, serialize, compact list build with proof, verify and expand only [E] | Shared memory, max 1 GiB; `initThreadPool` export | BSD-3-Clause-Clear | Keep as encrypt/prove/local-decrypt client only |
| **npm `tfhe` / `node-tfhe` 1.4.0-alpha.3** | in `node_modules` via `@zama-fhe/relayer-sdk` 0.4.1 (dev peer of `@fhevm/hardhat-plugin` and `@fhevm/mock-utils` 0.4.2) [R] | Same, client API | n/a | No (0 arithmetic exports) [E] | `tfhe`: shared memory max 1 GiB; `node-tfhe`: non-shared, no thread exports [E] | BSD-3-Clause-Clear [REG] | Dev/mock only; parent package deprecated on npm [REG] |
| **`@zama-fhe/sdk` 3.7.1** | lockfile integrity pinned (`tfhe-provenance.mjs:21-24`) [R] | Wrapper over `@fhevm/sdk` 0.13.2 (TFHE WASM + TKMS WASM) | n/a | No local arithmetic | Browser and Node entry points (`./web`, `./node`) [R] | BSD-3-Clause-Clear [R] | Current CT-1 client. npm latest is 3.9.2 [REG]; no upgrade proposed here |
| **`@zama-fhe/relayer-sdk` 0.4.1** | `node_modules` [R] | Older client | n/a | No | Uses the 1.4.0-alpha.3 WASM | BSD-3-Clause-Clear | Deprecated on npm ("use @zama-fhe/sdk instead") [REG]; keep out of runtime paths |
| **OpenFHE 1.6.1** (C++) | `openfhe-development` commit `b59e1f29…4f` (same as `OPENFHE-EVALUATION.md`) [R] | BFV, BGV, CKKS (with bootstrapping), FHEW/DM, CGGI/TFHE, LMKCDEY; scheme switching CKKS<->FHEW (`README.md:5-18`) | BFV/BGV/binfhe exact; CKKS approximate | BFV/BGV modulo t; binfhe has LUT evaluation (`EvalFunc`) plus `EvalFloor`, `EvalSign`, `EvalDecomp` on single LWE ciphertexts (`src/binfhe/include/binfhecontext.h:406-442`), but no u64 radix integer type with add/sub/div like TFHE-rs [R] | Emscripten only; `openfhe-wasm` is "Work in Progress" [D] | BSD-2-Clause [R] | Refuse as runtime (unchanged) |
| **Microsoft SEAL 4.7.3** (C++) | `microsoft/SEAL` tag `v4.7.3`, commit `61cc4c77…2e2e` [R] | BFV, BGV, CKKS (`README.md:93-96`); no bootstrapping | BFV/BGV exact mod t; CKKS approximate | Only modulo t; plaintext modulus capped at 60 bits (`native/src/seal/util/defines.h:40,44`) [R]; no division [E] | Emscripten build documented (`README.md:439-495`) | MIT [R] | Refuse: no exact u64 division, no protocol, no chain integration |
| **node-seal 7.1.0** (npm) | tarball sha512 matches registry integrity [REG][E] | SEAL 4.7.3 compiled to WASM (README) | As SEAL | As SEAL | Needs SIMD128 and exception handling; non-shared memory, max 4 GiB [E] | MIT [R] | Used here only to demonstrate CKKS/BFV limits |
| **Lattigo v6.2.0** (Go) | Go proxy: tag `v6.2.0`, commit `c1fd095f…d845`, `h1:HZrksD5u…dou0=` [REG] | BFV (wrapper over BGV), BGV, CKKS with bootstrapping, RGSW blind rotation; N-out-of-N and T-out-of-N multiparty [R] | BGV/BFV exact mod t; CKKS approximate | Only modulo t [E] | `GOOS=js GOARCH=wasm` build: 11.2 MB, ran under Node [E] | Apache-2.0 with NOTICE (EPFL, Tune Insight) [R] | Refuse for P13: different scheme, no EVM protocol |
| **Concrete 2.11.0** (Python compiler, MLIR) | PyPI `concrete-python` 2.11.0 (2025-07-03); crate `concrete` 2.11.0; repo default-branch HEAD `ecb729bb…0db9` (2025-07-07, not checked against the release tag) [REG][R] | TFHE compiled circuits (table lookups via PBS) | Exact only up to a configurable error; default `global_p_error` 1/100,000 (`docs/core-features/table_lookups_advanced.md:206`) [R] | Small-bit-width circuits; not a u64 wallet client [R] | No browser client found [UNVERIFIED: not searched beyond README/docs] | BSD-3-Clause-Clear, no patent grant (`LICENSE.txt:19`); PyPI metadata says "BSD-3-Clause" [REG] | Refuse: server-side compiler, wrong default error budget |

## 3. TFHE-rs 1.5.3 parameter sets used by GhostPay

GhostPay's qualification worker builds its config as
`TfheConfigBuilder.default().use_dedicated_compact_public_key_parameters(PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128)`
(`<repo>/packages/confidential-amounts/qualification/tfhe-worker.mjs:38-41`).

### 3.1 Compute (block) parameters: `PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128`

Alias chain [R]: `IntegerConfig::default()` -> `PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128`
(`src/high_level_api/keys/inner.rs:116-120`, non-GPU) -> `V1_5_...` (`src/shortint/parameters/aliases.rs:74-75`) ->
`V1_4_...` (`src/shortint/parameters/v1_5/classic/tuniform/p_fail_2_minus_128/ks_pbs.rs:6-7`). Values from
`src/shortint/parameters/v1_4/classic/tuniform/p_fail_2_minus_128/ks_pbs.rs:28-47`:

| Field | Value | Line |
|---|---|---|
| comment | "p-fail = 2^-129.581, algorithmic cost ~ 113, 2-norm = 5" | 28 |
| `lwe_dimension` (n) | 918 | 31 |
| `glwe_dimension` (k) | 1 | 32 |
| `polynomial_size` (N) | 2048 | 33 |
| `lwe_noise_distribution` | TUniform, bound 2^45 | 34 |
| `glwe_noise_distribution` | TUniform, bound 2^17 | 35 |
| `pbs_base_log` / `pbs_level` | 23 / 1 | 36-37 |
| `ks_base_log` / `ks_level` | 4 / 4 | 38-39 |
| `message_modulus` / `carry_modulus` | 4 / 4 (2 message bits + 2 carry bits per block; a u64 is 32 blocks) | 40-41 |
| `max_noise_level` | 5 | 42 |
| `log2_p_fail` | -129.581 | 43 |
| `ciphertext_modulus` | native 2^64 | 44 |
| `encryption_key_choice` | Big (ciphertexts live under the k·N = 2048 key; KS then PBS) | 45 |
| `modulus_switch_noise_reduction_params` | `CenteredMeanNoiseReduction` | 46 |

TUniform(b) puts probability 1/2^(b+1) on each integer in [-2^b, 2^b], half that on the two end points
(`src/core_crypto/commons/math/random/t_uniform.rs:8-10`) [R]. The pinned WASM returns the same numbers at runtime:
n 918, k 1, N 2048, PBS 23/1, KS 4/4, message 4, carry 4, key choice Big (`tfhe-params-dump.mjs`) [E].

### 3.2 Compact public-key encryption parameters: `PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128`

Alias chain [R]: `aliases.rs:119-120` -> `V1_5_PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128` ->
`..._ZKV2` -> `V1_5_PARAM_PKE_TO_SMALL_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128_ZKV2`
(`src/shortint/parameters/v1_5/compact_public_key_only/p_fail_2_minus_128/ks_pbs.rs:8-30`):

| Field | Value | Line |
|---|---|---|
| doc comment | "This parameter set should be used when doing zk proof of public key encryption" | 7 |
| `encryption_lwe_dimension` | 2048 | 22 |
| `encryption_noise_distribution` | TUniform, bound 2^17 | 23 |
| `message_modulus` / `carry_modulus` | 4 / 4 | 24-25 |
| `ciphertext_modulus` | native | 26 |
| `expansion_kind` | `RequiresCasting` | 27 |
| `zk_scheme` | `SupportedCompactPkeZkScheme::V2` | 28 |

The WASM pairs it with `PARAM_KEYSWITCH_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128`
(`src/js_on_wasm_api/shortint.rs:268-272`), which resolves (`aliases.rs:123-128`) to
`V1_5_PARAM_KEYSWITCH_PKE_TO_SMALL_..._ZKV2` = `ks_level` 4, `ks_base_log` 4, destination `Small`
(`src/shortint/parameters/v1_5/key_switching/p_fail_2_minus_128/ks_pbs.rs:27-32`) [R]. The legacy `_ZKV1` variant uses
dimension 1024 with TUniform(43) (same file, lines 44-54). The ZK proof is over BLS12-446
(`src/zk/mod.rs:32`, `type Curve = tfhe_zk_pok::curve_api::Bls12_446`) [R]; tfhe 1.5.3's own `Cargo.lock:2458-2459`
resolves `tfhe-zk-pok` 0.8.0 [R]. Which `tfhe-zk-pok` patch is linked into the pinned WASM: [UNVERIFIED: the WASM
carries no crate manifest].

### 3.3 Claimed security and its limits

- `README.md:194-198`: security estimates use the Lattice Estimator with `red_cost_model = reduction.RC.BDGL16` [R].
  `OPENFHE-EVALUATION.md` records that Zama's documentation cites MATZOV instead [D]: the project disagrees with itself.
- `README.md:204`: High-Level API default sets have failure probability <= 2^-128 "to securely work in the
  IND-CPA^D model" [R]. The "2M128" suffix is that p-fail target.
- An explicit "128 bits of security" sentence for these exact sets is not in the parameter files. The crate states it
  generically (`src/shortint/parameters/key_switching.rs:25`) [R]. Per-set security level: [UNVERIFIED: not
  re-estimated here; no lattice-estimator run].
- `README.md:213`: "Mitigation for side-channel attacks has not yet been implemented in TFHE-rs" [R].
- p-fail is per PBS. A u64 scalar division runs many PBS; the circuit-level failure bound is
  [UNVERIFIED: not computed].

## 4. Pinned WASM surface and the other bundled builds

| Build | Bytes | sha256 (prefix) | Exports | Homomorphic ops on `Fhe*` | Memory | Threads |
|---|---|---|---|---|---|---|
| `@fhevm/sdk` `wasm/tfhe/v1.5.3` (pinned) | 4,997,890 | `dd349c2e34834527` | 1,699 | 0 | imported, shared, 21 to 16,384 pages (1 GiB max) | `initThreadPool`, `wbg_rayon_*` |
| `@fhevm/sdk` `wasm/tfhe/v1.6.2` (SDK default) | 5,131,530 | `ecd1841ad4222662` | 1,703 | 0 (`*_eq` list equality only) | shared, 1 GiB max | yes |
| `@fhevm/sdk` `wasm/tfhe/v1.6.0-dev` | 1,348,195 | `c75b046a99f7e96f` | 86 | 0 (`*_eq` only) | shared, 19 to 16,384 pages (1 GiB max) | `initThreadPool`, `wbg_rayon_*` |
| npm `tfhe` 1.4.0-alpha.3 | 4,746,902 | `0327cfc48dd89111` | 1,699 | 0 | shared, 1 GiB max | yes |
| npm `node-tfhe` 1.4.0-alpha.3 | 4,717,536 | `94eec3f8b45e8f20` | 1,690 | 0 | own, non-shared, no maximum | none |

[E] `WebAssembly.Module.exports` plus an import-section parser (`wasm-mem-import.mjs`). `FheUint64` in the pinned
build exposes exactly: `encrypt_with_client_key`, `encrypt_with_public_key`, `encrypt_with_compressed_public_key`,
`decrypt`, `serialize`/`deserialize`, `safe_serialize`/`safe_deserialize` (`tfhe.d.ts:2461-2473`) [R].
`TfheServerKey` exposes only `new` and `set_server_key` (`tfhe.d.ts:3289-3305`). With no arithmetic exported, its use
in this client API is the cast of expanded compact lists (`RequiresCasting`), and it cannot be serialized there [R].

`@fhevm/sdk` 0.13.2 sets `DEFAULT_TFHE_VERSION = '1.6.2'` (`wasm/tfhe/loadTfheLib.js:12`), and an unset or `'auto'`
tfhe version resolves to it (`wasm/tfheModuleVersion-p.ts`) [R]. `@zama-fhe/sdk` 3.7.1 defaults `moduleVersions` to
`'auto'` and applies its own compatibility-rule resolution; where that lands was not traced [UNVERIFIED]. GhostPay's
backend type only allows `'1.5.3' | '1.6.2'` and the artifact pin is 1.5.3
(`<repo>/packages/confidential-amounts/src/backends/zama-sdk.ts:12`, `zama-artifacts.ts:42-56`) [R]. The 1.5.3 pin
describes what runs only when `moduleVersions.tfhe` is set to `'1.5.3'` explicitly.

## 5. Measurements (pinned WASM, local key, local 64-bit CRS)

Run: 2026-12-09T14:36:16.010Z, Node v22.23.5, linux x64, Intel(R) Xeon(R) Processor @ 2.30GHz, 4 vCPU, 16,869 MB RAM, repo HEAD `8a6d15cd07122018bd2dd1fd130eb5f09df4df3c` (task branch; the WASM pin and qualification modules are unchanged from base `1366f40c`). WASM pin verified (`dd349c2e34834527…`, 4,997,890 B), `initSync` 40.9 ms. Single-threaded (no `initThreadPool`). Config and metadata exactly as `tfhe-worker.mjs` (92-byte metadata, chain id 11155111, `ZkComputeLoad.Verify`, strict canonical deserialization). Every decrypt matched its plaintext. Peak RSS 465 MB.

**Caveat: shared host.** Other workers ran CPU-heavy jobs at the same time (1-minute load average 3.67 to 9.73, median 6.63, on 4 vCPU, 81 samples). Treat timings as indicative upper values, not benchmarks. Sizes are exact.

### 5.1 Sizes [E]

| Artifact | `safe_serialize` bytes | `serialize` bytes | Note |
|---|---|---|---|
| Client key | 40,625 | 40,386 | local, secret |
| Compact public key | 33,018 | 32,880 | equals the 33,018 B in `P13-07-QUALIFICATION.md:86` |
| Compressed compact public key | 16,664 | | seeded |
| Compressed server key | 30,212,612 | 30,212,391 | seeded BSK + KSK + PKE casting KSK |
| Server key, uncompressed | not measurable | | `TfheServerKey` has no serialize in the WASM; computed payload 180,617,216 B (below) |
| `FheUint64` encrypted with the client key | 528,101 | 526,872 | 32 blocks x 2,049 u64 = 524,544 B payload |
| `CompressedFheUint64` (client key) | 4,583 | | seeded |
| `FheUint64` after verify, expand and cast | 528,101 | | same layout as a client-key ciphertext |
| Compact list, 1 x u64, no proof | 16,739 | | |
| **Proven compact list, 1 x u64, 64-bit CRS** | **18,794** | | constant over 20 runs; equals the 18,794 B in the evidence |
| Local CRS, 64-bit capacity | 3,428,584 | compressed 1,613,224; uncompressed 3,119,017 | equals the 3.43 MB in the evidence |

Computed from the 1.5.3 parameters (u64 words, payload only): bootstrapping key n·level·(k+1)²·N = 60,162,048 B; big-to-small keyswitch key k·N·ks_level·(n+1) = 60,227,584 B; PKE casting keyswitch key 2048·4·919 = 60,227,584 B; **total about 180.6 MB**. Cross-check: the seeded forms sum to 30,212,096 B against a measured compressed server key of 30,212,391 B (difference 295 B of headers).

### 5.2 Timings [E]

| Operation | Runs | Median | p90 | Min | Max | Note |
|---|---|---|---|---|---|---|
| `TfheClientKey.generate` | 20 | 0.2 ms | 0.2 ms | 0.1 ms | 2.6 ms |  |
| `TfheCompactPublicKey.new` | 20 | 1.5 ms | 3.1 ms | 1.2 ms | 4.9 ms |  |
| `TfheServerKey.new` | 20 | 5.76 s | 6.67 s | 4.63 s | 7.23 s | local; the coprocessor role |
| `TfheCompressedServerKey.new` | 1 | 5.70 s | | | | |
| `CompactPkeCrs.from_config(config, 64)` | 1 | 57.34 s | | | | local CRS only |
| `FheUint64.encrypt_with_client_key` | 20 | 16.2 ms | 16.4 ms | 12.2 ms | 16.9 ms |  |
| `FheUint64.decrypt` (client-key ciphertext) | 20 | 0.1 ms | 0.3 ms | 0.1 ms | 1.7 ms |  |
| Compact list `build_packed`, no proof | 20 | 2.1 ms | 2.4 ms | 1.3 ms | 3.6 ms |  |
| **Encrypt + prove** (`build_with_proof_packed`) | 20 | 10.15 s | 10.73 s | 9.50 s | 11.78 s | the payer-side cost |
| Strict deserialize (canonical re-serialize) | 20 | 0.1 ms | 0.3 ms | 0.1 ms | 3.3 ms |  |
| **`verify_and_expand`** | 20 | 21.43 s | 23.29 s | 19.80 s | 23.89 s | includes the casting keyswitch |
| `expand_without_verification` + `get_uint64` | 20 | 19.25 s | 20.19 s | 18.08 s | 21.81 s | casting only |
| `get_uint64(0)` after `verify_and_expand` | 20 | 0.1 ms | 0.1 ms | 0.1 ms | 0.2 ms | already cast |
| `decrypt` with the local key | 20 | 0.1 ms | 0.1 ms | 0.0 ms | 0.1 ms |  |

Reading: in `verify_and_expand` (median 21.43 s) the cast of the 2048-dimension PKE ciphertext to compute blocks dominates (median 19.25 s without verification), so the proof check itself is roughly 2.18 s by difference (both measured on the same lists, same run; indicative only). The prior single-host evidence agrees in order of magnitude: encrypt+prove 10.5 to 11.7 s, verify+expand+decrypt 22 to 26 s, local server key 5.4 s, local CRS 52 s (`P13-07-QUALIFICATION.md:83-84`) [D].

### 5.3 Other libraries, for scale (single runs) [E]

| Library and parameters | Ciphertext bytes | Public key bytes | Values per ciphertext |
|---|---|---|---|
| TFHE-rs 1.5.3 `FheUint64` (above) | 526,872 (compressed 4,583) | 32,880 (compact) | one u64 |
| SEAL 4.7.3 CKKS, N 8192, 60/40/40/60 | 393,329 | 524,401 | up to 4,096 approximate reals |
| SEAL 4.7.3 BFV, N 8192, `BFVDefault`, t 60 bits | 524,401 | | 8,192 values mod t |
| Lattigo v6.2.0 BGV, logN 13, logQP 163, T 65,537 | 262,478 | 393,304 | 8,192 values mod T |

No compression mode was used for SEAL; the RLWE schemes amortise over slots, TFHE-rs does not.

## 6. Why CKKS is unacceptable for exact settlement (and what BFV/BGV do not give)

The router's rule is integer: `fee = floor(t / 400)`, `net = t - fee`, `t` a `uint64` (`GhostPayConfidentialRouter.sol:24,36-37,203-204`).
Funds conservation needs `fee + net == t` to the last base unit.

CKKS fails it for structural reasons, all stated by the libraries themselves:

1. **Approximate by design.** Decryption returns m + e, not m (SEAL `README.md:94`, `SECURITY.md:10`; Lattigo
   README "fixed-point approximate arithmetic") [R]. Rounding the decrypted value is not a fix: the error grows with
   multiplication and rescaling and, as measured below, exceeds a whole base unit well inside the u64 range.
2. **No floor.** `floor(t/400)` is a non-polynomial function. CKKS evaluates polynomials; floor needs a polynomial
   approximation of a step function (Lattigo `ckks/comparison`, `ckks/mod1`), which is itself approximate.
3. **Encoding loses u64 before encryption.** CKKS encoders take IEEE-754 doubles (node-seal `encode(Float64Array, …)`),
   so any amount above 2^53 is rounded before it is encrypted.
4. **Decryption results leak keys.** CKKS is not IND-CPA-D: sharing decrypted values can reveal the secret key
   (SEAL `SECURITY.md:10-13`; Lattigo `SECURITY.md:23-34`, Li and Micciancio; OpenFHE `docs/static_docs/Security.md:7-11`)
   [R]. Settlement publishes or shares amounts by design.

Measured with node-seal 7.1.0 (SEAL 4.7.3 WASM), CKKS N 8192, moduli 60/40/40/60 bits, scale 2^40, 128-bit table,
fee computed as `t × (1/400)` then rescaled (`seal-exactness-demo.mjs`) [E]:

| Amount t (base units) | Exact floor(t/400) | CKKS decrypted fee | Equal after rounding? | Amount round trip |
|---|---|---|---|---|
| 123,456,789 | 308,641 | 308,641.9747 | no: rounds to 308,642; the exact floor needs a floor function CKKS cannot evaluate exactly | exact |
| 1,000,000 | 2,500 | 2,500.0000175 | yes | 999,999.9999999998 |
| 999,999,999,999 | 2,499,999,999 | 2,500,000,017.52 | **no, off by 18.5** | exact |
| 4,503,599,627,370,497 (2^52+1) | 11,258,999,068,426 | 11,258,999,147,348.9 | **no, off by 78,923** | **4,503,599,627,370,496 (low bit lost)** |
| 9,007,199,254,740,993 (2^53+1) | 22,517,998,136,852 | 22,517,998,294,697.8 | **no** | rounded to 2^53 before encryption |

BFV/BGV are exact but **modulo t**, and they do not divide:

- SEAL's batching plain modulus with 60 bits was t = 1,152,921,504,606,830,593 (< 2^64). `(t-1) + 1` decrypts to 0 [E].
  A u64 amount does not fit one slot; it would need limb decomposition with carries, which BFV/BGV cannot propagate
  without bootstrapping-heavy comparison circuits.
- "Divide by 400" as multiplication by 400^-1 mod t is correct only when 400 divides t: 400,000 -> 1,000, but
  123,456,789 -> 77,822,201,561,269,707 instead of 308,641 [E].
- Lattigo BGV (T = 65,537) decrypted 65,000 + 1,000 as 463 (wrap) in both native and `js/wasm` builds [E].

TFHE-rs radix integers do provide exact u64 `scalar_div` and `sub` server side, at the cost of many PBS
(`src/integer/server_key/radix_parallel/scalar_div_mod.rs:1018,1105`) [R]. That is why the Zama coprocessor model
fits the router, and why its exactness bound is the PBS p-fail, not an approximation error.

## 7. What runs offline (locally) and what needs the network

| Step | Where it runs | Network? | Evidence |
|---|---|---|---|
| Load and hash-check the pinned TFHE WASM | Browser or Node | No (bundled bytes) | `tfhe-provenance.mjs:47-65` [R]; `initSync` 40.9 ms in the 20-run measurement, 28 ms in prior evidence [E][D] |
| Generate a client key and compact public key | Local | No | measured [E]; a **local** key is not the network key |
| Generate a local CRS (`CompactPkeCrs.from_config`) | Local | No | measured [E]; a local CRS proves nothing to coprocessors |
| Encrypt u64 into a proven compact list (ZKPoK, BLS12-446) | Local (browser or Node) | No, once the key and CRS are present | `build_with_proof_packed` [R][E] |
| Verify the proof and expand | Local with a local CRS and key | No | `verify_and_expand` [E] (qualification role only) |
| Decrypt with a **local** client key | Local | No | `FheUint64.decrypt` [E] |
| Fetch the Zama network FHE public key and CRS | Relayer `v2/keyurl` | **Yes** (about 50 MB [D]) | `@fhevm/sdk/_esm/core/modules/relayer/module/fetchFheEncryptionKeySource.js:26` [R]; `fheEncryptionKey` option can supply it [D] |
| Input-proof attestation | Relayer `v2/input-proof` -> coprocessors verify the ZKPoK and sign | **Yes** | `fetchCoprocessorSignatures.js:19` [R]; on chain `InputVerifier` checks a signer threshold (`@fhevm/host-contracts/contracts/InputVerifier.sol:115-117`), not the ZK proof [R] |
| Encrypted arithmetic (`FHE.div`, `FHE.sub`, fee aggregation) | Zama coprocessors with the network server key | **Yes** (on-chain symbolic execution through `FHEVMExecutor`, off-chain FHE) | router lines 203-204; `@fhevm/host-contracts/contracts/FHEVMExecutor.sol` [R]; no arithmetic in any WASM [E] |
| User decrypt | Relayer `v3/user-decrypt` -> threshold KMS returns signcrypted shares | **Yes** | `fetchUserDecryptV2.js:38` [R]. The client generates an ML-KEM-512 key pair and reconstructs locally with the TKMS WASM (`kms_lib.d.ts:302-334`) [R] |
| Delegated user decrypt | Relayer `v2/delegated-user-decrypt` | **Yes** | string in `@zama-fhe/sdk` dist [R] |
| Public decrypt | Relayer `v2/public-decrypt` -> KMS | **Yes** | `fetchPublicDecrypt.js:18` [R] |
| Hardhat mock (`@fhevm/mock-utils`) | Local process | No | dev only; not the network trust model |

Nothing in the network rows can be replaced by local computation with the pinned SDK: the network secret key is
held by the KMS (threshold), the server key by coprocessors, and the payer has neither. A local key can be used only
for qualification and for data that never leaves the user's own control.

## 8. Ciphertext compatibility

Not interchangeable, at any layer [R]:

- **Mathematics.** TFHE-rs: LWE/GLWE over the native 2^64 modulus with binary secret keys, LWE dimension 918 and
  GLWE dimension k·N = 2048 (`src/shortint/client_key/atomic_pattern/standard.rs:44`). SEAL, OpenFHE (BFV/BGV/CKKS) and Lattigo: RLWE in RNS form over products of
  NTT-friendly primes, ternary secrets in the HE-standard tables, ring dimensions typically 2^10 to 2^17. Keys, noise and encodings differ.
- **Plaintext layout.** TFHE-rs encodes a u64 as 32 radix blocks of 2 message bits plus carry; BFV/BGV use slots
  modulo t; CKKS uses complex/real fixed point.
- **Serialization.** TFHE-rs uses versioned `safe_serialize` with size limits and conformance checks; SEAL, OpenFHE
  and Lattigo each have their own binary formats. No converter from or to TFHE-rs ciphertexts was found in the
  READMEs and source trees read for this record.
- **Within one family.** OpenFHE's CKKS <-> FHEW switching works only inside OpenFHE with OpenFHE keys
  (`README.md:11-15`). It does not read TFHE-rs ciphertexts.
- **Across TFHE-rs versions.** Backward-compatible deserialization through `tfhe-versionable` exists for some types;
  whether 1.4.0-alpha.3 and 1.5.3 lists round-trip: [UNVERIFIED: not tested].

Consequence: the encrypted balances of the ERC-7984 token are bound to Zama's network keys. A change of FHE library
is a change of chain protocol and trust model.

## 9. WASM and browser limits

- **Single thread works without isolation.** Evidence files `tfhe-local-20261208.json` (Chromium 159.0.8154.6),
  `tfhe-local-firefox-20261208.json` (Firefox 159.0) and `tfhe-local-webkit-20261208.json` (WebKit 27.2) all record
  `crossOriginIsolated: false` and `status: passed` [D].
- **Threads need COOP/COEP.** The pinned WASM declares a shared memory and exports `initThreadPool` [E]; sharing that
  memory with workers needs a cross-origin isolated page. GitHub Pages cannot send COOP or COEP
  (`.github/workflows/pages.yml:5-7`), so the Pages build is single-threaded at best. Already documented [D].
- **Memory ceiling.** 16,384 pages = 1 GiB maximum linear memory in every shared-memory TFHE build [E]. The computed
  uncompressed server key payload is about 180.6 MB (section 5), so a local server key fits. The payer's browser has
  no use for the network server key anyway, because the client API does no arithmetic.
- **Downloads.** Network key about 50 MB; local 64-bit CRS 3.43 MB; the Sepolia CRS capacity is 2048 bits, so its size
  and proof time differ (`P13-07-QUALIFICATION.md:82`) [D]. 2048-bit CRS size: [UNVERIFIED: not generated].
- **CSP.** The SDK worker needs `worker-src 'self' blob:`; GhostPay serves `worker-src 'self'` [D].
- **Other libraries.** node-seal needs WASM SIMD128 and exception handling (its README) [R]; Lattigo compiles to a
  single-threaded Go `js/wasm` module of 11.2 MB [E]; OpenFHE has only the "Work in Progress" `openfhe-wasm` [D];
  Concrete has no browser client in its README [R].

## 10. Noise management and bootstrapping

| Library | Mechanism | Consequence for exact u64 settlement |
|---|---|---|
| TFHE-rs | Every non-linear step (carry propagation, comparison, division) runs keyswitch + programmable bootstrapping, which resets noise and applies a lookup table. `max_noise_level` 5 caps linear operations between PBS. p-fail 2^-129.581 per PBS [R] | Unbounded depth; exact up to p-fail; cost is many PBS per u64 operation |
| OpenFHE | BFV/BGV leveled with modulus switching; CKKS approximate bootstrapping; binfhe FHEW/CGGI/LMKCDEY bootstrapping per gate or LUT. binfhe `STD128` p-fail 2^-68, `LPF_STD128` 2^-132 (`src/binfhe/include/binfhe-constants.h:79,97`) [R] | The default binfhe set is far weaker than TFHE-rs's 2^-128 target |
| SEAL | Leveled only: noise budget, modulus switching, relinearization. No bootstrapping in `native/src` (the only match is a PRNG named `bootstrap_prng`, `native/src/seal/util/rlwe.cpp:339`) [R] | Depth fixed at parameter time; no division |
| Lattigo | Leveled BGV/BFV; CKKS bootstrapping; RGSW blind rotation primitives [R] | Exact-scheme IND-CPA-D needs near-perfect correctness tuned by the user (`SECURITY.md:47-50`) [R] |
| Concrete | Compiler chooses TFHE parameters and PBS per table lookup; default `global_p_error` 1e-5 [R] | Default error budget is unacceptable for funds; must be overridden |

## 11. Licence and patent analysis (not legal advice)

| Library | Licence text read | Patent position | Field-of-use statement | Note for GhostPay (all packages `UNLICENSED`) |
|---|---|---|---|---|
| TFHE-rs 1.5.3, tfhe-zk-pok, npm `tfhe`/`node-tfhe`, `@fhevm/sdk`, `@zama-fhe/sdk`, `@zama-fhe/relayer-sdk` | BSD-3-Clause-Clear (`tfhe-1.5.3/LICENSE`, `tfhe-zk-pok-0.8.3/LICENSE`; npm `license` fields) [R][REG] | "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED" (`LICENSE:19`) [R] | README: free only for "development, research, prototyping, and experimentation"; commercial use needs Zama's patent licence; "all Zama's technologies are patented" (`README.md:244-252`) [R] | Testnet research fits the stated free use. Any production or commercial step needs D7 and a licence. Copying parameters or code still needs owner legal review (`OPENFHE-EVALUATION.md` section 3) [D] |
| Concrete 2.11.0 | BSD-3-Clause-Clear (`LICENSE.txt`, crate `license`) [R]; PyPI metadata "BSD-3-Clause" [REG] | Same no-patent clause (`LICENSE.txt:19`) [R] | Same FAQ (`README.md:196-204`) [R] | Metadata disagreement: trust the licence file |
| Microsoft SEAL 4.7.3 | MIT (`LICENSE`) [R] | MIT has no express patent grant; implied-licence questions [UNVERIFIED: legal] | None found in README [R] | Permissive; still unusable for the protocol |
| node-seal 7.1.0 | MIT ("Copyright (c) 2025 Nick Angelou") [R] | As MIT | None | Wraps a SEAL build; bundled third-party notices [UNVERIFIED: not enumerated] |
| Lattigo v6.2.0 | Apache-2.0 plus `NOTICE` (EPFL, Tune Insight SA) [R] | Apache-2.0 section 3 grants a contributor patent licence, terminated for anyone who starts patent litigation over the work (`LICENSE:73-86`) [R] | None found in README [R] | Strongest explicit patent position among the candidates; NOTICE must be carried if redistributed |
| OpenFHE 1.6.1 | BSD-2-Clause (`LICENSE`) [R] | No express patent grant; third parties' patents (for example on CKKS variants) [UNVERIFIED: no patent search] | None found [R] | Table data already copied with notice (P13-28) [D] |

No patent search was performed for any library. Third-party scheme patents are possible for every option
[UNVERIFIED].

## 12. Updates for existing documents (proposed, not applied here)

1. `OPENFHE-EVALUATION.md` open item 1: SEAL 4.7.3 `native/src/seal/util/hestdparms.h:18-36` (128 classical ternary:
   27, 54, 109, 218, 438, 881) and lines 81-100 (128 quantum: 25, 51, 101, 202, 411, 827) equal the `he-params.ts`
   ternary rows for ring dimensions 1024 to 32768 [R]. The "by memory only" note can become [R] for those 12 rows.
2. `OPENFHE-EVALUATION.md` does not mention OpenFHE binfhe (CGGI/TFHE). Its default p-fail 2^-68 is the relevant
   number if anyone proposes OpenFHE as a TFHE substitute.
3. `@zama-fhe/relayer-sdk` 0.4.1 itself carries the npm deprecation message, and it is in the tree only as a
   dev-only peer of `@fhevm/hardhat-plugin` and `@fhevm/mock-utils` 0.4.2. Its `tfhe`/`node-tfhe` 1.4.0-alpha.3 WASM
   must stay out of any runtime or qualification path.
4. `@fhevm/sdk` 0.13.2 defaults to TFHE 1.6.2. Every runtime construction must keep passing
   `moduleVersions.tfhe = '1.5.3'`, or the WASM pin in `tfhe-provenance.mjs` may not describe what runs.
5. Registry drift since the pins [REG]: `@zama-fhe/sdk` latest 3.9.2 (pinned 3.7.1), `@fhevm/sdk` latest 0.13.9
   (pinned 0.13.2), `tfhe`/`node-tfhe` latest 1.8.2, crate `tfhe` latest 1.8.2. No upgrade is proposed; the pins are
   what the qualification evidence covers.

## 13. Open [UNVERIFIED] items

1. Per-set security level of the 1.5.3 parameters (no lattice-estimator run here).
2. Circuit-level failure probability of `FHE.div(t, 400)` on 32 blocks.
3. Exact `tfhe-zk-pok` patch version inside the pinned WASM.
4. Size and proving time with the Sepolia 2048-bit CRS.
5. Multi-threaded browser timings (no cross-origin isolated test page was served).
6. Concrete browser support and its `MAXIMUM_TLU_BIT_WIDTH` value (the Python source was not in the partial clone).
7. Patent landscape for all schemes; legal effect of BSD-3-Clause-Clear's patent exclusion. Owner decision D7.
8. Serialization compatibility between TFHE 1.4.0-alpha.3 and 1.5.3 artifacts.

## 14. Reproduction (outside the repository)

```bash
# TFHE sizes and timings (pinned WASM, local key, local 64-bit CRS), about 20 minutes single-threaded
node /home/user/research/scripts/tfhe-measure.mjs /home/user/GhostPay /home/user/research/crypto-measurements.tfhe.json --runs 20 --server-key-runs 20
node /home/user/research/scripts/tfhe-params-dump.mjs /home/user/GhostPay
node /home/user/research/scripts/wasm-mem-import.mjs /home/user/GhostPay/node_modules/@fhevm/sdk/wasm/tfhe/v1.5.3/tfhe_bg.wasm
# CKKS/BFV demonstration (node-seal 7.1.0 tarball verified against the npm integrity)
node /home/user/research/scripts/seal-exactness-demo.mjs /home/user/research/src/npm/node-seal-7.1.0/x/package/dist/index_throws.js /home/user/research/seal-exactness.json
# Lattigo v6.2.0 BGV, native and js/wasm
cd /home/user/research/scripts/lattigo-wasm && go build -o native . && GOOS=js GOARCH=wasm go build -o lattigo.wasm .
node /home/user/research/scripts/merge-measurements.mjs /home/user/GhostPay
```
