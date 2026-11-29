# Stress replay evidence integrity continuation

Date: November 28, 2026 Pacific / November 29 UTC.

## Source and ownership

- Parent: [PR #765](https://github.com/djshellshoxxx/GhostPay/pull/765),
  `fix/stress-runner-volume-crash`, head
  `b0a0ced51aec158c72b811782f999b7b97f2b122`.
- Isolated continuation: `fix/stress-evidence-continuation-20261129`.
- Main inspected at selection and again before publication:
  `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Pre-edit ownership claim: local `dd39b0060178b995014abc943500e90cc2826ea0`.
- Local implementation checkpoints: reporter `c64cf81eda7df230c6d6cc02b71ca1c62ddbab1a`,
  launch selection `cc43615eb6d8799a74290d3a126899050ed06791`, complete tooling
  `b141b6e725366ae44744104c289a6d708c35166a`. Later documentation changes do not
  change the reviewed implementation or tests. Connector publication may have
  different commit identities; the PR records the matching published tree.

The original stress owner retains the parent branch and integration authority.
This child addresses its existing four review comments; it does not replace the
parent or take its integration lease. Targeted searches found no second open PR
for the short-write, diagnostic-write or cases.jsonl repairs. This was not an
exhaustive comparison of every repository branch.

Production payment/recovery code, contract code, dependencies, workflows, base
Playwright configuration, existing browser assertions and retry enforcement are
unchanged. The ten owner-excluded products remain outside this work.

## Completed repairs

| Existing review | Repair |
| --- | --- |
| [7231439972](https://github.com/djshellshoxxx/GhostPay/pull/765#issuecomment-7231439972): reused case files, partial tails and stderr chronology | Exclusive case-file creation; committed-prefix counters; complete-line redaction with newline preservation and final-fragment capture. |
| [7232112280](https://github.com/djshellshoxxx/GhostPay/pull/765#issuecomment-7232112280): missing diagnostics could return success | Atomically claim a fresh run directory; exclusive required logs; checked writes, fsync and close; all evidence failures make the run fail even when the child exits zero. |
| [7235419783](https://github.com/djshellshoxxx/GhostPay/pull/765#issuecomment-7235419783): demonstrated short-write/reuse gap | Test every partial-byte position, including a complete JSON object missing its newline; preserve earlier bytes and reject reopening. Test fsync and close failures separately. |
| [7237041403](https://github.com/djshellshoxxx/GhostPay/pull/765#issuecomment-7237041403): recorded browser differs from selection | Share executable resolution between the replay configuration and metadata runner; cover explicit overrides, both Chromium fallbacks and independent managed engines. |

The runner claims output before browser-version subprocesses or Playwright start.
A startup evidence failure prevents child execution. Later failures preserve the
nonzero outcome, including final stderr, resource sampling and log closing.
Existing nonzero child exits remain nonzero; signals, interruptions, launch errors
and an unknown child result cannot become success.

## Output contract

`GHOSTPAY_RESULTS_DIR` must name a **new directory**. Use a new child directory on
the desired results volume for every invocation. The runner creates parent
directories as needed and refuses an existing run directory, even if empty.
Direct reporter use independently refuses an existing `cases.jsonl`.

The three required diagnostic files are `browser-metadata.jsonl`,
`browser-stderr.log` and `process-resources.jsonl`. Normal completed cases are
written to `cases.jsonl` and fsynced individually. Progress and summary records
now distinguish:

- `completed`: test callbacks observed, including callbacks after storage failed;
- `committedRecords` and `committedBytes`: the prefix whose complete record writes
  and fsync calls succeeded;
- `uncommittedTail`: a write or sync may have left bytes after that prefix. This
  is conservative even when a failing write left no bytes.

For a failed run, retain the original file. Read at most `committedBytes` from the
latest retained reporter progress/summary, require newline-delimited valid JSON,
and check the record count against `committedRecords`. Bytes after that boundary
are uncommitted, even if they form a complete JSON line after a failed fsync.
Without a retained prefix record, do not infer a successful flush from a valid
JSON tail. There is no automatic truncation, append/retry, or conversion of failed
evidence into a passing run.

Stderr is decoded across UTF-8 chunk boundaries and redacted as complete lines.
CRLF becomes a newline; an unterminated final fragment is retained. Lines longer
than 10,000 characters become an explicit omission marker. The whole oversized
line is omitted, so a suffix cannot escape the secret-field redactor. Existing
stdout forwarding remains unchanged.

### Browser selection detail

Selection order is an explicit engine override, the existing Chromium desktop
fallbacks, then that engine's Playwright-managed executable. A missing explicit
override stays selected and fails honestly. Firefox and WebKit cannot inherit
Chromium paths or flags.

The stress configuration now explicitly selects the managed **full Chromium**
executable when no override/fallback exists. Previously, its implicit headless
launch could select headless-shell while metadata named full Chromium. To compare
headless-shell deliberately, select its executable with `GHOSTPAY_CHROMIUM`.
This change is confined to stress replay; the base application E2E configuration
is unchanged.

## Verification actually executed

Environment: Node `24.22.3`, Python `3.12.14` for the CLI smoke wrapper,
Playwright `1.64.1`, TypeScript `5.9.3`. The initial executor ran out of disk space
and restarted before source repairs; the pinned checkout was recreated, the
pre-edit claim recorded, and a clean `npm ci --ignore-scripts --no-audit --no-fund`
installed 722 packages. No dependency or lockfile change was needed.

| Check | Actual result |
| --- | --- |
| Baseline existing stress tests | 5 passed, 0 failed/skipped. |
| First new reporter regressions against original reporter | 5 passed, 2 failed, demonstrating the missing reuse refusal and committed-prefix reporting. |
| Final `node --test scripts/tests/stress-*.test.mjs` | **26 passed, 0 failed, 0 skipped**. Root and a separate review agent each executed the same 26 tests; these are not 52 unique tests. |
| Partial-write subcases | Every position in the second 170-byte sample record, including zero and missing-newline writes; original prefix preserved and subsequent reopening refused. |
| Diagnostic process exercise | A real local synthetic Node child exited zero; sanitized complete stderr and its final fragment were preserved. Other cases inject startup, write, fsync and close failures and child errors/signals. |
| UTF-8 and framing | Every split position in the mixed UTF-8/CRLF/secret fixture, final fragment and oversized-line suppression passed. |
| Targeted chain-adapters build | Passed, including its core-crypto and invoice-schema build dependencies. |
| Actual Playwright config loading | All three default selections and all three synthetic explicit overrides matched the diagnostic resolver; retries remained zero. No browser launched. |
| Actual runner CLI smoke | `node scripts/stress/run-browser.mjs --list --project=chromium browser-checks.spec.ts` with a fresh temporary result path exited 0, listed 2 tests and created all four output files. Repeating with the same path exited 1 with EEXIST before metadata; every existing file hash was unchanged. **Discovery only: zero browser cases executed.** |
| Syntax and repository guards | Changed runtime MJS files passed `node --check`; `git diff --check` and committed-secret scan passed. |
| Independent review | A separate agent reviewed the complete bounded diff and ran all 26 tests; no blocking finding. This is an AI-assisted review, not a formal GitHub approval or external audit. |

The initial configuration load lacked the freshly rebuilt chain-adapters output;
the targeted build resolved it. An attempted repository ESLint invocation cannot
qualify these tooling paths: MJS files are intentionally ignored and the existing
MTS stress config is outside the TypeScript project service. That attempt is
not a lint pass, and no lint gate was changed. Full application build/typecheck,
full application test coverage and full repository lint were not rerun for this
tooling-only continuation; hosted checks remain required.

## Remaining work and integration

The installed Playwright package matches the repository pin, but the managed
Chromium, Firefox and WebKit executables are absent in this executor. The runner
records each as unavailable (ENOENT). The system Chromium launcher also lacks its
target binary. No application browser replay, engine comparison, overlapping
journal workload or explanation of the original four Chromium crashes is claimed.

Continue with the equipped-host matrix in the parent
[stress handoff](GHOSTPAY_STRESS_REPLAY_20261127.md), using a fresh results directory
for each invocation and retaining zero retries and all existing assertions.
Before parent/main integration, recheck current heads, ownership, required CI and
the legitimate integration lease. Publish this as a draft child of #765; do not
mark the parent branch or GhostPay release qualified from these tooling tests.
