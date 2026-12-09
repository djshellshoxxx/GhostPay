# Ownership card D / D1 — stress replay runner (recover #765 + #797)

- Group: D. Workers: D-impl (implementation), D-qa (independent QA, assigned after impl handoff). Coordinator: lead.
- Base: main `1366f40c47fc4d61b10b6eb48916d1d34b628e5f`. Branch: `minor/d1-stress-replay-20261209`.
- Donors (frozen, never edit): #765 head `b0a0ced51a`, #797 head `6b4b5eb98f` (branch `fix/stress-evidence-continuation-20261129`).
- Authorized files (new unless noted): `scripts/stress/**`, `scripts/tests/stress-replay-runner.test.mjs`,
  `scripts/tests/stress-browser-diagnostics.test.mjs`, `scripts/tests/stress-browser-launch.test.mjs`,
  `docs/handoffs/GP-MINOR-FEATURE-COMPLETION/D/**`, additive claim in `docs/ai/ACTIVE_WORK.md`.
- Prohibited: `package.json`, `package-lock.json`, `.github/**`, `apps/**`, `packages/**`, `scripts/agent/**`, anything
  carried by PRs #842/#906/#925/#937/#942.
- Acceptance: stress runner preserves per-run results incrementally and survives a crashed/killed run; diagnostics and
  result integrity per #797; secrets/paths redacted; replay args validated; test-first regressions with negative controls;
  `node --test scripts/tests/stress-*.test.mjs` passes; secret scan passes; no new dependency.
- Dependencies: none. Integration risk: low (new files only); duplicate carrier #842 must drop these files at its integration.
