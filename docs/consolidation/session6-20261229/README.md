# Session 6 ledger, 2026-12-29

Record of the Session 6 (S6) consolidation lane. This is a record branch with no pull request, like `ledger/session1-20261228` and `ledger/session2-20261229`. Only S1 merges to main. S6 pushes `claude/*` branches only and does not write to pull requests or issues.

| File | Content |
|---|---|
| `README.md` | S6 branches, the combined branch, checks with counts, merge status against batch B, the batch B CI watch and open decisions |
| `reviews.md` | Independent review of the unbatched PRs #1289, #1290 and #1291, with S6 fix branches |

## Combined branch `claude/s6-batch-1229`

- Base: main `6deec10b0d89909f70e57fc72a2728a711217a92`.
- Each branch was added with `git merge --no-ff` (committer `Claude S6 <noreply@anthropic.com>`). History is only appended: no rebase and no force-push.
- Every merge conflicted only in `docs/ai/ACTIVE_WORK.md`. The conflicts were resolved by keeping both appended claims.

| # | Branch | Head merged | Claim | What it fixes | Merge commit |
|---|---|---|---|---|---|
| 1 | `claude/s6-relayer-fee-floor-1229` | `f03d76990` | GP-1229-S6-RELAYERFEE | Relayer quotes, cost checks, budget and loss reservations and settlement include the OP Stack L1 data fee and the Jovian operator fee. An unreadable fee is refused. The same order gets 409 `nonce_used` while its earlier transaction is unmined. Port of donor commits from #906. | `95e9024c1` |
| 2 | `claude/s6-wallet-add-chain-1229` | `91af062b3` | GP-1229-S6-ADDCHAIN | When a wallet refuses `wallet_switchEthereumChain` with 4902 for a bundled testnet, the message names the network and chain ID and asks the payer to add it and reconnect. No add-chain request is sent. | `1c04ece9c` |
| 3 | `claude/s6-print-qr-css-1229` | `516ec2b84` | GP-1229-S6-PRINTQR | Printed bill totals, memo and notes are styled; the full-screen QR fits; the payersSee hint subject is fixed in 4 locales. | `e3307ca9f` |
| 4 | `claude/s6-sweep-record-backup-1229` | `357796792` | GP-1229-S6-SWEEPBACKUP | Pending sweep records can be exported and restored as an encrypted file (`sweepJournalBackup.ts`, `SweepAttemptsBackup.tsx`). | `d3e318d98` |
| 5 | `claude/s6-sellerkeys-ux-1229` | `25f712455` | GP-1229-S6-SELLERKEYS-UX | A missing spending or viewing hex key is refused at its field. Unlock and delete refusals are shown at their forms. The smaller-codes checkbox uses the 44 px `.check` row. | `d6cd24958` |
| 6 | `claude/s6-sweep-record-backup-1229` (fast-forward) | `9b4473c6c` | GP-1229-S6-SWEEPBACKUP | Adds the missing-sweep-journal and unreadable-sweep-journal backup blockers, a sweep gate for temporary (tor-ephemeral) sessions, and `readJournalCopies(key = SNAPSHOT)`. | `e5936de47` |
| 7 | `claude/s6-small-fixes-1229` | `b61e865cc` | GP-1229-S6-SMALLFIXES (no ACTIVE_WORK entry on the branch) | The dev server strips the multi-line CSP meta (one `vite.config.ts` line plus `devServerCsp.test.ts`). Status lines in the CORE_BETA tracker are updated. | `3c2346e1a` |
| 8 | `claude/s6-shell-mobile-layout-1229` | `b91119754` | GP-1229-S6-SHELL-LAYOUT | Compact shell header and a one-row desktop nav (lean). The route status is cleared on a view change or a new invoice fragment. | `bf5fb9e96` |

