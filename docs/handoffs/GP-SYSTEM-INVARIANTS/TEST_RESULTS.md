# GP-SYSTEM-INVARIANTS-A Test Results

All recorded commands below were originally executed against `cda525f713b22c4f71a7617716e2f7640ab2d9bc` (`origin/main` `b40f2eca`), with **WP-7 addendum results verified on branch `feat/wp7-system-invariants-model`** (branched from `origin/main` `b4e7ff157efadf82139ae7f6e8b4c522c96f2851`).

## Evidence Classification Legend

- **MODEL_ONLY:** Pure specification-derived model (`apps/web/src/test/system-invariants/model/**`, zero production imports).
- **MOCKED_INTEGRATION:** Real production modules under Vitest with synthetic deterministic RPC/wallet/storage/clock harnesses.
- **NATIVE_BROWSER:** Real headless browser engines (Chromium 159, Firefox 159, WebKit 27.2), real IndexedDB, real Web Locks, real `localStorage` + `StorageEvent`, real Web Crypto AES-256-GCM, real file download/import, mocked JSON-RPC + EIP-6963 wallet.
- **LOCAL_CONTRACT_ANVIL:** Real Foundry Anvil + compiled Solidity contracts (`BLOCKED_ENV_NO_FOUNDRY` in this VM; `packages/confidential-contracts` Hardhat/Solc `0.8.28` runs separately).

## Static, Build, Security & Scope Qualification

| Check | Command | Exit | Observed Result |
|---|---|---|---|
| Dependencies & libs | `npm ci --ignore-scripts && npm run build:libs` | 0 | All workspace libraries built cleanly; lockfile untouched. |
| Production dep tree | `npm ls --all --omit=dev > /dev/null` | 0 | Clean production dependency graph (baseline `cda525f7`). |
| TypeScript strict check | `npm run typecheck -w apps/web` | 0 | `tsc -p tsconfig.json --noEmit` 0 errors (`exactOptionalPropertyTypes: true`). |
| Production build + bundle scan | `npm run build -w apps/web` | 0 | `vite build` (`3.30s`, 21 files) + `scan-bundle.mjs` PASS (`no dynamic code, unexpected origins, source maps, or loose deployment JSON`). |
| Production dist leak check | `(! rg -q "system-invariants\|FABLE_REVIEW_REQUIRED\|DeterministicScheduler" apps/web/dist/)` | 0 | `DIST_CLEAN=OK` (zero test harness or model artifacts in `apps/web/dist/`). |
| Scoped ESLint (WP-7) | `npx --workspace apps/web eslint src/test/system-invariants/` | 0 | 0 errors, 0 warnings across `src/test/system-invariants/` (full `apps/web` lint previously 0 on `cda525f7`). |
| Workspace package map & tx.origin | `node scripts/agent/package-map.mjs --check && npm run ci:check-tx-origin` | 0 | `PACKAGE_MAP.md is current`; `OK: no tx.origin in 40 Solidity source file(s).` |
| Deployments validation | `npm run validate:deployments -w apps/web` | 0 | `deployments/: ok` (baseline `cda525f7`). |
| Secret scan | `bash scripts/scan-secrets.sh` | 0 | `OK: no committed env files or key material found.` |

## New `GP-SYSTEM-INVARIANTS` Suites (WP-7 Updated Counts + `cda525f7` Browser Matrix)

| Evidence Class | Suite / Command | Exit | Counts & Timing |
|---|---|---|---|
| `MODEL_ONLY` + `MOCKED_INTEGRATION` | `npx --workspace apps/web vitest run src/test/system-invariants/` | 0 | **7 files, 60/60 passed (`7.70s`)**: `model.test.ts` (6/6, `19ms`), `isolation.test.ts` (3/3, `35ms`), `harness.test.ts` (7/7, `15ms`), `lifecycle.regressions.test.ts` (13/13, `1,953ms`), `interleavings.test.ts` (12/12, `677ms`, incl. `+60s` quote boundary sibling), `attemptStatus.differential.test.ts` (1/1, `221ms`, exhaustive `repl.length <= 2` oracle), `mutation.test.ts` (18/18, `24ms`). |
| `MODEL_ONLY` + `MOCKED_INTEGRATION` (Fuzz + Stress) | `GP_FUZZ_SCALE=10 npx --workspace apps/web vitest run --config vitest.nocov.config.ts src/test/system-invariants/` | 0 | **2 files, 10/10 passed (`9.10s`)**: expanded `lifecycle.fuzz.nocov.test.ts` (6/6, `4,212ms`) + `lifecycle.stress.nocov.test.ts` (4/4, `2,769ms`, `12,500` deterministic ops), 0 failures. |
| `MODEL_ONLY` (Mutation Runner) | `node scripts/qa/system-invariants/mutation.mjs` | 0 | **`17/17` critical guard mutants killed (`100%`, `886ms`, 0 survived)**. |
| `NATIVE_BROWSER` (3-Engine Matrix, `cda525f7`) | `node scripts/qa/system-invariants/browser-matrix.mjs` | 0 | **`3/3` engines PASS**: Chromium `159.0.8154.6`, Firefox `159.0`, WebKit `27.2` — real IndexedDB cross-tab, Web Locks cross-tab serialization, `StorageEvent` cross-tab, Web Crypto AES-256-GCM, `0` off-origin requests. |
| `NATIVE_BROWSER` (Playwright E2E — `full`) | `GHOSTPAY_CHROMIUM=/opt/ms-playwright/chromium-1255/chrome-linux64/chrome npx --workspace apps/web playwright test e2e/system-invariants.spec.ts --project=desktop --reporter=list` | 0 | **`4/4` passed (`1.5m` incl. build+preview)**: `B1` real IDB vault reload (`5.1s`), `B2` keystore download + fresh-profile import (`4.6s`), `B3` 2-tab cross-tab durable attempt block + reload (`21.0s`), `B4` wallet disclosure cancel before broadcast (`2.8s`). |
| `NATIVE_BROWSER` (Playwright E2E — `lean`, post-merge `e0ddf759`) | `GHOSTPAY_LOCAL_BUILD_PROFILE=lean GHOSTPAY_CHROMIUM=/opt/ms-playwright/chromium-1255/chrome-linux64/chrome npx --workspace apps/web playwright test e2e/system-invariants.spec.ts --project=desktop --reporter=list` | 0 | **`4/4` passed (`1.6m` incl. lean build+preview)**: `B1` (`5.5s`), `B2` (`4.7s`), `B3` (`21.0s`), `B4` (`2.8s`); post-merge Vitest `51/51` (`7.89s`) + fuzz/stress `10/10` (`10.49s`) + build + `scan-bundle.mjs` also re-verified green on `3de3cd4a`. |
| `LOCAL_CONTRACT_ANVIL` | `node scripts/qa/system-invariants/anvil-probe.mjs` | 0 (probe) | Status **`BLOCKED_ENV_NO_FOUNDRY`**: `anvil`, `forge`, `solc`, `packages/contracts/out` absent in VM. Not counted as PASS. |

