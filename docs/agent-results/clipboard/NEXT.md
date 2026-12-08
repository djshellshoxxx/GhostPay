# Next
- Clipboard #286 item 2: done. PR #874 merged to main as `3e4c0f77ed5d38ca5cb0a9a8969b6fc008ed2529` (head `c5f5a126`, 41 pass / 4 skipping hosted checks, none failing).
- Fuzz local-timeout fix split to PR #892 (`agent/scanner-fuzz-nocov`); needs hosted CI before merge.
- Open limits (unchanged, documented in FINDINGS.md): reload/tab close drops timers; a refused check never completes if the user never activates again; vault Lock does not cancel ordinary timed-copy timers.
- Untested: real-OS clipboard behavior; native Firefox/WebKit lane is PR #843.
