# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK12` — Supported exit/withdrawal flows and leakage disclosures
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Add `packages/pool-sdk/src/exits-disclosures.test.ts` verifying `SP-EXIT`, `SP-PAY` (`checkAnnouncement`), `SP-RQ` (`prepareRagequit`, `encodeRagequitCall`), `LIMIT_IDS` N1–N9, `TEST_POOL_LINE`, and zero `BANNED_COPY`.
  2. Run `pool-sdk`, `privacy-profiles`, `privacy-pipeline`, lint & typecheck.
  3. Update ledger, commit & push ZK12 checkpoint.
