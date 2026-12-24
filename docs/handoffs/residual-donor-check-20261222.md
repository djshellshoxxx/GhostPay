# Residual donor check: #947, #940, #885, #847 (2026-12-22)

Worker: Claude Code session on `claude/exciting-knuth-eqlwae`. Tree base: #1039 head `ad494a7dd` (identical tree at `861cde903`). Docs only. No product source, test, workflow, contract or stopped-product file changed.

## Why

The swarm ledger (`docs/ai/swarm-20261221.md`) left four donor PRs unchecked for functional gaps on the #1033 line: #947 (sweep journal store), #940 (c08 discovery and CLI scan), #885 and #847 (wallet authorization, pay bug hunt). An earlier attempt at the three e2e cases (draft PR #1072, closed) duplicated the swarm's `03fe73464` and was dropped.

## Method

For each donor PR, `gh api` diff, then `git apply --check` of every non-test, non-locale source file hunk against this tree: reverse-applies cleanly means the change is already here; forward-applies cleanly means it is missing; neither means the file differs from the donor's base (a refactor or a different shape, not proof of a gap). Presence of donor files was also checked directly.

## Results

| Donor | Result |
| --- | --- |
| #947 | `apps/web/src/lib/sweepAttemptStore.ts` (562 lines), `state.sweep.multitab.test.ts`, `Sweep.wp1.test.tsx` and `e2e/sweep-two-page.spec.ts` are on this tree. Covered. The register row REC-P1-03 and `docs/ai/HANDOFF.md` still say "no Web Locks"; that wording is stale against `sweepAttemptStore.ts` (not edited by this check; both were corrected in the batch that landed it). |
| #940 | Web (`matchCover`, `scanCursorSlot`, `scanMatches`) and chain-adapters (`deepscan`, `verify`) hunks are integrated. CLI `scan.ts` has the same protections in another shape: `matchesCheckpoint` compares block number and lowercase hash on both providers, and the `--out` collision check exists. `scanSpam.ts` and `scan-report.ts` differ from the donor base. The donor's CLI test file `packages/cli/src/c08.scanDiscovery.test.ts` is not on this tree. |
| #885 | `approvalGeneration`, `errors`, `transactionOutcome` integrated. `payExec.ts`, `Pay.tsx`, `pay.ts`, `txGuard.ts` differ from the donor base; `e2e/c06-wallet-authorization.spec.ts` passed on #1033. |
| #847 | `errors`, `pay.ts`, `ux-core/errors.ts` integrated. `payExec.ts`, `Pay.tsx`, `settings.ts`, `rpc.ts`, `fetchTransport.ts`, `help.html` differ from the donor base. `apps/relayer/src/config.ts` (1 line) is missing; the relayer is outside the no-backend beta. |

## Not verified

The "differs" files were not read line by line against the donor, so this note does not prove them equivalent. The #1033 disposition ledger lists all four as `partially-recovered`. No test was run for this note.

## Next

- A reader with time can port the donor's CLI scan test (#940) against `packages/cli/src/commands/scan.ts` as a regression check; it needs no source change if it passes.
- Owner blockers from the swarm ledger are unchanged: hosted CI billing, branch protection on the current plan, the #819 Mythril gate, #1037/#1038.
