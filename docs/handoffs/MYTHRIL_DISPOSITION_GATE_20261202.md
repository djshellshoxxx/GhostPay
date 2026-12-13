# Handoff: Mythril owner-approvable disposition gate (2026-12-02)

Worker: Claude Code (lead, single worker). Branch `audit/mythril-disposition-gate-20261202`, base main
`0934ea094cb1db90293b74d2d1e9d9324e09a883`, draft PR djshellshoxxx/GhostPay#819. AI-assisted engineering work; not an
audit. Nothing deployed, released or approved.

## State

| Deliverable | Path | State |
|---|---|---|
| D1 registry | `docs/audits/mythril-dispositions.json` | 13 entries R1–R13, all `ownerApproval.status: "pending"` (R13 added 2026-12-02 after the coordinator's evidence reconciliation) |
| D2 checker + tests | `scripts/contract-analysis/mythril-disposition-check.mjs`, `scripts/tests/mythril-disposition-check.test.mjs` | 19/19 pass; report and gate modes, evidence-source digests, forge results |
| D3 workflow | `.github/workflows/contract-analysis.yml` (report-only step), `scripts/tests/{contract-analysis-workflow,mythril-runner}.test.mjs` | runner step keeps its exit code; job stays red |
| D4 packet + patch | `docs/audits/MYTHRIL_OWNER_DECISION_PACKET.md`, `docs/audits/mythril-disposition-gate-authority.patch` | patch stored, not applied |
| Evidence port | `packages/contracts/test/MythrilFactoryPostFeeRead.t.sol` (+1 `.gas-snapshot` line) from #763 | passes |
| Recorded evidence | `docs/audits/data/mythril-disposition-gate-20261202/` | two CI artifacts (gzip report + metadata) and the local run |

The registry generator was a one-off script (not committed); fingerprints come from CI artifact 15233488485 and the
repository, dispositions from `docs/audits/mythril-14290880802-{expiry,factory}-dispositions.md`,
`security-remediation-20261118.md` §2 and the #763 record. Any `packages/contracts/src`, imported OpenZeppelin file,
`run-mythril.sh`, `mythril-compat.py` or Mythril/solc pin change makes every entry stale (by design).

## Toolchain set-up (this container)

```bash
curl -fsSL -o foundry.tgz https://github.com/foundry-rs/foundry/releases/download/v1.8.5/foundry_v1.8.5_linux_amd64.tar.gz
# sha256 6c66ffcc55fa4249197721baa3098bc208014ea1d8aa04b2ed50ac6bccffb226 = infra/integration/Dockerfile.runner pin
curl -fsSL -o solc-0.8.28 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.28+commit.7893614a
# sha256 9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25 = .github/actions/setup-forge pin; installed to ~/.svm/0.8.28
uv venv -p /usr/bin/python3.12 myth-venv && VIRTUAL_ENV=myth-venv uv pip install 'mythril==0.24.8' 'solc-select==1.2.0' 'setuptools<81'
# `myth` on PATH = myth-venv python running packages/contracts/scripts/mythril-compat.py; `myth version` -> v0.24.8
```

The proxy did not block solc or Foundry downloads. `npm ci --ignore-scripts && npm run build:libs` rc 0.

## Commands and results

| Check | Command | Result |
|---|---|---|
| Evidence-test names | every `evidenceTests[].name` grepped as `function <name>(` in its file (also enforced by the checker) | 12/12 entries resolve |
| Mythril disposition units | `forge test --offline --match-contract '^Mythril' --no-match-test "testFuzz\|invariant"` (packages/contracts) | 61/61 pass (4 suites: ExpiryPolicy 19, ExpirySweep 9, FactoryDispositions 32, FactoryPostFeeRead 1) |
| Cited fuzz at 10k | `forge test --offline --match-test "testFuzz_R10_callTargetsAreFixedForAnyCallerInput\|testFuzz_exp[123]_producerTimestampOnlyGatesAcceptance"` | 4/4 pass, 10,000 runs each |
| Full contracts (dev profile) | `FOUNDRY_PROFILE=dev forge test --offline` | 491/491 pass |
| Gas / fmt / NatSpec | `forge snapshot --offline --check --no-match-test "testFuzz\|invariant"`; `forge fmt --check`; `bash scripts/check-natspec.sh` | rc 0 / rc 0 / rc 0 (ported test gas 1253200, identical to #763) |
| Import closure | checker closure vs solc metadata `sources` of the five targets in `out/` | identical 36 files |
| Acceptance suite | `node --test scripts/contract-analysis/*.test.mjs scripts/tests/mythril-*.test.mjs scripts/tests/contract-analysis-workflow.test.mjs` | 53/53 pass (the first glob matches no test file; the suite lives in `scripts/tests/` so CI's script-test job runs it) |
| All script tests | `node --test scripts/tests/*.test.mjs` (head `a4880683`) | 269 pass, 0 fail, 1 pre-existing skip (ssh-keygen absent); the wider command incl. testnet/regtest/agent: 293/294 at `f9e08b6c` |
| Checker mutation | 13 hand mutants (approval, expiry, closure, truncation, duplicate, runner rc, verdict, evidence digest, commit pin, metadata required, forge status, forge required, duplicate-suite order) | 13/13 killed |
| Evidence-test results | `forge test --offline --match-path 'test/Mythril*.t.sol' --json` (default profile) | 65/65 Success, 4 fuzz tests at 10,000 runs; trimmed in `local-forge-evidence.json` |
| Recorded CI report, all records | checker on artifact 15233488485 (`fd5e5911`, report sha256 `305843a9…0c985`) | 12/12 matched, 12 awaiting owner, exit 1; approved registry copy: 12 suppressed, exit 0 |
| Recorded nightly on base | checker on artifact 15544596857 (`0934ea09`, report sha256 `66b58dea…705db`) | 11 matched awaiting owner, R12 unused, exit 1 |
| Option A patch (gate mode) | `git apply --check docs/audits/mythril-disposition-gate-authority.patch`; tests on patched tree; ad-hoc release-gate run | applies; 48/48 pass; release gate passes with an approved registry copy, rejects with the committed (pending) registry |
| Secrets / pins | `bash scripts/scan-secrets.sh`; `bash scripts/check-actions-pinned.sh` | OK; OK (120 refs) |
| Scope law | `git diff origin/main -- packages/contracts/scripts/run-mythril.sh packages/contracts/src` | empty |

## Local Mythril run (D5)

Unchanged runner, all five targets, 2026-12-02 03:47:14–04:37:33 UTC (4 vCPU container, Python 3.12, Mythril 0.24.8
through `mythril-compat.py`, solc 0.8.28). From `packages/contracts`:

```bash
PATH=<dir with a `myth` wrapper running mythril-compat.py>:$PATH bash scripts/run-mythril.sh > raw/report.log 2>&1; echo $? > raw/exit-code.txt
ANALYZER=mythril ANALYSIS_OUTCOME=failure REQUESTED_COMMIT=$(git rev-parse HEAD) python3 scripts/collect-analysis-report.py raw artifact
node scripts/contract-analysis/mythril-disposition-check.mjs --report artifact/report.log --metadata artifact/metadata.json \
  --forge-results docs/audits/data/mythril-disposition-gate-20261202/local-forge-evidence.json
```

| Target | Result |
|---|---|
| GhostPayRouter | `success:true`, 0 issues |
| GhostPaySweepRelayer | 1 issue: SWC-116 Low PC 785 line 83 (R1) |
| GhostPayPolicyRouter | `success:true`, 0 issues |
| PolicyAccount | 2 issues: PC 1876 (R2), PC 5077 (R3) |
| PolicyAccountFactory | 7 issues: R4, R5, R6, R7, R9, R10, R11 |

Runner exit 1 (unchanged gate, red). Report sha256 `e55fbdcb8a7641640f920e846bc8af45b697622625bf35dcc300c5cad43843b7`
(254,562 bytes), recorded in `docs/audits/data/mythril-disposition-gate-20261202/local-a4880683/`. R8 (PC 1781) and R12
(PC 2272) were not reproduced: both are timeout-dependent (R8 was also absent from the 2026-11-18 local run, R12 from the
`0934ea09` nightly). No new record appeared.

Checker on this real report: report mode exit 1 (10 matched, 10 awaiting owner, R8/R12 unused); gate mode with
`--expected-commit a488068366a6b929d4c61f03c33ed8de7f5edfb0` exit 1 (awaiting owner); gate mode with an approved
registry copy (scratch, not committed) exit 0, 10 suppressed.

## Review follow-up (coordinator source review on #819)

Same-name evidence drift is caught by `evidenceSourcesSha256`. Exact-source results come from `--forge-results`. Report
mode and gate mode are separate: gate mode requires metadata, commit pins and forge results. The packet states the
protected-approval precondition. CodeQL `js/incomplete-sanitization` on the summary escaper is fixed (`788101c9`).

## CI on the PR

`ts-check` and `typescript` fail at `npm audit --omit=dev --audit-level=high` on a new `ws` advisory
(GHSA-37g9-w4hg-h9qr; the root override pins `ws` 8.21.0). This PR changes no dependency, and the fix is out of this
task's scope; it is reported on the PR. `contract-analysis / mythril` is red by design.

## R13 reconciliation (2026-12-02, after the coordinator comment on #819)

Artifact 15388493183 (main `0934ea09`, report sha256 `8c0e4a2bef203fd8fadc684ddc43797130505fbcb852068fbe9fef5d7f8ea500`,
312,213 bytes, exit 1, not truncated) holds a Low SWC-113 at `PolicyAccountFactory.deploy`, SafeERC20.sol:227, PC 2978:
the fee `transferFrom` flagged because it follows the three snapshot reads. Against R1–R12 the checker reported it as
`UNLISTED_ISSUE` and exited 1 (fail closed). Added R13 (accepted-residual, availability as R7/R8/R12), with a new bounded
test `packages/contracts/test/MythrilFactoryTransferAfterReads.t.sol` (`test_R13_failedPriorReadMeansTransferNeverRunsAndDeployRetries`):
for each prior read failing, the deploy reverts, state-diff recording shows no `transferFrom` attempt (a storage counter
alone is rolled back by the revert), nothing moves, and the same deploy succeeds after recovery with one fee. It fails
on a scratch mutant that moves the allowance snapshot after the transfer (`[FAIL: transferFrom attempted]`) and passes on
the real source. Gas snapshot +1 line.

Sweep of every retained mythril artifact with the 13-entry registry (report mode): 15233488485, 15388493183,
15311348078, 15243053479, 15544596857, 15573029530 and the local run: 0 unlisted in each (10–12 matched, the rest
timeout-dependent and unused). PR-head runs 15569647050, 15570040271, 15570453006 (cancelled) and 15569820243 (skipped)
fail closed (`REPORT_INCOMPLETE`, `RUNNER_ERROR`, `REPORT_MISSING`); 15570453006 (2 of 5 documents) is a test fixture.

## Refresh onto main 2dc73377 (2026-12-13)

Branch conflicted with main only in `docs/ai/ACTIVE_WORK.md`; merged `origin/main` (`2dc73377`) without rewriting
history, keeping this entry on top of main's claims. `packages/contracts/src` and `run-mythril.sh` stay byte-identical
to main. The nightly mythril artifact for `2dc73377` (16633013799) could not be fetched from this environment, so the
unchanged runner was re-run locally on main `2dc73377` (Python 3.12, Mythril 0.24.8 via `mythril-compat.py`, solc 0.8.28
matching the repo sha256 pin), recorded in `docs/audits/data/mythril-disposition-gate-20261202/local-2dc73377/`
(report sha256 `8102be46cbc0941d5bc592f5dc1244ebfe887092283f27256e07e1a562e5f308`, 254,068 bytes, not truncated).

- Runner exit 1, 10 issues: R1–R7, R9–R11. Mediums are the same three: R5 (SWC-107, `deploy` line 117, PC 999),
  R9 (SWC-107, Clones.sol:104, PC 2887), R11 (SWC-104, SafeERC20.sol:227, PC 2978). R8, R12, R13 not reproduced
  (timeout-dependent, as before). No new record.
- Checker, report mode with `--metadata` and `--forge-results`: 10 matched, 0 blocked, 0 unlisted, 10 awaiting owner,
  exit 1. Every fingerprint (target and flagged source, import closure, toolchain) still matches current main.
- `forge test --offline --match-path 'test/Mythril*.t.sol' --json` (Foundry 1.8.5, repo-pinned sha256): 66/66 Success.
- `node --test scripts/tests/mythril-*.test.mjs scripts/tests/contract-analysis-workflow.test.mjs`: 55/55 pass.

Independent re-read of the three mediums agrees with the registry: R5 and R9 are the intended fee-before-deploy order
under `nonReentrant` with an immutable fee token and an address only this factory can create; R11 is a false positive
because `trySafeTransferFrom`'s result is checked and the waiver path requires unchanged balances and allowance. No source
change is proposed; the decision stays with the owner per the packet.

## Owner decision: option A (2026-12-13)

The owner chose option A ("Accept them", 2026-12-13, in his own words in the project chat). On this branch:

- `docs/audits/mythril-dispositions.json`: all 13 `ownerApproval` blocks set to `approved`, `djshellshoxxx`,
  `2026-12-13`, this PR. No other registry field changed.
- `git apply docs/audits/mythril-disposition-gate-authority.patch` (applies cleanly on the merged tree): the
  contract-analysis mythril job and the release analysis gate now use the checker in gate mode.
- Tests that pinned the pre-decision state were updated: fail-closed behaviour is now exercised on a pending copy of
  the registry built in the test, and the committed registry is asserted approved. `node --test
  scripts/tests/contract-analysis-workflow.test.mjs scripts/tests/mythril-*.test.mjs`: 55/55. Full `scripts/tests`:
  the same 6 failures with and without this change (environment: unbuilt libs and no network), none in Mythril files.
- Gate mode on the local `2dc73377` run (`--expected-commit 2dc73377…`, metadata and forge results): exit 0,
  10 suppressed, 0 awaiting, 0 unlisted.

Not done, owner only: the packet's precondition (branch protection on `main` with a required owner review, or a
CODEOWNERS rule for the registry and workflows). `main` reports no branch protection today. Merging #819 is the owner's
step; the approvals mean nothing until then.

## Checker fail-closed corrections (2026-12-13)

Two review findings on blob `1c897c95` (#819 comments 7403061492 and 7404316721), both making the gate stricter:

- `parseForgeResults`: the same test in two suites of one file is judged by its weakest result. A failure wins in
  either order; two successes keep the lower fuzz depth, and an unrecorded depth (null) wins. Before, the last
  success overwrote an earlier shallow one.
- `checkMetadata`: `retainedBytes` must equal the byte length of the report given, not only `fullReportBytes`
  (both modes). In gate mode `analysisOutcome` must be `"success"`. The reviewer proposed "failure when issues
  exist", which matched the pre-patch workflow; with the authority patch the analysis step exits 0 for runner exit
  1, so a valid run always records `"success"` (crash/timeout fail the step; cancel/skip give other outcomes), and
  `release.yml` already requires `"success"`.
- Gate fixtures now use the recorded 12-issue run with outcome `"success"` (the recorded run predates the patch and
  says `"failure"`; a test pins that). The committed `local-2dc73377/metadata.json` also predates the patch
  (`"failure"`), so gate mode rejects it as-is; with outcome `"success"` it passes (exit 0, 10 suppressed).
- New regressions fail on the old checker (3 tests) and pass on the new one. Mythril/workflow suites: 50/50 on
  Node 22.23.5. `scan-secrets` and `check-actions-pinned` OK.

## Next

1. Owner: decide option A, B or C (`docs/audits/MYTHRIL_OWNER_DECISION_PACKET.md`). For A, approve entries in a reviewed
   PR and apply the stored patch; consider branch protection or CODEOWNERS for the registry.
2. Hosted CI on #819 shows the report-only summary on the mythril job; the job stays red until option A lands.
3. Donor PRs #212, #225, #468, #763 remain open; each has a comment recording the port.
4. Separate dependency PR for the `ws` advisory (raise the override to the first patched release, regenerate the lockfile).
