# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK01` — Protocol / threat model / existing implementation inventory
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Verify `git ls-remote origin refs/heads/agent/zk-shielded-payments` matches local `HEAD`.
  2. Verify circuit/contract build (`task-127`) completed with byte-identical `SHA256SUMS`.
  3. Run ZK01 baseline test suites across `pool-circuits`, `pool-contracts`, `pool-prover`, `pool-sdk`, `pool-relayer`, and `privacy-completion/zk-pool.mjs`.
  4. Document complete protocol/threat/gap inventory and push ZK01 checkpoint before beginning ZK02.
