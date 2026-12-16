# GP-RAILGUN-01 upstream RAILGUN research (2026-12-16)

Scope: research only. Nothing here approves activation, a token, a licence exception or a provider. Every fact carries a source. `[UNVERIFIED]` means I could not fetch or confirm it.

Source shorthand (all fetched 2026-12-16):
- `npm:<pkg>@<ver>` = tarball from the npm registry (`npm pack`/`npm view`), unpacked and read locally.
- `sm` = `@railgun-community/shared-models@8.2.3`, `wl` = `@railgun-community/wallet@11.3.5`, `eng` = `@railgun-community/engine@9.9.1`, `wk` = `@railgun-community/waku-broadcaster-client-web@10.0.1`.
- `docs` = https://docs.railgun.org/wiki/... and https://docs.railgun.org/developer-guide/... (`.md` variants).
- `gh-mcp` = GitHub MCP read tools (`gh api` is blocked for these orgs in this session: HTTP 403 "GitHub access ... not enabled"). `raw` = raw.githubusercontent.com.
- `fx` = local fixture checkout `/home/user/ghostpay/.integration-fixtures/railgun-contract` (Railgun-Privacy/contract @ `36bcf5ed7cf94bfafb6e1a303e1832c769c16780`, 2026-08-15).

## 0. Headline findings

1. Published npm SDK versions are ahead of public GitHub default branches. gh-mcp shows `Railgun-Community/wallet` main at 10.9.0 (2026-06-19, `5c9d04c8`), `engine` main at 9.6.0 (2026-06-19, `6e2614d5`), `shared-models` main last commit 2026-05-12 (`b37e643e`), against npm wallet 11.3.5 / engine 9.9.1 / shared-models 8.2.3. The `waku-broadcaster-client` repo `package.json` on main says 9.1.1 vs npm 10.0.1. Consequence: npm tarballs for the pinned versions cannot be shown to match a public git commit. Treat the tarball (integrity hash) as the audit unit, not git. `[UNVERIFIED]` whether a private/other branch holds those releases.
2. Every circuit repo has no licence ("No License is provided for any party under any circumstances", `License.md`). The contract repo is mostly `UNLICENSED`. The SDK packages are MIT, but engine pulls GPL-3.0 `@railgun-community/circomlibjs@0.0.8`.
3. Circuits, contracts, SDK and PPOI all use Groth16 over BN254 (alt_bn128) per every source I could read. I found no V2, V2.1, V3 or PPOI circuit on another curve, and no announced migration. Absence of evidence only; see section 7.
4. Self-submission (`sendWithPublicWallet = true`) changes the SDK proof flow: no broadcaster fee output and no pre-transaction POI generation (`wl` `tx-generator.js` lines 100-112). The consequence for recipients' later spendability is `[UNVERIFIED]`.
5. I could not retrieve any audit report, bug-bounty page or security-advisory list (docs, railgun.org SPA pages, gh-mcp searches returned nothing). Section 11 is therefore mostly `[UNVERIFIED]`. Do not cite "audited" for any exact version.
6. No RAILGUN-specific Sepolia stablecoin is documented anywhere I could reach. Sepolia config lists only the wrapped base token (WETH at `0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14`). See section 4.

## 1. Official SDK packages (npm registry)

| Package | Latest | Published (latest) | Licence | Notes / source |
|---|---|---|---|---|
| `@railgun-community/wallet` | 11.3.5 | 2026-11-16T02:33Z | MIT | `npm view`; unpacked 28.7 MB (includes JSON/ABI); deps pinned `ethers 6.14.3`, `axios 1.7.2`, `@railgun-community/engine ^9.9.1`, `shared-models ^8.2.3`, `@graphql-mesh/*` ^0.93.1, `@noble/ed25519 ^1.7.1`. No `snarkjs` dependency: caller supplies the Groth16 prover (`getProver().setSnarkJSGroth16(groth16)`, docs step 6) |
| `@railgun-community/engine` | 9.9.1 | 2026-10-12T20:41Z | MIT | unpacked 3.5 MB; deps `ethers 6.14.3`, `@railgun-community/circomlibjs 0.0.8` (GPL-3.0), `poseidon-hash-wasm 1.0.3`, `curve25519-scalarmult-wasm 0.1.5`, `@noble/hashes`, `@noble/ciphers ^0.4.0`, `levelup`, `encoding-down`, `msgpack-lite`, `browserify-aes`, `chai-as-promised` (runtime dep, odd) |
| `@railgun-community/shared-models` | 8.2.3 | 2026-11-12T07:09Z | MIT | unpacked 237 KB; network config, POI types, broadcaster types |
| `@railgun-community/waku-broadcaster-client-web` | 10.0.1 | 2026-09-23T16:49Z | MIT | deps `@waku/sdk ^0.0.36`, `@waku/discovery ^0.0.13`, `patch-package`. npm `time.modified` 2026-10-20 |
| `@railgun-community/waku-broadcaster-client-node` | 10.0.1 | ~2026-09 | MIT | adds `@libp2p/tcp ^10`; mobile/Node variant |
| `@railgun-community/poseidon-hash-wasm` | 1.0.3 | 2026-09-14T16:16Z | MIT | repo LICENSE MIT (2024) |
| `@railgun-community/curve25519-scalarmult-wasm` | 0.1.5 | 2023-07-10 | MIT | stale (3.4 years since last publish) |
| `@railgun-community/cookbook` | 3.0.2 | modified 2026-10-20 | MIT | DeFi "recipes"; not needed for settlement |
| `@railgun-community/circomlibjs` (fork) | 0.0.8 | n/a | GPL-3.0 | deps `web3 ^1.6`, `blake2b`, `blake-hash`, `@railgun-community/ffjavascript 0.1.0`; repo `Railgun-Community/circomlibjs` |
| `@railgun-community/deployments` | 0.4.13 | modified 2026-10-20 | not checked | address registry `[UNVERIFIED licence]` |
| `@railgun-community/quickstart` | 5.1.0 | n/a | not checked | older "Wallet SDK" name |
| `@railgun-community/waku-relayer-client(-web/-node)`, `dop-*` | old | n/a | | superseded naming (relayer to broadcaster); do not use |
| `@railgun-community/test-artifacts` 1.0.2, `curve25519-scalarmult-rsjs` 0.2.4 | | | | exist in `npm search`; not evaluated |
| `snarkjs` (third party) | 0.8.0 | modified 2026-12-10 | GPL-3.0 | deps `ffjavascript 0.4.0`, `circom_runtime`, `r1csfile`, `@iden3/binfileutils` (all iden3, GPL-3.0 family) |
| `circomlibjs` (iden3) | 0.1.7 | n/a | GPL-3.0 | not used by engine (fork is) |

