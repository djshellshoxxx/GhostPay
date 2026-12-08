# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK08` — Shielded note encryption and lifecycle
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Adopt `origin/finish/shielded-source-review-20261201:packages/pool-sdk/src/{fixtures.testutil.ts,store.test.ts}` and verify TDD RED.
  2. Harden `packages/pool-sdk/src/store.ts` + `index.ts` exports + `DEVIATIONS.md` note #15.
  3. Run `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk`, lint & typecheck, update ledger & `SECURITY.md`, commit & push ZK08 checkpoint.
