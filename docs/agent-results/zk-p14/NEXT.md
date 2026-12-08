# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `NONE` — Engineering Components `ZK01`–`ZK20` **COMPLETE & QUALIFIED** (`3d782c6c` on `agent/zk-shielded-payments`) + **Round-2 QA2 Verified** (`e6cb0499` + Round-2 ledger on `agent/zk-shielded-payments-qa2`; 4 Hard Policy/External Gates Remain `BLOCKED`)
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branches:** `agent/zk-shielded-payments-qa2` (active Round-2 QA branch) from `agent/zk-shielded-payments` (dormant/off by default; no unapproved `main` merge, deployment, or activation)
- **Owner Decision Gates Required Before Any Integration / Deployment / Activation:**
  1. **`C-1` Trusted Setup:** Replace `INSECURE-LOCAL` beacon ceremony with a real multi-party Phase 1 + Phase 2 ceremony (`test/ForgedProof.t.sol` / `check:verifiers` updated for real ceremony keys).
  2. **`PC-14` GPL-3.0 Licensing:** Owner licensing resolution before bundling GPL/LGPL proving packages (`snarkjs`/`circomlib`/generated verifiers) or enabling prover routes in `apps/web` / Pages.
  3. **External Audit:** Commission independent external cryptography, circuit, and contract audit.
  4. **Explicit Activation & UI Concurrency Prerequisites:** Keep P14 dormant until owner approval; when wiring `pool-sdk` into `apps/web`, wrap deposit/withdrawal index allocation with `navigator.locks` + pending-index journal (`SEC-04`) and re-verify `zk-pool.mjs` + `main` integration lease.