Maintenance signals (gh-mcp `list_commits`, default branches):

| Repo | Latest public commit | Date | Signal |
|---|---|---|---|
| Railgun-Community/wallet | `5c9d04c8` "10.9.0" | 2026-06-19 | lags npm (11.3.5). Recent: "thread mnemonic password through mnemonicTo0xPKey" |
| Railgun-Community/engine | `6e2614d5` "9.6.0" | 2026-06-19 | lags npm (9.9.1). Commit `7f7f93da`: "Don't persist BIP39 mnemonic password; require it on load and spend" |
| Railgun-Community/shared-models | `b37e643e` "ci: remove third-party actions (#56)" | 2026-05-12 | lags npm (8.2.3) |
| Railgun-Community/private-proof-of-innocence | `4b1eaf6e` "Update README.md" | 2025-02-13 | stale code since 2024-06 (`251b72c7`) |
| Railgun-Privacy/contract | `36bcf5ed` "Ensure @railgun-community/deployments is latest" | 2026-08-15 | active; preceding commit removes deprecated contracts |

Open issue counts: `[UNVERIFIED]` (repos API blocked; `gh api repos/...` returned 403). gh-mcp `search_issues` for BN254, audit and vulnerability terms returned 0 results on `wallet`, `contract`, `circuits-v2` (absence of results is weak evidence).

Notable transitive deps: `ethers 6.14.3` (MIT, exact pin in wallet and engine; viem is NOT used), GPL-3.0 `circomlibjs` fork inside engine, GPL-3.0 `snarkjs` supplied by the integrator, `@graphql-mesh/*` family in wallet (large, quick-sync), `crypto-browserify`/`stream-browserify`/`assert`/`buffer` polyfills in wallet dependencies (Node-flavoured, increases browser bundle).

## 2. Official repos and licences

| Repo | Licence evidence | Source |
|---|---|---|
| Railgun-Community/wallet | MIT (`LICENSE`, "Copyright (c) 2022 RAILGUN Project Contributors") | raw `main/LICENSE` |
| Railgun-Community/engine | MIT, same text | raw `main/LICENSE` |
| Railgun-Community/shared-models | MIT, same text | raw `main/LICENSE` |
| Railgun-Community/cookbook | MIT (2023) | raw `main/LICENSE` |
| Railgun-Community/poseidon-hash-wasm | MIT (2024) | raw `main/LICENSE` |
| Railgun-Community/curve25519-scalarmult-wasm | MIT (2022) | raw `main/LICENSE` |
| Railgun-Community/private-proof-of-innocence | no LICENSE file; `package.json` says `"license": "MIT"`, version 1.0.0 | raw `main/package.json` |
| Railgun-Community/waku-broadcaster-client | no LICENSE file; `package.json` MIT, version 9.1.1 | raw `main/package.json` |
| Railgun-Community/circomlibjs | `package.json` GPL-3.0, version 0.0.8; no LICENSE file found at main/master/dev | raw |
| Railgun-Privacy/contract | `package.json` `"license": "UNLICENSED"`; 38 Solidity files `// SPDX-License-Identifier: UNLICENSED`, 1 file MIT | `fx` `contracts/**` grep |
| Railgun-Privacy/circuits-v2 | `package.json` "SEE LICENSE IN License.md"; `License.md` = "No License is provided for any party under any circumstances." Circom 2.0.6, circomlib 2.0.5 | raw `main/License.md`, README |
| Railgun-Privacy/circuits-ppoi | same no-licence text; build needs Node >=22.18, Rust, protoc, libclang, circom-witnesscalc | raw `main/License.md`, README |

The repo `waku-broadcaster-client` is a single repo whose npm output is split into `-web` and `-node` packages. The `-web` repo name returns 404 on raw. `Railgun-Community/wallet` README and `docs` call the wallet SDK "Wallet SDK" (older name "quickstart").

## 3. Networks (read from published `sm` 8.2.3 `dist/models/network-config.js`)

