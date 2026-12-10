# Open PR classification (2026-12-10), Team B C0-C1

Pointer ledger for GP-ACTIVITY-HISTORY-FINAL Team B. It extends the [2026-12-03 ledger](PR_CONSOLIDATION_LEDGER_20261203.md)
and does not replace it. Active coordination ledgers on other branches (not merged at the time of writing): #907
(`docs/engineering/GP_PARALLEL_COMPLETION_LEDGER_20261209.md`), #952 (integration batch 1), #380 (ledger continuation), #906
(batch 3). This worker merged nothing in the classification pass and edited no branch other than its own.

Method: mechanical, run against `origin/main` `05a2925fa` (main has since advanced to `49300d812`, #953). Inputs are `git rev-list`,
`git cherry`, `git diff --name-only origin/main...<head>` and the GitHub REST pulls, check-runs and status endpoints for all
241 open PRs. Evidence: [pr_classify.tsv](../agent-results/activity-history/team-b/pr_classify.tsv) (one row per PR),
[classify.py](../agent-results/activity-history/team-b/classify.py) (re-runnable with `gh` and `git`),
[branches_merged.txt](../agent-results/activity-history/team-b/branches_merged.txt). Status: **reported by a Haiku worker, spot checked by
the lead, not independently audited.** Precedence: merged-ancestor, patch-equivalent, held, stopped-product, superseded, stacked,
conflicting, actively-owned, unique-complete-green, unique-needs-work. A PR can therefore be conflicting and also actively owned.

| Class | PRs | Meaning |
| --- | --- | --- |
| conflicting | 108 | GitHub `mergeable_state` dirty; most are 1000+ commits behind main; need a rebase by the owner, not a review as-is |
| stopped-product | 38 | touches ghoststore, merchant-ledger, fiat, GhostTeams, GhostID, POS or device-sync paths; frozen by the owner stop-work record |
| stacked | 34 | base is not `main` |
| held-owner-decision | 29 | title or body carries HOLD, OWNER DECISION or do-not-merge |
| actively-owned | 16 | updated since 2026-12-08T05:00Z or named in a recent `ACTIVE_WORK.md` claim |
| superseded | 8 | PR text names its replacement (regex based; see below) |
| unique-complete-green | 5 | clean or green, not claimed; see candidates |
| unique-needs-work | 2 | |
| patch-equivalent | 1 | `git cherry` shows no unique patch: #614 (carries [HOLD]; closing is an owner decision) |
| already-merged-ancestor | 0 | |

Mergeable state overall: dirty 145, unstable 50, clean 46. Remote branches whose tip is an ancestor of `origin/main` and that are not tied to an
open PR: **243** (cleanup candidates only; nothing deleted, deletion needs owner authorization and a fresh ownership check).

## Merge candidates

Only two non-draft, clean, base-`main`, unclaimed, non-stopped PRs have no failing check: #770 (23 files, 337 commits behind) and #778 (3 files,
"owner decision" Pages release record: **not a merge candidate**, it records a release decision and the beta hold stays). Hosted CI on a head
that is hundreds of commits behind is not evidence for the merged tree. Draft but clean near-misses (#205, #212, #786) are not eligible while draft.

### #770 verdict: NEEDS-OWNER-UPDATE (not merged)

Qualified locally by a Sonnet reviewer in a throwaway worktree, merge commit of PR head `0a158a511` into main `49300d812` (reported, not
independently re-run by the lead). No merge conflicts. Affected checks on the merged tree: typecheck pass, lint pass, `apps/web` unit tests
364 files / 4903 tests pass (49 skipped), coverage thresholds met, nocov pass, i18n/catalog/wording tests 197 pass, secret scan OK. Hunks are docs
and static HTML, additive locale keys, and UI-only behavior in Settings, ReceiptPanel and CreateInvoice; no signing, payment, key, sweep, scan or
recovery logic, no stopped-product path, no new anonymity or audit claim. The reviewer checked the new help and privacy wording against source.
Not run: Playwright e2e (no browsers installed in the worker environment), so the PR's new static-help specs and five renamed selector specs are unverified.

Why it was not merged: (1) hosted CI at the PR head ran at stale base `0934ea094`, not on the merged tree, and updating the PR branch is the
owner's to do; (2) merging it first would newly conflict with #906 (`help.html`, `privacy.html`, `ReceiptPanel.tsx`, `CreateInvoice.tsx`,
`Settings.tsx`; #906 carries a Settings downgrade confirmation, `formatIsoMillis` and https-only RPC wording) and with #897 (`CreateInvoice.tsx`).
Owner decision: land #770 first and have the #906 owner re-resolve, or hold #770 until #906 lands.

## Superseded (close candidates after a human check)

#320 by #835 (also #308); #764 by #753; #772 and #794 by #793; #779 by #919/#907; #796 by #897; #813 by #907/#820; #842 by #793/#753;
#907 by #820. The regex missed #308 and #794; add them manually. These are text claims, not semantic comparisons.

## Overlap clusters (rebase magnets)

`docs/ai/ACTIVE_WORK.md` (221 PRs); locales and `i18n/securityKeys.ts` (about 86-88 PRs); `views/Scan.tsx`, `Sweep.tsx`, `lib/scanPrivacy.ts`
(64-72); `package-lock.json` (65); `e2e/pages-devnet.spec.ts` (66).

## Limits

Superseded detection is regex on PR text; patch-equivalence is `git cherry` only; "owned" is an update-time and claim-grep heuristic. Draft state is
used as an ownership signal, not proof. The 2026-12-10 integration PRs #952 (batch 1), #906 (batch 3, conflicting, 436 files) and #950 are other
coordinators' work and are left to them.
