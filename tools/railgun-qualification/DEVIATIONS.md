# Deviations from upstream (harness only)

Every way this local qualification differs from upstream RAILGUN's own `deploy:test` and from a production
wallet. None of these changes weakens proof verification. The verifier, the contracts and the circuits are
used exactly as upstream ships them.

## Contracts and deployment

| # | Deviation | Why | Effect on what is proven |
|---|---|---|---|
| C1 | Compiled with forge + solc 0.8.17 (installed by svm, sha256 99f2070b776e9714f1f76c43c229cf99b8978a92938ee8d2364c6de11c1a03d4, matches the official list), optimizer 200 runs. Upstream uses hardhat with the same compiler settings. | No hardhat in this sandbox | Same compiler and optimizer settings. Bytecode was not compared with an upstream hardhat build [UNVERIFIED]. |
| C2 | Deploys only PoseidonT3, PoseidonT4, ProxyAdmin, PausableUpgradableProxy and RailgunSmartWallet. Upstream nonces 2-7 and 9 (governance, treasury, delegator, staking and so on) are filled with 0-value self-transfers. | Places the proxy at upstream nonce 10 = the shared-models Hardhat `proxyContract` 0x610178dA211FEF7D417bC0e6FeD39F05609AD788 without editing shared-models | Governance and treasury contracts are not exercised. |
| C3 | Treasury is a fresh random EOA, not the upstream Treasury proxy. Owner stays the deployer (no Delegator handover). | Fee accounting is checked as ERC-20 balances | Governance paths are not tested. |
| C4 | Implementation is production `RailgunSmartWallet`, not `RailgunSmartWalletStub` (which upstream tests use). | Test the code that is deployed on public chains | Stricter than upstream tests. |
| C5 | Verification keys are set only for the shapes used (01x02, 02x02). Upstream `loadAllArtifacts` sets every shape. | Time | Other shapes revert with "Key not set". |
| C6 | Verification keys come from the SDK's production artifacts (IPFS root QmUsmnK4...), formatted with upstream `formatVKey`, after checking the vkey file against the vkey exported from the hash-validated zkey. Upstream tests use `railgun-circuit-test-artifacts`. | Prove the production circuits | 01x02 is also checked equal to Sepolia's on-chain key (read-only `eth_call`, `--sepolia-vkey-check`). |
| C7 | Synthetic ERC-20 is the repo fixture `TestToken` (OZ 4.9.6, 18 decimals, public mint). | Synthetic asset | None. |
| C8 | anvil 1.8.5 instead of a hardhat node; default EIP-170 code-size limit (no override). | Available tool | Runtime size 23,981 B is at or below 24,576 B. |

## SDK and engine (all in-process; no node_modules file is modified)

| # | Deviation | Why | Effect |
|---|---|---|---|
| S1 | `NETWORK_CONFIG[Hardhat].supportsV3` is set to `false` in-process. | shared-models 8.2.3 marks Hardhat V3-capable with V3 addresses that this chain does not deploy | V3 (PoseidonMerkleAccumulator/TokenVault) is not tested. |
| S2 | `poiNodeURLs` = a loopback sentinel that answers 503 and records requests. | engine 9.9.1 builds the POI node interface only when `poiNodeURLs` is passed. Without it, `balanceForERC20Token` throws a TypeError even on networks without POI. | Hardhat has no `poi` config, so POI is not required. Evidence records 0 sentinel requests. POI enforcement on real networks is **not** exercised [UNVERIFIED]. |
| S3 | `NODE_USE_ENV_PROXY=1` plus `axios.defaults.proxy = false` on the wallet's own axios 1.7.2. | axios 1.7.2 sends plain-HTTP proxy requests through the sandbox's HTTPS proxy, which return 405. Node's env-proxy support tunnels them instead. | Transport only. The wallet's SHA-256 artifact validation still runs, and the harness re-checks it. |
| S4 | The harness re-hashes cached artifacts and derives the vkey from the zkey on every run. | The wallet validates zkey/wasm only on download, never validates `vkey.json`, and never re-checks the cache | Stricter than upstream. |
| S5 | Self-submission from public EOAs (`sendWithPublicWallet=true`). No broadcaster, no broadcaster fee. | Mission: no relayer | Broadcaster paths are not tested. |
| S6 | Full on-chain log scan. Hardhat has no quick-sync (Graph) source. | Local chain | No external indexer traffic. |
| S7 | The CLI calls `process.exit()` after writing evidence. | engine 9.9.1 `promiseTimeout()`/`delay()` timers are never cleared (60 s in `loadNetwork`), so the process would otherwise stay alive about 60 s after `stopRailgunEngine()`. The list of resources still alive is recorded in `evidence.shutdown`. | None on results. |
