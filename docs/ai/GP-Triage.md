# Branch and pull request triage

Run from the repository root with Node 22+ and Git. Use an authenticated GitHub CLI for `maintain`. It refreshes the snapshot and collects changed paths and the historical census. Run the reports before another sync invalidates the path evidence.

```sh
npm run -s gp -- maintain
npm run -s gp -- consolidate
npm run -s gp -- merge-preview 1383
npm run -s gp -- ci 1383
npm run -s gp -- merge-order
```

Substitute an open PR number. These reports require fresh cached metadata. They never merge, close, delete, archive, rerun checks or change claims.

| Command | How to read the result |
| --- | --- |
| `consolidate [PR]` | Review linked ledger tasks, prior holds, current status, ownership, dependencies and suggested review order. |
| `merge [PR]`, `merge-order` | Preflight only. Verified dependencies, known scope, no conflicting claims, pinned paths and READY are prerequisites. Smaller diffs come first. Recheck overlapping paths after each change. |
| `merge-preview PR` | Inspect changed paths, matching files in other PRs, policy and checks. A null overlap means missing evidence. This does not simulate a Git merge. |
| `ci [PR]`, `conflicts [PR]` | Inspect failed or incomplete checks, GitHub mergeability, missing path evidence and claim overlaps. Null missing-check lists mean no matching clearance. |
| `repetition` | Rank paths shared by multiple open PRs. Investigate overlap before assigning work. |
| `stale [DAYS]` | Identify open PRs by last update at snapshot time. Also accepts `--days DAYS`. Defaults to 30 days. Age never releases a claim. |
| `duplicates [TEXT]`, `superseded [TEXT]` | Look for identical branch tips, pinned historical decisions and tips matching main. Check for remaining work manually. |
| `orphaned [TEXT]` | Screen for branches without a matching open PR name or tip or a named branch claim. Check global, path and historical claims separately. |
| `cleanup [TEXT]`, `archive [TEXT]` | Review bookkeeping candidates and preserved refs. Optional TEXT filters branch names by substring. Preserve every original ref. |
| `salvage BRANCH\|PR` | Compare local commits against pinned main with Git merge-base, cherry and rev-list. Use a complete clone. Patch equivalence ignores merge resolutions, which are listed separately. |

A historical decision applies only to its recorded head. A same-tip match alone cannot establish scope, supersession or acceptance. Keep archived and deferred material intact. Escalate mixed scope and unresolved holds to owners. Before any separately authorized integration, recheck current main, source heads, owner directives, issue #1250, locks, claims, review threads and required checks on the exact composition. Refresh evidence after main moves.
