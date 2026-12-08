# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK14` — End-to-end integration and regression qualification
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Add `packages/pool-relayer/src/e2e.extra.anvil.test.ts` testing `GhostPayShieldedPoolNative` (ETH deposit, partial `SP-EXIT`, seed-backup recovery, native `SP-PAY` `checkAnnouncement`, on-chain guard failures, native `SP-RQ`), leaving `e2e.anvil.test.ts` pin untouched.
  2. Run complete ZK14 matrix: `check:verifiers`, `sha256sum -c browser-proof-pins.sha256`, full `forge test`, `pool-sdk`/`pool-prover`/`pool-circuits`/`pool-relayer` builds + tests + lint + typecheck, `privacy-test-lanes.mjs zk-pool`, `privacy-completion/zk-pool.mjs`, `ci:scan-secrets`, `ci:check-tx-origin`.
  3. Update ledger, commit & push ZK14 checkpoint, verify remote SHA, and hand back via `enter_plan_mode` for ZK15–ZK20 planning.
