# GhostPay P14 ZK Shielded Payments — Test Results Ledger

Evidence labels distinguish execution contexts strictly:
- **[UNIT/MOCK]** — Unit/property/integration tests with stubbed engine/RPC/chain.
- **[REAL-CIRCUIT]** — Actual Circom v2.2.3 + snarkjs 0.7.6 witness/Groth16 proof (`INSECURE-LOCAL` dev ceremony).
- **[CONTRACT-EVM]** — Foundry `forge test` EVM execution (real verifiers in `RealProof.t.sol` / `ForgedProof.t.sol`, model verifiers in fuzz/invariant).
- **[LOCAL-ANVIL]** — Real Anvil JSON-RPC chain + real Groth16 proofs + HTTP relayer + viem client.
- **[BROWSER-REAL]** — Real Playwright Chromium / Firefox / WebKit execution.

## Environment & Toolchain Snapshot

- **Node / npm:** pending baseline capture
- **Circom:** v2.2.3 (SHA-256 verified `85342c7ff332d948df7c0c50ecf201e6129349aef550ce873f3c811b79fe53a3`)
- **Foundry / solc:** `forge 1.8.5` / `anvil 1.8.5` / `solc 0.8.28+commit.7893614a`
- **Playwright Preinstalled Engines:** Chromium `159.0.8154.6`, Firefox `159.0`, WebKit `27.2`

## Component Runs

*(Baseline results from ZK01 will be appended once Phase 0 build completes.)*
