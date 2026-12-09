# GP-SYSTEM-INVARIANTS-A Next Steps

1. Implement preliminary independent system model (`SYSTEM_MODEL.md`, `INVARIANTS.md`, `apps/web/src/test/system-invariants/model/**`) and checkpoint to GitHub.
2. Implement deterministic async/clock/multi-tab/fault/crash test harness (`apps/web/src/test/system-invariants/harness/**`) and checkpoint to GitHub.
3. Implement preliminary regression, isolation, and interleaving suites (`apps/web/src/test/system-invariants/*.test.ts`), reproduce candidate findings, and checkpoint to GitHub.
4. Implement deterministic seeded fuzz (`lifecycle.fuzz.nocov.test.ts`), stress (`lifecycle.stress.nocov.test.ts`), and guard-mutation testing (`mutation.test.ts`, `scripts/qa/system-invariants/mutation.mjs`) and checkpoint to GitHub.
5. Implement native browser Playwright qualification (`apps/web/e2e/system-invariants.spec.ts`, `scripts/qa/system-invariants/{browser-matrix,anvil-probe}.mjs`), run against Chromium/Firefox/WebKit, and checkpoint to GitHub.
6. Run full verification (`typecheck`, `lint`, Vitest coverage + nocov, `npm run build` + bundle scan, secret scan), refresh `verification.json`, and produce compact `FABLE_HANDOFF.md` + per-problem evidence bundles only for problems meeting escalation criteria.
