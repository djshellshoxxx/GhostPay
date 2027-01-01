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

## Real-SDK port, R1 (FINAL settlement-railgun API)

The port (`src/port.mjs`, `src/port-engine.mjs`) adapts the SDK to the FINAL `RailgunEnginePort` /
`RailgunRestorePort` contracts. These are harness choices, not upstream behaviour.

| # | Deviation or limit | Why | Effect |
|---|---|---|---|
| P1 | `startPortEngine` refuses any engine store that is not `memdown` (RG-PRIV-02). | The harness must not leave wallet data on disk | A persistent (encrypted) DB is not tested here. |
| P2 | The SDK prover's artifact getter is wrapped: every load records SHA-256 of the exact zkey/wasm bytes the prover receives, cache hits included (W6S-06). `artifacts(shape)` answers only for a load recorded after the latest proof started, else it refuses. | The provider must compare the loaded bytes, not a re-read file | A static proof-cache hit (no load) makes the authorization fail closed. A native/dat prover (no wasm bytes) is refused. |
| P3 | Abort (W5): the port checks the signal before and after each SDK step and races SDK promises against it (`aborted`). The SDK call itself cannot be cancelled and keeps running in the background until it settles. | engine 9.9.1 / wallet 11.3.5 take no abort signal | [ACCEPTED-RESIDUAL] CPU keeps being used after abort; no result of an aborted call is used. |
| P4 | `estimateGas` reuses the SDK gas estimate for the same intent within 5 minutes (the fee data is always fresh). For a transfer or a withdrawal it does so only while a new estimate is at most 10 percent higher (W5-LEADS-1). | The SDK estimate varies between `prepare` and `authorize`; the FINAL provider refuses any increase (QUOTE_CHANGED) | The reviewed quote stays the authorized quote. |
| P5 | `poiLists` refuses on networks where the engine requires no POI (Hardhat 31337), and refuses malformed or empty list keys and a wallet with no recorded POI refresh. | Fail closed: the provider must never accept engine-asserted POI on a chain where the engine enforces none (W1c D1) | The POI-required path is not reachable on 31337 [UNVERIFIED]; W1c D1 stays an accepted residual (todo test). |
| P6 | Test sealer v2 binds the seal context (intent digest, version, state) and refuses another context. It is NOT encryption. | The FINAL `seal`/`open` contract carries a context | Production must supply real authenticated encryption. |
| P7 | One intent journal per wallet in the E2E runners. | The FINAL guard is per journal and exclusive | Matches one-wallet-per-journal deployment. |
| P8 | `f.ii.proofByteRefused` now expects `CALLDATA_INVALID` (was `PROOF_INVALID`). | The FINAL provider checks the gas floor with `eth_estimateGas` before the off-chain verifier; the chain rejects the flipped proof first | Same refusal, earlier gate; journal goes to `failed`, nonce unchanged. |
| P9 | Recovery `8.incompleteIntent` now expects a view-only restore that stays `reconciling` with the intent unresolved (was `INVENTORY_INCOMPLETE`), and the spend gate still refuses. | FINAL restore (RG-REC-06) no longer refuses an unreconcilable intent | Spends stay blocked until the intent is resolved. |
| P10 | `b.artifactDigests.*` replaces a check that only looked at a load counter (REG-INFO-1, W6S-06). It compares the digests of the loaded bytes with the port answer, the pins and the cached files, which are read again when the check runs. | The old name promised more than the check did | W6S-06 is closed for this port. In the package the digests stay port-attested (R1-W6S-06): another port has to measure them itself. |
| P11 | The payee wallet of `port-e2e` has creation block 0, the start of its scan. The payer keeps its real creation block. | A wallet that only received has no journal record that shows its first activity. The spend gate then wants a scan from the deployment block (REG-5). Before, the harness told the gate the block of the received note, which no integration knows | The received notes now come from the engine. The refusal without such a scan is a check of its own. |
