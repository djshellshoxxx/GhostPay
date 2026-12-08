# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK11` — Recovery, backup, session isolation
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Adopt `origin/finish/shielded-source-review-20261201:packages/pool-sdk/src/recovery.adversarial.test.ts`.
  2. Add `packages/pool-sdk/src/session-isolation.test.ts` verifying `SecretBox` disposal fail-closed behavior, cross-session key/store isolation, tampered backup rejection, and full recovery fidelity.
  3. Run `pool-sdk`, `secret-box`, `pool-prover` tests + lint/typecheck, update ledger, commit & push ZK11 checkpoint.
