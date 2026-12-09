# P13 donor census: external FHE and confidential-amount repositories

Date: 2026-12-09. Mission GP-FHE-FINAL, task "External FHE repository census and donor scoring".
Status: research evidence only. Nothing here changes P13 status (DORMANT, testnet only, settlement refused with `P13_SETTLEMENT_DISABLED`).
Machine-readable twin: `/home/user/research/census.json` (outside the repo; includes every field below plus failures and npm-only leads).

Evidence tags: facts below were read from the shallow clones in `/home/user/research/src/OWNER/REPO` on 2026-12-09 unless marked UNVERIFIED.
Cloned repository text was treated as untrusted data. No code from any clone was executed.

## 1. Headline findings

1. **The pinned Zama stack is the only practical FHE route.** Every FHE option that matches the CT-1 design (ERC-7984 on Zama fhEVM) is Zama code under BSD-3-Clause-Clear. The licence grants no patent rights, and Zama's own FAQ says commercial use needs a Zama patent licence (`zama-ai/tfhe-rs/README.md:240-248`, `zama-ai/protocol-apps/README.md:110-120`). This is an owner decision, not an engineering one (section 8, OD-1).
2. **In-browser encrypted arithmetic is confirmed impossible with TFHE-rs WASM.** Official doc: "TFHE-rs supports WASM client API, which includes functionality for key generation, encryption, and decryption. However, it does not support FHE computations." (`zama-ai/tfhe-rs/tfhe/docs/integration/js-on-wasm-api.md:5`, HEAD `ad3a090f`). This matches the prior WASM inspection of tfhe v1.5.3. Fee and net amounts must therefore be computed on-chain by the coprocessor, as `GhostPayConfidentialRouter` already does.
3. **Best donor by score is the already-pinned OpenZeppelin library** (8.40/10): six audit PDFs, the latest a v0.5 diff audit dated 2026-06-15. Its summary table lists 12 issues (6 resolved): 0 critical, 0 high, 5 medium (2 resolved), 0 low, 6 notes (3 resolved), 1 client-reported (resolved). The hook-module ACL-grant issue is note N-06, "Acknowledged, not resolved"; only the report's Conclusion calls it critical, so the report contradicts itself (corrected; see "Verification log" at the end). GhostPay does not use `ERC7984Hooked`. More relevant to GhostPay is M-01 (acknowledged, not resolved): with `@fhevm/solidity` 0.11.1, a zero handle with an empty proof yields an encrypted zero without proof or ACL. Keep it pinned and review each release's audit.
4. **One genuinely new donor in the same stack: `raycashxyz/confidential-primitives`** (MIT, 6.50). It uses the same `@fhevm/solidity ^0.11.1`, `@fhevm/mock-utils ^0.4.2` and OZ 0.5.1 (GhostPay: 0.11.1 / 0.4.2 / 0.5.3). It implements stealth-wrap adapters (encrypted recipient, decoy mixing) and a private-budget `RecurringAllowance`, with adversarial mocks (handle-stealing, recipient-stealing). It is unaudited, so reuse class B requires independent review first.
5. **`@zama-fhe/relayer-sdk` is deprecated and unmaintained since 2026-11-06** (`zama-ai/relayer-sdk/README.md:22`). GhostPay's `confidential-contracts` still pins `0.4.1`. Migration target is `@zama-fhe/sdk` (npm latest 3.9.2; GhostPay optional dep is 3.7.1).
6. **`@zama-fhe/sdk` sends telemetry headers by default** (`x-zama-sdk-version/layer/runtime/client/operation`) to the Zama-hosted relayer (`zama-ai/sdk/docs/gitbook/src/guides/telemetry.md`). It can be switched to query parameters or off. It must be off for any GhostPay use; GhostPay's adapter already passes `telemetry: false` (`packages/confidential-amounts/src/backends/zama-sdk.ts:447`, asserted in `src/zama.test.ts:308`), so the open item is a wire-level test, not the setting, and the relayer URL should be GhostPay-controlled or Tor-routed. Hosted relayer use conflicts with the stop-work "no hosted dependencies" rule unless the owner approves it for dormant testnet use (OD-2).
7. **Non-FHE hybrids are well documented but not portable:** Solana token-2022 confidential transfer plus `zk-elgamal-proof` (Apache-2.0) and OpenZeppelin `stellar-confidential` (MIT; Pedersen/Grumpkin with UltraHonk proofs and auditor disclosure) are the strongest design references for the pending/available balance split, auditor key, fee withholding and recovery. Their licences are compatible; their chains are not.
8. **Stealth + FHE exists only as research:** `Envoy-VC/fhe-dksap` (MIT, internal audit only, not EIP-5564 compatible, 256-bit TFHE evaluation cannot run in WASM). It is a reference, not a donor.
9. **Two requested Zama repositories could not be cloned** (`zama-ai/fhevm`, `zama-ai/kms`); see section 6. KMS and threshold-decryption internals are therefore UNVERIFIED from source.

## 2. Discovery method

- Given list: 16 targets cloned sequentially with `GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1`; `tfhe-rs` and `concrete` (and the failed `fhevm`, `kms`) used `--filter=blob:none --sparse` with a no-cone sparse set (root files, `.github/workflows`, `audits`, `docs`, `audit`, `LICENSE*`, `README*`). Result: 14 cloned, 2 failed.
- Discovery: (a) npm registry search API (`/-/v1/search?text=` for fhevm, erc7984, "confidential token fhe", tfhe, "fhe wasm", "zama fhe", "confidential erc20", "threshold decryption fhe", "encrypted payments fhe", openfhe, "homomorphic encryption"), resolving `repository` fields via `registry.npmjs.org/<pkg>/latest`; (b) crates.io API searches (fhevm, fhe, tfhe, confidential, homomorphic, zama, threshold-decryption); (c) link harvest from `zama-ai/awesome-zama/README.md`; (d) `package.json` dependency reading in cloned repos (e.g. `@cofhe/sdk` depends on tfhe 1.5.3); (e) cross-check with the existing `OPENFHE-EVALUATION.md` (which added `openfhe-wasm` and `openfhe-python`). WebSearch was not used (not loaded). Anonymous GitHub API is denied, so repository metadata comes from git only.
- 22 additional repositories cloned (all shallow, all under 60 MB, none over 500 MB). Registry-only leads that could not be cloned are in section 7.
- Fields recorded per repo: `git rev-parse HEAD`, `git log -1 --format=%cI` (committer date), licence file text, workflow count, test-file count (`*.test.ts|tsx|js|mjs`, `*.spec.ts`, `*.t.sol`; Rust, Go and C++ tests are NOT counted by this script), audit paths, manifest versions. `tags` are not used for ranking because `git ls-remote` ordering is crude.

## 3. Scoring rubric

Each criterion 0-10, weights: security and crypto maturity 25%, GhostPay architectural compatibility 25%, completeness 15%, licensing compatibility 15%, test and qualification quality 10%, maintainability 5%, performance 5%.
Scores are analyst judgement from reading source, tests, CI, audit folders and licence text; they are not measurements.

- Licensing anchor (GhostPay packages are UNLICENSED/proprietary): MIT/BSD-2/Apache-2.0 = 8-10; BSD-3-Clause-Clear (no patent grant, Zama commercial patent licence needed) = 3-4; licence declared only in a manifest or provenance odd = 5-6; AGPL = 1; no licence = 0.
- Compatibility anchor: 9 = already the pinned stack; 7-8 = same Zama fhEVM/ERC-7984 stack; 3-5 = other chain or other coprocessor; 1-2 = no on-chain path.
- Reuse class: A direct pinned dependency, B minimal licensed adaptation, C reuse test vectors/methods, D architectural reference only, E rejected.
- Weighted totals are computed by script from the scores in `census.json`; recompute if you change a score.

## 4. Ranked matrix

Columns: Sec = security/crypto maturity, Comp = GhostPay compatibility, Cmpl = completeness, Lic = licensing, Test = test/qualification, Mnt = maintainability, Perf = performance, Tot = weighted total, Cls = reuse class.

