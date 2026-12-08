# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK03` — Merkle membership and root validity
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Adopt donor `#816` `SyncedPool.append` malformed-batch preflight (`packages/pool-sdk/src/sync.ts`) and donor `fix/pool-sync-startup-lows-20261203` `RPC_BEHIND` (`packages/pool-sdk/src/errors.ts`, `sync.ts`, `packages/pool-sdk/DEVIATIONS.md`).
  2. Add RED/GREEN tests in `packages/pool-sdk/src/sync.test.ts` + adopt `packages/pool-sdk/src/sync.fuzz.test.ts` (sparse holes, non-bigint block numbers, ragequit bounds, depth `0..32`, empty-sibling canonical index bit `0`, 64-root window, ASP grace/mismatch, `RPC_BEHIND` vs `ROOT_MISMATCH`).
  3. Run `npm run build -w @ghostpay/pool-sdk`, `npm test -w @ghostpay/pool-sdk`, `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits`, Foundry `PoseidonAndTree` + `GhostPayAssociationSetRegistry` tests, lint/typecheck, commit & push ZK03 checkpoint.
