# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK13` — UI integration (dormant), privacy warnings, and Tor/CSP compatibility
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Edit `scripts/pages/verify-pages-site.mjs` and `verify-pages-site.test.mjs` directly to add GPL-3.0 prover dependency bans while keeping P13 FHE bans intact.
  2. Add dormant unrouted `apps/web/src/features/future/p14-shielded/ShieldedPoolDisclosure.{tsx,test.tsx}` with zero `@ghostpay/pool-*` / `snarkjs` imports and accessible N1–N9 + crowd/Tor/dev-ceremony warnings.
  3. Verify `verify-pages-site.test.mjs`, web unit/lint/typecheck, full lean `build-pages.sh` output exclusion, and Playwright Chromium strict Tor/CSP proof check; update ledger & `SECURITY.md`, commit & push ZK13.
