# GhostPay worker prompts

Run from the repository root. Replace `gp` with `npm run -s gp --` when using npm.

```sh
gp prompt next --provider codex
gp prompt recovery --provider claude
gp prompt 1384 --provider antigravity
gp prompt swarm 4
gp continue --parallel 4
gp finish recovery
gp fix-ci 1384
gp review GP-MATRIX
gp assign GP-MATRIX LOGIN
gp unattended --until-blocked
```

Targets include a task, feature, inventory ID, PR number, next, remaining, review and consolidate. Inexpensive, quickwins and hardest use lowercase names and rank by counts of paths, dependencies and linked PRs. Treat the ranking as a rough estimate. The top-level prompt combines the selected worker prompts. A stale snapshot or blocked task only permits a read-only investigation. Never infer clearance from an empty blocker list.

Swarm and parallel plans select up to 16 workers in one wave. They skip overlapping paths, shared PRs and direct dependencies. Check actual PR files, ownership, current owner scope and #1250 before allocation. Use separate linked worktrees, claim one task at a time and refresh between claims. The coordinator reviews worker evidence independently. Resume and continue generate instructions for checking a handoff. They do not restore process state. Unattended stops after one planning wave. Automatic merging stays disabled with --merge-green. A budget request fails because this adapter has no billing control.

## Optional trusted adapter

Only an explicitly authorized operator should configure an executable outside the checkout in GP_PROVIDER_CODEX, GP_PROVIDER_CLAUDE or GP_PROVIDER_ANTIGRAVITY. Use an absolute path. This is a local integration contract. Supply an adapter that accepts a single prompt on standard input, no arguments, and returns a concise report on standard output. Only HOME and PATH are passed. The five-minute child timeout and 1 MiB output limit do not constrain provider billing. The adapter runs with local user privileges. A linked worktree provides file separation only. Configure the provider's own restrictions to prevent external writes, secret access and repository operations outside the approved paths.

From a clean linked worktree on the claimed task branch at current main, run `gp sync` and confirm the task, lease, registry, linked PRs and authorization. Then use `gp worker ID LOGIN --provider codex --execute` for one invocation. Execution verifies the authenticated login, main and registry against GitHub and requires a matching active lease with over five minutes remaining. Do not run concurrent workers on the same claim. Inspect the working tree, including after failure or timeout. Run focused tests and follow the handoff procedure in [GP.md](GP.md). No provider is bundled. No provider is invoked by planning commands.

## Bounded multi-worktree execution

The examples above only plan work. The following opt-in forms invoke a configured adapter and can incur provider charges. Run only with explicit authorization for the selected login's leased tasks. They operate on already prepared linked worktrees at the exact cached main commit. They never create new claims or worktrees.

```sh
gp swarm 2 --login LOGIN --provider codex --execute
gp continue --parallel 2 --login LOGIN --provider codex --execute
gp unattended --parallel 2 --until-blocked --login LOGIN --provider codex --execute
```

Swarm and continue execute at most one wave. Unattended with --until-blocked drains only the initially eligible claims in bounded waves and stops on the first unsuccessful wave. Parallelism is 1 through 8. The launcher skips overlapping or foreign assignments. Each child repeats the single-worker checks and takes a local claim-specific lock. If a worker was interrupted, verify the process is gone before removing its stale running-ID directory in the shared Git gp cache. No background daemon, remote process control or automatic restart is installed. Use handoffs LOGIN to inspect local handoffs. Reclaim and rebalance are advisory. The current historical task ledger can yield no eligible work.
