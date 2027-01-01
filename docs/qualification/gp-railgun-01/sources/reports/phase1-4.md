TASK | Worker 1b: Sepolia deployment verification + BN254 characterization (GP-RAILGUN-01)

SCOPE | Touched only /home/user/wt/w1-sdk/tools/railgun-qualification/sepolia/** and /home/user/ghostpay/docs/qualification/gp-railgun-01/BN254.md. No commit. Read-only RPC only (cast eth_call/getCode/getStorageAt/getLogs/blockNumber/getBlockByNumber/chainId). No tx sent, nothing approved.

RESULT | verify.mjs written (node builtins + cast/curl via execFile). Final run pinned block 12347890 (2026-12-16T06:35:00Z, chainId 11155111). Evidence JSON: /home/user/wt/w1-sdk/tools/railgun-qualification/sepolia/evidence/sepolia-verification.json. BN254.md written. Artifacts cached in /tmp/claude-0/s/075276588083/scratchpad/rg-artifacts; npm packs in .../scratchpad/npm/x.

(1) Deployment:
- Proxy 0xeCFC...3fea: code present, 1493 B, keccak 0xe9bcdc3bea3cda0b9e8e9337899c43175a19aac915d12bde6fa519df72cb95a9.
- Slots (EIP-1967 as in contract/proxy/Proxy.sol): admin 0x3d1171ccb5ab40ba5ab887c1527a16ec39a8f1ae (a contract, code keccak 0x6bbf468d...742c). Impl 0x16dc2574cc30e4deecfb9ba22d95e5126a2fc0b3. Paused flag false.
- Via-proxy views: owner() 0x90E1A0079fFbA71cbce449a5376C7900223EC62d (Ownable governance, distinct from the proxy admin slot). treasury 0x0dCE0Fe955222A3ED1B756b1D962Dd0A1615E1af. shieldFee 25, unshieldFee 25, nftFee 25. lastEventBlock 12327266.
- Impl code: 22812 B, keccak 0xd9ed4f83c7592b5a366858ae7a4f6c764543373bf7465ab457b80edc3d74b016, compiled with solc 0.8.17.
- Bytecode comparison against the local 36bcf5ed RailgunSmartWallet build (solc 0.8.28, optimizer runs 10000, PoseidonT3/T4 link refs masked): NO EXACT MATCH, not even modulo links and metadata. Body 26168 B local vs 22759 B on chain. All 41 local external selectors appear in the on-chain code (PUSH4 heuristic only). Reading: same logical contract family, different compiler and source version. Provenance against a tagged upstream source is unproven.
- RelayAdapt 0x7e3d...214D: code present, 9752 B, keccak 0x49ad543ac0ffdd272bc3895a8e383bce0ebb60a043e2c05546bc88704687be37. railgun() returns the proxy and wBase() returns 0xfFf9...6B14. No bytecode comparison possible (RelayAdapt is not in the local fixture build).

(2) Verifier parity: 54/54 SDK shapes match (shapes list = shared-models 8.2.3 dist/json/artifacts.json, vkeys from IPFS root QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU). On-chain G2 uses swapped Fp2 order versus snarkjs, as expected. Every vkey declares protocol groth16, curve bn128. Wallet-published SHA-256 for zkey and wasm of 1x2, 2x2 and 1x3 match after brotli decompression (all 6 true). The wallet publishes no hash for vkeys, so the per-shape vkey SHA-256 is recorded and authenticated only by on-chain parity. POI_3x3 and POI_13x13 vkeys fetched and recorded (bn128 groth16); they are not on the Sepolia proxy. Note the on-chain artifactsIPFSHash field differs from the wallet's current IPFS root (e.g. 1x2 holds QmWFEVTTH3...). All SHA-256 values are in the evidence JSON.

(3) Tokens (candidates only, NOT approved):
- Circle USDC 0x1c7D...7238: code present, name "USDC", symbol USDC, decimals 6. It is a proxy whose implementation slot gives 0xda317c1d3e835dd5f1be459006471acaa1289068. tokenBlocklist(USDC)=false.
- WETH9 0xfFf9...6B14 (shared-models Sepolia wrapped base token): "Wrapped Ether", WETH, 18 decimals, tokenBlocklist=false.
- No Sepolia stablecoin named in RAILGUN docs (Context7 /websites/railgun queries). [UNVERIFIED beyond that search.]

(4) Liveness: blocks 12297867..12347866 (50000 blocks, 5 chunks of 10000), 0 getLogs errors after retries (the public RPC intermittently returned "pruned history unavailable", so the script retries). Counts: Shield 29, Transact 22, Unshield 18, Nullified 25. Last events at blocks 12327257 and 12327266 (about 20k blocks, roughly 3 days, before head). Active but low volume. Event topics come from the 36bcf5ed ABI.

(5) POI: Sepolia launchBlock 5944700, launchTimestamp 1716309480 (2024-05-21T00:38:00Z), deploymentBlock 5784866, supportsV3=false. The SDK has NO default POI node URL (wallet 11.3.5 poiNodeURLs defaults to undefined; shared-models and engine contain none). The docs name https://ppoi-agg.horsewithsixlegs.xyz as a public test aggregator, not for production. One ppoi_health POST was made with no user data and failed at the proxy (CONNECT 502), so its status is unverified.

(6) BN254.md covers: what is BN254-dependent (Snark.sol precompiles 6/7/8 at 36bcf5ed lines 50/75/132, SNARK_SCALAR_FIELD, all 54 vkeys plus the PPOI vkeys, snarkjs groth16, Poseidon/Baby Jubjub); the CFRG draft at commit 8187083d (literal "approximately 100 bits", lines 70 and 943); upstream migration status; why GhostPay cannot resolve D1 locally; the security-level gate versus runtime compatibility; remaining upstream dependencies; owner options A (accept), B (wait), C (reject).

EVIDENCE | Commands:
- `node verify.mjs` (full, with downloads): exit 0, ~110 s, "shapes=54/54 impl=NO_MATCH_OR_PARTIAL". Final evidence file came from `node verify.mjs --skip-download`: ~100 s, same results; the three-shape artifact-hash checks come from the earlier full run, and the final run's output reused the cached files.
- `node --check verify.mjs`: pass.
- `cast block-number`: 12347849 at start.
- `git ls-remote --heads` for the contract, circuits, wallet, engine and shared-models repos.
- npm pack of wallet 11.3.5, shared-models 8.2.3, engine 9.9.1.
- CFRG draft fetched from raw.githubusercontent.com at commit 8187083d.
- No unit tests were written for verify.mjs.

FINDINGS |
- [high] No upstream BN254 migration found; the whole stack is bn128 Groth16, so D1 is an owner risk decision or an upstream change, not something GhostPay can fix.
- [high] Sepolia implementation is solc 0.8.17 and not byte-reproducible from the 36bcf5ed fixture (0.8.28). RelayAdapt parity is not checkable locally. Deployed-contract provenance is unverified.
- [info] The contract repo has only 3 branches (main 36bcf5ed 2026-08-15, zy0n/7702-relay-adapt 1ea5e47, zy0n/registry-contract b93f3d3).
- [info] supportsV3 is true only for Polygon Amoy, deprecated Mumbai and Hardhat. V3 contract addresses are empty for every real network, Sepolia included. V3 changes the contract layout, not the curve.
- [info] Sepolia is live and its on-chain verification keys equal the official artifacts for all 54 SDK shapes.

UNVERIFIED |
- Mapping of the ~100-bit target-group estimate to Groth16 forgery or privacy-break cost.
- V3 verifier bytecode.
- Contents of circuits-v2 `zy0n/rebuild`.
- Where PPOI proofs are verified (off-chain nodes vs on-chain).
- PPOI aggregator health: the single probe failed at the proxy with a 502.
- Docs listing no Sepolia stablecoin (based on Context7 queries only).
- Bytecode selector overlap is a heuristic.
- Whether EIP-2537 is live on any given chain.

BLOCKERS | `gh api` repos endpoint returned HTTP 403 (GitHub access not enabled for this session), so branches were listed with `git ls-remote` instead. Issue and PR searches for BN254 were not done by me; RESEARCH.md reports 0 hits via the gh MCP search.

OWNER DECISIONS NEEDED |
- D1 disposition: A) accept BN254 with the ~100-bit estimate (this does not meet the literal D1 wording, so D1 must be amended), B) wait for an upstream migration, or C) reject RAILGUN and keep Privacy Pools v2.
- Whether USDC Sepolia may become an approved synthetic test asset (not approved here).
- Whether PPOI aggregator choice and trust are acceptable (the SDK has no default).

FILES CHANGED |
- /home/user/wt/w1-sdk/tools/railgun-qualification/sepolia/verify.mjs (new)
- /home/user/wt/w1-sdk/tools/railgun-qualification/sepolia/evidence/sepolia-verification.json (new, regenerated on each run)
- /home/user/ghostpay/docs/qualification/gp-railgun-01/BN254.md (new)
No commit and no other tracked files were touched.