# GP-SYSTEM-INVARIANTS-A Status

- **Base (`origin/main`):** `b40f2eca49318539a3c118d5a5bc797d7bd08f25`
- **Branch:** `test/gp-system-invariants-a`
- **Draft PR:** [#925](https://github.com/djshellshoxxx/GhostPay/pull/925)
- **Worktree:** `/home/antigravity/worktrees/gp-system-invariants`
- **Scope:** Test-only and evidence-only preparation, independent system model, deterministic harness, regression/fuzz/stress/mutation suites, native browser setup, and compact Fable handoff. No production files, contracts, shared dependencies, or CI workflows modified.

States: `PASS`, `FAIL`, `BLOCKED`, `IN PROGRESS`, `NOT RUN`. A skipped required check is never a `PASS`.

| Milestone | State | Evidence |
|---|---|---|
| 1. Ownership reconciliation | PASS | `docs/ai/ACTIVE_WORK.md` claim (`31f1c9e`); PRs `#380,#885,#897,#898,#900,#907,#908,#914,#916,#918,#919,#920` reconciled read-only. |
| 2. Environment preparation | PASS (with recorded `BLOCKED_ENV_NO_FOUNDRY` and `#918` unmerged) | Node `v22.23.5`, npm `12.2.2`, TS `5.9.3`, Vitest `5.0.5`, fast-check `4.10.2`, Playwright `1.64.1`, ESLint `10.15.0`, Chromium `159.0.8154.6`, Firefox `159.0`, WebKit `27.2`; `npm ci`, `build:libs`, `npm ls --all --omit=dev`, web typecheck, Vitest smoke (14/14), ESLint smoke green. `anvil`/`forge`/`solc` and `packages/contracts/out` unavailable in VM; `#918` `packages/financial-oracle` unmerged on `origin/main`. |
| 3. Requirement inventory | PASS | `REQUIREMENTS.md` maps all 12 lifecycle stages (`SYS-01`..`SYS-12`) to specs, source lines, existing tests, peer owners, and missing coverage. |
| 4. Preliminary independent system model | NOT RUN | Planned next (`SYSTEM_MODEL.md`, `INVARIANTS.md`, `apps/web/src/test/system-invariants/model/**`). |
| 5. Deterministic test infrastructure | NOT RUN | Planned next (`apps/web/src/test/system-invariants/harness/**`). |
| 6. Initial regression suite | NOT RUN | Planned next (`apps/web/src/test/system-invariants/*.test.ts`). |
| 7. Fuzz & stress infrastructure + mutation | NOT RUN | Planned next (`*.nocov.test.ts`, `mutation.test.ts`, `scripts/qa/system-invariants/mutation.mjs`). |
| 8. Native browser & local contract setup | NOT RUN | Planned next (`apps/web/e2e/system-invariants.spec.ts`, `scripts/qa/system-invariants/{browser-matrix,anvil-probe}.mjs`). |
| 9. Fable handoff preparation | NOT RUN | Planned final (`FABLE_HANDOFF.md` + compact per-problem evidence bundles if escalation criteria met). |

## Verified Environment Inventory

| Component | Status | Observed Value / Command |
|---|---|---|
| Node.js / npm | PASS | `v22.23.5` / `12.2.2` |
| Lockfile / prod tree | PASS | `npm ci --no-audit --no-fund && npm run build:libs` exit 0; `npm ls --all --omit=dev` exit 0 |
| TypeScript | PASS | `5.9.3` (`npm run typecheck -w apps/web` exit 0) |
| Vitest | PASS | `5.0.5` (`14/14` baseline smoke in `3.20s`) |
| fast-check | PASS | `4.10.2` (pinned in `node_modules`) |
| ESLint | PASS | `10.15.0` (smoke check exit 0) |
| Playwright | PASS | `1.64.1` (default cache revisions `1248/1555/2370` absent; preinstalled `/opt/ms-playwright` binaries launch cleanly via `executablePath`) |
| Chromium | PASS | `159.0.8154.6` (`/opt/ms-playwright/chromium-1255/chrome-linux64/chrome`, supported via `GHOSTPAY_CHROMIUM`) |
| Firefox | PASS | `159.0` (`/opt/ms-playwright/firefox-1572/firefox/firefox`) |
| WebKit | PASS | `27.2` (`/opt/ms-playwright/webkit-2388/pw_run.sh`) |
| Foundry (`anvil`/`forge`/`cast`/`solc`) | BLOCKED (`BLOCKED_ENV_NO_FOUNDRY`) | Not installed on VM (`which` and filesystem search empty); `packages/contracts/out` absent. Real local-contract execution requires a Foundry-equipped runner (`foundry v1.8.5`, `solc 0.8.28`, per `.github/workflows/ci.yml`). |
| Financial Oracle (`#918`) | UNMERGED_PEER | `packages/financial-oracle` exists on open draft PR `#918` (`b1eb45bf`), not on `origin/main` `b40f2eca`. Interface contract (`router`, `sweep`, `decimal`, `ledger`) inspected read-only; arithmetic not duplicated. |
| VM Resources | RECORDED | Linux x86_64 (`6.18.65`), `2` vCPUs, `7.8 GiB` RAM (`7.2 GiB` available), `8.0 GiB` swap, `85 GiB` disk available. |