I loaded the published file with Node (`NODE_PATH` for ethers) and dumped `NETWORK_CONFIG`. `NetworkName` enum: Ethereum, BNB_Chain, Polygon, Arbitrum, Base, Ethereum_Sepolia, Polygon_Amoy, Hardhat, plus DEPRECATED Ropsten, Goerli, Arbitrum_Goerli, Polygon_Mumbai.

| NetworkName | chain id | proxyContract | relayAdaptContract | deploymentBlock | POI launchBlock | supportsV3 | isDevOnly / isTestnet | deprecated |
|---|---|---|---|---|---|---|---|---|
| Ethereum | 1 | 0xfa7093cdd9ee6932b4eb2c9e1cde7ce00b1fa4b9 | 0xAc9f360Ae85469B27aEDdEaFC579Ef2d052aD405 | 14737691 | 18514200 | false | no / no | no |
| BNB_Chain | 56 | 0x590162bf4b50f6576a459b75309ee21d92178a10 | 0xF82d00fC51F730F42A00F85E74895a2849ffF2Dd | 17633701 | 39782450 | false | no / no | no |
| Polygon | 137 | 0x19b620929f97b7b990801496c3b361ca5def8c71 | 0xF82d00fC51F730F42A00F85E74895a2849ffF2Dd | 28083766 | 60907366 | false | no / no | no |
| Arbitrum | 42161 | 0xFA7093CDD9EE6932B4eb2c9e1cde7CE00B1FA4b9 | 0xB4F2d77bD12c6b548Ae398244d7FAD4ABCE4D89b | 56109834 | 223895116 | false | no / no | no |
| Base | 8453 | 0x0047d1F97674614189E80566575FB615788AcF25 | empty string | 50224711 | 50224711 | false | no / no | no |
| **Ethereum_Sepolia** | **11155111** | **0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea** | **0x7e3d929EbD5bDC84d02Bd3205c777578f33A214D** | **5784866** | **5944700** | **false** | **yes / yes** | no |
| Polygon_Amoy | 80002 | 0xD1aC80208735C7f963Da560C42d6BD82A8b175B5 | 0xc340f7E17A42154674d6B50190386C9a2982D12E | 6666136 | none | true | yes / yes | false |
| Hardhat | 31337 | 0x610178dA211FEF7D417bC0e6FeD39F05609AD788 | 0xfaAddC93baf78e89DCf37bA67943E1bE8F37Bb8c | 0 | none | true | yes / yes | no |
| Polygon_Mumbai / Ropsten / Goerli / Arbitrum_Goerli | 80001 / 3 / 5 / 421613 | empty | empty | various | Goerli only | Mumbai true, others false | testnet | deprecated true |

Further fields (same file):
- Registry (`railgunRegistryContract`): Ethereum `0xF361d49b40E44CB23e6138B4cB32607322d9B595`; BNB, Polygon, Arbitrum `0xDdE5c5a39945803Aa45f738688b319cFB172738c`; Base `0xFe276aD6a9Be967292D7fcb74E5510a1A6796bFb`; Sepolia `0xb0FBBC5ba90ef3e565f162f8873F0dFF85dC9A0e`.
- `supports7702: true` on Ethereum, BNB, Polygon, Arbitrum, Base, Sepolia, Hardhat; `relayAdapt7702Contract` and `relayAdaptHistory` fields exist (EIP-7702 relay path; docs page `learn/integrating-railgun/eip-7702-integration`).
- V3 fields (`poseidonMerkleAccumulatorV3Contract`, verifier, token vault) are populated only for Hardhat (accumulator `0x2B0d36FACD61B71CC05ab8F3D2355ec3631C0dd5`); production and Sepolia are V2-only (`supportsV3:false`). No production V3 deployment is configured in 8.2.3.
- Wrapped base tokens: Ethereum WETH `0xc02aaa39...c756cc2`; Sepolia `0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14`; Base `0x4200...0006`; Hardhat `0xA7c59f010700930003b33aB25a7a0679C860f29c`.
- POI `launchTimestamp` values look inconsistent: Ethereum `1383760800` (a 2013 date) and Polygon `0`; Base `1787238769` (Aug 2026). Treat timestamps as unreliable; `launchBlock` is the field the wallet uses (`wl` `poi-required.js`).
- Sepolia code check (read-only `eth_getCode`, publicnode, block 0xbc693e): proxy `0xeCFC...3fea` and relay adapt `0x7e3d...214D` both have contract code. This shows deployment exists, nothing about version, owner, verifier state or liveness `[UNVERIFIED]`.
- `docs` helpful-links lists the Sepolia proxy etherscan link (`0xecfcf3b4...`), matching `sm`.
- `POI_SHIELD_PENDING_SEC = 3600` (1 h) mainnet; `POI_SHIELD_PENDING_SEC_TEST_NET = 60` (1 min) (`sm` `proof-of-innocence.js`).

## 4. Assets

