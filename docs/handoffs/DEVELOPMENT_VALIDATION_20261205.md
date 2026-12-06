# Development validation outcomes — December 5, 2026 Pacific

## Problem and scope

The parallel research workflow can look successful when its agent failed and no
verified report was produced. The December 5 security-review execution in
[run 47603369406](https://github.com/djshellshoxxx/GhostPay/actions/runs/47603369406/job/145936464530)
reported `expired_secret_key`, while the research job was green and verification
was skipped. Separately, `scripts/agent/affected.mjs --run` could return exit 0
for unmapped workflow/infra changes despite running no applicable checks.

Implementation base: `3d233bc0f0358162229a9fb569d61c447ee5c83f`.
Reuse `automation/ghostpay-parallel-review-wave-20261103`, original merged PR #53.
Its pre-publication head `03a3f5701c89e19667f309bb5f01bd36793a5474` is an ancestor
of the base with no unique unmerged work. No new remote branch is required.
The open-PR ownership review inspected all 177 open PR file inventories: none
owns `scripts/agent/*` or this outcome-reporting implementation. Preserve #212's
action-comment updates and #492's separate action-pin changes; this repair
changes neither pins nor their version comments.

## Changes

- Remove failure masking from the research agent and verified-report download.
  Existing unconditional evidence/cost uploads remain available after failure.
- Record fixed outcome labels and refuse success unless execution, report
  verification and publishable-artifact upload succeeded. A report passing these
  structural checks is not a claim of implemented or qualified product behavior.
- Preserve independent matrix lanes after another fails, while refusing to start
  publication jobs after workflow cancellation. Cancellation cannot undo a
  remote operation that already completed before the cancellation arrived.
- Record a positive `held-existing` disposition for an existing same-repository,
  main-targeting research lane. Forks and other-base PRs cannot impersonate that
  ownership. Failure to read ownership now stops before staging a document.
- Require a successful PR action, positive numeric PR number, and operation
  `created`, `updated` or `none`. An existing unchanged PR is labeled `unchanged`;
  an empty or inconsistent action result cannot imply publication.
- Keep outcome summaries limited to validated lane names and fixed labels.
  Correct the literal `$10` cost-target text without changing billing behavior,
  schedule, model configuration or any spending limit.
- Make the affected runner return exit 2 for incomplete mapping before
  dependency checks or validation subprocesses. Its read-only and JSON plans
  remain available; mapped builds/checks and failure propagation are unchanged.
  Git discovery subprocesses can precede classification when `--files` is absent.

The existing permissions, action pins, merge gates, cache safeguards, draft-only
research publication and product scope remain unchanged. No application,
contract, dependency-version, privacy-mode activation or deployment change is
included.

## Local verification

Isolated checkout of the exact base, Node `24.22.3`, npm `11.19.1`, Python
`3.12.16`, Bash and jq. The focused suites use Node built-ins and synthetic
temporary workspaces; no dependency installation, network call, paid agent or
live wallet/provider is needed. This is targeted source qualification, not a new
clean-install or application/browser qualification.

Before repair:

- Existing research-workflow and automation-hardening suites: 27 passed.
- Expanded research suite against the old workflow: 7 passed, 10 failed. These
  failures cover the missing outcome contract and actual previous staging
  behavior; they do not represent ten independently discovered product bugs.
- New affected-runner suite against the old runner: 5 passed, 4 failed. The
  mixed-path test observed its fixture marker being written: validation had
  started despite an unmapped path. The unmapped-only installed case exited 0.

After repair:

```bash
node --test \
  scripts/tests/ghostpay-parallel-review-workflow.test.mjs \
  scripts/tests/ghostpay-automation-hardening.test.mjs \
  scripts/tests/ghostpay-codex-cloud-workflow.test.mjs \
  scripts/tests/ghostpay-codex-cloud-gate.test.mjs \
  scripts/tests/workflow-files.test.mjs \
  scripts/tests/workflows.test.mjs \
  scripts/agent/workspaces.test.mjs \
  scripts/agent/affected.test.mjs
```

**79 passed, 0 failed, 0 skipped.** Includes 19 new tests. The CLI tests execute
actual mapped fixture scripts to check dependency order, successful execution,
failure propagation and absence of execution for incomplete plans. The workflow
tests execute the shipped shell with synthetic outcomes and an offline `gh`
stub; they do not execute GitHub Actions itself.

- YAML mapping and unique step IDs: passed using PyYAML BaseLoader.
- All eight workflow shell blocks: `bash -n` passed.
- `bash scripts/check-actions-pinned.sh`: 120 references passed.
- `bash scripts/scan-secrets.sh`: passed.
- `git diff --check`: passed.

Independent AI-assisted code review found no blocking findings and independently
ran the outcome, automation-hardening and affected-CLI suites: **46 passed,
0 failed, 0 skipped**. This is neither a formal GitHub approval nor an external
security audit. The new affected test must be included in the commit; the
existing CI `scripts/agent/*.test.mjs` glob then discovers it.

## Remaining execution conditions

The expired API credential still needs replacement through the appropriate
secret-management interface. The available GitHub connector does not expose
secret-management operations, and no secret value was read, requested in chat,
changed or printed. Development selects the first nonempty of
`GHOSTPAY_OPENAI_API_KEY`, `OPENAI_API_KEY`, `PATCHTRACE_OPENAI_API_KEY`; research
selects the first two. Fix the selected credential before a real funded canary.

PR-event validation does not start paid research or publication jobs. A future
authorized canary must establish real execution and report publication after
the credential repair. Local stubbed action outcomes do not establish that.

Publish this reviewed tree using an expected-head update on the existing lane,
then qualify its normal PR checks. Preserve the existing generation-81
integration coordinator; this task does not acquire or change the integration
lock, supply a formal approval, waive Mythril findings, merge main or deploy.

## Next worker

Verify this candidate's current head and CI; carry forward the source-qualified
outcome and affected-runner fixes. Check that the new CLI suite is tracked and
that normal workflow validation runs it through the existing CI inventory.
Resolve the selected expired credential through secret management, then run a
bounded canary only under the existing execution authorization. Route integration
through the existing coordinator and preserve all current release gates.
