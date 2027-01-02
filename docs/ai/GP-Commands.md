# GhostPay engineering command reference

See [setup](GP.md), [operational limits](GP-Operations.md) and [worker execution](GP-Dispatch.md). Use gp help COMMAND for individual syntax. Commands shown below are generated from the CLI registry.

```text
GhostPay • run from the repository root
  gp COMMAND [arguments]  •  PowerShell: gp.cmd or ghostpay-dev
  gp help COMMAND         •  gp shell
  npm run -s gp -- COMMAND [arguments]
  node scripts/gp/cli.mjs COMMAND [arguments]

Start here
  help | -h | --help    Show this list without network access
  refresh               Sync if cache is missing, invalid or 15 minutes old
  sync                  Force GitHub refresh (authenticated gh required)
  brief | status        Compact cached evidence and work counts
  delta [all]           Changed PRs and branch count, or all changed refs
  budget                Brief and instruction byte counts
  verify                Validate ledger and inventory source structure

Inventory
  inventory [list|ID]   Coverage, IDs or one criterion with paths and evidence
  maintain              Sync and rebuild PR and historical branch mappings
  links [PR|LABEL]      Inspect last maintenance mappings before another sync
  remaining             Tracked tasks without current verification
  next                  First unblocked available task, or null
  task ID               One task, claims, PRs and relevant memory
  blocked | decisions   Non-available tasks or owner decisions
  dashboard             Markdown evidence report
  history [TERM]        Archive counts or search archived claims
  history partial       Partially integrated historical branches
  history privacy       Historical privacy records
  history core          Lean workspace list

Triage (refresh first)
  prs | ready | failing Open PR triage, merge candidates or CI failures
  branches TEXT         Match branch names
  compare BRANCH        Compare locally fetched patches to pinned main
  workers [TEXT]        Active claims and unresolved global blockers

Authorized coordination only
  claim ID LOGIN BRANCH Write a shared claim on your new branch at main
  heartbeat ID LOGIN    Renew your shared lease
  handoff ID LOGIN      Save local JSON from stdin for your current claim
  release ID LOGIN      Archive reviewed handoff and release shared claim

Use sync before allocation or integration. READY never authorizes a merge.
See docs/ai/GP.md for evidence, claim and handoff rules.

Extensions • gp help COMMAND
  shell                           Open interactive mode. Type exit to leave.
  ask QUESTION                    Route a plain-language question locally by keyword.
  readiness                       Unverified requirements and external gates.
  beta                            Inspect outstanding beta gates.
  reclaim                         Review expired claims without transferring them.
  rebalance                       Show assignment obstacles and next eligible task.
  handoffs LOGIN                  List local worker handoffs.
  progress [FEATURE|ID]           Count mutually exclusive evidence stages
  features [FEATURE|ID]           Group tracked work by feature
  incomplete [FEATURE|ID]         List tasks lacking current verification
  missing [FEATURE|ID]            Find tasks without current implementation evidence
  gaps [FEATURE|ID]               Inspect dated gaps and acceptance criteria
  unwired [FEATURE|ID]            Find implementation evidence awaiting integration evidence
  almost-done [FEATURE|ID]        Find integrated tasks awaiting independent verification
  priorities [FEATURE|ID]         Sort unresolved tasks by ledger priority and ID
  dependencies [FEATURE|ID]       Inspect prerequisites and downstream review impact
  blockers [FEATURE|ID]           List allocation obstacles and unknowns
  bottlenecks [FEATURE|ID]        Rank unresolved prerequisites by direct dependents
  critical-path [FEATURE|ID]      Longest unresolved prerequisite chain by task count
  best-value [FEATURE|ID]         Review first by priority, dependents, evidence and path count
  eta [FEATURE|ID]                Give an explicit capacity scenario when supplied
  unmerged [FEATURE|ID]           Show open PRs explicitly linked to unresolved tasks
  regressions [FEATURE|ID]        Flag linked failing CI for investigation, cause unknown
  forgotten [FEATURE|ID]          Flag tasks without evidence, session, claim or open PR
  reuse [FEATURE|ID]              Locate related inventory sources and tests by area or path
  untested [FEATURE|ID]           Flag unresolved tasks without inventory test links
  complexity [FEATURE|ID]         Rank by declared path and dependency breadth
  simplify [FEATURE|ID]           Find repeated task path sets to coordinate reviews
  portable [FEATURE|ID]           Rank lean libraries by fewest declared runtime dependencies
  modularize [FEATURE|ID]         Inspect libraries shared by multiple lean workspaces
  dead-code [FEATURE|ID]          Review lean packages without declared lean consumers, never delete automatically
  prompt [TARGET] [--provider NAME] [--parallel N] Prepare a scoped engineering prompt
  swarm [N] [TARGET] [--provider NAME] [--parallel N] Split independent paths, then request separate review
  continue [TARGET] [--provider NAME] [--parallel N] Compare current evidence to the last handoff and plan the first missing check
  finish [TARGET] [--provider NAME] [--parallel N] Map each acceptance condition to a passing test or an explicit blocker
  fix TARGET [--provider NAME] [--parallel N] Reproduce the defect with a synthetic regression test and isolate the smallest correction
  fix-ci [PR] [--provider NAME] [--parallel N] Identify the first failing CI check and distinguish infrastructure from product failures
  unattended [TARGET] [--provider NAME] [--parallel N] Plan one bounded wave and stop for review or on any blocker
  resume [TARGET] [--provider NAME] [--parallel N] Verify the previous claim and handoff against current HEAD before resuming
  assign TARGET LOGIN [--provider NAME] [--parallel N] Propose ownership pending a successful shared claim
  review [TARGET] [--provider NAME] [--parallel N] Independently inspect correctness and regression coverage, citing file and line
  optimize [TARGET] [--provider NAME] [--parallel N] Establish a repeatable baseline and compare cost and correctness after one change
  worker ID LOGIN [--provider NAME] [--parallel N] Work on one claimed task and return focused evidence
  coordinator [TARGET] [--provider NAME] [--parallel N] Reconcile ownership, dependencies and worker results before ordering independent review
  consolidate [PR]                Review blockers and task links
  merge [PR]                      Read-only integration preflight
  merge-order                     Order review by dependency gates and diff size
  merge-preview PR                Inspect pinned paths, holds and overlaps
  duplicates [TEXT]               Inspect duplicates evidence and preserve source refs
  superseded [TEXT]               Inspect superseded evidence and preserve source refs
  orphaned [TEXT]                 Inspect orphaned evidence and preserve source refs
  cleanup [TEXT]                  Inspect cleanup evidence and preserve source refs
  archive [TEXT]                  Inspect archive evidence and preserve source refs
  salvage BRANCH|PR               Compare local patches and merge commits
  stale [DAYS]                    Find inactive PRs by updatedAt (default 30 days)
  conflicts [PR]                  Find merge conflicts and overlapping claims
  repetition                      Find files changed in multiple open PRs
  ci [PR]                         Diagnose reported checks and missing requirements
  test [toolkit|changed|all|offline|payments|recovery|browser|mobile|flaky|failed] [--execute] Preview local checks. --execute runs the listed suite in a trusted checkout.
  coverage [--execute]            Preview local checks. --execute runs the listed suite in a trusted checkout.
  reproduce [--execute]           Preview local checks. --execute runs the listed suite in a trusted checkout.
  verify-all [--execute]          Preview local checks. --execute runs the listed suite in a trusted checkout.
  release-check [--execute]       Preview local checks. --execute runs the listed suite in a trusted checkout.
  qualify [--execute]             Preview local checks. --execute runs the listed suite in a trusted checkout.
  report [daily|weekly|48h]       Read recent local commits.
  timeline [daily|weekly|48h]     Read recent local commits.
  events [daily|weekly|48h]       Read recent local commits.
  changes [daily|weekly|48h]      Read recent local commits.
  watch [ci|workers|PR] [--live] [--web] Inspect the local sync cache. Use --poll --interval 300 for GitHub refreshes.
  monitor [ci|workers|PR] [--live] [--web] Inspect the local sync cache. Use --poll --interval 300 for GitHub refreshes.
  catchup                         Latest sync delta and recent local commits.
  allowance [set CREDITS]         Advisory spending target across all manual records.
  cost [today|week|workers|waste|remaining|add WORKER CREDITS RESULT] Record or summarize local credit usage.
  roi                             Measured manual credits per accepted result.
  estimate TASK-ID                Estimate average credits per task from local usage.
  simulate --workers N --budget N Estimate how many average items fit a budget.
  models                          Show configured provider adapter names without paths.
  economy                         Show the local-first engineering policy.
Use gp shell for interactive mode. --json, --quiet, --copy and --export FILE apply to extensions.
No implicit provider spending, deployment or merge.
```