- Model: any ERC-20 can be shielded unless blocklisted. Evidence: `docs` shielding pages and `sm` `blocked-address` model `[blocklist contents UNVERIFIED]`; base token shielded via wrapped token (`baseToken.wrappedAddress`, `wl` `populateShieldBaseToken`, docs "shield base token"). Shield fee `shieldFeeV2`/`unshieldFeeV2` exist in `FeesSerialized` (`sm` network-config.d.ts); actual rates are on-chain/`[UNVERIFIED]` here. Local fixture `fx` previously showed 25 bps fee (GP-CS-01 EVIDENCE: 997500 credited + 2500 to treasury from 1,000,000).
- NFTs supported (not relevant).
- Sepolia stablecoin: I found no stablecoin address in `sm`, `wl`, `eng`, wallet tests (`wl` `tests/mocks.test.js` has Sepolia provider config only), or `docs` (helpful-links lists only the proxy). So: no RAILGUN-documented Sepolia USDC/DAI/USDT. The only RAILGUN-configured Sepolia asset is wrapped ETH. Any test stablecoin on Sepolia would be a third-party or self-deployed ERC-20 and needs a separate owner decision. Not approving anything.
- `docs` private-proofs page says POI checks apply to tokens in shields; token eligibility on the contract side (`TokenBlocklist`-style) `[UNVERIFIED]` for this fixture revision.

## 5. Proof generation

- System: Groth16 (`docs` trusted-setup page: "proved using the Groth16 proof system"). Prover: snarkjs WASM for Node/browser, `@railgun-community/native-prover` (C++) for mobile (`docs` step 6). Curve: BN254 (section 7).
- Circuit shapes: one circuit per (nullifiers x commitments) pair: `NNxMM` from `01x01` to `13x01`, up to 13 inputs and 13 outputs, stored as 80 variants in `wl` `artifacts/json/artifact-v2-hashes.json` (keys `01x01 ... 13x01`, `POI_3x3`, `POI_13x13`). Artifact variant string = `nullifiers` padded x `commitments` padded (`artifact-util.js`). POI circuits: `POI_3x3`, `POI_13x13`, mapped to circuit dirs `03x03`, `13x13`.
- Artifacts per variant: `zkey.br`, `wasm.br` (snarkjs prover), `vkey.json`, `dat.br` (native prover). Distribution: IPFS via gateway `https://ipfs-lb.com` (`wl` `artifact-util.js` constants: master root `QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU`, POI root `QmZ2MyM6TKxffkv6stuo2hFwmUfs3q4xgMYN164Sje8new`). Paths: `circuits/<variant>/zkey.br`, `prover/snarkjs/<variant>.wasm.br`, `prover/native/<variant>.dat.br`; local cache dir `artifacts-v2.1/<variant>` (`artifactDownloadsDir`). Compression: brotli.
- Sizes measured by HEAD from ipfs-lb.com: `01x02` zkey 3,534,304 B, wasm 891,957 B; `02x02` zkey 4,747,339 B, wasm 901,910 B; POI `03x03` zkey 7,951,125 B, wasm 921,691 B (compressed). Larger shapes not measured.
- Hash validation: `wl` `artifact-hash.js` computes SHA-256 of the downloaded bytes and compares to the embedded `artifact-v2-hashes.json` value per variant and artifact name (zkey, wasm, dat). `vkey.json` is NOT hash-checked (`validateArtifactDownload` returns true for VKEY). Mismatch: logs an error and returns false (caller rejects). Hashes ship inside the npm package, so trust is rooted in the npm tarball (see headline 1).
- Download is just-in-time (`artifactGetterDownloadJustInTime`); an `ArtifactStore` (persistent store) is mandatory (`docs` step 4).
- No hash cross-check against on-chain verifier keys was done here `[UNVERIFIED]`; GP-CS-01 PROTOCOL.md says "Require independently authenticated per-shape digests, setup transcripts, deployed verifier parity".
- Trusted setup: Perpetual Powers of Tau plus per-circuit contributions; transcript link `https://ipfs.stibits.com/QmWAySHYhaZqioKi1ufrPJC1n1ZVtHP2w4hLA9XqqJCFne` (`docs` trusted-setup page). Participant count and independent verification `[UNVERIFIED]`. New circuits need a new ceremony (same page).
- Circuit shape (nullifier x commitment): V2 JoinSplit has private note values, merkle membership, nullifiers, 120-bit output range checks, conservation; public: merkle root, nullifiers, output commitments, bound-params hash (GP-CS-01 PROTOCOL.md citing `circuits-v2@0aa2d13`). Verifier owner sets keys per input/output count (same doc).

## 6. Browser / WebAssembly

- Required: WebAssembly (snarkjs prover, `poseidon-hash-wasm`, `curve25519-scalarmult-wasm`), brotli decompression in JS (`brotli/decompress` in wallet), `crypto`-polyfills. Storage: LevelDOWN-compatible DB; docs say use `level-js` (IndexedDB) in the browser (`docs` step 5: "yarn add level-js"). Artifact store must be provided by the integrator (`createArtifactStore`; browser variant uses `localforage` in docs examples `[UNVERIFIED]`).
- `startRailgunEngine(walletSource, db, shouldDebug, artifactStore, useNativeArtifacts, skipMerkletreeScans, poiNodeURLs, customPOILists, verboseScanLogging)` signature read from `wl` `core/init.js`. `useNativeArtifacts` false for Node and browser.
- Web workers: the SDK has no worker abstraction I could see; proving runs in the caller's thread unless the integrator wraps it. Not documented `[UNVERIFIED]`. snarkjs itself uses `ffjavascript` workers/threads (iden3 behaviour, not RAILGUN docs).
- Bundle size: wallet unpacked 28.7 MB, engine 3.5 MB (unpacked, includes ABIs and JSON; not a bundle measurement). Download per proof: zkey 3.5-8 MB (+0.9 MB wasm) for common shapes (measured above). No official bundle-size numbers `[UNVERIFIED]`.
- `waku-broadcaster-client-web` uses libp2p/WebSockets: bootstrap peers `/dns4/client-edge.rootedinprivacy.com/tcp/8000/wss/...`, `relay-a.rootedinprivacy.com`, `relay-b.rootedinprivacy.com` hard-coded in `wk` dist; ENR/cluster/shard configuration present (`wk` grep).
- Tor Browser / mobile: no official guidance for Tor Browser found in `docs` or SDK. Mobile: native prover + `waku-broadcaster-client-node` (`docs` broadcasters page "For mobile projects install ... -node"); Railway wallet is the reference app (`docs` wallets-and-keys). Tor compatibility of WebSocket Waku, WASM threads, IndexedDB persistence in Tor Browser private windows: `[UNVERIFIED]`. Tor does not give on-chain confidentiality.

