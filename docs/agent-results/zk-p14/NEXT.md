# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK10` — Fee enforcement and rounding
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Add `packages/pool-sdk/src/fees.test.ts` (TDD RED) verifying `maxFeeBps` `0..1000`, `fee >= 0n`, non-zero `fee => feeTo !== zeroAddress && feeTo !== pool`, `maxFee` bounds/floor rounding.
  2. Guard `maxFee` in `withdrawal.ts` and `maxFeeBps`/`fee`/`feeTo` in `flows.ts`; add `packages/pool-relayer/src/fees.test.ts` testing `quoteFee`/`minAcceptableFee`/`feeCap`/relay rejections.
  3. Verify `pool-sdk`, `pool-relayer`, lint/typecheck, and Foundry `GhostPayShieldedPoolTest|DepositWithPermitTest`; update ledger & `SECURITY.md`, commit & push ZK10 checkpoint.