## Seeded Fuzz Campaigns (`GP_FUZZ_SCALE=10`, `0` Failures, `0` Shrunk Counterexamples)

| Campaign | Seed | Runs (`10x`) | Domain | Elapsed |
|---|---|---|---|---|
| `F1` | `0x51570001` | `3,000` (5–45 actions/run) | Independent model lifecycle command sequences (all 20 invariants `INV-01`..`INV-20`) | `498ms` |
| `F2` | `0x51570002` | `2,000` (4–25 ops/run) | Real `WalletDisclosureController` authorization, dual-clock regression, expiry, abort, revoke | `360ms` |
| `F3` | `0x51570003` | `2,500` (5–30 ops/run) | Real `duplicateAttemptJournal` uniqueness, hash immutability, rollback, quota faults | `2,188ms` |
| `F4` | `0x51570004` | `2,000` (2–10 locks/run) | `DeterministicScheduler` shuffled/duplicated `StorageEvent` delivery + `sweepAttemptJournal` | `756ms` |
| `F5` | `0x51570005` | `4,000` (1–8 obs/run) | Real `proposeInvoiceMatch` 1:1 reservation, exact net matching, expiry/reorg exclusion | `<250ms` |
| `F6` | `0x51570006` | `5,000` | Cross-feature financial conservation (`routerSplit`/`grossForNet` across dust, ordinary, near-`MAX_ROUTER_GROSS`; `#918` compatible) | `<250ms` |

## Bounded Stress Campaigns (`12,500` Total Ops, `0` Failures)

| Campaign | Seed / Bounds | Ops | Target |
|---|---|---|---|
| `S1` | `0x57120001` | `10,000` (incl. `>500` crashes) | Independent model lifecycle + crash/restart stress (0 invariant violations) |
| `S2` | Deterministic | `1,000` (128-cap + churn) | Real `duplicateAttemptJournal` + `withAttemptJournal` Web Lock contention & 128-record cap |
| `S3` | Deterministic | `500` (64-cap + corruption) | Real multi-tab `sweepAttemptJournal` writes/resolutions + corrupt-journal fail-closed |
| `S4` | Deterministic | `1,000` (50 unique invoices) | Real `proposeInvoiceMatch` strict 1:1 reservation (`exactMatches === 50`) |

## Reused Existing Lifecycle Suites Verified

| Command | Exit | Observed Result |
|---|---|---|
| `npx --workspace apps/web vitest run src/lib/duplicateAttemptJournal.test.ts src/lib/attemptStatus.test.ts src/lib/walletDisclosure.test.ts src/lib/sweepAttemptJournal.test.ts src/lib/reconciliationMatch.test.ts src/lib/receipts.test.ts src/lib/appLock.test.ts src/lib/transactionOutcome.test.ts` | 0 | **8 files, 169/169 passed (`11.28s`)**: `attemptStatus` (45), `sweepAttemptJournal` (50), `walletDisclosure` (25), `transactionOutcome` (12), `reconciliationMatch` (17), `receipts` (11), `duplicateAttemptJournal` (7), `appLock` (2). |
| Partial `npm test -w apps/web` (canceled after 5 min on 2-vCPU VM due to 377-file v8-coverage runtime) | Canceled | First 3 heavy suites completed cleanly before cancellation: `scanClient.test.ts` (94/94), `Pay.test.tsx` (67/67), `payExec.test.ts` (72/72) = **233/233 passed**. Full 377-file `--coverage` suite deferred to GitHub Actions CI on PR `#925`. |
