# Checks on the source branches

[checks.jsonl.gz](checks.jsonl.gz) covers all 1,187 branch names and 263 open pull requests in the second [inventory](README.md). These resolve to 1,144 different commit IDs. Each row reports a read of the GitHub commit check runs and combined commit status, paginated to the reported totals. Each check run names the row’s commit, and each status page returned that same commit. Reads took place from 17:04:28 through 17:44:32 UTC on 20 December 2026. GitHub can add runs, retry jobs or change a pending status after a read.

Each line contains `sha`, `branches`, `pulls`, `asof` (UTC), `total` and `checks` (name, status, conclusion, check run ID), plus `status_count` and `statuses` (context, state, commit status ID). Count a check as successful only with status `completed` and conclusion `success`. Job names may repeat across workflows or PR contexts at one commit. Use the run ID to identify the evidence. Neither the raw number of successes nor the absence of a failure establishes required coverage or approval.

| Observation | Count |
| --- | ---: |
| Successful check runs | 28,177 |
| Failed | 1,063 |
| Skipped | 3,457 |
| Neutral | 261 |
| Cancelled | 97 |
| In progress | 2 |
| All check runs | 33,057 |
| Separate commit statuses, all successful | 902 |
| Commits with neither check runs nor commit statuses | 196 |

The two unsettled records were #819’s Mythril job and #260’s changes job. The latter already carried a conclusion despite its unfinished status. Both remain unsettled in this snapshot. Raw totals include excluded historical workflows. They give no credit toward standard-payment qualification.

| Source at capture | Checks and disposition |
| --- | --- |
| [main](https://github.com/djshellshoxxx/GhostPay/commit/d428dffc57472149bf64bfced016965a972e3b7a/checks) | 179 successes, 13 failures and 7 skips across multiple contexts. Use this commit as the comparison base. |
| [#1033](https://github.com/djshellshoxxx/GhostPay/commit/c10dc9d423a8a741b0d94a008e3942a7bfa1242c/checks) | 49 successes, [Mythril failure](https://github.com/djshellshoxxx/GhostPay/runs/156113401117), 3 skipped and 2 neutral. Continuation base only. |
| [#1032](https://github.com/djshellshoxxx/GhostPay/commit/11c368763e49c9d1298aab388e433ff5baf5c3db/checks) | 44 successes, 3 skipped and 1 neutral. The four reversions matter when recovering individual changes. |
| [#991](https://github.com/djshellshoxxx/GhostPay/commit/e03eaa8c7fb2d486300cb25d30770ac7157998a1/checks) | 44 successes, 5 failures, 4 skips and 1 neutral. Preserve as a source. |
| [#1002](https://github.com/djshellshoxxx/GhostPay/commit/a41e7669be02fec49a2f7b122d68f303dce74d0d/checks) | 30 successes, 1 failure and 1 neutral. Keep the broader settings proposal separate. |
| [#1034](https://github.com/djshellshoxxx/GhostPay/commit/108cf49ed5e7daeaed788c7d5ab2cd0dc2e8fa4c/checks) | 31 successes and 2 neutral. Owner routing in a file still requires independent review and actual enforcement on main. |
| [#819](https://github.com/djshellshoxxx/GhostPay/commit/aeb5c51e3ff0a8719042387d5cef74ca10962130/checks) | 39 successes, 3 skipped, 2 neutral, [Mythril](https://github.com/djshellshoxxx/GhostPay/runs/156304691725) running. Requires protected independent review. |

For example, to read all non-successful jobs for the original #1033 tip, run the following from the root.

```sh
gzip -dc docs/beta/dispositions/checks.jsonl.gz | jq -c '
  select(.pulls | index(1033)) |
  .sha as $sha | .checks[] |
  select(.[1] != "completed" or .[2] != "success") |
  [$sha, .[]]'
```

The [completion tracker](../CORE_BETA_COMPLETION_TRACKER.md) records the acceptance requirements. Every subsequent candidate needs its own checks on the exact commit.
