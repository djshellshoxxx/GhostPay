# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK17` — Feature-wide stress testing (`S1`–`S8`)
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Build `@ghostpay/pool-sdk`, `@ghostpay/pool-prover`, and `@ghostpay/pool-relayer` (`dist/`), then execute `scratch/zk17-stress.mjs` across scenarios `S1`–`S8`.
  2. Fix and regress-test any localized defect exposed under load, recording CPU ms, peak RSS MB, heap MB, wall ms, throughput, worker parity, and relayer HTTP status distribution.
  3. Update `PROGRESS.md`/`TEST_RESULTS.md`/`NEXT.md`, commit & push ZK17 checkpoint, then hand back for Wave B (`ZK18`–`ZK20`).
