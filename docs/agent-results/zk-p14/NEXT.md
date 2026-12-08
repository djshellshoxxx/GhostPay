# GhostPay P14 ZK Shielded Payments — Next Action

- **Next Component:** `ZK07` — Real proof verification and artifact integrity
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Branch:** `agent/zk-shielded-payments`
- **Resume Steps:**
  1. Adopt `#816` + `#859` `prover.hardening.test.ts`, `prover.test.ts` verify/loader hardening tests, `pool-circuits/test/proof-boundary.security-acceptance.test.ts`, and `browser-proof-fixtures`/`browser-proof-acceptance` (+ tests) -> confirm TDD RED before modifying `verify()`.
  2. Harden `verify()` in `packages/pool-prover/src/prover.ts` (`copyProof`, canonical `SCALAR_FIELD`/`BASE_FIELD` bounds, strict `=== true`), update `pool-prover/README.md` & `DEVIATIONS.md` notes 8–9.
  3. Run `npm run build -w @ghostpay/pool-prover`, `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover`, `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits`, `node --test packages/pool-circuits/scripts/browser-proof-*.test.mjs`, lint & typecheck, update ledger & `SECURITY.md`, commit & push ZK07 checkpoint.
