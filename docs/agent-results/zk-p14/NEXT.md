# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `NONE` — Engineering Components `ZK01`–`ZK20` **COMPLETE & QUALIFIED** (Hard Policy/External Gates Remain `BLOCKED`)
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments` (dormant/off by default; no unapproved `main` merge, deployment, or activation)
- **Owner Decision Gates Required Before Any Integration / Deployment / Activation:**
  1. **`C-1` Trusted Setup:** Replace `INSECURE-LOCAL` beacon ceremony with a real multi-party Phase 1 + Phase 2 ceremony (`test/ForgedProof.t.sol` / `check:verifiers` updated for real ceremony keys).
  2. **`PC-14` GPL-3.0 Licensing:** Owner licensing resolution before bundling GPL/LGPL proving packages (`snarkjs`/`circomlib`/generated verifiers) or enabling prover routes in `apps/web` / Pages.
  3. **External Audit:** Commission independent external cryptography, circuit, and contract audit.
  4. **Explicit Activation & UI Concurrency Prerequisites:** Keep P14 dormant until owner approval; when wiring `pool-sdk` into `apps/web`, wrap deposit/withdrawal index allocation with `navigator.locks` + pending-index journal (`SEC-04`) and re-verify `zk-pool.mjs` + `main` integration lease.
