# GhostPay P14 ZK Shielded Payments — Security Findings & Unqualified Gates

## Explicit Unqualified / Blocked Gates (Release Blockers)

| Gate | Status | Details |
|---|---|---|
| Trusted Setup / Ceremony (`C-1`, `PC-01`, `N8`) | **BLOCKED** | `packages/pool-circuits/scripts/ceremony-dev.sh` uses a fixed public beacon (`0102...1f20`). Anyone can compute phase-2 `delta` and forge valid Groth16 proofs (`ForgedProof.t.sol`, `forgery.test.ts`). Testnet/local Anvil only. |
| GPL-3.0 Licensing (`PC-14`, `PS-14`) | **BLOCKED (Owner Decision)** | `circomlib`, `snarkjs`, and generated Solidity verifiers carry GPL-3.0/LGPL-3.0 licenses inside an `UNLICENSED` repository. `@ghostpay/pool-prover` and `snarkjs` must remain excluded from GitHub Pages / `apps/web` bundles until resolved by owner. |
| External Cryptographic & Contract Audit | **BLOCKED** | No external independent cryptography, circuit, or smart-contract audit has been performed. AI-assisted self/peer reviews do not certify cryptographic soundness. |
| Testnet / Mainnet Deployment & App Activation | **BLOCKED** | P14 contracts are not deployed on public testnets (`WrongChain` blocks mainnet/forks). P14 remains dormant and disabled in `apps/web`. |

## Known Open Findings Carried at Baseline (`c421830a`)

*(Will be reconciled and updated in ZK01–ZK20 as each component is audited and fixed.)*