## 7. BN254 status

- Contracts: `fx` `contracts/logic/Snark.sol` uses the BN254 field prime `21888242871839275222246405745257275088696311157297823662689037894645226208583` (`PRIME_Q`, line 8), curve equation y^2 = x^3 + 3, and EVM precompiles 6 (ecAdd), 7 (ecMul), 8 (ecPairing) via `staticcall` (lines 50, 75, 132).
- Circuits and prover: Groth16 via snarkjs/circom; circom 2.0.6 default prime is BN254 (`circuits-v2` README: circom 2.0.6, circomlib 2.0.5). Keys on Baby Jubjub (BN254 scalar field subgroup) (`docs` wallets-and-keys: spending keys on "Baby Jubjub"); viewing keys Ed25519.
- Any other curve? In V2, V2.1, the V3 contracts present in `sm`/`eng` (`PoseidonMerkleVerifier__factory`), and PPOI circuits, I found no mention of BLS12-381 or any non-BN254 curve. Engine grep for bls12/bn254/bn128 hits only the typechain factory name. `[UNVERIFIED]` for V3 verifier bytecode and for PPOI circuit internals (not read).
- Announced migration: none found. `docs` pages list no curve change; gh-mcp issue searches for "BN254 curve security migration BLS12-381" (wallet) and "BN254 128-bit security curve upgrade new circuits" (circuits-v2) returned 0 results. GitHub Discussions and Discord/forum `[UNVERIFIED]` (not reachable).
- Precompiles: BN254 add/mul/pairing = EIP-196 and EIP-197 (https://eips.ethereum.org/EIPS/eip-196, `/eip-197`, both Final on the EIPS site). BLS12-381 precompiles = EIP-2537 (https://eips.ethereum.org/EIPS/eip-2537), listed in EIP-7600 (Pectra meta) at https://eips.ethereum.org/EIPS/eip-7600. Activation on a given chain/Sepolia `[not independently tested here]`.
- Security estimate: CFRG `draft-irtf-cfrg-pairing-friendly-curves` at commit `8187083d692e489e5bd039a2d014a9b1700dab5d` names BN_SNARK1 (Ethereum/Zcash alt_bn128) and discusses the Kim-Barbulescu exTNFS attack (lines 70, 232, 287); it states parameters >5 bits under the 128-bit level are not candidates (line 255). The "about 100 bits" figure for BN254 comes from GP-CS-01 PROTOCOL.md's reading of the same draft; I did not locate a literal "100" sentence by grep, so treat the exact number as `[UNVERIFIED]` against that commit, though the direction (below 128 bits) is cited. Link: https://github.com/cfrg/draft-irtf-cfrg-pairing-friendly-curves/blob/8187083d692e489e5bd039a2d014a9b1700dab5d/draft-irtf-cfrg-pairing-friendly-curves.md
- Net: D1 BN254 gate stays open. Upstream has not resolved it; no independent resolution found.

## 8. Private Proofs of Innocence (PPOI)

Sources: `docs` assurance/private-proofs-of-innocence; `sm` `proof-of-innocence.d.ts/js`; `wl` `core/init.js`, `poi/*`.

- What: optional, separate from the core contracts; a ZK proof that shielded funds are not on a List Provider's bad-transaction list; proofs are carried forward through private transfers; a new shield sits in an "Unshield-Only Standby Period" (1 h mainnet, 1 min testnet) in which funds can only be unshielded back. Tokens can always be unshielded.
- List Providers named in `docs`: Elliptic, ScamSniffer, PureFi, SlowMist, Chainalysis Sanctions Oracle. Required list in SDK: `POI_REQUIRED_LISTS` has one Active list, key `efc6ddb59c098a13fb2b618fdae94c1c3a807abc8fb1837c93620c9143ee9e88`, name "Chainalysis OFAC Sanctions API" (`sm`).
- Nodes: PPOI aggregator nodes (JSON-RPC `ppoi_*` methods: health, node_status, poi_events, merkletree_leaves, transact_proofs, blocked_shields, pois_per_list, merkle_proofs, validated_txid, validate_txid_merkleroot, validate_poi_merkleroots, submit_*) (`sm` `POIJSONRPCMethod`). Wallets pass `poiNodeURLs` to `startRailgunEngine`, ordered by priority with fallback (`wl` `init.js`, doc comment).
- Node URLs: the developer docs' example default is `https://ppoi.fdi.network` ("public aggregator node run by the community", `docs` step 5); it answered HTTP 200 on 2026-12-16. Official wallets' production list: `[UNVERIFIED]` (docs say "reach out in the RAILGUN builders groups"). Testnet (Sepolia) aggregator `[UNVERIFIED]`; the SDK carries Sepolia POI settings (launchBlock 5944700, 1-min pending), so testnet POI is intended but I did not confirm a live node.
- Statuses: `POIStatus` = Valid, ShieldBlocked, ProofSubmitted, Missing. Wallet balance buckets (`RailgunWalletBalanceBucket`): Spendable, ShieldBlocked, ShieldPending, ProofSubmitted, MissingInternalPOI, MissingExternalPOI, Spent (`sm` `balance.d.ts`). `POIEventType`: Shield, Transact, Unshield, LegacyTransact. `BlindedCommitmentType`: Shield, Transact, Unshield. `POIListType`: Active, Gather.
- How wallets get status: query `ppoi_pois_per_list`/`pois_per_blinded_commitment` from the POI node, sync POI merkletree leaves and txid tree validation (`wl` `wallet-poi-node-interface.js`, `wallet-poi-requester.js`).
- POI required only when `poi.launchBlock < current block` (`wl` `poi-required.js`); Sepolia has a POI block so it is required there.
- Self-submitted transactions: `docs` say that during an incomplete POI period, users can "Self-Broadcast" an unshield back to the original shielder. In SDK code, `shouldGeneratePreTransactionPOIs = !sendWithPublicWallet && isRequiredForNetwork` (`wl` `tx-generator.js:112`): with self-submission no pre-transaction POIs are produced. Whether a self-submitted private transfer still needs the sender's inputs to be POI-Valid is enforced elsewhere (engine `poi-validation.js`, balance bucket Spendable) `[UNVERIFIED in detail]`; do not assume self-submission bypasses PPOI. Broadcasters verify POI before accepting (`docs`: "Before Broadcasters can do this ..., those tokens must have a completed POI check").
- PPOI node repo `private-proof-of-innocence` last commit 2025-02-13; v1.0.0.

## 9. Broadcasters and submission

Facts:
- Waku p2p network (https://waku.org). Broadcasters advertise per-token fees (`feePerUnitGas`) on Waku topics; clients call `WakuBroadcasterClient.start(chain, options, statusCallback, logger)` then `findBestBroadcaster(chain, tokenAddress, useRelayAdapt)` (`docs` developer-guide broadcasters, step 9). Fee token is a private-balance token chosen by the user; fee is paid as an extra private note to the broadcaster (`OutputType.BroadcasterFee`, first output; `wl` `tx-generator.js:100-105`; `calculateBroadcasterFeeERC20Amount(feeTokenDetails, gasDetails)`).
- Transaction is encrypted to the broadcaster (shared key from broadcaster viewing public key and a random key) and sent over Waku; response returned on `transact-response` topic (`docs` community-broadcasters; `wk` `broadcaster-transaction.js` uses `encryptDataWithSharedKey`). The payload includes `to`, `data` (the proof calldata), `broadcasterFeesID`, `chain`, `overallBatchMinGasPrice`, `useRelayAdapt`, `preTransactionPOIsPerTxidLeafPerList` (`wk` lines 71-89).
- Metadata visible: the broadcaster sees the public transaction calldata it submits (nullifiers, commitments, proof, public contract and relay-adapt target, unshield recipient/amount if unshielding) and chain; the on-chain `msg.sender` is the broadcaster. Upstream docs claim the Waku transport hides the user's IP from the broadcaster. That claim does not cover the web client's own network path: `waku-broadcaster-client-web` 10.0.1 runs a Waku light node (`createLightNode`, `waku-broadcaster-waku-core.js:1,8`) that pushes through fixed service nodes (`lightPush.send`, `waku-broadcaster-waku-core-base.js:135`; `rootedinprivacy.com` nodes in `constants.js:29-33`), and those service nodes see the user's IP, content topic and timing (W6 RG-DOC-01). The broadcaster itself sees fee token, fee amount, calldata and timing.
- Self-submission (`sendWithPublicWallet = true`): user's public 0x wallet signs and pays gas; `msg.sender` is that wallet, which links the public wallet to the transaction time and, for unshields, to the recipient; no broadcaster fee output; relay-adapt `requireSuccess = sendWithPublicWallet` (`eng` `relay-adapt-v2.js`: self-sent relay calls require success).
- SDK selection: `findBestBroadcaster` picks by token fee (lowest advertised fee) and availability; fee freshness/expiry handled via `broadcasterFeesID`. Details of reliability scoring `[UNVERIFIED]`.

Comparison (rows requested; third column is FORBIDDEN by GhostPay rules and listed only to document why):

| Dimension | Self-submit via user's public wallet | External upstream Waku broadcaster | GhostPay-operated relayer (FORBIDDEN) |
|---|---|---|---|
| Required external services | RPC provider; POI nodes; quick-sync indexer (optional, else full RPC log scan); IPFS artifact gateway | + Waku service nodes, third-party broadcasters (same RPC, POI, indexer and IPFS dependencies) | would add a GhostPay backend |
| User-controlled signing | yes, user's 0x wallet signs the outer tx; 0zk keys local | proof and notes local; outer tx signed by broadcaster | no (operator signs outer tx) |
| Infra ownership | none by GhostPay | third parties (community) | GhostPay (violates static/no-backend rule) |
| Submission requirements | user holds gas ETH in a public wallet | funded private balance in a fee token; broadcaster must see POI-Valid funds | n/a |
| Fees | gas paid in ETH by user; no broadcaster note | gas premium paid as private fee note in token | would be GhostPay revenue/fee (forbidden mechanism) |
| Availability dependencies | RPC, POI nodes, quick-sync indexer (or full RPC log scan), IPFS artifact gateway | Waku connectivity and at least one cooperating broadcaster for that chain/token; Sepolia coverage `[UNVERIFIED]` | GhostPay uptime |
| Metadata disclosure | public wallet is `msg.sender` of the tx; RPC, POI nodes, quick-sync indexer and IPFS gateway each see IP and timing | broadcaster sees calldata, fee token, fee and timing; Waku service nodes see IP, content topic and timing; POI nodes, indexer and IPFS gateway see IP and timing; the user's public wallet is not `msg.sender` (this is not an unlinkability guarantee) | operator sees IP and calldata |
| Trust assumptions | RPC honesty | broadcaster liveness (not custody, cannot alter tx per docs); Waku peers | trust GhostPay |
| Protocol integrity | unchanged upstream contracts; no pre-transaction POI (`tx-generator.js:112`) | unchanged upstream protocol | custom relayer logic; excluded |
| Compatibility with GhostPay restrictions | compatible (no backend, client signing) | compatible only if upstream community network, no GhostPay-run node; extra network surface; Tor unvalidated | incompatible |

## 10. Wallet init, sync, recovery

- Init (docs steps 1-9; `wl` `init.js`): LevelDOWN DB (`level-js` in browser), artifact store, `startRailgunEngine(...)`, set prover (`getProver().setSnarkJSGroth16`), `loadProvider(fallbackProviderJsonConfig, networkName, pollingInterval)`, optional Waku. Wallet created with `createRailgunWallet(encryptionKey, mnemonic, creationBlockNumberMap)` (`docs` private-wallets/railgun-wallets). Only the wallet record is encrypted in the DB (`putEncrypted`, engine 9.9.1 `database/database.js:132`) with a 32-byte encryption key derived from a password (`docs` encryption-keys); decrypted received/sent notes (value, random, counterparties, memo, nullifier, POI status) are written in plain msgpack (`db.put`, `wallet/abstract-wallet.js:535-576`, `798-802`), so the local database exposes payment history to anyone with access to the browser profile or same-origin script (W6 RG-PRIV-02); mnemonic 12 or 24 words; BIP-32/39 derivation (`docs` wallets-and-keys). Engine commit `7f7f93da` (2026-06-18) moves the optional BIP39 mnemonic password to a supply-on-load model. In 9.9.1 the password is supported: `createRailgunWallet` takes it as its 5th argument and the engine checks it (`assertMnemonicPasswordMatchesID`) (W6 RG-DOC-01; W1c recovery E2E exercised wrong-password refusal).
- State sync: quick-sync GraphQL endpoints hard-coded in `wl` `quick-sync/V2/graphql/index.js` and `railgun-txids/graphql/index.js`: `https://rail-squid.squids.live/squid-railgun-{ethereum,bsc,polygon,arbitrum,eth-sepolia}-v2/graphql` and `https://base-indexer.railgun.org/graphql` (Base). TXID sync uses squid endpoints for ethereum, eth-sepolia, arbitrum (V2). V3 quick-sync references an old Mumbai subgraph URL on thegraph (`api.thegraph.com/subgraphs/name/railgun-community/railgun-v3-mumbai`), irrelevant. Quick-sync discloses wallet scan scope (chain, start block) and IP to those hosts; viewing keys are not sent (`[UNVERIFIED]` but consistent with request shape: block ranges only). Fallback is a full RPC log scan.
- Artifacts: `https://ipfs-lb.com` gateway only (hard-coded).
- Recovery/backup: mnemonic (plus optional mnemonic password) is the backup. `creationBlockNumberMap` (per chain) is an optimisation, not required; without it the scan starts from deployment block (`Network.deploymentBlock`). Notes are discovered by scanning contract events and trial-decrypting with the viewing key; `refreshBalances(chain, walletIdFilter)` rescans (`docs` updating-balances). Recoverable offline: keys and addresses (derivation is local). Needs chain/indexer: balances, note set, nullifier status, POI status (POI nodes). Merkle tree state is rebuilt from chain; POI merkle proofs come from POI nodes. Lost mnemonic means no recovery.
- Viewing keys: separate, shareable, irrevocable, scoping by block range announced as upcoming (`docs` wallets-and-keys).

## 11. Security audits and incidents

I could not obtain an audit list. Attempts: docs wiki index (28 pages, none titled audits), `docs` helpful-links, `railgun.org/security` and `/audits` (client-rendered SPA with no extractable text), `Railgun-Privacy/contract` repo tree (no audits directory; root listing via gh-mcp), `Railgun-Community/audits` and `Railgun-Privacy/audits` raw (404), gh-mcp issue searches (0 results), GitHub security advisories (`gh api` 403).

| Audit | Auditor | Date | Scope commit/version | Link |
|---|---|---|---|---|
| none retrieved | - | - | - | `[UNVERIFIED]` |

Prior GP-CS-01 PROTOCOL.md also states "No matched professional report or independently established migration for these exact versions" and "Deployed version, migration and audit coverage remain unverified". I do not repeat auditor names from memory, because I cannot cite them.

Known vulnerabilities / advisories / incidents: none found in the sources I could reach, which is not evidence of none. Known upstream bug-fix signals: engine commit `7f7f93da` and wallet `14455df9` (wrong 0x key for password-protected wallets was silently returned before the fix; fixed in wallet main 10.9.x) are correctness/security-relevant for wallets that use a mnemonic password. Recommend the coordinator check `https://github.com/Railgun-Community/*/security/advisories` and the Immunefi/bounty page in a browser with GitHub access `[UNVERIFIED]`.

## 12. Licensing and redistribution implications (UNLICENSED proprietary static app)

| Component | Licence | Implication |
|---|---|---|
| wallet, engine, shared-models, waku clients, poseidon/curve25519 wasm, cookbook | MIT | may be bundled with notice retention |
| `@railgun-community/circomlibjs` 0.0.8 (engine runtime dep) | GPL-3.0 | bundling into a shipped static app that is distributed to browsers is conveying GPL code; a proprietary UNLICENSED app cannot ship it without GPL-compatible release or exemption. Blocks bundling engine in shipped Pages. Keep in isolated harness (as MISSION already requires) |
| `snarkjs` + iden3 libs | GPL-3.0 | integrator supplies it (wallet does not depend on it); same bundling concern for any shipped prover |
| circuits-v2, circuits-ppoi | no licence (all rights reserved) | no right to copy/modify/redistribute; artifacts (`zkey/wasm`) derived from them are distributed by upstream via IPFS; GhostPay redistributing them (e.g. hosting on Pages) has no licence grant. Client fetching from upstream gateway at runtime is different from redistribution, but legal status `[UNVERIFIED]`, counsel needed |
| contract repo | UNLICENSED (38 files), 1 MIT | deploying unmodified contracts on local anvil for tests is outside any grant; already done by repo fixtures; do not publish contract source/bytecode or ABIs derived beyond tests without counsel |
| deployments registry package | `[UNVERIFIED]` | |

Not legal advice. Prior owner/counsel review requirement already recorded in GP-CS-01 PROTOCOL.md D7.

## 13. Reuse ranking for GhostPay

Rank 1 = reuse directly (permissive, no copyleft), rank 5 = keep fully isolated or avoid.

| Rank | Component | Reuse verdict |
|---|---|---|
| 1 | `@railgun-community/shared-models` 8.2.3 (types, `NETWORK_CONFIG`, POI enums) | MIT, small, pure data. Reusable as typed reference; copy addresses only with provenance checks. It does import `ethers`. Adding as a runtime dep in `packages/*` is still forbidden by mission rules |
| 2 | Existing GhostPay `packages/external-pools-railgun` port (shield/unshield through injected `RailgunWalletPort`) | in-repo, already isolated; keep |
| 3 | `wallet` SDK (MIT) | usable only inside the isolated harness `tools/railgun-qualification/` because its dependency tree includes engine (GPL transitive) and is heavy |
| 3 | `poseidon-hash-wasm`, `curve25519-scalarmult-wasm` (MIT) | permissive, but crypto primitives; use only via upstream, never reimplement. Stale curve25519 (2023) |
| 4 | `waku-broadcaster-client-*` (MIT; deps libp2p/waku) | optional; isolate; network surface (hard-coded `rootedinprivacy.com` peers) |
| 5 | `engine` as bundled artifact (GPL circomlibjs) | isolated harness only; never in shipped bundle |
| 5 | `snarkjs`, circuits artifacts, contract source | GPL / no licence / UNLICENSED: isolated harness and local anvil tests only; no redistribution |

## 14. Facts I could not verify

- Any audit report, auditor, date, scope commit (section 11); any security advisory list; bug-bounty terms.
- Open issue counts and release lists of every repo (`gh api` blocked; gh-mcp does not expose counts).
- Whether public git commits correspond to npm 11.3.5 / 9.9.1 / 8.2.3 / 10.0.1 (gh-mcp shows older default-branch versions).
- Production PPOI aggregator URL(s) used by official wallets (Railway etc.) and any live Sepolia PPOI node; liveness of Sepolia broadcasters on Waku.
- Whether self-submitted transfers can spend not-yet-POI-Valid funds (only the pre-transaction-POI skip in the SDK is verified).
- ~~Mnemonic-password supply model presence in engine 9.9.1~~ resolved: supported in 9.9.1 (see section 10; W6 RG-DOC-01).
- Tor Browser and mobile browser compatibility of Waku WebSockets, WASM, IndexedDB; worker/threading behaviour; actual bundle sizes.
- Literal "about 100-bit" statement in the CFRG draft at the pinned commit; EIP-2537 activation status on Sepolia/mainnet beyond its listing in EIP-7600.
- Contents of POI blocklists and token eligibility rules on the deployed Sepolia contract; shield/unshield fee rates deployed on Sepolia (25 bps seen only in local fixture).
- Version, owner, upgrade admin and verifier-key state of the Sepolia proxy (`0xeCFC...3fea`) and relay adapt (`0x7e3d...214D`): only "has code" was checked.
- V3 verifier bytecode and PPOI circuit curve (assumed BN254, not read); any announced curve migration outside docs/GitHub issues.
- Trusted-setup participant list, independent transcript verification, vkey-to-verifier parity.
- Licence of `@railgun-community/deployments`, `quickstart`, `native-prover`.
