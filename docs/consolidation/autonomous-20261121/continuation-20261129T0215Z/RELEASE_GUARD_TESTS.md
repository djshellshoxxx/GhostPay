# Original release-guard test qualification

## Result

At current main **0934ea094cb1db90293b74d2d1e9d9324e09a883**, two unchanged repository Node test files passed **54/54 tests**, with **0 failures, 0 skipped, 0 cancelled and 0 todo**.

Execution: **2026-11-29T02:23:22.121857Z–02:23:22.667223Z**, Node **v24.22.3**, process exit **0**. The outer process-group timeout was **30 seconds** and did not trigger; measured wall time was approximately **0.545 seconds**.

This is original source-guard/verifier test execution with the tests' existing synthetic local fixtures. It is **not verification of an emitted GhostPay release artifact**, a production build, browser qualification or hosted CI clearance.

## Exact unchanged sources

The live main ref was reread and remained the pinned SHA above. Current-main AGENTS.md, STOP_WORK_20261125.md and WORKFLOW.md had been read for this review session. The source files were retrieved at the exact main commit; every file was independently hashed as a Git blob before and after execution, with all **6/6 matching** each time.

| Source path | Exact Git blob | Role |
| --- | --- | --- |
| [apps/web/scripts/localBuildProfile.test.mjs](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/apps/web/scripts/localBuildProfile.test.mjs) | 7c6cefa44435b80b97623e26a8acc32a7bc9ac9e | Original 35-case suite |
| [apps/web/scripts/localBuildProfile.mjs](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/apps/web/scripts/localBuildProfile.mjs) | ef7a6ec5d425aa52d0fb712e7a745bd2cfaa2ca5 | Actual build-profile plugin functions |
| [apps/web/scripts/stoppedProducts.mjs](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/apps/web/scripts/stoppedProducts.mjs) | 7c93dda62ded5b9b92e43b36d58cc09a871ca859 | Shared stopped-product classifier |
| [scripts/tests/release-exclusions.test.mjs](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/scripts/tests/release-exclusions.test.mjs) | 18df9585a977783e5905853184e8b557ecd66cc1 | Original 19-case suite |
| [scripts/release/verify-release-exclusions.mjs](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/scripts/release/verify-release-exclusions.mjs) | dbc4314eeeb6278bf58594da12b483ccde9f5237 | Actual verifier and CLI |
| [scripts/pages/build-pages.sh](https://github.com/djshellshoxxx/GhostPay/blob/0934ea094cb1db90293b74d2d1e9d9324e09a883/scripts/pages/build-pages.sh) | e1959cb8274c541210b0179ff0534f4913c4edb9 | Read-only source fixture; not executed |

The executable import closure consists of the five .mjs files above and Node built-ins. The shell file is read as text by the original ordering regression. No additional package, transpiler, third-party dependency or package emulation was needed. Python's standard library performed source hashing, timeout supervision and result capture.

## Original command and containment

Executed unchanged original suites from the source/ directory:

```sh
node --test apps/web/scripts/localBuildProfile.test.mjs scripts/tests/release-exclusions.test.mjs
```

The only environment override was TMPDIR pointing to this evidence directory's fixtures/ subdirectory, so original mkdtemp-based fixtures stayed within the task's scratch area. The original test files and assertions were unchanged. The existing CLI tests launched the exact local verifier with synthetic reports/site directories, including expected failure cases. No network requests, real keys, funds, deployed targets, full builds, deployment commands or repository mutations were part of execution.

## What this run verifies

The build-profile suite exercises the real plugin/helper functions with the original local files and synthetic bundler metadata. Its cases cover profile parsing, entry selection, public copying, symlink rejection, evidence-path and module-metadata rules, stopped-module rejection in application/Worker hooks, Worker evidence and output provenance.

The release-exclusion suite checks:

- Explicit classifier entries for all ten stopped/deferred product IDs, plus future-product containment.
- Attribution of product path variants while preserving designated shared-core privacy, payment and recovery modules.
- Rejection of stopped modules in report chunks or Worker records, stopped public paths, malformed or missing evidence, unsafe/duplicate chunk paths, missing reported files and unreported executables.
- Expected verifier/CLI success and failure behavior over its original synthetic fixtures, including a symlinked CLI invocation.
- Source-level placement of the exclusion verifier in build-pages.sh after site mutations and before final checksums/publication.

These successful tests establish that the unchanged guard logic passes its existing source/fixture cases on the pinned commit. They do not demonstrate that any current full or lean release has been built, that the required production module report exists, or that all artifacts exclude stopped products. Those emitted-artifact, browser, exact-head hosted and integration gates remain separate.

## Evidence

- execution.json: exact command, runtime, timestamps, timeout, exit, counts and before/after source hashes.
- stdout.log: complete original Node test output, 54 passed.
- stderr.log: empty.
- source-manifest.json: six source pins and GitHub source URLs.
- source/: exact original test/import/fixture closure.
- fixtures/: original tests' local temporary fixture locations.

No assertion, source file, feature flag, frozen ref, branch, PR, workflow or integration lock was changed. The bounded subtask is complete; no additional optional testing was started.

