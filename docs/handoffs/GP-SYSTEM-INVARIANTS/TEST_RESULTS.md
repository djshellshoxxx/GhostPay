# GP-SYSTEM-INVARIANTS-A Test Results

All recorded commands were executed verbatim in `/home/antigravity/worktrees/gp-system-invariants`.

## Environment & Baseline Verification (2026-12-09 UTC)

| Check | Command | Exit | Observed Result |
|---|---|---|---|
| Dependencies & libs | `npm ci --no-audit --no-fund && npm run build:libs` | 0 | All workspace libraries built cleanly; lockfile untouched (`git diff --stat` empty). |
| Production dep tree | `npm ls --all --omit=dev > /dev/null` | 0 | `npm ls prod: OK`. |
| Web typecheck | `npm run typecheck -w apps/web` | 0 | `tsc -p tsconfig.json --noEmit` clean. |
| Vitest smoke | `npx --workspace apps/web vitest run src/lib/appLock.test.ts src/lib/transactionOutcome.test.ts` | 0 | 2 files, 14 passed, 0 failed (`3.20s`). |
| ESLint smoke | `npx --workspace apps/web eslint --config ../../eslint.config.js src/lib/appLock.test.ts` | 0 | 0 errors, 0 warnings. |
| Browser engines probe | Explicit `executablePath` launch via `@playwright/test` (`1.64.1`) | 0 | Chromium `159.0.8154.6` OK; Firefox `159.0` OK; WebKit `27.2` OK. |
| Foundry / Anvil probe | `which anvil forge cast solc` & `ls packages/contracts/out` | N/A | Absent in VM (`BLOCKED_ENV_NO_FOUNDRY`). |

(Subsequent regression, fuzz, stress, mutation, native browser, and final CI-parity suites will be appended as executed.)
