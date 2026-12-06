# GhostPay parallel run: essential fixes + branch consolidation (2026-12-06)

For the lead worker. Basis: [AI-assisted audit](../../audits/ai-assisted-code-audit-20261206.md) (PR #867) and
[branch inventory](branch-inventory-20261206.tsv). Re-verify every fact against current `main` before acting.

## How lead runs this

- Lead model: Fable (else Opus). Lead plans, spawns, reviews, integrates. Lead writes no feature code.
- Spawn each worker with `create_session`, `model` as listed, `prompt` = **SHARED PREFIX** below, unchanged and first
  (identical prefix across workers = prompt-cache hit), then that worker's block. Do not edit the prefix per worker.
- At most 6 write-workers at once (CI cost, merge conflicts). Read-only workers do not count. Start Tier A, then Tier B.
- Every worker: own branch `claude/<topic>-<unixtime>` off current `main`, claim in `docs/ai/ACTIVE_WORK.md`, small
  commits, push, **draft** PR, subscribe to its PR. No worker merges. Only a human approves and merges.
- Lead collects each worker's 15-line report, fills the ledger `docs/audits/branch-consolidation-ledger-20261206.md`,
  checks no two PRs touch the same file, then runs the full gate once on the integrated result.

## Model routing

| Work | Model | Why |
|---|---|---|
| Payment integrity, signing, CSP, crypto, hard design | Opus (Fable if free) | Security reasoning; wrong answer is costly |
| Bounded code or test fixes, branch triage with judgement | Sonnet | Good code, cheaper, fast |
| Docs, version strings, table building, mechanical checks | Haiku | Cheap, no deep reasoning needed |

---

## SHARED PREFIX (paste first, unchanged)

```
GhostPay worker. Caveman talk: short plain words, no fluff. Normal words only for security rules and numbers.
READ FIRST, in order, skip nothing: AGENTS.md, docs/ai/WORKFLOW.md, docs/ai/STOP_WORK_20261125.md,
docs/audits/ai-assisted-code-audit-20261206.md. Load skill ghostpay-security-invariants for any change to
contracts, crypto, keys, signing, scanning, relayer, CI, deps or user text.

PROJECT: experimental, testnet-only, NOT audited, NOT deployed. Never write anonymous, unlinkable, audited,
deployed, hosted, mainnet-ready, verified seller. Static GitHub Pages browser beta is the target.

HARD RULES (break one = stop and report, do not "work around"):
1. Stop-work binds. Stopped: F01 GhostTips, F09 GhostPOS, F13 fiat, F08 GhostID, F11 GhostTeams, F12 GhostBridge,
   F14 multi-chain routing, F02 GhostStore, F04 merchant dashboard, P07 device sync. Do not revive, finish,
   enable or import them. Keep shared-core privacy, payment and recovery. When unsure: skip and report.
2. Never touch refs under archive/owner-stop-20261125/. Never delete, force-push or rewrite any branch.
   Never rewrite someone else's branch. Merge main into your own branch if it conflicts.
3. No contract changes (packages/contracts, pool-contracts, payer-hiding-contracts). Contracts are immutable once
   deployed. If a branch needs one, list it for the owner. Do not port it.
4. Never lower coverage thresholds, skip, disable or quarantine a test to get green. Never claim a check passed
   unless you ran it and saw the output. Anvil tests skip without ANVIL_BIN: a skip is not a pass.
5. No secrets in commits. No new runtime dependency without an exact pin plus a THIRD_PARTY.md entry. Actions
   pinned by full SHA.
6. Own only your listed paths. Another worker owns the rest. If you need a file you do not own, report it.
7. Branch rule: new branch claude/<topic>-<unixtime> from current origin/main. Claim paths in
   docs/ai/ACTIVE_WORK.md first. Draft PR only. Footers on commits and PR body as the session reminder says.
8. Work only from source you read. Do not trust old handoffs, branch names or PR titles.

TOKENS: grep before read. Read ranges, not whole big files. No re-deriving what this prompt states. No
re-reading files you just edited. Reuse the setup below.

SETUP (once): npm ci --ignore-scripts && npm run build:libs.
Foundry 1.8.5 and solc 0.8.28 are needed for contracts and anvil tests: forge/anvil from the Foundry release,
solc from github.com/ethereum/solidity releases (solc-static-linux) copied to ~/.svm/0.8.28/solc-0.8.28; export
ANVIL_BIN, SOLC_BIN, REQUIRE_ANVIL=1. payer-hiding-contracts tests first run
packages/payer-hiding-contracts/scripts/fetch-entrypoint.sh.
CHECKS: node scripts/agent/affected.mjs --run --checks typecheck,lint,test  (fast path). Single test:
npx vitest run <path> --coverage=false inside the workspace. Full CI still runs on the PR.

REPORT (max 15 lines, to lead): branch, PR link, base SHA, files changed, tests added, exact commands run with
pass/fail counts, what you did NOT run, open questions for owner. Facts only.
```

---

## TIER A: essential fixes (write-workers, parallel)

Each fix: failing regression test first, then fix, then affected checks. One PR each.

### A1. Sweep attempt journal durable and cross-tab (Opus). Audit M-3, register REC-P1-03

- Problem: `apps/web/src/lib/sweepAttemptJournal.ts:8,43` stores the sweep lock in tab-scoped `sessionStorage`. A
  second tab or a new session does not see an in-flight or unknown-outcome sweep, so it can sign a second sweep.
- Goal: put the lock on the same durable cross-tab path the wallet attempt journal already uses
  (`lib/duplicateAttemptJournal.ts`, `lib/attemptJournalStorage.ts`, `withAttemptJournal`). Migrate the old
  `sessionStorage` record once, then empty it. Unreadable or invalid journal = refuse to sign (fail closed).
  Keep the persisted record free of destination and amount (the doc comment says so).
- Owns: `apps/web/src/lib/sweepAttemptJournal*.ts`, journal wiring in `apps/web/src/lib/sweep.ts` and
  `apps/web/src/views/Sweep.tsx`, their tests. Also owns branches `fix/sweep-crash-pending-guard-20261203`,
  `fix/sweep-private-path-disclosure-20261203`, `primary/sweep-review-20261128`: read them first, port what is
  still missing, skip what main already has.
- Done when: two-tab test shows the second tab is blocked while the first is `unknown-after-handoff`; legacy
  sessionStorage record migrates; `sweep*.test.ts`, `state.sweep.test.ts` and affected checks pass.
- Escalate to owner (do not guess): any change to what a lock means for relayed vs direct sweeps.

### A2. Pages framing and connect-src (Opus). Audit M-2

- Problem: CSP is a `<meta>` tag, so `frame-ancestors` does nothing; no frame-busting; `connect-src https: wss:`
  is wide. `.github/workflows/pages.yml:6-7` admits it.
- Goal: check PR #836 (frameGuard salvage) and branch `fix/csp-drop-wss-20261203` first. Land the smallest change
  that stops the app running framed on the Pages build (fail closed, page shows a plain notice, no payment
  controls), without breaking the headers-capable build (`public/_headers`) or the embed mode. Do not narrow
  `connect-src` below what user-chosen RPCs need; document the residual instead.
- Owns: `apps/web/src/main.tsx` (or the smallest entry file), a new `apps/web/src/lib/frameGuard.ts` + test,
  `apps/web/index.html` CSP line only if the bundle scanner (`scan-bundle.mjs`, `csp.mjs`) still passes,
  `docs/pages/README.md` wording.
- Done when: unit test for framed vs top-level; `npx vitest run src/scanBundle.test.ts src/privacyInvariants.test.ts
  src/embedHeaders.test.ts --coverage=false` pass; `npm run build -w @ghostpay/web` and its postbuild scan pass.
- Escalate to owner: any wording that touches clickjacking claims in release notes.

### A3. Dead destination check cleanup (Sonnet). Audit L-1

- `describeDestination` (`apps/web/src/lib/sweep.ts:87-90`) is unused and its comment is wrong. The `known`
  argument of `checkDestination` is never passed (`views/Sweep.tsx:273,303,368,490`) and no saved-destination store
  exists. Remove the dead function and fix the comments. Do NOT add a destination store. Keep the existing
  `DestinationReuseNotice` behaviour. Owns `apps/web/src/lib/sweep.ts` and its tests only. (A1 also edits
  `sweep.ts` journal wiring: coordinate through lead, A3 starts after A1 pushes, or touches only lines 60-90.)

### A4. Hygiene docs and tooling (Haiku). Audit L-2 to L-5

- L-2: `THIRD_PARTY.md:444` lists `@zama-fhe/sdk` 3.7.0 "transitive"; `packages/confidential-amounts/package.json`
  and the lockfile pin 3.7.1 direct optional. Fix the row. Add a note that the licence is BSD-3-Clause-Clear and
  needs an owner decision. Run the repo's third-party check if one exists.
- L-3: `docs/ai/HANDOFF.md:13` says `npm audit` fails with 14 high. Re-run `npm audit --omit=dev
  --audit-level=high`; write the real result and today's date.
- L-4: add to `CLAUDE.md` setup: `fetch-entrypoint.sh` for payer-hiding tests and `SOLC_BIN` for chain-adapters.
- L-5: remove the unused `eslint-disable` at `packages/btc-silent-payments/src/scan/proto/indexing_server_pb.ts:3`
  (check the file is generated; if generated, fix the generator config instead and say so).
- Owns: `THIRD_PARTY.md`, `docs/ai/HANDOFF.md`, `CLAUDE.md`, that one proto file. Run `bash scripts/scan-secrets.sh`.

### A5. Full qualification run (Sonnet, read-only unless trivial)

- Run what the audit did not: full web unit suite, web e2e (`npm run test:e2e -w @ghostpay/web`), root
  `npm test`, `node --test` script suites, forge fuzz at 10 000 runs in `packages/contracts`. Report counts and
  every failure with the first failing assertion and a root-cause pointer. Fix only a one-line obvious test
  environment issue; otherwise report. Output: `docs/audits/qualification-20261206.md`. Owns only that file.

### A6. Remaining audit gaps (two Opus read-only auditors, in parallel)

- A6a: BTC, Solana, Tron wallet UI (`apps/web/src/features/{btc,solana,tron}`): seed or key exposure and clipboard
  copy (SEC-13), erase-all-data (SEC-23), destination checks, signing review. Confirm the lean entry excludes them.
- A6b: `scanSpam.ts`, `packages/scan-source` indexer client, `packages/net-transport`, rest of
  `apps/relayer/src/service.ts`, `PolicyAccount` limit-window edge cases (try to break the two-bucket window with
  a fuzz test in a scratch file, not committed).
- Both: findings with severity, file:line, invariant and source, failure scenario, fix. Append as a section to a
  new `docs/audits/ai-assisted-code-audit-addendum-20261206.md`. No code changes.

---

## TIER B: consolidate unmerged branches (parallel after Tier A starts)

Facts at `main` `3d233bc0`: 1015 remote branches; 472 are ahead of main; 270 have patch-unique commits; 157 of
those still differ from main in source files (see the TSV: 111 small, 45 stacked, 1 future). "Ahead" is inflated by
squash merges, so decide by content, not commit count. 34 `archive/` refs are frozen: no action.

**Method every B worker follows, per branch:**

1. Landed? `git cherry origin/main origin/<b>`, then compare each changed file's blob with main. If main already has
   the behaviour (a merged PR, same fix, different SHA) mark `landed`. Search merged PR titles for the topic.
2. Stopped product? Any file path or topic in the stop-work list: mark `stopped-dormant`, do not port.
3. Contracts touched: mark `owner-contract`, do not port.
4. Unique core work (payment, privacy, recovery, safety, CI hygiene)? Port onto a fresh branch from main by
   cherry-pick or re-apply, resolve conflicts by hand, add or keep its tests, run affected checks. Batch by theme
   into at most 4 PRs per worker, each under 15 files where possible. Draft PR.
5. Superseded or stale (older than a merged fix, conflicts with current design)? Mark `superseded`.
6. Record every branch in the ledger row: `branch | status | evidence (SHA or PR) | action | PR`. The source branch
   is left untouched. Recommend, never perform, deletion.

Statuses: `landed`, `ported`, `superseded`, `stopped-dormant`, `owner-contract`, `needs-owner`, `no-unique-value`.

### B1. Settings, RPC, Pages, CI branches (Sonnet)

`fix/settings-*`, `fix/rpc-wss-validators*`, `fix/policy-flag-env*`, `fix/egress-audit*`, `fix/html-anchor-rel*`,
`fix/native-lane*`, `fix/anvil-oracle*`, `fix/pay-*`, `docs/private-path*`, `docs/claims-wording*`, `ci/*`,
`fix/device-lab*`. Not `fix/csp-drop-wss*` (A2 owns it). CI branches: actions stay SHA-pinned.

### B2. Scan, chain, relayer, libs branches (Sonnet)

`fix/web-scan-*`, `fix/scan-*`, `fix/evm-scan-*`, `test/scan-inflight*`, `fix/bughunt-r2-*`, `fix/parser-fuzz*`,
`fix/845-*`, `fix/834-*`, `fix/loader-fuzz*`, `fix/cli-*`, `fix/passphrase-*`, `fix/invoice-fragment*`,
`fix/qr-image-cancel*`, `fix/btc-bughunt*`, `fix/solana-*`, `fix/tron-*`, `fix/pool-sync*`. `fix/predeploy-escape*`
touches contracts: status `owner-contract`.

### B3. Privacy, recovery, offline, integration branches (Sonnet)

`fix/privacy-*`, `fix/pipeline-*`, `fix/recovery-*`, `qa/recovery-*`, `integration/*` (small ones), `salvage/*`,
`docs/offline-*`, `finish/*`, `codex/offline-*`, `codex/287-*`, `claude/fc-integration*`,
`automation/20261124T1037Z/bug/*`, `nodata/*`. `nodata/friendly-hamilton-of2le4` is P13 FHE: dormant, record only.
Shared-core privacy must stay (encrypted storage, key separation, masking, consent, retention, backups).

### B4. The 45 stacked snapshot branches (Opus, mostly read-only)

Branches with over 20 commits: `automation/ghostpay-integration-lock` (224 commits), the `*-20261120`, `*-20261119`,
`snapshot/*`, `work/*`, `evidence/*`, `repair/*`, `codex/ghostpay-*` families, plus the 2026-10 `ghostpay-*` roots.
These are pre-stop-work stacks; most differ from main only because main moved on or removed stopped products.
For each family find the **unique commits** (`git log --no-merges origin/main..<tip>` minus a base-family
tip), sample their diffs, and decide if any real shared-core work is missing from main: idle lifecycle,
export authorization, recovery completion (spec 18), clipboard guard, private scan presentation, wallet disclosure.
Produce a family table and a list of at most 10 specific commits worth porting, with reasons. Port only those
that are small and clearly core (use B1-B3 method); everything else is `superseded` or `stopped-dormant`.

### B5. Everything else, mechanical (Haiku, read-only)

Build tables, no judgement: (a) the 169 branches with an open PR: PR number, draft or not, mergeable state, days
since last push, overlaps with another open PR by file; (b) the closed-unmerged PR branches ahead of main with no patch-unique
commits (about 14 of 120): list as "safe to archive, owner decides"; (c) 38 `future/*` donors and 34 `archive/*` refs: confirm
untouched and list. Output into the ledger sections. No code, no branch changes.

---

## Lead checklist (in order)

1. Confirm `main` SHA and that PR #867 is understood. Check open PRs for overlap with the Tier A paths.
2. Spawn A1, A2, A4, A5, A6a, A6b (A6 and A5 are read-mostly). Then A3 after A1 pushes. Then B1 to B4 as slots
   free. B5 any time.
3. Each report: check the claim against the PR diff, not the summary. Reject any "tests pass" without command output.
4. Fill the ledger. Count: every row of the TSV has a status. No row left blank.
5. Run the full gate once on a scratch branch that merges all draft PR heads. Report the result.
6. Hand the owner a short list: apply branch protection on `main` (admin only), zama SDK licence decision,
   contract-touching branches, locale review, which closed branches to archive.

## Owner-only (no worker may do these)

Branch protection on `main`. Licence and policy decisions. Contract changes. Reviving any stopped product.
Approving and merging PRs.
