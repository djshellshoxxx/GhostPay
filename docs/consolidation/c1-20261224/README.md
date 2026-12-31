# Open pull request triage, December 24, 2026

[`ledger.jsonl`](ledger.jsonl) has one row for each of the 232 pull requests that were open on December 24, 2026 at about 12:39 UTC. Each one was compared with `main` at `7c72d5dab32ac600a59aa4e72dff73e094c8b3d2`. The earlier [December 20 dispositions](../../beta/dispositions/README.md) were used as a starting point and checked again.

## Dispositions

| Value | Meaning | What happens to the pull request |
| --- | --- | --- |
| `LANDED` | The work is on `main`. | Closed. |
| `SUPERSEDED` | Newer work replaces it. `replacement` names that work. | Closed. |
| `OUT_OF_SCOPE` | A recorded owner decision leaves it out of the beta. | Closed. |
| `STILL_NEEDED` | Something specific is missing from `main`. `ports` lists it. | Closed after the missing part is merged. |
| `OWNER_DECISION` | It needs the owner's answer. | `owner_decision` gives the answer. #1065 and #1066 were still open when the answer was recorded. #957 was closed before its branch received new code. |
| `LIVE` | Another worker is still changing it. | Not touched. |

No branch was deleted. To bring back a closed pull request, reopen it, or start from the commit in `head`.

## Row fields

| Field | Contents |
| --- | --- |
| `pr`, `title`, `head`, `head_branch`, `base`, `draft` | The pull request as it was at capture time. `head` is the full commit SHA. |
| `merge_base`, `merge`, `conflicts`, `conflict_only_active_work` | Result of a trial merge into `main` with `git merge-tree`. `conflicts` is the number of conflicting paths. |
| `added_lines_absent_from_main` | Lines that the pull request adds and that appear nowhere on `main`, counted for code, tests and CI. Rewritten work also counts as absent, so this is a pointer for review and not a verdict. |
| `prior_disposition` | The December 20 value, or `null` if there was none. |
| `disposition`, `replacement`, `reason`, `evidence`, `ports` | The current result. |
| `carried_by` | The batch that brings a still-needed part to `main`, or the work lane that holds the file. |
| `action`, `closed_at` | Present when this pass closed the pull request. |
| `owner_decision` | The owner's answer, for the 15 feature pull requests closed on it. |
| `head_at_close` | Present when the branch moved between the capture and the closing. |
| `head_after_close`, `note` | Present when a branch received new commits after its pull request was closed. |

"You" in a reason means the repository owner. Decision numbers such as D4a refer to the owner's answers of December 3, 2026.

The owner's answer in `owner_decision` was copied from the unmerged branch `integration/c1-batch3` (commit `78371eb94`) on 2026-12-31 and was not re-confirmed with the owner.

## How rows were decided

A script compared every path of a pull request with `main`: equal, unchanged from the base, already absorbed, still adding something, or in conflict. One reviewer read each pull request against `main` and the owner's scope records. A second reviewer then tried to disprove each result. Rows without a clear answer went to `OWNER_DECISION`. The 13 pull requests that the task named directly (#1002, #1070, #1071, #1073 to #1078, #1065, #1066, #212 and #217) had one review.

Reading the code and comparing trees decided these rows. The test suite of each old branch was not run.
