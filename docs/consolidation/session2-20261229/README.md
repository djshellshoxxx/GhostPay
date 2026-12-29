# Session 2 ledger, 2026-12-29

One line per branch and per older pull request that Session 2 looked at. It continues the Session 1 ledger on `ledger/session1-20261228`.

| File | Content |
|---|---|
| `branches.tsv` | 1,231 branches without an open pull request, checked against main `6deec10b0` |
| `pull-requests.tsv` | 42 older pull requests, checked against `e5a162f4c` (part of main since `6deec10b0`). Rows marked `not checked` were handed to Session 1. |
| `f76e7b993-residue.tsv` | What the local combination `f76e7b993` holds that main and the Session 2 branches do not |

## Branch result

| Class | Count | Meaning |
|---|---|---|
| in-main | 627 | the head, its patches or its content are in main |
| in-queue | 40 | carried by a queued, claimed or owner-held pull request |
| in-open-PR | 41 | inherited by an older open pull request, which has its own row or Session 1 claim |
| superseded | 254 | a newer version is in main or in the queue |
| docs-only | 144 | only documents or records differ from its base; the text itself was not reviewed |
| out-of-scope | 122 | stopped or paused by the owner, or an owner decision |
| wanted | 3 | a gap that is still in main |

Limits: most rows come from scripts (ancestry, patch ids, content comparison), not from reading the full diff. 228 of the 254 `superseded` rows repeat the Session 1 verdict and were not read again. "Superseded" is not permission to delete a branch.
