# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK18` — Feature-wide QA and actual browser testing
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Execute `scratch/zk18-multi-browser-qa.mjs` sequentially across Chromium (`159.0.8154.6`), Firefox (`159.0`), and WebKit (`27.2`) with `RUN_CHAIN=1` on Anvil.
  2. Add `axe-core` WCAG violation check to `ShieldedPoolDisclosure.test.tsx`, run full Anvil ERC-20 + native E2E (`REQUIRE_POOL_E2E=1`, 0 skips), lean GitHub Pages build & static verifier, and Chromium `e2e/accessibility.spec.ts`.
  3. Record exact engine versions/timings/SHA in `PROGRESS.md`/`TEST_RESULTS.md`/`NEXT.md`, commit & push ZK18 checkpoint, then hand back for `ZK19` (`pro` bug hunt) & `ZK20` (`pro` security audit).
