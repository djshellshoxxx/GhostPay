export const help = `GhostPay • run from the repository root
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
See docs/ai/GP.md for evidence, claim and handoff rules.`
