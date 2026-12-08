# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK05` — Authorization, domain separation, replay protection
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Add donor `#816`/`#817` SP-D2 tests to `packages/pool-sdk/src/flows.test.ts` (TDD RED) plus `SCOPE`/`context`/cross-chain/ragequit authorization tests.
  2. Implement SP-D2 spent/ragequit/deposit change-index guards in `packages/pool-sdk/src/flows.ts` and document partial change-index deviation in `packages/pool-sdk/DEVIATIONS.md`.
  3. Run `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk`, Foundry `GhostPayShieldedPoolTest`, `DepositWithPermitTest`, `RealProofTest`, lint & typecheck, update ledger (`SECURITY.md` closing ZK05 gap), commit & push ZK05 checkpoint.