Short independent reviews of the S6 branches:
- **5 SELLERKEYS-UX**: no finding. Missing hex keys are refused before `importSession`. Typed keys stay only while the other field is still empty, and `forgetTyped` and closing the details panel still clear them. `.checkbox` had no CSS rule; `.check` is the 44 px row in `app.css:229`. The unlock and delete outcomes render inside their own forms, and a changed vault still reports at the top.
- **4/6 SWEEPBACKUP**, Info, accepted and not being fixed: `sweepAttemptStore.ts:257-268` `mergeRestored` ends with `return file`. A pending relayer-order lock from a file can therefore replace a local mined direct record (lower-nonce direct records excepted). The code comment says this is accepted, because the address stays blocked until a status check.
- **7 SMALLFIXES**: no finding.
  - The change affects the dev server only (`apply: 'serve'`). `[^>]*` is safe because the policy has no `>`.
  - The tracker cites `5054ecdd9`, which is in main, and `verifyManifestState` exists in `manifest.ts`. The cited e2e specs exist.
  - Note for S1: S2-CITIME also edits `vite.config.ts`; this branch changes one line there.
- **8 SHELL-LAYOUT**: no blocking finding.
  - `AppShell.tsx:159-165` resets `live` during render when `selectedView` changes. This is React's documented pattern for adjusting state on a prop change, and a lock keeps its message because only the displayed view changes.
  - The e2e test is stricter, not weaker: a lean desktop has at most 1 nav row (was 2), and a new bound limits the height of the compact grid.
  - FYI: desktop nav labels lose `font-size-md`, so they shrink from 16 to 14 px. Targets stay 44 px.

## Checks on the combined branch

Local runs: Node v22.24.0, `npm ci --no-audit --no-fund --ignore-scripts` (724 packages), `node scripts/agent/affected.mjs --prepare apps/web apps/relayer` (19 prerequisites). Coverage is off except relayer `npm run test`, whose script runs `vitest run --coverage`. Every run started with a clean worktree at the head named in the column.

| Check | `1c04ece9c` (1-2) | `e3307ca9f` (+3) | `d3e318d98` (+4) | `d6cd24958` (+5) | `3c2346e1a` (+6, 7) | `bf5fb9e96` (+8) |
|---|---|---|---|---|---|---|
| relayer `npm run typecheck` | 0 | 0 | 0 | 0 | 0 | R6 |
| relayer `npm run lint` | 0 | 0 | 0 | 0 | 0 | R6 |
| relayer `npm run test` (547 pass, 5 skip: `e2e.anvil.test.ts` without anvil; files 21 pass, 1 skip; coverage 96.67 / 92.32 / 97.89 / 98.7) | same | same | same | same | same | R6 |
| web `npm run typecheck` | 0 | 0 | 0 | 0 | 0 | R6 |
| `vitest run src/lib/wallet.test.ts src/lib/walletDiscovery.hardening.test.ts` | 113/113 | 113/113 | 113/113 | 113/113 | 113/113 | R6 |
| `vitest run src/i18n/sellerKeysPayersSee.test.ts src/components/PrintableBill` | n/a | 11/11 (2 files) | 11/11 | 11/11 | 11/11 | R6 |
| `vitest run src/lib/sweepJournalBackup.test.ts src/components/SweepAttemptsBackup.test.tsx src/lib/backupInventory src/lib/sweepAttemptStore` | n/a | n/a | 150/150 (9 files) | 150/150 | n/a | n/a |
| same plus `src/components/BackupInventory src/lib/attemptJournal src/lib/sweepAttempt` | n/a | n/a | n/a | n/a | 262/262 (15 files) | R6 |
| `vitest run src/devServerCsp.test.ts src/privacyInvariants` | n/a | n/a | n/a | n/a | 35/35 (2 files) | R6 |
| `vitest run src/views/SellerKeys` | n/a | n/a | n/a | 113/113 (11 files) | 113/113 | R6 |
| `eslint` on SellerKeys.tsx, its 2 tests and securityKeys.ts | n/a | n/a | n/a | clean | clean | R6 |
| `vitest run src/AppShell` and `eslint` on AppShell.tsx, its new test and ux-home-layout.spec.ts | n/a | n/a | n/a | n/a | n/a | R6 |
| `node tools/offline-recovery/test.mjs` | n/a | n/a | 28/28 | 28/28 | 28/28 | R6 |
| `node scripts/i18n/check.mjs` | 4 catalogs, 0 errors, 1373 warnings | same | same | same | same | R6 |
| `bash scripts/scan-secrets.sh` | OK | OK | OK | OK | OK | R6 |
| `node scripts/agent/package-map.mjs --check` | current | current | current | current | current | R6 |
| `git diff --check origin/main HEAD` | clean | clean | clean | clean | clean | R6 |

