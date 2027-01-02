# GhostPay engineering inventory

Run from the root with Node 22+, Git and authenticated gh. No package installation needed. This guide adds to AGENTS.md, SESSION_START and owner directives. Preserve all mandatory checks, #1250, the shared registry and integration lock. No command authorizes merging, signing or deployment.

## First minute

```sh
npm run -s gp -- refresh
npm run -s gp -- delta
npm run -s gp -- next
npm run -s gp -- task HD-6
```

One coordinator refreshes metadata per shared Git directory. Other worktrees use brief. Refresh reuses up to 15 minutes of cached data. Force sync after changes, before allocation or review, and after merges. No sync in read-only reports which prohibit code execution. Use the same data fields through the connector there. Fetches paginated branch names and tips and open PR metadata, plus claims. Only analyze changed records and affected dependents. A fullReview flag requires reevaluating inherited decisions. Refresh also after changes to #1250, owner directions, reviews, threads, rules or dependencies outside the snapshot. Never trust cache for a write.

## Commands

Use npm run -s gp -- followed by one command.

- brief, status, remaining, blocked, decisions, task ID, next and dashboard report the partial beta ledger. Redirect dashboard to a local Markdown file outside the checkout. A null next means reconcile evidence, claims or scope. It never means finished.
- sync forces a read. delta lists changed PRs and branch count. delta all includes branch names. prs, failing, ready and branches SUBSTRING narrow inspection. compare BRANCH runs git cherry on locally available pinned objects. Manually inspect squash, merge commits, semantics, tests and provenance before marking duplicate, superseded or integrated.
- workers [ID] shows nonterminal registry claims. Expired means investigate, never steal. Older records without leases retain ownership. Historical records stay intact in the registry and ACTIVE_WORK. Only active rows enter the cache.
- verify checks structure and dependencies. budget measures bytes, not credits. Run node --test scripts/gp/*.test.mjs for regression checks.

## Ownership and handoff

Only authorized writers use claim ID LOGIN BRANCH on an isolated branch at current main after checking actual PR files, directory claims, holds, locks, #1250 and current owners. Only the first eligible available task is claimable. Reconcile and remove historical session hints through review first. The existing registry receives a conditional Contents API update against its blob SHA. On conflict refresh and reassess. Continue to record required branch claims. Literal path matching cannot resolve every historical glob or prose claim.

Use heartbeat ID LOGIN within two hours. Record handoff ID LOGIN via stdin JSON with nonempty strings for tests, skips, blockers, evidence and next. Include exact PR links, results and remaining independent verification. No secrets. Review the record before release ID LOGIN, which archives it on the shared registry. Release is not completion. All three registry mutations require write authority. No automatic changes to legacy claims.

## Evidence and scope

.project/beta.json v2 seeds 15 dated release criteria, five payment/recovery checks and four integrated changes plus two privacy follow-ups and one worker fallback. The history SHA locates docs/consolidation/20270102/README.md and pull-requests.jsonl on the evidence branch. Holds survive head changes. #1383 was a later addition. Dated gaps are prompts to verify, not current findings. Session names flag possible overlap. Reconcile against specifications, owners and source before marking available. Keep FHE, deferred work, optional PPv1 and mainnet out. Increment the ledger version on approved denominator changes. Never extrapolate a percentage from partial coverage.

Add evidence rows with id, exact accept text, sha, stage, reviewer and GitHub url. Verified also requires result pass and independent true. Reviewers must inspect the linked evidence. The tool checks shape and pins, not authenticity. Only exact current main counts as integrated or verified. Implementation may also match an open head. Revalidate after main moves. A zero counts accepted records only. GO is always a separate independent decision.

Clearances require reviewed number, head, main, approval reference, independent true and requiredChecks names. READY is a triage candidate only. Check current policy, lock, owner releases, threads, all required checks on the exact composition, review identity and dependency order immediately before any separately authorized integration. Never auto-merge from the local ledger. Skips and neutral results require manual reconciliation.

## Cost discipline

Aim for 500 tokens of summary, 300 ownership, 750 task, 500 PR data, 500 handoff and 1,500 standing guidance. Mandatory directions override budgets. Measure actual session input, cost and time to first useful action against comparable tasks before claiming savings. The root instructions still exceed the target. Keep binding text until a reviewed migration. Use scripts for census and counts, economical models for routine fixes and stronger reasoning for payment safety, recovery and independent integration review. Assign only disjoint work.

Memory entries carry paths, source, note and exact checkout sha. Recheck stale knowledge. The owner approved #1249. Use its current-state, context-budget and negative-knowledge commands. For other repositories adapt the ledger, registry contract, scope and tests first. Keep generated state under the Git common directory, never in product builds.

## January 2 historical reconciliation

Use history for counts, history partial for 14 partial branch decisions, history privacy for all 29 retention criteria, history core for lean workspaces, or history TERM to search archived claim headings and text. The history file stores source pins and positions. Historical decisions cover 1,437 recorded refs, including disposable refs, not the live branch total. The full branch and PR records remain at the evidence commit under docs/consolidation/20270102. The privacy records are the static statuses from docs/privacy/core-privacy-retention.json at the ledger baseline. Never count them as independently verified release tests.

Only 63 sections whose exact leading IDs had terminal registry states and no open same-ID claim moved to ACTIVE_WORK.archive-0102.md. All ambiguous records remain in place. Search both current claims and the archive before relying on a prior assignment. Do not infer a release from the age of a record. Archive positions are zero-based level-two sections of the original ACTIVE_WORK.md before adding the integration and donor notes.

The January 2 owner approval covers #1249 only. The candidate includes the donor history and configuration, corrects the manifest entry and isolates missing and stale entries. Run node scripts/agent/negative-knowledge.mjs --check, node scripts/agent/current-state.mjs --check and node scripts/agent/context-budget.mjs --check after relevant changes.

## Using the command line

In PowerShell, Terminal or a Linux shell, change into the GhostPay checkout containing package.json. Use Node 22+ and Git. Live commands require an authenticated GitHub CLI with access to the repository. No npm installation is needed for this CLI.

```sh
npm run -s gp -- help
npm run -s gp -- inventory
npm run -s gp -- inventory list
npm run -s gp -- inventory FLOW-5
npm run -s gp -- maintain
npm run -s gp -- links 1384
npm run -s gp -- brief
```

The inventory rebuilds on each read from the beta tracker, navigation index, privacy control register and reviewed ledger. The 9 areas, 12 acceptance criteria, 5 external gates, 11 lifecycle steps, 29 privacy controls and 27 tasks overlap. Historical statuses, including checked boxes, are not current acceptance evidence. Recheck table mappings when tracker order changes. The operational ledger remains partial until every feature has a reviewed disposition. Dashboard reports source counts separately.

Run maintain once per shared checkout after integration or for a full coordinator refresh. It uses authenticated read-only GitHub requests, retrieves the historical census once, checks live PR file counts and pins, and reuses unchanged file lists. The resulting links are leads for review only. Use links before the next sync. Missing links require inspection. Offline daily reviewers can use metadata and pin comparisons directly without running code. Keep unresolved global claims visible. Only a matching active task, GitHub login, branch, claim timestamp and head may release a recorded handoff. Run sync after each registry change.
