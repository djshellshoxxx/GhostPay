# Independent review assignments

All reviews are read-only against Git objects, with one local Markdown write per reviewer. Pinned base is 713a47beb603a12bf8d5db144301fd0796528328 from main after #1385. No edit to source, to open PRs or to any other worker's task. Checks use synthetic or local data only. Compare the paths and evidence on each pinned source with main before recommending integration. Only the coordinator may integrate. Stay within the owner holds. Record exact SHAs and what remains unverified.

| Assignment | Isolated branch | Owned evidence | Review target and acceptance |
|---|---|---|---|
| GP-0102B-REV-A | review/0102b-review-a | reviews/pay.md | #1392 payment state, privacy, transaction and journal safeguards. Check live claim boundaries and coverage. |
| GP-0102B-REV-B | review/0102b-review-b | reviews/home.md | #1390 and #1391 performance and interoperability test. Verify caller behavior, historical notes and coverage. |
| GP-0102B-REV-C | review/0102b-review-c | reviews/ownership.md | #1384, #1386, #1387 and #1249. Check ownership, conflicts, authority, scope and dependencies. No edits or release operations. |

The coordinator also owns read-only local CI diagnosis in `verification/0102b-1389` at `5512e01a37ca1ad34715f95b2200a854ddb3f758`. Run the submitted tests against their own checkout, record actual results and leave the draft with its author.

The same review branches and base remain in use for the follow-ups. GP-0102B-REV-B checks the composed Home candidate. GP-0102B-REV-A checks the composed payment branch. GP-0102B-REV-C rechecks current ownership and the changed #1384 parent. The additional reviews below extend the record without editing the drafts or held branches.

| Assignment | Isolated review branch | Evidence | Acceptance |
|---|---|---|---|
| GP-0102B-REV-A2 | review/0102b-review-a | 1389-assertion.md | Preserve rejection, cause identity and the submitted approval hash in the suggested test. |
| GP-0102B-REV-B2 | review/0102b-review-b | branch-delta.md | Compare #1385 with the earlier branch inventory, locate unclaimed regressions and check test discovery. |
| GP-0102B-REV-C2 | review/0102b-review-c | 1383-handoff.md | Resolve the draft pin, overlap, package impact and explicit hold before a future handoff. |

GP-0102B-REV-C3 on `review/0102b-review-c` independently checks the test-only provider branch against the named historical source, the exact test discovery paths, the three additional examples and all ownership boundaries. Its only output is `provider-composed.md`.
