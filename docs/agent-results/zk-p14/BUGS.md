# GhostPay P14 ZK Shielded Payments — Bug Log

| Bug ID | Component | Severity | Reproduction / Root Cause | Fix Commit | Regression Test | Disposition |
|---|---|---|---|---|---|---|
| `BASE-00` | `ZK01` | Info | Baseline suites on `origin/main` `c421830a` clean (zero unexpected failures); 6 pre-existing P14 donor hardening gaps queued into `ZK03`–`ZK13` (tracked in `SECURITY.md`) | — | Baseline suites in `TEST_RESULTS.md` | Tracked |
| `BUG-ZK02-01` | `ZK02` | Medium | `poseidonT2(a)`, `poseidonT3(a,b)`, `poseidonT4(a,b,c)` in `packages/pool-sdk/src/poseidon.ts` omitted `assertField` bounds, allowing `poseidon-lite` to silently reduce `-1n` or `>= SNARK_SCALAR_FIELD` mod `P` (e.g., `poseidonT2(P) === poseidonT2(0n)`) | Fixed in ZK02 commit (`poseidon.ts`) | `packages/pool-sdk/src/commitment-nullifier.test.ts` | Fixed & Verified |
