# Tests, monitoring and manual usage

Use [GP.md](GP.md) for setup. Every test command previews its exact command list first. Add --execute only in a trusted checkout with required prerequisites and disposable fixtures. The runner passes argument arrays directly. Application scripts can write test artifacts or use configured services. Use a dedicated worktree and never provide production data. On Windows run npm-based checks via npm run -s gp -- and supply Bash for the Bash recipes.

| Command | Coverage |
|---|---|
| gp test | Toolkit Node tests |
| gp test changed | Existing affected-workspace test planner |
| gp test all or gp verify-all | Toolkit and npm workspace tests |
| gp test payments | Web checkout and transaction guard selections |
| gp test recovery | Vault and backup tests plus two offline readers |
| gp test offline | Two offline reader test scripts |
| gp test browser | Web Playwright suite |
| gp test mobile | iPhone SE Chromium emulation, no physical device claim |
| gp coverage | Web Vitest coverage |
| gp reproduce | Existing release reproducibility script |
| gp release-check | Static privacy retention and action pins |
| gp qualify | Release checks, offline readers and the local beta acceptance script |

An exit code of zero means only that these commands succeeded. No recipe grants release acceptance, submits a public transaction or claims the entire recovery matrix. Use gp readiness or gp beta for outstanding gates.

```sh
gp test payments
gp test payments --execute
gp test failed --execute
gp test flaky toolkit --execute
```

Failed reruns apply to the most recent recorded suite at this commit. Flaky runs repeat a named suite three times. Inspect stderr for individual results. Tests with failures return a nonzero code. Concurrent worktrees share the most recent checks.json under the Git common directory.

## Observe work

```sh
gp report daily
gp changes 48h
gp watch ci --live --poll --interval 300
gp dashboard --web --live
```

The first two commands read up to 100 local commits. Timeline and events accept the same ranges. Watch and monitor display one sample by default. Add --count 3 for three samples. Live mode runs until Ctrl+C. Without --poll they read the local cache. Polling GitHub requires authenticated gh and a minimum five-minute interval for repeated requests. A sync invalidates prior maintenance links. Web mode prints a loopback URL and reads cached data on request. Keep a polling terminal or run gp sync separately. The browser refreshes every 15 seconds with --live. Other local users can access this port. Close it with Ctrl+C.

## Track usage locally

```sh
gp budget
gp budget set 500
gp cost add worker1 12 accepted
gp cost add worker2 3 failed
gp cost today
gp cost week
gp cost workers
gp cost waste
gp cost remaining
gp roi
gp estimate GP-MATRIX
gp simulate --workers 4 --budget 500
```

Budget without arguments measures context bytes. The spending target is advisory. The example adds sample entries if run. Record actual provider units consistently, once per result, using accepted, failed or other. Use --dry-run to preview an entry. Usage is stored locally in usage.jsonl, shared by worktrees. Today starts at midnight UTC. Week covers seven rolling days. Wasted credits count only recorded failures. Estimates divide manually entered credits by the number of accepted outcomes. No provider account is queried. The simulation assumes no speedup and cannot constrain provider spending. No live worker accepts --budget.

## Output and safety

Use --json on prompts for structured details. --export FILE creates a new file without overwriting an existing one. --quiet suppresses normal output. Prefer --offline for local analysis. Only the toolkit suite accepts offline execution. Ask routes supported keywords to reports without sending data to an AI model. Models lists configured adapter names. Economy shows the suggested workflow. No model or reasoning-level override is sent to a provider.
