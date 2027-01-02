# Local reader verification

The offline guard change is on [the author’s branch at 66d8c4a67f0c](https://github.com/djshellshoxxx/GhostPay/commit/66d8c4a67f0cfeed7b49c7b07bfcdca1b4204549) against parent [854a48c6aaa6](https://github.com/djshellshoxxx/GhostPay/commit/854a48c6aaa64f5a532252accbb04260eb69c4df). GP-0102-AUTO-OFFLINE-GUARD retains the work. Both builds ran locally in temporary directories. The results confer no authority over #1087, the Q17 packaging decision, a production build or a release.

## Passed on the author’s exact commit

- The two existing guard tests passed. They check rejection of direct and optional cookie access as well as acceptance of unrelated optional properties.
- Both tools built, both TypeScript projects checked and the combined reader lint passed. The reference and candidate builds used the same local dependencies after checks of the package lock, package, application and reader source trees. Both pairs compared identical with `cmp`. A temporary dependency symlink in the reference checkout was removed from the checkout after comparison. Both worktrees are clean.
- All 29 existing offline recovery unit tests passed without skips. The journal reader’s existing in-memory restrictions test passed.

| Temporary local output | SHA-256 on both builds |
|---|---|
| Offline recovery | `85d5ac22024def002b38a50ec066483fd62fbcadb4af58fd126ea36dc3b150c8` |
| Payment journal reader | `8d109f8d1560ce05c4241c9c6197ec33a03d1a1e9caba858dda82e7b52e9ac16` |

## Blocked at file navigation

Chromium returned `ERR_BLOCKED_BY_ADMINISTRATOR` at the first temporary file URL in the offline recovery browser test. The same result occurred outside the command sandbox. In the combined journal run one of two tests failed for the same reason at the browser navigation in `test.mjs`. Browser policy was left unchanged.

**Keep the original file tests as gates.** Recheck on a runner that supports local file navigation. The source branch also needs its own hosted review and checks.

## Separate in-memory checks

Local copies of the browser tests delivered the same hash-checked HTML through a Playwright response at a simulated loopback URL. No server, external RPC or real funds were involved. This follows the existing restricted journal test’s model. The recovery harness limited document fulfillment to the single selected URL. The journal test kept its independent request list. The checks did not exercise file-origin handling.

The ten recovery scenarios passed at both 1280 × 844 and 390 × 844. Both runs recorded zero unexpected requests, storage writes, console errors and page errors. The payment journal export scenario also passed in this setup. No reader, test fixture, workflow or product file was changed in the author’s branch.
