# Handoff: Mythril owner-approvable disposition gate (2026-12-02)

Worker: Claude Code (lead, single worker). Branch `audit/mythril-disposition-gate-20261202`, base main
`0934ea094cb1db90293b74d2d1e9d9324e09a883`, draft PR djshellshoxxx/GhostPay#819. AI-assisted engineering work; not an
audit. Nothing deployed, released or approved.

## State

| Deliverable | Path | State |
|---|---|---|
| D1 registry | `docs/audits/mythril-dispositions.json` | 12 entries R1–R12, all `ownerApproval.status: "pending"` |
| D2 checker + tests | `scripts/contract-analysis/mythril-disposition-check.mjs`, `scripts/tests/mythril-disposition-check.test.mjs` | 15/15 pass |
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
| Acceptance suite | `node --test scripts/contract-analysis/*.test.mjs scripts/tests/mythril-*.test.mjs scripts/tests/contract-analysis-workflow.test.mjs` | 49/49 pass (the first glob matches no test file; the suite lives in `scripts/tests/` so CI's script-test job runs it) |
| All script tests | `node --test scripts/testnet/*.test.mjs scripts/regtest/*.test.mjs scripts/tests/*.test.mjs scripts/agent/*.test.mjs` | 293 pass, 0 fail, 1 pre-existing skip (ssh-keygen absent) |
| Checker mutation | 7 hand mutants (approval, expiry, closure, truncation, duplicate, runner rc, verdict) | 7/7 killed |
| Recorded CI report, all records | checker on artifact 15233488485 (`fd5e5911`, report sha256 `305843a9…0c985`) | 12/12 matched, 12 awaiting owner, exit 1; approved registry copy: 12 suppressed, exit 0 |
| Recorded nightly on base | checker on artifact 15544596857 (`0934ea09`, report sha256 `66b58dea…705db`) | 11 matched awaiting owner, R12 unused, exit 1 |
| Option A patch | `git apply --check docs/audits/mythril-disposition-gate-authority.patch`; tests on patched tree; ad-hoc release-gate run | applies; 44/44 pass; release gate passes with approved registry, rejects with committed (pending) registry |
| Secrets / pins | `bash scripts/scan-secrets.sh`; `bash scripts/check-actions-pinned.sh` | OK; OK (120 refs) |
| Scope law | `git diff origin/main -- packages/contracts/scripts/run-mythril.sh packages/contracts/src` | empty |

## Local Mythril run (D5)

In progress at this commit (unchanged `run-mythril.sh`, all five targets, started 2026-12-02 03:47 UTC). Results follow in a later commit.

## Next

1. Owner: decide option A, B or C (`docs/audits/MYTHRIL_OWNER_DECISION_PACKET.md`). For A, approve entries in a reviewed
   PR and apply the stored patch; consider branch protection or CODEOWNERS for the registry.
2. Hosted CI on #819 shows the report-only summary on the mythril job; the job stays red until option A lands.
3. Donor PRs #212, #225, #468, #763 remain open; each has a comment recording the port.