R6 means the run is still in progress. Pushed heads: `1c04ece9c`, `d3e318d98`, `d6cd24958` and `3c2346e1a`. `e3307ca9f` was pushed only as part of `d3e318d98`. `bf5fb9e96` will be pushed once R6 is green.

Not run locally: the Playwright e2e specs (`print-targets.spec.ts`, `qr-large-fit.spec.ts`), anvil e2e, web coverage thresholds and full workspace suites. S1's batch CI remains the gate.

## Merge status against batch B

`git merge-tree --write-tree origin/integration/s1-batch-b-1229 claude/s6-batch-1229` with batch B at `e58f3e7f2`: only `docs/ai/ACTIVE_WORK.md` conflicts (append-only claims; keep both), both at S6 `1c04ece9c` and at `3c2346e1a`. Code files merge automatically. Main is still `6deec10b0`.

Not in the main-based batch: `sweep-fee-churn` is stacked on S2's `fix/sweep-fee-review-1229`, so it is recorded here only.

## Fix branches from the reviews (see `reviews.md`)

| Branch | Head | Parent (PR head) | Content |
|---|---|---|---|
| `claude/s6-fix-pr1290-1229` | `effcd435f` | #1290 `da95ec9ca` | Test-only fixes. chain-adapters typecheck passes; 258/258 web and 49/49 chain-adapters tests pass. The gas-floor finding stays open. |
| `claude/s6-fix-pr1291-1229` | `88187024a` | #1291 `1ef087cba` | Restores the anchored reader alias and fixes the lock test's types and lint. The reader build passes 1/1 and offline-recovery 28/28. |

## Batch B watch: #1284, `integration/s1-batch-b-1229` `e58f3e7f2`

Snapshot about 13:33 UTC, `pull_request_read get_check_runs`: 45 check runs. 39 success, 3 skipped, 1 neutral, 1 failure, 1 cancelled. Commit status: `security/snyk` success.
- `ts-test (web)` was **cancelled** after running 12:53:51 to 13:24:08 (30 min 17 s), at the job's 30-minute `timeout-minutes` limit (`ci.yml` ts-test). This is the known time limit, not a code failure. The job runs `npm test -w apps/web` with coverage and anvil.
- `typescript` **failed** 13:31:56 to 13:31:59. It is the aggregate required check (`ci.yml:228-240`) and fails whenever a needed job ends in anything other than success or skipped. Its only cause is the cancelled `ts-test (web)`.
- Every other job is green, including all `ts-test` shards except web, ts-typecheck, ts-lint, ts-check, ts-test-relayer, contracts, e2e (full and lean), the Pages build, Tor Browser and CLI on macOS, Ubuntu and Windows.
- No failing test was reported, so there was nothing to reproduce and no `claude/s6-fix-batchb-1229` branch was created. The batch B web suite has no completed CI run; S1 needs a passing `ts-test (web)` rerun or local evidence.

## Open decisions

| Id | State | Summary | Evidence |
|---|---|---|---|
| GP-1229-S6-VAULTMISMATCH | Blocked on owner | R-1 from the sec-recovery audit: `keyVault.ts:447-462` refuses every sweep when the saved vault holds seller A's keys and seller B's keys are loaded. Deleting A's vault is the only way out and needs no passphrase. R-1 raises GP-PAGES-05 again, which is recorded as "Decided (do not reopen)" in `docs/pages/RELEASE_MATRIX.md:64` and `docs/handoffs/GITHUB_PAGES_CONTINUATION_PROMPT.md:49-53` (audit 24 L1-02). Options: A, keep and close as a duplicate; B, owner reopens GP-PAGES-05; C, leave open (current choice). Nothing has changed. | `/workspace/s6/owner-decisions-r1.md` (pin `6deec10b0`) |
| #1290 ERC-20 gas floor | Author or S1 | The 21 000 floor is below the intrinsic gas of the transfer calldata. Either refuse before signing (needs a catalog key) or drop the clamp. | `reviews.md` |
