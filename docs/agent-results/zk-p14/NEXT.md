# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK09` — Deposit and shielded transfer accounting
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Add `packages/pool-sdk/src/accounting.test.ts` (TDD RED) testing `validateSpPayAnnounce` and `SP-PAY` announce/value-conservation invariants.
  2. Implement `validateSpPayAnnounce` in `packages/pool-sdk/src/announce.ts`, export in `index.ts`, enforce in `flows.ts`, update dummy `'0x1234'` fixture in `flows.test.ts`.
  3. Run `pool-sdk` build/test/lint/typecheck + Foundry `GhostPayShieldedPoolTest|NativeAndReentrancyTest`, update ledger, commit & push ZK09 checkpoint.
