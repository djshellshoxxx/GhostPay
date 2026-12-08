# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK16` — Feature-wide deterministic fuzz testing
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Add deterministic `fast-check` fuzz suites: `packages/pool-sdk/src/zk16.fuzz.test.ts` (`2026120801..06`), `packages/pool-prover/src/zk16.fuzz.test.ts` (`2026120811..13`), `packages/pool-relayer/src/zk16.fuzz.test.ts` (`2026120821..23`), `packages/pool-circuits/test/zk16.fuzz.test.ts` (`2026120831`).
  2. Commit & push fuzz suites BEFORE running campaigns (Mandatory Checkpoint Rule #1).
  3. Run SDK, Prover, Relayer, Circuits fuzz suites + Foundry `10,000`-run fuzz & `256x50` invariant campaigns (`--fuzz-seed 0x20261208`), record seeds/outcomes, commit & push ZK16 checkpoint.
