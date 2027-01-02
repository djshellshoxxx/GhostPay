# Review the lean beta ledger

Run from the repository root. Every report accepts an optional exact feature name or task ID. Use `features` to find the names. These read-only reports make no assignment or release decision.

```sh
npm run -s gp -- features
npm run -s gp -- progress recovery
npm run -s gp -- reuse recovery
npm run -s gp -- best-value
npm run -s gp -- almost-done
npm run -s gp -- eta --tasks-per-week 2
```

The denominator is the task ledger. A partial ledger cannot establish a beta completion percentage. With stale or absent metadata, stage counts are unknown and every task needs rechecking. Run `sync` for fresh PRs, claims and pins. Local paths and manifests reflect the current checkout.

## Evidence and review leads

- `progress` and `features` count each task once at its highest supported stage. `incomplete` includes all tasks lacking current independent verification. `gaps` compares dated descriptions with the acceptance target.
- `missing` means no current implementation evidence. `unwired` identifies implementation records awaiting integration evidence. `almost-done` lists integrations awaiting verification. None establish runtime behavior.
- `reuse` finds inventory entries by subsystem name or overlapping paths. `untested` flags tasks with no test references through that mapping. A broad match can hide a coverage gap. Inspect the actual assertions.
- `unmerged` lists explicitly linked open PRs for unresolved tasks. `regressions` narrows these to failing CI, which may include infrastructure failures. `forgotten` finds unresolved tasks without a session hint, recorded evidence, active claim or linked open PR. These three require a fresh snapshot.

## Review order

- `priorities` uses ledger priority. `blockers` shows status, session, prerequisite, hold, PR and claim obstacles. `dependencies` shows declared edges. `bottlenecks` counts direct unresolved dependents. `critical-path` gives one longest unresolved chain by task count, including prerequisites outside the filter.
- `best-value` orders reviews by priority, more direct dependents, stronger evidence, fewer paths and ID. A blocked task can rank first. Use the normal allocation process.
- `eta` divides unresolved tasks by the supplied positive verification rate and rounds up to whole weeks. Without a rate it gives no estimate. Dependencies, uneven effort, external delays and missing inventory limit this scenario.

## Structure

`complexity` ranks by combined path and prerequisite count. `simplify` groups identical path sets for coordinated review. Neither measures code complexity.

`portable`, `modularize` and `dead-code` inspect package manifests in the historical lean core list. They respectively rank libraries by dependency count, show libraries with several direct consumers, and identify libraries with no declared consumer in that list. Only the dependencies field counts. Inspect dynamic imports, public entry points, other workspaces, browser assumptions and preservation rules before drawing conclusions. No report authorizes deleting or activating code.
