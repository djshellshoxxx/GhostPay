# GP-SYSTEM-INVARIANTS-A Status

- **Original Baseline (`origin/main`):** `e0ddf7598fdadd266a674d96f9126107174cbea1` (`test/gp-system-invariants-a` / PR `#925`, later merged to `main`)
- **WP-7 Branch (`origin/main` base):** `feat/wp7-system-invariants-model` (base `b4e7ff157efadf82139ae7f6e8b4c522c96f2851`)
- **Prior Checkpoint SHA:** `cda525f713b22c4f71a7617716e2f7640ab2d9bc`
- **Scope:** Test-only and evidence-only preparation, independent system model (`MR-01`..`MR-16`), deterministic harness, differential oracle (`attemptStatus.differential.test.ts`), regression/fuzz/stress/mutation suites, and handoff sync. Zero production files, contracts, shared dependencies, or CI workflows modified.

States: `PASS`, `FAIL`, `BLOCKED`, `IN PROGRESS`, `NOT RUN`. A skipped required check is never a `PASS`.

| Milestone | State | Evidence |
|---|---|---|
| 1. Ownership reconciliation | PASS | `docs/ai/ACTIVE_WORK.md` claims (`GP-SYSTEM-INVARIANTS-A` merged via PR `#925`; `GP-SYSTEM-INVARIANTS-WP7` claimed for Antigravity before WP-7 edits). `INV-C07` lines untouched (owned by PR `#964`). |
| 2. Environment preparation | PASS (with recorded `BLOCKED_ENV_NO_FOUNDRY` and `#918` unmerged) | Node `v22.23.5`, TS `5.9.3`, Vitest `5.0.5`, fast-check `4.10.2`, Playwright `1.64.1`, ESLint `10.15.0`; `npm ci`, `build:libs`, `typecheck`, `eslint src/test/system-invariants/`, `build` + `scan-bundle.mjs`, `package-map --check`, `scan-secrets.sh`, `ci:check-tx-origin` green. |
| 3. Requirement inventory | PASS | `REQUIREMENTS.md` (`b0fe855`) maps all 12 lifecycle stages (`SYS-01`..`SYS-12`) to specs, source lines, existing tests, peer owners, and missing coverage. |
| 4. Independent system model (`MR-01`..`MR-16`) | PASS | `SYSTEM_MODEL.md`, `INVARIANTS.md`, `apps/web/src/test/system-invariants/model/**`; zero production imports (`isolation.test.ts` 3/3), `INV-01`..`INV-20`, `FABLE-INV-01`..`FABLE-INV-06` updated for `FABLE_RESOLUTION.md`, 17 mutation toggles (`model.test.ts` 6/6). |
| 5. Deterministic test infrastructure | PASS | `apps/web/src/test/system-invariants/harness/{scheduler,clock,faults,multiTab,fixtures,oracleBridge,index}.ts`; `harness.test.ts` 7/7 PASS; verified excluded from `apps/web/dist/`. |
| 6. Initial regression & interleaving suite | PASS | `lifecycle.regressions.test.ts` 13/13 + `interleavings.test.ts` 12/12 (incl. additive `+60s` quote boundary sibling; `INV-C07` left untouched for `#964`) + `attemptStatus.differential.test.ts` 1/1 (`repl.length <= 2` exhaustive differential oracle). |
| 7. Fuzz, stress & mutation testing | PASS | `GP_FUZZ_SCALE=10`: expanded `lifecycle.fuzz.nocov.test.ts` 6/6 + `lifecycle.stress.nocov.test.ts` 4/4 (`12,500` deterministic ops, 0 failures), `mutation.test.ts` 18/18 & `mutation.mjs` `17/17` critical guard mutants killed (`100%`, `886ms`). |
| 8. Native browser qualification (`cda525f7`) | PASS | `browser-matrix.mjs` 3/3 engines PASS (Chromium `159.0.8154.6`, Firefox `159.0`, WebKit `27.2`); Playwright `e2e/system-invariants.spec.ts` `--project=desktop` 4/4 PASS on `full` and `lean`. |
| 9. Local contract (Anvil) execution | BLOCKED (`BLOCKED_ENV_NO_FOUNDRY`) | `scripts/qa/system-invariants/anvil-probe.mjs` verified `anvil`/`forge` absent in this VM (note: `packages/confidential-contracts` Hardhat + `solc 0.8.28` runs independently). |
| 10. Fable handoff & WP-7 sync | PASS | `FABLE_HANDOFF.md`, `FABLE_RESOLUTION.md`, and synced `SYSTEM_MODEL.md`/`INVARIANTS.md`/`FINDINGS.md`/`TEST_RESULTS.md`/`WORKER_LEDGER.md` reflect `MR-01`..`MR-16` and live WP-1..WP-6 pending state. |

## Verified Environment Inventory

| Component | Status | Observed Value / Command |
|---|---|---|
| Node.js / npm | PASS | `v22.23.5` / `12.2.2` |
| Lockfile / prod tree | PASS | `npm ci --no-audit --no-fund && npm run build:libs` exit 0; `npm ls --all --omit=dev` exit 0 |
| TypeScript | PASS | `5.9.3` (`npm run typecheck -w apps/web` exit 0) |
| Web production build + bundle scan | PASS | `npm run build -w apps/web` exit 0 (`4.09s`, 21 files); `scan-bundle.mjs` PASS; `rg` confirmed 0 harness/model leaks in `apps/web/dist/` |
| ESLint | PASS | `10.15.0` (`npm run lint -w apps/web` across all `src` & `e2e` exit 0) |
| Deployments validation | PASS | `npm run validate:deployments -w apps/web` exit 0 (`deployments/: ok`) |
| Secret scan | PASS | `bash scripts/scan-secrets.sh` exit 0 (`OK: no committed env files or key material found.`) |
| Vitest / fast-check | PASS | `5.0.5` / `4.10.2` (61/61 new tests + 402/402 targeted reused lifecycle tests PASS) |
| Playwright | PASS | `1.64.1` (default cache revisions `1248/1555/2370` absent; preinstalled `/opt/ms-playwright` binaries verified across all 3 engines) |
| Chromium / Firefox / WebKit | PASS | Chromium `159.0.8154.6` (`/opt/ms-playwright/chromium-1255/chrome-linux64/chrome`), Firefox `159.0` (`/opt/ms-playwright/firefox-1572/firefox/firefox`), WebKit `27.2` (`/opt/ms-playwright/webkit-2388/pw_run.sh`) |
| Foundry (`anvil`/`forge`/`cast`/`solc`) | BLOCKED (`BLOCKED_ENV_NO_FOUNDRY`) | Absent in VM; `packages/contracts/out` absent. |
| Financial Oracle (`#918`) | UNMERGED_PEER | Open draft PR `#918` (`b1eb45bf`), unmerged on `origin/main` `b40f2eca`; arithmetic not duplicated; interface-compatible bridge in `harness/oracleBridge.ts`. |
| VM Resources | RECORDED | Linux x86_64 (`6.18.65`), `2` vCPUs, `7.8 GiB` RAM, `8.0 GiB` swap, `85 GiB` disk available. |