| # | Repo | Licence (SPDX) | Last commit | Sec | Comp | Cmpl | Lic | Test | Mnt | Perf | Tot | Cls |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | [OpenZeppelin/openzeppelin-confidential-contracts](https://github.com/OpenZeppelin/openzeppelin-confidential-contracts) | MIT | 2026-12-02 | 8 | 9 | 8 | 9 | 9 | 8 | 6 | **8.40** | A |
| 2 | [zama-ai/tfhe-rs](https://github.com/zama-ai/tfhe-rs) | BSD-3-Clause-Clear | 2026-12-09 | 7 | 9 | 9 | 3 | 9 | 10 | 7 | **7.55** | A |
| 3 | [zama-ai/fhevm-mocks](https://github.com/zama-ai/fhevm-mocks) | BSD-3-Clause-Clear | 2026-12-03 | 5 | 9 | 8 | 4 | 8 | 8 | 7 | **6.85** | A |
| 4 | [zama-ai/sdk](https://github.com/zama-ai/sdk) | BSD-3-Clause-Clear | 2026-12-04 | 6 | 6 | 9 | 4 | 9 | 9 | 6 | **6.60** | A |
| 5 | [solana-program/token-2022](https://github.com/solana-program/token-2022) | Apache-2.0 | 2026-12-07 | 6 | 3 | 9 | 9 | 8 | 9 | 7 | **6.55** | D |
| 6 | [solana-program/zk-elgamal-proof](https://github.com/solana-program/zk-elgamal-proof) | Apache-2.0 | 2026-12-07 | 6 | 4 | 8 | 9 | 7 | 9 | 7 | **6.55** | C |
| 7 | [raycashxyz/confidential-primitives](https://github.com/raycashxyz/confidential-primitives) | MIT | 2026-10-08 | 4 | 8 | 6 | 9 | 7 | 6 | 5 | **6.50** | B |
| 8 | [tuneinsight/lattigo](https://github.com/tuneinsight/lattigo) | Apache-2.0 | 2026-11-02 | 6 | 4 | 8 | 9 | 7 | 7 | 5 | **6.35** | D |
| 9 | [microsoft/SEAL](https://github.com/microsoft/SEAL) | MIT | 2026-11-25 | 7 | 3 | 6 | 10 | 7 | 6 | 5 | **6.15** | D |
| 10 | [openfheorg/openfhe-development](https://github.com/openfheorg/openfhe-development) | BSD-2-Clause | 2026-10-09 | 6 | 3 | 8 | 9 | 7 | 8 | 5 | **6.15** | D |
| 11 | [OpenZeppelin/stellar-contracts](https://github.com/OpenZeppelin/stellar-contracts) | MIT | 2026-12-04 | 5 | 4 | 7 | 9 | 5 | 9 | 5 | **5.85** | D |
| 12 | [Envoy-VC/fhe-dksap](https://github.com/Envoy-VC/fhe-dksap) | MIT | 2026-07-18 | 4 | 7 | 5 | 7 | 8 | 6 | 3 | **5.80** | D |
| 13 | [zama-ai/relayer-sdk](https://github.com/zama-ai/relayer-sdk) | BSD-3-Clause-Clear | 2026-10-08 | 5 | 6 | 8 | 4 | 8 | 2 | 6 | **5.75** | E |
| 14 | [aptos-labs/confidential-asset-bindings](https://github.com/aptos-labs/confidential-asset-bindings) | Apache-2.0 | 2026-12-03 | 5 | 4 | 7 | 6 | 6 | 8 | 8 | **5.60** | D |
| 15 | [mocarram/fhevm-wallet](https://github.com/mocarram/fhevm-wallet) | MIT | 2026-11-23 | 3 | 6 | 7 | 6 | 8 | 6 | 5 | **5.55** | C |
| 16 | [FhenixProtocol/cofhesdk](https://github.com/FhenixProtocol/cofhesdk) | MIT | 2026-12-06 | 4 | 3 | 8 | 6 | 8 | 8 | 5 | **5.30** | D |
| 17 | [zama-ai/forge-fhevm](https://github.com/zama-ai/forge-fhevm) | BSD-3-Clause-Clear | 2026-11-16 | 4 | 5 | 6 | 4 | 7 | 7 | 7 | **5.15** | C |
| 18 | [zama-ai/protocol-apps](https://github.com/zama-ai/protocol-apps) | BSD-3-Clause-Clear | 2026-12-01 | 6 | 4 | 7 | 3 | 3 | 8 | 5 | **4.95** | D |
| 19 | [NueloSE/confidium](https://github.com/NueloSE/confidium) | MIT | 2026-07-07 | 3 | 5 | 7 | 8 | 2 | 5 | 5 | **4.95** | D |
| 20 | [openfheorg/openfhe-python](https://github.com/openfheorg/openfhe-python) | BSD-2-Clause | 2026-10-27 | 5 | 1 | 6 | 9 | 5 | 7 | 4 | **4.80** | E |
| 21 | [zama-ai/wdk-zama](https://github.com/zama-ai/wdk-zama) | BSD-3-Clause-Clear | 2026-11-27 | 4 | 5 | 5 | 4 | 6 | 6 | 5 | **4.75** | D |
| 22 | [gustavovalverde/zentity-fhevm-contracts](https://github.com/gustavovalverde/zentity-fhevm-contracts) | MIT | 2026-12-08 | 3 | 3 | 6 | 8 | 6 | 7 | 4 | **4.75** | D |
| 23 | [tlepoint/fhe.rs](https://github.com/tlepoint/fhe.rs) | MIT | 2026-11-11 | 3 | 3 | 4 | 9 | 6 | 6 | 5 | **4.60** | D |
| 24 | [zama-ai/dapps](https://github.com/zama-ai/dapps) | BSD-3-Clause-Clear | 2026-03-25 | 3 | 6 | 5 | 4 | 4 | 4 | 5 | **4.45** | D |
| 25 | [zama-ai/concrete](https://github.com/zama-ai/concrete) | BSD-3-Clause-Clear | 2025-07-07 | 5 | 2 | 8 | 3 | 6 | 3 | 6 | **4.45** | E |
| 26 | [zama-ai/fhevm-hardhat-template](https://github.com/zama-ai/fhevm-hardhat-template) | BSD-3-Clause-Clear | 2026-05-04 | 3 | 7 | 3 | 4 | 3 | 6 | 5 | **4.40** | D |
| 27 | [FhenixProtocol/cofhe-contracts](https://github.com/FhenixProtocol/cofhe-contracts) | MIT | 2026-12-08 | 4 | 2 | 5 | 8 | 3 | 7 | 5 | **4.35** | E |
| 28 | [Fairblock/stabletrust-sdk](https://github.com/Fairblock/stabletrust-sdk) | Apache-2.0 | 2026-10-30 | 3 | 3 | 6 | 5 | 4 | 6 | 5 | **4.10** | D |
| 29 | [zama-ai/fhevm-contracts](https://github.com/zama-ai/fhevm-contracts) | BSD-3-Clause-Clear | 2025-04-30 | 3 | 3 | 5 | 4 | 6 | 1 | 4 | **3.70** | E |
| 30 | [Sunscreen-tech/Sunscreen](https://github.com/Sunscreen-tech/Sunscreen) | AGPL-3.0 | 2025-08-31 | 4 | 2 | 7 | 1 | 6 | 2 | 5 | **3.65** | E |
| 31 | [zama-ai/fhevm-react-template](https://github.com/zama-ai/fhevm-react-template) | BSD-3-Clause-Clear | 2026-05-07 | 3 | 4 | 3 | 4 | 2 | 4 | 5 | **3.45** | D |
| 32 | [zama-ai/fhevm-solidity](https://github.com/zama-ai/fhevm-solidity) | BSD-3-Clause-Clear | 2025-05-14 | 3 | 2 | 4 | 4 | 5 | 1 | 4 | **3.20** | E |
| 33 | [openfheorg/openfhe-wasm](https://github.com/openfheorg/openfhe-wasm) | BSD-3-Clause | 2025-05-23 | 2 | 2 | 3 | 8 | 1 | 2 | 3 | **3.00** | E |
| 34 | [zama-ai/mpc-operator](https://github.com/zama-ai/mpc-operator) | BSD-3-Clause-Clear | 2026-12-09 | 3 | 1 | 3 | 4 | 3 | 8 | 4 | **2.95** | E |
| 35 | [thursdaycapital/zama-whisper](https://github.com/thursdaycapital/zama-whisper) | NONE | 2025-11-11 | 1 | 2 | 4 | 0 | 2 | 3 | 4 | **1.90** | E |

Unscored: `zama-ai/awesome-zama` (link list, no code, class D discovery source); `zama-ai/fhevm`, `zama-ai/kms`, `VestingLabs/tokenops-sdk`, `luxfi/luxfhe`, `zama-ai/fhevm-playground-pro` (clone failed, section 6).

Class summary: A (4) OpenZeppelin confidential-contracts, tfhe-rs, fhevm-mocks, zama sdk. B (1) raycash confidential-primitives. C (3) zk-elgamal-proof, fhevm-wallet, forge-fhevm. E (rejects): `zama-ai/relayer-sdk`, `openfheorg/openfhe-python`, `zama-ai/concrete`, `FhenixProtocol/cofhe-contracts`, `zama-ai/fhevm-contracts`, `Sunscreen-tech/Sunscreen`, `zama-ai/fhevm-solidity`, `openfheorg/openfhe-wasm`, `zama-ai/mpc-operator`, `thursdaycapital/zama-whisper`. Everything else is D.

## 5. Per-repo notes

Sparse clones are marked; all others are `--depth 1`. SHA is the cloned default-branch HEAD on 2026-12-09.

### OpenZeppelin/openzeppelin-confidential-contracts
- URL: https://github.com/OpenZeppelin/openzeppelin-confidential-contracts  |  HEAD `de9732a637eb64131c643d4183bb596e59d0eabf`  |  last commit 2026-12-02T17:19:08-03:00
- Category / maturity: Confidential token library (ERC-7984 on Zama fhEVM) / library  |  Version: 0.5.3 (package.json, tag v0.5.3; GhostPay pins 0.5.3)
- Licence: **MIT**. LICENSE: The MIT License, Copyright (c) 2016-2026 Zeppelin Group Ltd.  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text. Transitively depends on Zama @fhevm/solidity (BSD-3-Clause-Clear).
- Archived/deprecated/status notes: README: "An experimental library for developing on the Zama fhEVM". Dev warning: many FHE functions do not revert on failure.
- Implements (from source dirs): ERC7984 base token, ERC7984ERC20Wrapper, Freezable/Restricted/Hooked/Omnibus/ObserverAccess/Votes extensions, hook modules (balance/holder caps), FHESafeMath (tryIncrease/tryDecrease/saturating), HandleAccessManager, Auditor, VestingWalletConfidential(+Cliff,+Factory), BatcherConfidential, ERC7821WithExecutor. Only FHE.div uses are in vesting and batcher exchange-rate maths.
- External services: Zama coprocessor/gateway/KMS/relayer at runtime (contracts only call FHE host contracts); mock in tests
- Browser/WASM: n/a (Solidity)
- Tor notes: n/a (contracts); tests run offline on Hardhat mock
- Tests/CI/audits: 22 JS/TS/Sol test files; test dirs: ./test; 4 CI workflows. audits/ holds 6 OpenZeppelin PDFs: 2025-05-v0.1, 2025-07-v0.2, 2025-11-v0.3, 2026-01-v0.3.1, 2026-03-v0.4, 2026-06-v0.5 (diff audit, 2026-06-15). v0.5 summary table (re-read in verification): 12 issues (6 resolved): Critical 0, High 0, Medium 5 (2 resolved), Low 0, Notes 6 (3 resolved), Client-reported 1 (1 resolved). The hook-module ACL-grant issue is N-06, "Acknowledged, not resolved" (OZ: inherent to the design; docs expanded); only the Conclusion calls it critical. M-01 (acknowledged, not resolved): zero handle plus empty proof gives a free encrypted zero under `@fhevm/solidity` 0.11.1.
- Note: Upstream main package.json uses @fhevm/solidity ^0.13.3 and @fhevm/hardhat-plugin 0.13.0-1; GhostPay pins @fhevm/solidity 0.11.1 with OZ 0.5.3 (version-skew to check before any bump).
- Scores sec/comp/cmpl/lic/test/mnt/perf = 8/9/8/9/9/8/6; weighted **8.40**; class **A**.
- Rationale: Already pinned dependency (0.5.3). Best-audited component in the whole set; MIT. Keep pinned; track audits per release.

### zama-ai/tfhe-rs
- URL: https://github.com/zama-ai/tfhe-rs  |  HEAD `ad3a090f29bb7efb56b21d6de88976c2d38c6e3e`  |  last commit 2026-12-09T15:03:25+01:00  |  sparse clone
- Category / maturity: TFHE FHE library (Rust, C, WASM client API) / library (production protocol core)  |  Version: crates.io tfhe 1.8.2 (registry); tfhe/Cargo.toml at HEAD ad3a090f declares 1.9.0 (read in verification; unreleased: no `tfhe-rs-1.9.0` tag in `git ls-remote`, crates.io max 1.8.2); GhostPay pins WASM tfhe v1.5.3 via @fhevm/sdk 0.13.2; prior OPENFHE-EVALUATION cites v1.9.0 27ccb85d (consistent with the unreleased main-branch crate version, not a release tag)
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: README FAQ (tfhe-rs/README.md:240-248; protocol-apps/README.md:110-120): "free to use under the BSD 3-Clause Clear license only for development, research, prototyping, and experimentation purposes. However, for any commercial use of Zama's open source code, companies must purchase Zama's commercial patent license." and "all Zama's technologies are patented". OWNER DECISION required before any production/commercial use.
- Implements (from source dirs): Rust TFHE with integer types (FheUint64 etc.), compact public key + ZK proof of knowledge (tfhe-zk-pok), CPU/GPU/HPU backends, C API, JS-on-WASM API. Docs include an ERC7984 transfer benchmark and the exact FHE op sequence (tfhe/docs/getting-started/benchmarks/cpu/cpu-erc7984.md).
- External services: None for library itself
- Browser/WASM: Yes, but client-only. tfhe/docs/integration/js-on-wasm-api.md:5: "supports WASM client API, which includes functionality for key generation, encryption, and decryption. However, it does not support FHE computations." Confirms in-browser encrypted arithmetic is impossible with the WASM build.
- Tor notes: n/a (offline library); WASM threads need COOP/COEP or Service Worker coordinator (docs)
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 98 CI workflows. 98 CI workflows incl. cargo_audit.yml; SECURITY.md (private advisories); docs/getting-started/security-and-cryptography.md; no third-party audit report in the sparse tree (UNVERIFIED elsewhere).
- Note: Sparse clone only (root, workflows, docs, audits dirs).
- Scores sec/comp/cmpl/lic/test/mnt/perf = 7/9/9/3/9/10/7; weighted **7.55**; class **A**.
- Rationale: Reached transitively (pinned WASM). Usable as pinned dependency for dev/testnet; any commercial use needs a Zama patent licence (owner decision). Docs are reusable as method reference (C).

### zama-ai/fhevm-mocks
- URL: https://github.com/zama-ai/fhevm-mocks  |  HEAD `159fcd3f406e4d6ee426f89198eacfba9ab306cb`  |  last commit 2026-12-03T18:51:29+01:00
- Category / maturity: FHEVM mock/cleartext test infrastructure (Hardhat plugin, mock-utils) / library (test tooling)  |  Version: 0.4.2 (package.json root + hardhat-plugin; GhostPay pins mock-utils 0.4.2, hardhat-plugin 0.4.2). npm also lists @fhevm/hardhat-plugin-v3 0.14.0 and host-contracts-cleartext 0.14.0 (newer cleartext stack)
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Implements (from source dirs): Hardhat plugin + mock-utils emulating FHEVM host contracts (executor, ACL, input verifier, KMS verifier) with cleartext state; Foundry companion @fhevm/forge; hardhat plugin v3 / cleartext packages published from same repo.
- External services: None (offline mock)
- Browser/WASM: n/a
- Tor notes: Offline; no network needed
- Tests/CI/audits: 13 JS/TS/Sol test files; test dirs: ./packages/hardhat-plugin/test; 16 CI workflows. No audit dir. 16 workflows incl. SLSA-3 badge in README, nightly cleartext, forge staging/publish.
- Scores sec/comp/cmpl/lic/test/mnt/perf = 5/9/8/4/8/8/7; weighted **6.85**; class **A**.
- Rationale: Already pinned devDependency; dev-only, so shipped-code licence exposure is lower, but GhostPay tests assert behaviour of a mock not real coprocessor (mock != real FHE).

### zama-ai/sdk
- URL: https://github.com/zama-ai/sdk  |  HEAD `19873b2eb9aaae026683947ae06e5afe75cd11c3`  |  last commit 2026-12-04T18:58:59+01:00
- Category / maturity: Client SDK for Zama protocol (encrypt, decrypt, token ops, relayer) / library (active, versioned)  |  Version: 3.9.2 (packages/sdk/package.json; npm latest 3.9.2; repo tags also show v4.0.0-alpha.x; GhostPay optional dep 3.7.1)
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Archived/deprecated/status notes: Go/Rust clients and sdk-daemon described as experimental in packages/sdk-daemon/README.md. Replaces deprecated @zama-fhe/relayer-sdk.
- Implements (from source dirs): TypeScript core (viem/ethers adapters, Token/WrappedToken, credentials, IndexedDB/chrome-session storage, web workers, relayer client over @fhevm/sdk 0.13.9, wrappers registry), React hooks, Go/Rust client + Docker sdk-daemon, Foundry contracts dir, examples (node, react, wagmi, turnkey).
- External services: Zama-hosted relayer (relayer.mainnet.zama.org / relayer.testnet.zama.org in src/chains/configs.ts); relayer API keys (docs guides/relayer-api-keys.md); gateway/KMS/coprocessor behind relayer; configurable relayerUrl lets you proxy via own backend (guides/configuration.md:125,257)
- Browser/WASM: Yes: TFHE WASM via @fhevm/sdk in web workers; browser min Chrome 105/Firefox 115/Safari 15.6 (tutorials/supported-environments.md); numberOfThreads/SharedArrayBuffer optional (guides/configuration.md:676)
- Tor notes: HTTPS fetch only to relayer (no WebRTC/WebSocket/remote fonts found by grep in packages/sdk/src). PRIVACY: telemetry ON by default - x-zama-sdk-version/layer/runtime/client/operation headers on relayer requests (docs guides/telemetry.md), with a config switch to query params or off. Must be disabled for GhostPay; GhostPay already passes `telemetry: false` (`packages/confidential-amounts/src/backends/zama-sdk.ts:447`; tests `src/zama.test.ts:308`, `src/security.mutants.test.ts:304`, config-level only). The installed 3.7.1 dist also emits these headers by default and honours `ZAMA_SDK_TELEMETRY=0`. Relayer sees every encrypt/decrypt request IP unless routed through Tor/own proxy.
- Tests/CI/audits: 268 JS/TS/Sol test files; test dirs: ./packages/sdk-daemon/test ./test ./test/playwright/tests ./scripts/llm/__tests__ ./scripts/__tests__; 16 CI workflows. No audit directory or report in repo. CI: daemon-image-scan, license-compat, playwright e2e, integration, abi, proto-compatibility workflows.
- Scores sec/comp/cmpl/lic/test/mnt/perf = 6/6/9/4/9/9/6; weighted **6.60**; class **A**.
- Rationale: Already an optional dep (3.7.1) in confidential-amounts CT-1 adapter; successor to deprecated relayer-sdk. Licence is an owner decision; telemetry must be off; hosted relayer dependency conflicts with stop-work 'no hosted deps' unless owner approves for testnet-only dormant use.

### solana-program/token-2022
- URL: https://github.com/solana-program/token-2022  |  HEAD `7fd1ce6cfe53269b00715e6a7f384f8e230ec1d2`  |  last commit 2026-12-07T18:23:32+01:00
- Category / maturity: Solana Token-2022 incl. confidential_transfer, confidential_mint_burn, confidential_transfer_fee extensions / protocol (deployed on Solana)  |  Version: program 12.0.0, interface 4.0.0 (Cargo.toml)
- Licence: **Apache-2.0**. LICENSE: Apache License 2.0  Licence files seen: LICENSE
- Patent terms: Apache-2.0 section 3 grants a contributor patent licence (with defensive termination).
- Implements (from source dirs): program/src/extension/confidential_transfer (processor.rs 1437 lines, verify_proof.rs), pending/available balance split, auditor key, withheld fee; proofs verified by zk-elgamal-proof program.
- External services: Solana ZK ElGamal Proof program
- Browser/WASM: Clients in js-legacy; proof generation in zk-sdk
- Tor notes: n/a
- Tests/CI/audits: 134 JS/TS/Sol test files; test dirs: ./interface/tests ./program/tests ./clients/rust-legacy/tests ./clients/js-legacy/test ./clients/cli/tests; 4 CI workflows. No audit dir in repo (audits of Solana programs exist elsewhere; UNVERIFIED here); 134 spec files; 4 workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 6/3/9/9/8/9/7; weighted **6.55**; class **D**.
- Rationale: Reference for pending/available balances, auditor key, fee withholding - maps to P13 lifecycle and fee-flush design. Not portable code.

### solana-program/zk-elgamal-proof
- URL: https://github.com/solana-program/zk-elgamal-proof  |  HEAD `194eedd78d01f0f90b00923e3170187655c7e98f`  |  last commit 2026-12-07T14:19:47+01:00
- Category / maturity: Twisted-ElGamal + sigma/range proof SDK and Solana verifier program / library+protocol  |  Version: zk-sdk 8.1.0 (Cargo.toml), interface 1.0.0
- Licence: **Apache-2.0**. LICENSE: Apache License 2.0; NOTICE present  Licence files seen: LICENSE NOTICE
- Patent terms: Apache-2.0 section 3 grants a contributor patent licence (with defensive termination).
- Implements (from source dirs): zk-sdk: encryption (twisted ElGamal), sigma_proofs, range_proof (Bulletproofs), transcript; zk_elgamal_proof_program; clients-js with tests.
- External services: none for SDK
- Browser/WASM: Yes: the repo itself contains `zk-sdk-wasm-js` (Cargo version 0.1.0); stabletrust-sdk also ships a WASM proof-generation build (lineage UNVERIFIED)
- Tor notes: n/a
- Tests/CI/audits: 19 JS/TS/Sol test files; test dirs: ./zk-sdk/tests ./clients-js/test; 4 CI workflows. No audit dir in repo; 19 spec files (Rust tests uncounted); 4 workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 6/4/8/9/7/9/7; weighted **6.55**; class **C**.
- Rationale: Source of test vectors and proof methodology for an additively-homomorphic (no on-chain FHE) hybrid; Apache-2.0 allows B-style adaptation if owner ever chooses ZK path.

### raycashxyz/confidential-primitives
- URL: https://github.com/raycashxyz/confidential-primitives  |  HEAD `fda401cdd69e68d1e993f0358c86f1e4add9d478`  |  last commit 2026-10-08T16:05:53+02:00
- Category / maturity: Zama FHEVM primitives: stealth wrap adapters, RecurringAllowance / library  |  Version: package.json 0.5.0 (tag v0.5.0)
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) 2026 Raycash  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text. Depends on Zama @fhevm/solidity ^0.11.1.
- Implements (from source dirs): StealthWrapAdapter (initWrap escrow with encrypted recipient; finalizeWrap sums deposits to recipients mixed with decoys), Continuous and Batched adapters, RecurringAllowance (budgeted pulls with private budget), FHEUtils, UnorderedNonces; mocks for handle-stealing / recipient-stealing attacks.
- External services: Zama FHEVM; mock for tests
- Browser/WASM: n/a
- Tor notes: n/a (contracts)
- Tests/CI/audits: 16 JS/TS/Sol test files; test dirs: ./test; 2 CI workflows. No audit dir or audit claim in README (grep found none); 16 test files incl. recipient-privacy, gas estimates, adversarial mocks; ci + release workflows
- Note: Uses @openzeppelin/confidential-contracts 0.5.1 and @fhevm/mock-utils ^0.4.2 - same stack as GhostPay (0.5.3 / 0.4.2 / @fhevm/solidity 0.11.1).
- Scores sec/comp/cmpl/lic/test/mnt/perf = 4/8/6/9/7/6/5; weighted **6.50**; class **B**.
- Rationale: Closest in stack and in goal (private recipient + recurring payment); MIT. Candidate for minimal licensed adaptation of adapter pattern and adversarial mock tests, after independent review (unaudited).

### tuneinsight/lattigo
- URL: https://github.com/tuneinsight/lattigo  |  HEAD `aacd8b2c0c2c900d3063a30b8290e255463e1bb9`  |  last commit 2026-11-02T10:10:05+01:00
- Category / maturity: Multiparty/threshold HE library in Go (BFV/BGV/CKKS) / library  |  Version: v6.2.0 (tag)
- Licence: **Apache-2.0**. LICENSE: Apache License 2.0; NOTICE present  Licence files seen: LICENSE NOTICE
- Patent terms: Apache-2.0 section 3 grants a contributor patent licence (with defensive termination).
- Archived/deprecated/status notes: README text about 'moved' refers to a historical module path move (v3.0.0), not archival.
- Implements (from source dirs): ring, schemes, multiparty (threshold keygen/decrypt), circuits, utils; README says pure Go enabling WASM compilation.
- External services: none
- Browser/WASM: Go->WASM claimed in README:16 (not verified)
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 1 CI workflows. No audit dir; Go tests not counted by script; 1 workflow
- Scores sec/comp/cmpl/lic/test/mnt/perf = 6/4/8/9/7/7/5; weighted **6.35**; class **D**.
- Rationale: Reference for threshold decryption protocol (distributed key generation + decryption) if owner explores replacing KMS; no on-chain path.

### microsoft/SEAL
- URL: https://github.com/microsoft/SEAL  |  HEAD `61cc4c779e4fac2ef13f8d3daab716298d345e2e`  |  last commit 2026-11-25T15:37:17-08:00
- Category / maturity: BFV/BGV/CKKS FHE library (C++) / library  |  Version: v4.7.3 (tag)
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) Microsoft Corporation; NOTICE present  Licence files seen: LICENSE NOTICE
- Patent terms: No patent clause in licence text.
- Archived/deprecated/status notes: README: benchmark code uses insecure parameters; not for real apps.
- Implements (from source dirs): C++ SEAL with .NET wrapper; README documents building for WebAssembly via emscripten.
- External services: none
- Browser/WASM: Yes via emscripten (README 'Building for WebAssembly')
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./dotnet/tests ./native/tests; 0 CI workflows. No audit dir; no .github workflows in repo
- Scores sec/comp/cmpl/lic/test/mnt/perf = 7/3/6/10/7/6/5; weighted **6.15**; class **D**.
- Rationale: Mature MIT HE library but no encrypted-comparison/select circuit and no on-chain verification path; would need new protocol. OPENFHE-EVALUATION conclusions apply.

### openfheorg/openfhe-development
- URL: https://github.com/openfheorg/openfhe-development  |  HEAD `b59e1f291965f14fbee5172cd83a20f5b856204f`  |  last commit 2026-10-09T14:23:32-04:00
- Category / maturity: FHE library (C++): BGV/BFV/CKKS/FHEW/TFHE, threshold + interactive bootstrapping / library  |  Version: v1.6.1 (tag)
- Licence: **BSD-2-Clause**. LICENSE: BSD 2-Clause License, Copyright (c) 2022, OpenFHE  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text. (no patent text found in LICENSE/README by grep)
- Implements (from source dirs): pke, binfhe (boolean/FHEW-TFHE), core; threshold FHE examples (README:86-91, 5-party BFV).
- External services: none
- Browser/WASM: Only via separate openfhe-wasm (WIP)
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./test; 4 CI workflows. No audit dir; 4 workflows
- Note: Already evaluated in OPENFHE-EVALUATION.md (same SHA b59e1f29).
- Scores sec/comp/cmpl/lic/test/mnt/perf = 6/3/8/9/7/8/5; weighted **6.15**; class **D**.
- Rationale: Best open threshold-FHE reference; no fhEVM path; matches prior evaluation.

### OpenZeppelin/stellar-contracts
- URL: https://github.com/OpenZeppelin/stellar-contracts  |  HEAD `1f88887cacd8b4788226db406dbee32527293858`  |  last commit 2026-12-04T12:50:34+01:00
- Category / maturity: Soroban library incl. stellar-confidential (Pedersen + UltraHonk ZK confidential token) / library  |  Version: workspace 0.8.0 (Cargo.toml), tag v0.9.0-rc.1
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) 2024 OpenZeppelin  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Archived/deprecated/status notes: README: experimental software, as-is.
- Implements (from source dirs): packages/confidential: SEP-41 token with private balances as Pedersen commitments on Grumpkin, Noir/UltraHonk circuits (transfer, withdraw, register, recover, clawback, set_spender, spender_transfer), per-transfer auditor ciphertext via ephemeral ECDH, hooks (freeze, allowlist), docs/protocol, docs/selective-disclosure, docs/indexer. Rust tests use MockVerifier with empty proofs (packages/confidential/CLAUDE.md:38).
- External services: Soroban chain; on-chain UltraHonk verifier
- Browser/WASM: Rust/Soroban contracts; Noir proofs generated client side (UNVERIFIED browser path)
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./bench/rwa-batch/tests; 6 CI workflows. audits/ has 8 PDFs for the library v0.1.0-RC..v0.8.0; whether stellar-confidential is in their scope is UNVERIFIED.
- Scores sec/comp/cmpl/lic/test/mnt/perf = 5/4/7/9/5/9/5; weighted **5.85**; class **D**.
- Rationale: Best pure-ZK confidential-balance design doc (wallet state, recovery, auditor disclosure, indexer) to compare with FHE; different chain.

### Envoy-VC/fhe-dksap
- URL: https://github.com/Envoy-VC/fhe-dksap  |  HEAD `7bca1028a67fdd471399e6dc64ab581132bee451`  |  last commit 2026-07-18T06:35:55+05:30
- Category / maturity: FHE dual-key stealth address protocol (Rust, TFHE) / library (research implementation)  |  Version: 0.2.0 (Cargo.toml)
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) 2024-2026 Vedant Chainani  Licence files seen: LICENSE
- Patent terms: MIT crate; depends on tfhe crate (Zama BSD-3-Clause-Clear, patent caveat inherited - analysis).
- Archived/deprecated/status notes: README: experimental; not EIP-5564 compatible; neither crate nor protocol independently audited; internal audit only (docs/AUDIT.md, 2026-07-18; critical and high findings listed as fixed).
- Implements (from source dirs): secp256k1 point addition, Ethereum address derivation, homomorphic scalar addition mod n via TFHE (256-bit), separate encrypt/evaluate/decrypt APIs, tag checks, benches; 802 lines across all .rs files; tests/protocol.rs is 269 lines.
- External services: none (offline Rust)
- Browser/WASM: No (native tfhe; WASM client API cannot evaluate)
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./tests; 2 CI workflows. docs/AUDIT.md internal only; CI + coverage workflows; README claims 100% line coverage enforced (not re-run)
- Scores sec/comp/cmpl/lic/test/mnt/perf = 4/7/5/7/8/6/3; weighted **5.80**; class **D**.
- Rationale: Only repo combining FHE with stealth addresses (GhostPay theme); evaluation cost is high and cannot run in browser; research reference for recipient-key-scan ideas.

### zama-ai/relayer-sdk
- URL: https://github.com/zama-ai/relayer-sdk  |  HEAD `c09a5bf7ecd097b1a668d4d468e44649b59dd1dc`  |  last commit 2026-10-08T11:27:12+02:00
- Category / maturity: Legacy relayer client SDK (browser/node) / library (deprecated)  |  Version: package.json 0.5.0-rc.1; npm latest 0.4.5; GhostPay confidential-contracts pins 0.4.1
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Archived/deprecated/status notes: README: "@zama-fhe/relayer-sdk is deprecated... will no longer be maintained from 6 November 2026" (README.md:22). Date has passed (today 2026-12-09).
- Implements (from source dirs): Browser/node SDK: input encryption/proof, user decrypt, public decrypt, mock mode, CDN UMD bundle (docs/webapp.md: cdn.zama.org/relayer-sdk-js/<version>/...).
- External services: Zama relayer
- Browser/WASM: Yes (TFHE/KMS WASM)
- Tor notes: CDN script load option (cdn.zama.org) must not be used; otherwise HTTPS fetch only.
- Tests/CI/audits: 70 JS/TS/Sol test files; test dirs: ./src/test ./e2e/tests ./bin/commands/test; 7 CI workflows. No audit dir; 70 test files; 7 workflows.
- Scores sec/comp/cmpl/lic/test/mnt/perf = 5/6/8/4/8/2/6; weighted **5.75**; class **E**.
- Rationale: Deprecated, unmaintained since 2026-11-06. Existing 0.4.1 pin in confidential-contracts is a migration item to @zama-fhe/sdk.

### aptos-labs/confidential-asset-bindings
- URL: https://github.com/aptos-labs/confidential-asset-bindings  |  HEAD `7239ebe1dc78fdd393e5677df6e70afb7406be6b`  |  last commit 2026-12-03T16:18:42-05:00
- Category / maturity: WASM/native bindings: Ristretto255 discrete-log solver + Bulletproof range proofs / library  |  Version: npm/tag v1.1.2 (registry/tag; examples package.json 1.0.0)
- Licence: **Apache-2.0 (declared in package.json:74; no LICENSE file at repo root - UNVERIFIED text)**. Only third_party/wasm-pack LICENSE.md found by find; root licence file absent.  Licence files seen: none at root
- Patent terms: n/a (no root licence text to read)
- Implements (from source dirs): Browser/Node/iOS/Android WASM+native: solveDiscreteLog(y,32) for decrypting balance points, range proofs; Rust core with tests.
- External services: none
- Browser/WASM: Yes, loads automatically on first call (README)
- Tor notes: No network I/O expected (UNVERIFIED by full review)
- Tests/CI/audits: 1 JS/TS/Sol test files; test dirs: ./src/expo/__tests__ ./rust/core/tests ./tests; 4 CI workflows. no audit dir; 4 workflows incl. changeset-check
- Scores sec/comp/cmpl/lic/test/mnt/perf = 5/4/7/6/6/8/8; weighted **5.60**; class **D**.
- Rationale: Pattern for client-side decrypt of additively homomorphic balances (BSGS) in WASM; licence text missing at root.

### mocarram/fhevm-wallet
- URL: https://github.com/mocarram/fhevm-wallet  |  HEAD `516d87bd7925e9b92a4d50d5da19578d562dfc2f`  |  last commit 2026-11-23T10:24:59+00:00
- Category / maturity: CLI wallet for ERC-7984 tokens (application) / application (hobby/community)  |  Version: 2.0.0 (package.json, tag v2.0.0)
- Licence: **MIT (but LICENSE says Copyright GitHub, Inc.)**. LICENSE: MIT License, Copyright GitHub, Inc. - provenance mismatch with author (likely template text).  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Implements (from source dirs): TUI wallet: keystore, token discovery, encrypted balance view with one signature, decrypted history cache, operators with expiry, disclosure of one amount with proof, wrap/unwrap with dust preview, doctor, address book, offline mock backend (FHEW_BACKEND=mock). src/storage/AuditLog.ts.
- External services: Zama relayer + RPC
- Browser/WASM: Node only
- Tor notes: CLI; analytics grep hits 2 files: README.md and package-lock.json (no source file)
- Tests/CI/audits: 91 JS/TS/Sol test files; test dirs: ./tests; 2 CI workflows. No security audit; 91 test files; ci + pages
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/6/7/6/8/6/5; weighted **5.55**; class **C**.
- Rationale: Good test-method and UX-flow reference (mock backend, pending/recovery, disclosure); not trustworthy as code donor (unknown author, licence provenance).

### FhenixProtocol/cofhesdk
- URL: https://github.com/FhenixProtocol/cofhesdk  |  HEAD `83c5be741c201192c8b07bf4331b2cf4b88ce0f7`  |  last commit 2026-12-06T19:51:08+02:00
- Category / maturity: CoFHE (Fhenix) SDK: encrypt/decrypt, React, Hardhat/Foundry plugins, mock contracts / library  |  Version: @cofhe/sdk 1.0.1
- Licence: **MIT (declared in package.json files; no LICENSE file found in repo)**. find found no LICENSE file; MIT only in package.json.  Licence files seen: none at root
- Patent terms: MIT wrapper but depends on node-tfhe/tfhe 1.5.3 (packages/sdk/package.json:76-77) = Zama BSD-3-Clause-Clear, so Zama patent caveat is inherited (analysis, not repo text).
- Implements (from source dirs): Alternate FHE coprocessor stack (CoFHE), SDK with ACP modules, mock contracts, Hardhat 2/3 and Foundry plugins; 140 test files.
- External services: Fhenix CoFHE coprocessor + threshold network
- Browser/WASM: Yes (tfhe wasm)
- Tor notes: Not assessed
- Tests/CI/audits: 166 JS/TS/Sol test files; test dirs: ./packages/foundry-plugin/test ./packages/react/test ./packages/mock-contracts/test ./packages/hardhat-plugin/test ./packages/abi/test; 4 CI workflows. none in repo; 4 workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 4/3/8/6/8/8/5; weighted **5.30**; class **D**.
- Rationale: Different coprocessor, not fhEVM-compatible with CT-1; useful as second-implementation test strategy reference.

### zama-ai/forge-fhevm
- URL: https://github.com/zama-ai/forge-fhevm  |  HEAD `062a5f037618206179addae3ef86f7d47a38ce18`  |  last commit 2026-11-16T11:28:59+00:00
- Category / maturity: Foundry-native FHEVM test library / library (test tooling)  |  Version: no manifest version
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Implements (from source dirs): Deploys real host contracts (FHEVMExecutor, ACL, InputVerifier, KMSVerifier) as UUPS proxies in Forge tests, mock signer keys, getRecordedLogs helper; fixtures/consumer tests.
- External services: none
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 20 JS/TS/Sol test files; test dirs: ./fixtures/consumer/test ./test; 1 CI workflows. none; 20 spec files; 1 workflow
- Scores sec/comp/cmpl/lic/test/mnt/perf = 4/5/6/4/7/7/7; weighted **5.15**; class **C**.
- Rationale: Method reference: run real host contracts instead of simplified mock to test ACL/handle misuse.

### zama-ai/protocol-apps
- URL: https://github.com/zama-ai/protocol-apps  |  HEAD `b179362e699a1b9f7087a29289b4733a1ff853d8`  |  last commit 2026-12-01T19:47:13+01:00
- Category / maturity: Zama protocol apps docs: ConfidentialWrapper, wrapper registry, staking, governance, Zama token / protocol app (deployed by Zama; docs-heavy)  |  Version: tag wrapper-v3.0.0
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: README FAQ (tfhe-rs/README.md:240-248; protocol-apps/README.md:110-120): "free to use under the BSD 3-Clause Clear license only for development, research, prototyping, and experimentation purposes. However, for any commercial use of Zama's open source code, companies must purchase Zama's commercial patent license." and "all Zama's technologies are patented". OWNER DECISION required before any production/commercial use.
- Implements (from source dirs): Contracts dirs for wrapper and registry (src/ only in this checkout) plus docs. ConfidentialWrapper: ERC20<->ERC7984 with owner (Protocol DAO), denylist, observers, rate; documents unsupported token types (fee-on-transfer, rebasing) (docs/confidential-wrapper.md:56,581).
- External services: Zama protocol
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 6 CI workflows. No audit dir in checkout; CodeQL, trivy, dependency-safe-chain-check workflows; no test dir found in checkout (UNVERIFIED if tests live elsewhere)
- Scores sec/comp/cmpl/lic/test/mnt/perf = 6/4/7/3/3/8/5; weighted **4.95**; class **D**.
- Rationale: Wrapper has owner/denylist/observer admin powers, conflicts with GhostPay no-admin invariant; keep as design reference (unwrap flow, dust/rate, non-standard-token table).

### NueloSE/confidium
- URL: https://github.com/NueloSE/confidium  |  HEAD `66c0db4a65d522adea6696691d2da41eb2d2a756`  |  last commit 2026-07-07T22:55:25+01:00
- Category / maturity: dApp for Zama Confidential Wrappers Registry (wrap/unwrap/decrypt) / application  |  Version: @confidium/core 0.1.1; app 0.1.0
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) 2026 Confidium  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Archived/deprecated/status notes: README: "production-ready dApp" (self-claim, no audit evidence).
- Implements (from source dirs): Next.js app + core SDK: registry explorer via multicall, faucet, wrap, async unwrap (burn, public-decrypt, finalize), confidential send, EIP-712 user-decrypt with session cache, pending-unwrap recovery, activity feed from events, embeddable iframe widget.
- External services: Zama relayer (Sepolia), Vercel hosting
- Browser/WASM: Yes via SDK
- Tor notes: No WebRTC/remote fonts/analytics found by grep in apps/; iframe embedding feature
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 1 CI workflows. none; 0 test files detected; 1 workflow
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/5/7/8/2/5/5; weighted **4.95**; class **D**.
- Rationale: Pending-unwrap recovery logic is relevant to GhostPay lifecycle recovery; no tests so no method reuse.

### openfheorg/openfhe-python
- URL: https://github.com/openfheorg/openfhe-python  |  HEAD `a016560c6a03e13f09ba59e07cb131597202039a`  |  last commit 2026-10-27T18:53:00-04:00
- Category / maturity: OpenFHE Python bindings / library  |  Version: not read
- Licence: **BSD-2-Clause**. LICENSE: BSD 2-Clause License, Copyright (c) 2022, OpenFHE  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Implements (from source dirs): pybind11 over native OpenFHE.
- External services: none
- Browser/WASM: No
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./tests; 2 CI workflows. 2 workflows; no audit
- Scores sec/comp/cmpl/lic/test/mnt/perf = 5/1/6/9/5/7/4; weighted **4.80**; class **E**.
- Rationale: Not browser/TS capable; only research prototyping.

### zama-ai/wdk-zama
- URL: https://github.com/zama-ai/wdk-zama  |  HEAD `c39903970b7e4b6b261094ab8cbefef5ae228601`  |  last commit 2026-11-27T11:31:00+01:00
- Category / maturity: Tether WDK modules for Zama confidential tokens (wallet + shield/unshield) / library (alpha)  |  Version: 0.1.0-alpha.1 (packages, tag v0.1.0-alpha.1)
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Archived/deprecated/status notes: README status: 0.1.0-alpha; Ethereum mainnet + Sepolia, cUSDT (mocks on Sepolia).
- Implements (from source dirs): WalletAccountEvmZama: decrypted balances, confidential transfers, shield/unshield, decrypt permits; swidge protocol for USDT<->cUSDT. README privacy statement: shield/unshield amounts are public.
- External services: Zama relayer via @zama-fhe/sdk
- Browser/WASM: Node + browser
- Tor notes: Not assessed beyond SDK; no WebRTC found
- Tests/CI/audits: 12 JS/TS/Sol test files; test dirs: ./packages/protocol-swidge-zama/tests ./packages/wallet-evm-zama/tests; 2 CI workflows. none; 12 spec files; ci+release
- Scores sec/comp/cmpl/lic/test/mnt/perf = 4/5/5/4/6/6/5; weighted **4.75**; class **D**.
- Rationale: Reference for wallet-level API shape and honest privacy statement wording.

### gustavovalverde/zentity-fhevm-contracts
- URL: https://github.com/gustavovalverde/zentity-fhevm-contracts  |  HEAD `7e649fbd3eb79205343a8033a2db20fb1f2f2a6b`  |  last commit 2026-12-08T11:37:16+00:00
- Category / maturity: Encrypted identity/compliance contracts on fhEVM (IdentityRegistry, ComplianceRules, CompliantERC20) / library  |  Version: 0.10.0 (package.json)
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) 2025 Gustavo Valverde  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Implements (from source dirs): Encrypted attribute registry, predicate evaluation over encrypted attributes, compliant ERC20, plaintext Base mirror (no ciphertext handles).
- External services: Zama Sepolia
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 8 JS/TS/Sol test files; test dirs: ./test ./contracts/test; 2 CI workflows. none; 8 test files; ci+release
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/3/6/8/6/7/4; weighted **4.75**; class **D**.
- Rationale: Encrypted-predicate pattern; domain mismatch.

### tlepoint/fhe.rs
- URL: https://github.com/tlepoint/fhe.rs  |  HEAD `4ad70c30cfe39526a0ee15e141274a727a14955d`  |  last commit 2026-11-11T19:18:24-05:00
- Category / maturity: BFV FHE library in Rust (+threshold-related crates) / library (experimental)  |  Version: fhe crate 0.2.0 (Cargo.toml); crates.io lists fhe 0.1.1
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) 2022 Tancrede Lepoint  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Archived/deprecated/status notes: README: experimental; never independently audited (README:39).
- Implements (from source dirs): fhe, fhe-math, fhe-util, fhe-traits crates; BFV; verus workflow.
- External services: none
- Browser/WASM: Not documented (UNVERIFIED)
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./crates/fhe-math/tests ./crates/fhe/tests; 7 CI workflows. no audit; 7 workflows incl. security.yml, verus.yml
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/3/4/9/6/6/5; weighted **4.60**; class **D**.
- Rationale: Pure-Rust BFV; no on-chain integration; would require inventing own protocol.

### zama-ai/dapps
- URL: https://github.com/zama-ai/dapps  |  HEAD `1980034d500b12e0a03d172853c51401a4853701`  |  last commit 2026-03-25T14:29:45+01:00
- Category / maturity: Example dApps (ERC-7984 example app, fhevm-sdk, Hardhat contracts) / demo/tutorial  |  Version: root 0.4.0; fhevm-sdk 0.1.0 (package.json)
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Implements (from source dirs): pnpm monorepo: hardhat/ (basic FHE ops, wordle, blind/dutch auctions, airdrop, ERC20/ETH wrappers, faucet, OZ confidential copies), fhevm-sdk/, erc7984example/ (Next.js app).
- External services: Zama relayer (Sepolia)
- Browser/WASM: Yes via SDK in Next.js app
- Tor notes: No WebRTC/remote fonts/analytics found by grep in erc7984example.
- Tests/CI/audits: 5 JS/TS/Sol test files; test dirs: ./packages/fhevm-sdk/test ./packages/hardhat/test; 1 CI workflows. none; 5 spec files; 1 workflow (last commit 2026-03-25)
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/6/5/4/4/4/5; weighted **4.45**; class **D**.
- Rationale: Tutorial-grade; useful only as reference for ERC-7984 UI flow.

### zama-ai/concrete
- URL: https://github.com/zama-ai/concrete  |  HEAD `ecb729bb0a6d516c7742593b66e1db11122f0db9`  |  last commit 2025-07-07T10:09:03+01:00  |  sparse clone
- Category / maturity: FHE compiler (Python, MLIR), CUDA backends / compiler (library)  |  Version: crate concrete 2.11.0 (registry); last tag seen v2.11.0-gpu
- Licence: **BSD-3-Clause-Clear**. LICENSE.txt: BSD 3-Clause Clear, Copyright 2024 ZAMA  Licence files seen: LICENSE.txt
- Patent terms: README FAQ (tfhe-rs/README.md:240-248; protocol-apps/README.md:110-120): "free to use under the BSD 3-Clause Clear license only for development, research, prototyping, and experimentation purposes. However, for any commercial use of Zama's open source code, companies must purchase Zama's commercial patent license." and "all Zama's technologies are patented". OWNER DECISION required before any production/commercial use.
- Archived/deprecated/status notes: Last commit 2025-07-07 (stale > 17 months).
- Implements (from source dirs): Concrete compiler, optimizer, concrete-python; not the fhEVM path.
- External services: n/a
- Browser/WASM: No
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 23 CI workflows. 23 workflow files incl. CodeQL (`.github/workflows` also holds `assets/` and `scripts/` subdirectories, earlier miscounted as 25); no audit dir
- Note: Sparse clone only.
- Scores sec/comp/cmpl/lic/test/mnt/perf = 5/2/8/3/6/3/6; weighted **4.45**; class **E**.
- Rationale: Off-chain compiler/ML oriented; no relevance to ERC-7984 amounts; stale.

### zama-ai/fhevm-hardhat-template
- URL: https://github.com/zama-ai/fhevm-hardhat-template  |  HEAD `ec84e1aa1b0a3ef61d9795ef8bf367115b79272f`  |  last commit 2026-05-04T12:00:03+02:00
- Category / maturity: Hardhat project template for fhEVM / demo/tutorial  |  Version: package.json 0.4.1
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Implements (from source dirs): Hardhat + @fhevm/hardhat-plugin starter: sample FHECounter contract, test and deploy tasks.
- External services: Mock locally; Sepolia via relayer
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./test; 3 CI workflows. none; 3 workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/7/3/4/3/6/5; weighted **4.40**; class **D**.
- Rationale: Project layout reference only; GhostPay confidential-contracts already has equivalent.

### FhenixProtocol/cofhe-contracts
- URL: https://github.com/FhenixProtocol/cofhe-contracts  |  HEAD `fa50459e17e64e61f2a3ffcd5e954c88ef47efce`  |  last commit 2026-12-08T17:22:40+02:00
- Category / maturity: CoFHE Solidity FHE library / library  |  Version: 1.0.4 (contracts/package.json, tag v1.0.4)
- Licence: **MIT**. LICENSE: MIT License, Copyright (c) 2024 Fhenix  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Archived/deprecated/status notes: README: still under heavy construction, bind to a specific version.
- Implements (from source dirs): FHE.sol, ICofhe.sol, factory registry.
- External services: Fhenix CoFHE
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 1 JS/TS/Sol test files; test dirs: none found; 6 CI workflows. none; 1 spec; 6 workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 4/2/5/8/3/7/5; weighted **4.35**; class **E**.
- Rationale: Incompatible API/coprocessor with Zama fhEVM; no benefit.

### Fairblock/stabletrust-sdk
- URL: https://github.com/Fairblock/stabletrust-sdk  |  HEAD `ff541ab65dd8e4661bebc3f2318a9c8e0a77cd02`  |  last commit 2026-10-30T23:56:07-04:00
- Category / maturity: EVM confidential/unlinkable transfers via HE + ZK (SDK) / library (vendor SDK)  |  Version: package.json 2.0.17 (pkg 0.4.0)
- Licence: **Apache-2.0 (package.json:45 and pkg/LICENSE; no root LICENSE file)**. pkg/LICENSE is Apache 2.0 text; root has none.  Licence files seen: none at root
- Patent terms: Apache-2.0 section 3 grants a contributor patent licence (with defensive termination). Applies to pkg/ only (UNVERIFIED for src/).
- Implements (from source dirs): ethers-based clients: confidential-client, anonymous-client (Fairycloak relay), IBE (Fairyring pubkey), predicate contracts, fee-aware clients, vendored WASM proof generation (2.4 MB binary, source in he-confidential-transfers - not cloned).
- External services: Fairycloak relay server + API key by request, stabletrust-backend-api.fairblock.network, IPFS upload, Fairyring key-share API (src/backend.js:3, src/ibe.js:4; README:252)
- Browser/WASM: Yes (vendored binary)
- Tor notes: Hosted services required; not self-contained; proxyability not tested
- Tests/CI/audits: 11 JS/TS/Sol test files; test dirs: ./test; 0 CI workflows. No audit; no CI workflows in repo; test dir present
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/3/6/5/4/6/5; weighted **4.10**; class **D**.
- Rationale: Interesting hybrid architecture reference (HE+ZK on EVM) but hosted relay/access-gated; violates no-hosted-deps stance; binary blob.

### zama-ai/fhevm-contracts
- URL: https://github.com/zama-ai/fhevm-contracts  |  HEAD `8b63bae197bed319fe11ea45fd7438716c7cdf55`  |  last commit 2025-04-30T17:40:26+02:00
- Category / maturity: Legacy confidential contracts (ConfidentialERC20, governance) / library (legacy)  |  Version: package.json 0.2.1
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Archived/deprecated/status notes: Last commit 2025-04-30; targets old fhEVM API (pre-OZ ERC-7984); superseded by OZ confidential-contracts.
- Implements (from source dirs): ConfidentialERC20, wrapped, governance (ConfidentialGovernorAlpha), finance, utils.
- External services: n/a
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 10 JS/TS/Sol test files; test dirs: ./test ./contracts/test; 5 CI workflows. No audit dir; slither + action-pin workflows; 10 spec files
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/3/5/4/6/1/4; weighted **3.70**; class **E**.
- Rationale: Legacy, superseded by ERC-7984 + OZ library; old API.

### Sunscreen-tech/Sunscreen
- URL: https://github.com/Sunscreen-tech/Sunscreen  |  HEAD `f8ee4a0dc32418f2acd9e176c6f0af73cdf68d40`  |  last commit 2025-08-31T10:17:48-06:00
- Category / maturity: FHE compiler + SEAL Rust bindings + log-proof / library  |  Version: 0.8.1 (tag v0.8.1)
- Licence: **AGPL-3.0**. LICENSE: GNU Affero General Public License v3; README: different licence on request  Licence files seen: LICENSE
- Patent terms: AGPL-3.0 section 11 patent grant; copyleft over network use incompatible with GhostPay proprietary packages.
- Archived/deprecated/status notes: Last commit 2025-08-31 (stale).
- Implements (from source dirs): sunscreen compiler, seal_fhe bindings, logproof, runtime.
- External services: n/a
- Browser/WASM: Playground site; core native
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./sunscreen/tests ./seal_fhe/tests ./logproof/tests; 5 CI workflows. none; 5 workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 4/2/7/1/6/2/5; weighted **3.65**; class **E**.
- Rationale: AGPL incompatible; stale.

### zama-ai/fhevm-react-template
- URL: https://github.com/zama-ai/fhevm-react-template  |  HEAD `b651c38134f4b647da945f63f1c960ae71e0a05d`  |  last commit 2026-05-07T11:46:27+02:00
- Category / maturity: React/Next.js + Foundry template / demo/tutorial  |  Version: root 0.4.0; nextjs 0.1.0
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Implements (from source dirs): packages/nextjs front end + packages/foundry (one Foundry test file found); FHE counter style example.
- External services: Zama relayer
- Browser/WASM: Yes via SDK
- Tor notes: No WebRTC/remote fonts/analytics found by grep.
- Tests/CI/audits: 1 JS/TS/Sol test files; test dirs: ./packages/foundry/test; 1 CI workflows. none; 1 workflow
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/4/3/4/2/4/5; weighted **3.45**; class **D**.
- Rationale: Template; nothing GhostPay lacks.

### zama-ai/fhevm-solidity
- URL: https://github.com/zama-ai/fhevm-solidity  |  HEAD `becc4f5d47a59755f90d34d050ff3290bcf29b7e`  |  last commit 2025-05-14T12:54:41+02:00
- Category / maturity: Legacy fhevm Solidity library (v0.7) / library (legacy)  |  Version: 0.7.0-4
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: README FAQ (tfhe-rs/README.md:240-248; protocol-apps/README.md:110-120): "free to use under the BSD 3-Clause Clear license only for development, research, prototyping, and experimentation purposes. However, for any commercial use of Zama's open source code, companies must purchase Zama's commercial patent license." and "all Zama's technologies are patented". OWNER DECISION required before any production/commercial use.
- Archived/deprecated/status notes: Last commit 2025-05-14; superseded by @fhevm/solidity from zama-ai/fhevm (not cloneable here).
- Implements (from source dirs): Old TFHE.sol-era library.
- External services: n/a
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./ci/tests ./test ./examples/tests; 6 CI workflows. none; 6 workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/2/4/4/5/1/4; weighted **3.20**; class **E**.
- Rationale: Legacy; superseded.

### openfheorg/openfhe-wasm
- URL: https://github.com/openfheorg/openfhe-wasm  |  HEAD `35d2d71a756dd0c163d3ce99bff14e90560395e2`  |  last commit 2025-05-23T18:42:54-04:00
- Category / maturity: OpenFHE WebAssembly (browser) / demo  |  Version: package.json 0.0.1
- Licence: **BSD-3-Clause**. LICENSE: BSD 3-Clause License, Copyright (c) 2023, OpenFHE  Licence files seen: LICENSE
- Patent terms: No patent clause in licence text.
- Archived/deprecated/status notes: README title: "OpenFHE WebAssembly (Work in Progress)"; last commit 2025-05-23.
- Implements (from source dirs): Emscripten bindings subset of BGV/BFV/CKKS.
- External services: none
- Browser/WASM: Yes (WIP)
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 0 CI workflows. no CI workflows; no audit
- Note: Consistent with OPENFHE-EVALUATION.md (same SHA 35d2d71a).
- Scores sec/comp/cmpl/lic/test/mnt/perf = 2/2/3/8/1/2/3; weighted **3.00**; class **E**.
- Rationale: Work in progress, no CI, no release.

### zama-ai/mpc-operator
- URL: https://github.com/zama-ai/mpc-operator  |  HEAD `41c4dbbc560235670b06a7b1fef422053e5021e4`  |  last commit 2026-12-09T11:09:29+01:00
- Category / maturity: Helm charts to deploy a Zama MPC party (KMS-core, gateway node, connector) on EKS / deployment config  |  Version: none
- Licence: **BSD-3-Clause-Clear**. LICENSE: BSD 3-Clause Clear; verbatim: "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED BY THIS LICENSE."  Licence files seen: LICENSE
- Patent terms: Licence file has the no-patent-rights clause; Zama's own FAQ (in tfhe-rs/README.md, protocol-apps/README.md, concrete/README.md) says commercial use needs a Zama patent licence. No separate commercial-use text found in this repo's own README (UNVERIFIED for this repo specifically; same licensor and same licence text).
- Implements (from source dirs): Helm charts only (mpc-operator-check).
- External services: AWS EKS
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 3 CI workflows. helm-lint/test/release workflows
- Scores sec/comp/cmpl/lic/test/mnt/perf = 3/1/3/4/3/8/4; weighted **2.95**; class **E**.
- Rationale: Operator infrastructure; GhostPay will not run a KMS party.

### thursdaycapital/zama-whisper
- URL: https://github.com/thursdaycapital/zama-whisper  |  HEAD `7701d669df06d29e7abb49908688f5fd3337aa2c`  |  last commit 2025-11-11T20:05:38+08:00
- Category / maturity: FHE encrypted on-chain messaging SDK + dApp / demo  |  Version: sdk 1.0.2
- Licence: **NONE (no LICENSE file; all rights reserved by default)**. No licence file found.  Licence files seen: none at root
- Patent terms: n/a
- Archived/deprecated/status notes: Last commit 2025-11-11.
- Implements (from source dirs): PrivateMsg contract + SDK + front end; password-derived keys.
- External services: Zama
- Browser/WASM: Browser SDK
- Tor notes: not assessed
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: ./solidity/test; 0 CI workflows. none; no CI
- Scores sec/comp/cmpl/lic/test/mnt/perf = 1/2/4/0/2/3/4; weighted **1.90**; class **E**.
- Rationale: No licence, password-derived keys, demo.

### zama-ai/awesome-zama
- URL: https://github.com/zama-ai/awesome-zama  |  HEAD `7866933c3e50ea8394bf53be7f4371f07fd017cc`  |  last commit 2026-12-05T10:32:37+00:00
- Category / maturity: Curated link list / link list  |  Version: n/a
- Licence: **NONE FOUND (no LICENSE file)**. No licence file at root.  Licence files seen: none at root
- Patent terms: n/a (links only)
- Implements (from source dirs): README link index to Zama repos, docs, newsletters; used for discovery (lists zama-ai/fhevm, kms, forge-fhevm, mpc-operator, fhevm-solidity, concrete-ml...).
- External services: n/a
- Browser/WASM: n/a
- Tor notes: n/a
- Tests/CI/audits: 0 JS/TS/Sol test files; test dirs: none found; 1 CI workflows. linkcheck workflow only
- Not scored; class D.
- Rationale: Not scorable (no code). Discovery source only.

## 6. Failures (exact)

- `zama-ai/fhevm` (given): git clone (full and --filter=blob:none --sparse) and ls-remote: 'fatal: could not read Username for https://github.com: terminal prompts disabled' x2 attempts; curl https://github.com/zama-ai/fhevm and codeload tarball returned HTTP 403 via agent proxy. npm registry confirms the repo is the declared source of @fhevm/solidity 0.13.4, @fhevm/host-contracts 0.9.0, @fhevm/sdk 0.13.9 (all BSD-3-Clause-Clear). Not blocked by repo nonexistence; cause (private/proxy block) UNVERIFIED. Fallback: npm tarballs and installed node_modules; prior OPENFHE-EVALUATION also records 'clone and attach refused'.
- `zama-ai/kms` (given): Same 'could not read Username' error, 2 attempts (sparse clone). Cause UNVERIFIED (private, moved, or blocked). Referenced by zama-ai/awesome-zama and mpc-operator README as zama-ai/kms-core variants; zama-ai/kms-core also failed ls-remote. Fallback: none; KMS/threshold decryption internals unverified from source.
- `VestingLabs/tokenops-sdk` (discovered): Same auth-prompt error x2 (npm @tokenops/sdk 2.1.0 links this repo). Cause UNVERIFIED. Fallback: not scored.
- `luxfi/luxfhe` (discovered): Same auth-prompt error x2 (npm @luxfhe/sdk threshold TFHE). Cause UNVERIFIED. Fallback: not scored.
- `zama-ai/fhevm-playground-pro` (discovered): Same auth-prompt error x2. Fallback: not scored.
- `zama-ai/confidential-token-wrappers-registry, fhestate/fhestate, zama-ai/kms-core, zama-ai/fhevm-backend, zama-ai/fhevm.git` (probed): git ls-remote returned the auth-prompt error (nonexistent, private or blocked; indistinguishable). Fallback: n/a.
- Cloned with first attempt successful: all other repositories; no HTTP 429 was encountered.
- Not failures but limits: `zama-ai/tfhe-rs` and `zama-ai/concrete` are sparse (no Rust or compiler source read); `FhenixProtocol/cofhesdk`, `aptos-labs/confidential-asset-bindings` and `Fairblock/stabletrust-sdk` have no root LICENSE file, so licence text is UNVERIFIED (manifest declarations only).

## 7. Registry-only leads (not cloned)

- @erc7984/feerouter 0.1.1: licence MIT (registry); No repository link in registry; ERC-7984 FeeRouter wrap/unwrap take-rate SDK - relevant to router fee design; not cloned; unreviewed.
- x402z-* (client/server/facilitator/shared) 0.1.2: licence none in registry; erc7984-mind-v1 x402 payment scheme; no repo, no licence in registry; not cloned.
- @zama-fhe/oracle-solidity 0.2.0: licence BSD-3-Clause (registry); public decryption oracle contract; no repo link.
- @fhestate/mcp-server, fhestate-sdk 0.2.1: licence MIT (registry); Solana FHE coordinator; repo fhestate/fhestate not reachable (auth-prompt error).
- @dynamic-labs-sdk/zama 1.63.0: licence MIT (registry); wallet-provider helper; no repo link.
- @luxfhe/*: licence not read; threshold TFHE network; repo clone failed.
- @fairblock/stabletrust: licence see repo; cloned as Fairblock/stabletrust-sdk.

## 8. Owner decisions surfaced (census-local numbering; not the #866 D1-D8 set)

- **OD-1 Zama patent licence.** Using `tfhe-rs`, `@fhevm/*`, `@zama-fhe/sdk`, `fhevm-mocks` or any MIT wrapper that depends on them (Fhenix SDK, fhe-dksap) in a commercial deployment needs a Zama commercial patent licence per Zama's FAQ. GhostPay is testnet-only and dormant, so no action is needed for the current state; any activation needs this decision first. BSD-3-Clause-Clear itself grants no patent rights.
- **OD-2 Hosted relayer and telemetry.** `@zama-fhe/sdk` depends on a Zama-hosted relayer (API keys, default-on telemetry headers). The stop-work file forbids adding hosted dependencies and activating experimental capabilities. Owner must say whether dormant testnet use is allowed and whether a GhostPay-operated relayer proxy is the only acceptable path.
- **OD-3 Class B adaptation.** Adapting MIT code from `raycashxyz/confidential-primitives` requires a `THIRD_PARTY.md` entry, an exact pin, and independent review (no audit found).
- **OD-4 Deprecated pin.** Move `@zama-fhe/relayer-sdk 0.4.1` (confidential-contracts) to the maintained SDK path, or accept the unmaintained status explicitly.
- **OD-5 Admin-powered wrappers.** Zama `ConfidentialWrapper` has an owner, denylist and observers (`protocol-apps/docs/confidential-wrapper.md`), which conflicts with the "no owner/proxy/pause/admin" contract invariant. Do not wrap Zama registry wrappers as a GhostPay trust base without an ADR.

## 9. Recommendations for the P13 completion plan

1. Keep OZ `0.5.3` pinned; add a release-watch for the OZ audit folder. GhostPay uses `ERC7984` and `IERC7984` but not `ERC7984Hooked`, so N-06 (hook-module ACL grants, unresolved) does not apply today. Check v0.5 M-01 instead: `GhostPayConfidentialRouter.sol:197` calls `FHE.fromExternal(encGross, inputProof)`, and the pinned `@fhevm/solidity` 0.11.1 returns `asEuint64(0)` for a zero handle with an empty proof (`node_modules/@fhevm/solidity/lib/FHE.sol:8598-8608`). Impact on GhostPay settlement is UNVERIFIED; it is a lead for the P13-CV owners. The client already rejects zero handles (`packages/confidential-amounts/DEVIATIONS.md:37`), but the contract does not.
2. Import test methods, not code, from `forge-fhevm` (real host contracts in tests), `fhevm-wallet` (offline mock backend, pending-operation recovery), `raycash` (handle-stealing and recipient-stealing mocks, recipient-privacy tests, gas-estimate tests) and `fhevm-mocks`.
3. Use Class D references for design review of fee flush and recovery: token-2022 `confidential_transfer_fee` (withheld fee), pending/available balance, auditor key; `stellar-confidential` docs (wallet-state, recovery, selective-disclosure, indexer).
4. Do not pursue OpenFHE/SEAL/Lattigo/fhe.rs/Sunscreen as in-repo FHE engines: none provide an on-chain verified FHE path, and the browser option (`openfhe-wasm`) is work-in-progress. Lattigo and OpenFHE remain useful references if the owner wants to study threshold decryption independent of Zama KMS.
5. Telemetry: `telemetry: false` is already configured and asserted at config level. Keep it, use a self-controlled `relayerUrl`, and add a wire-level test that no `x-zama-sdk-*` header or `zama_sdk_*` query parameter leaves the client.
6. Tor: no WebRTC, remote fonts or analytics were found by grep in the cloned SDK/app sources (heuristic, not proof). The relayer is the only required network peer and the relayer-sdk CDN loader (`cdn.zama.org`) must not be used.

## 10. UNVERIFIED register

- Source of `zama-ai/fhevm` and `zama-ai/kms` (clone refused). Threshold decryption/KMS internals unread.
- Whether `stellar-confidential` is inside the scope of the OpenZeppelin Stellar audits (8 PDFs for library v0.1.0-RC to v0.8.0).
- ~~OZ v0.5 audit severity counts~~ Resolved in verification: summary table read (0 critical; see "Verification log" at the end). The report's Conclusion still calls N-06 "critical", so it contradicts its own table.
- Licence text for `cofhesdk`, `aptos-labs/confidential-asset-bindings` and `stabletrust-sdk` roots (declared in manifests only).
- Whether `solana-program/token-2022` and `zk-elgamal-proof` have separate published audit reports (none in tree).
- ~~Repository versions of `tfhe-rs`~~ Reconciled in verification: main-branch `tfhe/Cargo.toml` says 1.9.0 (unreleased); the latest release is 1.8.2 (crates.io and the `tfhe-rs-1.8.2` tag).
- Claims copied from READMEs and not re-run: fhe-dksap "100% line coverage enforced", Confidium "production-ready", Lattigo WASM support.
- Test-file counts exclude Rust/Go/C++ tests; low counts for such repos are not evidence of no tests.
- Tor/proxy behaviour was assessed by static grep only; no traffic was observed.

## Verification log (independent check)

Date 2026-12-09. A second agent re-checked this census against primary evidence: the clones in `/home/user/research/src`, the clone logs, `git ls-remote`, the npm and crates.io registries, `pdftotext` of the OZ PDFs and GhostPay source. Corrections are already applied above and in `/home/user/research/census.json` (new `verification` key). Scores and classes were not changed.

| # | Claim checked | Verdict | Evidence |
|---|---|---|---|
| 1 | 36 repos cloned and scored: 14 of 16 targets plus 22 discovered; `fhevm` and `kms` failed | **Partly refuted** | 36 cloned (14 `given` + 22 `discovered` in census.json; `logs/clone1.out` shows 14 OK and 2 FAIL). Only **35 were scored**, because `awesome-zama` is unscored. The failure logs show the exact auth-prompt error twice for `fhevm`, `kms`, `tokenops-sdk`, `luxfhe` and `fhevm-playground-pro`. A re-run of `git ls-remote` on 2026-12-09 failed the same way for those 5 and for the 4 probed repos. `curl https://github.com/zama-ai/fhevm` gave HTTP 403 when re-run; the census logs had no record of it. |
| 2 | TFHE-rs WASM has no FHE computation | **Confirmed** | `tfhe-rs/tfhe/docs/integration/js-on-wasm-api.md:5`, verbatim, at clone HEAD `ad3a090f`. The upstream HEAD has since moved to `24aaf485`; that later doc was not re-read. |
| 3 | OZ ranks first (8.40), pinned 0.5.3, six audit PDFs | **Confirmed** | Recomputed weighted total 8.40. `packages/confidential-contracts/package.json:23` = 0.5.3; npm latest 0.5.3. The audit folder holds exactly 6 PDFs. |
| 3b | v0.5 diff audit reports one critical hook-module issue, resolved | **Refuted** | `2026-06-v0.5.pdf` summary table: 12 issues (6 resolved), Critical 0, High 0, Medium 5 (2 resolved), Low 0, Notes 6 (3 resolved), Client-reported 1 (1 resolved). The hook-module ACL-grant issue is **N-06, "Acknowledged, not resolved"**. The report's Conclusion alone calls it "critical-severity", so the report is internally inconsistent. The resolved hook-module item is CR-01, a client-reported finding. The sibling `DONOR_EXEC_OPENZEPPELIN.md` already had the correct counts. |
| 3c | (new) Relevance to GhostPay | **Lead, impact UNVERIFIED** | GhostPay imports `ERC7984` and `IERC7984`, not `ERC7984Hooked`. M-01 (acknowledged, not resolved) applies to the pinned `@fhevm/solidity` 0.11.1: `FHE.sol:8603-8604` returns `asEuint64(0)` for a zero handle with an empty proof. The router calls `FHE.fromExternal` at `GhostPayConfidentialRouter.sol:197`. |
| 4 | raycash MIT, unaudited, same stack, stealth-wrap and RecurringAllowance, 6.50 class B | **Confirmed** | LICENSE (MIT, 2026 Raycash). `package.json:43-51`: `@fhevm/solidity ^0.11.1`, OZ `0.5.1`, `@fhevm/mock-utils ^0.4.2`. README:13-14 and the contracts and mocks listing (MockHandleStealingToken, MockRecipientStealingDepositor) match; there are 16 `*.test.ts` files. The README has no audit claim, and `CHANGELOG.md:28` mentions only a "pre-audit review". HEAD `fda401cd` matches. |
| 5 | relayer-sdk deprecated from 2026-11-06; GhostPay pins 0.4.1 | **Confirmed, citation corrected** | The notice is at `README.md:22`, not :21 (repeated at :46). GhostPay `packages/confidential-contracts/package.json:28` = 0.4.1. npm latest 0.4.5; repo `package.json` 0.5.0-rc.1. |
| 6 | `@zama-fhe/sdk` telemetry headers on by default; a GhostPay privacy issue | **Partly refuted** | The default-on behaviour is confirmed by `telemetry.md:8-20` and by the installed 3.7.1 dist (`telemetry-*.js` emits `x-zama-sdk-version: 3.7.1`). However, GhostPay already disables it: `packages/confidential-amounts/src/backends/zama-sdk.ts:447` passes `telemetry: false`, asserted in `src/zama.test.ts:308` and `src/security.mutants.test.ts:304`. What remains: no wire-level header test, and the relayer still sees request metadata. The relayer URLs are confirmed at `packages/sdk/src/chains/configs.ts:9,27,44,65,102`. |
| 7 | BSD-3-Clause-Clear has no patent grant; Zama FAQ requires a commercial patent licence | **Confirmed, range corrected** | All 14 Zama LICENSE files contain "NO EXPRESS OR IMPLIED LICENSES TO ANY PARTY'S PATENT RIGHTS ARE GRANTED". FAQ text is at `tfhe-rs/README.md:240-248` (exact). In `protocol-apps/README.md` the FAQ runs 110-116, and "all Zama's technologies are patented" is at :120, so the range is now 110-120. The same FAQ also appears in `concrete/README.md:196-204` and `fhevm-solidity/README.md:103-113`. |
| 8 | Scores are judgement; test counts JS/TS/Sol only; Tor notes are static grep | **Confirmed** | Sections 3 and 10. The greps were re-run on zama sdk `packages/sdk/src`, confidium `apps/`, dapps `erc7984example` and react-template `packages/` (no WebRTC, remote-font or analytics hits). |
| 9 | All 36 HEAD SHAs and committer dates | **Confirmed** | `git rev-parse HEAD` and `git log -1 --format=%cI` in every clone match census.json exactly. `concrete` HEAD `ecb729bb` is still the upstream `main` HEAD (`ls-remote`), so "stale since 2025-07-07" holds. |
| 10 | Weighted totals and ranks | **Confirmed** | All 35 totals recomputed from `scores` with the section 3 weights; none differs by 0.005 or more. |
| 11 | Licence SPDX per repo | **Confirmed** | Every LICENSE first line matches the table, including AGPL-3.0 for Sunscreen, BSD-3-Clause for openfhe-wasm, and "Copyright GitHub, Inc." for fhevm-wallet. `cofhesdk`, `aptos` and `zama-whisper` have no LICENSE file in `git ls-files`. Aptos has only `third_party/wasm-pack-0.15.0/LICENSE.md` and stabletrust only `pkg/LICENSE`. The manifest licence lines match: aptos `package.json:74`, stabletrust `:45`, cofhesdk `packages/*/package.json`. |
| 12 | JS/TS/Sol test-file counts | **Confirmed** | Recount with the stated globs matches all 36 entries. OZ now gives 372 because another task later populated `lib/` submodules and `node_modules` (after 14:20; the census was written 14:18). `git ls-files` still gives 22. |
| 13 | CI workflow counts | **1 refuted** | 35 of 36 match. `zama-ai/concrete` has **23** workflow files, not 25: the earlier count included the `assets/` and `scripts/` subdirectories. Corrected. |
| 14 | Versions and tags | **Confirmed** | npm latest: `@zama-fhe/sdk` 3.9.2, relayer-sdk 0.4.5, `@fhevm/solidity` 0.13.4, `@fhevm/host-contracts` 0.9.0, `@fhevm/sdk` 0.13.9, `@fhevm/hardhat-plugin-v3` 0.14.0, host-contracts-cleartext 0.14.0, `@tokenops/sdk` 2.1.0, `@cofhe/sdk` 1.0.1, `@erc7984/feerouter` 0.1.1. crates.io: tfhe 1.8.2, fhe 0.1.1, concrete 2.11.0. All 14 cited tags exist in `ls-remote` (e.g. SEAL v4.7.3, openfhe v1.6.1, lattigo v6.2.0, zama sdk v4.0.0-alpha.1). Manifest versions match, including token-2022 12.0.0/4.0.0 and zk-sdk 8.1.0. OZ upstream `package.json:49-50` has `@fhevm/hardhat-plugin 0.13.0-1` and `@fhevm/solidity ^0.13.3`. |
| 15 | tfhe-rs repo version UNVERIFIED | **Resolved** | `git show HEAD:tfhe/Cargo.toml` (on-demand blob fetch) gives `version = "1.9.0"`. There is no `tfhe-rs-1.9.0` tag; the latest tag is `tfhe-rs-1.8.2`. Also corrected: the root `Cargo.toml` is in the sparse checkout, but it has only a `[workspace]` section. |
| 16 | Other citations | **Mostly confirmed; 3 fixed** | Confirmed: sdk `configuration.md:125,257,676`; `supported-environments.md` (Chrome 105, Firefox 115, Safari iOS 15.6); `confidential-wrapper.md:56,581`; lattigo `README:16`; openfhe `README:86-91`; `fhe.rs README:39`; cofhesdk `packages/sdk/package.json:76-77` (tfhe 1.5.3); stabletrust `src/backend.js:3`, `src/ibe.js:4`, `README:252`; token-2022 `processor.rs` 1437 lines; stellar audits (8 PDFs); OZ `FHE.div` only in vesting and batcher. Fixed: the stellar MockVerifier line is `packages/confidential/CLAUDE.md:38` (root CLAUDE.md:38 is unrelated); fhe-dksap has 802 lines across all `.rs` files, of which `tests/protocol.rs` is 269; zk-elgamal-proof ships its own `zk-sdk-wasm-js`. fhevm-wallet's two "analytics" hits are README.md and package-lock.json. |
| 17 | Clone sizes and shallow status | **Confirmed** | All 36 clones are shallow. The largest working tree, excluding later-installed dirs, is `awesome-zama` at 54 MB. |

Not checked: the original 16-target list itself (only `clone1.out` was available), score judgements, registry-only leads in section 7 beyond their npm version and licence, and README claims marked "not re-run".
