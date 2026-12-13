# Mythril gate: owner decision packet (2026-12-02)

Status: **option A chosen by the owner on 2026-12-13** (Sheldon Davidson, "Accept them", in his Claude project chat in
reply to the A/B/C summary). All 13 entries carry `ownerApproval.status: "approved"` (`djshellshoxxx`, 2026-12-13,
#819) and the gate-authority patch is applied on this branch. The approval takes effect only when the owner merges #819.
The packet's precondition (branch protection or CODEOWNERS so approval is a protected owner action) is a repository
setting and is **not** done by this PR. Everything below is AI-assisted engineering analysis. It is **not an external or
professional audit**, and it does not qualify GhostPay for deployment, mainnet or real funds. Nothing in this packet
approves a disposition: only the owner can, by editing `ownerApproval` in a reviewed pull request.

| Item | Value |
|---|---|
| Base | main `0934ea094cb1db90293b74d2d1e9d9324e09a883` |
| Registry | [`mythril-dispositions.json`](mythril-dispositions.json): 13 entries, all `ownerApproval.status: "approved"` (owner, 2026-12-13), `expiresAt` 2027-06-01 |
| Checker | [`scripts/contract-analysis/mythril-disposition-check.mjs`](../../scripts/contract-analysis/mythril-disposition-check.mjs) (report only today) |
| Option A patch | [`mythril-disposition-gate-authority.patch`](mythril-disposition-gate-authority.patch), applied on this branch 2026-12-13 after the owner chose A |
| Toolchain | Mythril 0.24.8 through `mythril-compat.py`, solc 0.8.28, runner `run-mythril.sh` (900 s, `-t 3`, optimizer 200, `cancun`) unchanged |
| Evidence | CI artifacts 15233488485 (`fd5e5911`, R1–R12), 15388493183 (`0934ea09`, R1–R11 + R13), 15544596857 (nightly on `0934ea09`, R1–R11) and a cancelled partial run 15570453006, recorded in [`data/mythril-disposition-gate-20261202/`](data/mythril-disposition-gate-20261202/) |
| Handoff with commands and results | [`docs/handoffs/MYTHRIL_DISPOSITION_GATE_20261202.md`](../handoffs/MYTHRIL_DISPOSITION_GATE_20261202.md) |

## Why a decision is needed

Mythril 0.24.8 has no per-finding suppression, and `run-mythril.sh` fails on every reported issue. The same 11
historical records (plus R12 and R13, each reported in some runs since November 27) keep the `contract-analysis / mythril` job red on every PR and nightly
run. Because `release.yml` builds only after both analyzers succeed, **no tagged release can be built while this job
is red.** A permanently red job also hides a genuinely new finding behind the old ones.

## The 13 records

R13 was added on 2026-12-02 after the coordinator's evidence reconciliation on #819 found it in artifact 15388493183
(first noted in the #763 comparison of 2026-12-01): the packet's earlier "12 records" was incomplete. Every retained
report (7 complete runs across `fd5e5911`, `862cf5fc`, `0934ea09` and this branch) now has zero unlisted issues, and
the checker without R13 fails that report with `UNLISTED_ISSUE` (regression test on the real report).

All analysed sources are byte-identical to main. Every cited test exists by name, and each entry binds the digest of
its cited test files and everything they import (`evidenceSourcesSha256`), so a same-name test whose assertions or
fixtures change no longer matches. All 66 tests in the four evidence files passed locally on 2026-12-02 with Foundry
1.8.5 and solc 0.8.28 (default profile, the four cited fuzz tests at 10,000 runs), recorded in
[`data/mythril-disposition-gate-20261202/local-forge-evidence.json`](data/mythril-disposition-gate-20261202/local-forge-evidence.json);
the CI step re-runs them on every analysed commit.

| Id | SWC | Sev | Location (function : file : line, PC) | Verdict | Evidence (tests) | Residual risk |
|---|---|---|---|---|---|---|
| R1 (EXP-1) | 116 | Low | GhostPaySweepRelayer `sweep` : src:83, PC 785 | intended | 10 in `MythrilExpiryDispositions.t.sol` (boundary, replay, cross-chain, same-nonce revocation, 10k fuzz) | Producer timestamp latitude stretches or shrinks the submission window of an owner-signed order |
| R2 (EXP-2) | 116 | Low | PolicyAccount `requestWithdraw` : src:161, PC 1876 | intended | 11 (incl. scope test, 10k fuzz) | As R1; the full delay always runs from acceptance |
| R3 (EXP-3) | 116 | Low | PolicyAccount `proposeDestination` : src:262, PC 5077 | intended | 11 (incl. scope test, 10k fuzz) | As R1; `2 × delay` timelock always runs |
| R4 | 110 | Low | modelled clone `0x72c6…5015` fallback, PC 30 | false-positive | 5 in `MythrilFactoryDispositions.t.sol` (real PC 30 is `GAS`) | None identified |
| R5 | 107 | Medium | PolicyAccountFactory `deploy` : src:117, PC 999 | intended | 7 (reentrancy, hijack, rollback, call order) | None exploitable identified |
| R6 | 107 | Low | `deploy` : ReentrancyGuard.sol:99, PC 1170 | false-positive | 3 (flagged write is the guard release) | None identified |
| R7 | 113 | Low | `deploy` : src:131, PC 1668 | accepted-residual | 3 (fail-closed reads, full rollback) | **Availability:** a fee token whose views revert blocks fee-charging deploys (N1, #217) |
| R8 | 113 | Low | `deploy` : src:132, PC 1781 | accepted-residual | 3 | As R7; reported only in some runs |
| R9 | 107 | Medium | `deploy` : Clones.sol:104, PC 2887 | intended | 6 (front-run deploys the victim's own policy, atomic failure) | None exploitable identified |
| R10 | 107 | Low | `deploy` : SafeERC20.sol:227, PC 2978 | false-positive | 3 (incl. 10k fuzz: call target is the immutable `FEE_TOKEN`) | None identified |
| R11 | 104 | Medium | `deploy` : SafeERC20.sol:227, PC 2978 | false-positive | 9 (the return value is checked; the path is the specified fee waiver) | A token needing > ~7.7M gas for `transferFrom` can be starved into the waiver (fee loss for the recipient that chose it) |
| R12 (PC 2272) | 113 | Low | `deploy` : src:154, PC 2272 | accepted-residual | 5 (incl. the ported #763 read-outage test) | **Availability (#763):** an immutable fee token with persistent read failures can block deploys through that factory indefinitely |
| R13 (PC 2978) | 113 | Low | `deploy` : SafeERC20.sol:227, PC 2978 (fee `transferFrom` after the three snapshot reads) | accepted-residual | 6, incl. new `test_R13_failedPriorReadMeansTransferNeverRunsAndDeployRetries` (each prior read failing: deploy reverts, `transferFrom` never attempted, nothing moves, retry charges one fee; fails on a scratch mutant that reads after the transfer) | Availability, as R7/R8/R12 |

Totals: 10 Low, 3 Medium; 0 confirmed vulnerabilities; 5 intended behaviour, 4 analyser false positives, 4 accepted
residuals (all availability, all on the not-yet-deployed scheme-2 factory). Full rationale, fingerprints and test lists:
[`mythril-dispositions.json`](mythril-dispositions.json); source analysis: [expiry](mythril-14290880802-expiry-dispositions.md),
[factory](mythril-14290880802-factory-dispositions.md), [PC 2272](https://github.com/djshellshoxxx/GhostPay/pull/763),
[remediation report §2](security-remediation-20261118.md).

**Residual availability dependency (#763, R7/R8/R12/R13).** `PolicyAccountFactory.FEE_TOKEN` is immutable. If the configured
fee token's `balanceOf`/`allowance` start reverting (paused, upgraded, broken), every fee-charging `deploy` through that
factory fails closed until a new factory is deployed, and funds already sent to counterfactual policy addresses of that
factory cannot be claimed through it. No scheme-2 factory is deployed today. #217 (open) adds a deploy-time
acknowledgement; it does not remove the dependency.

## Options

### A. Accept the dispositions (recommended)

**Precondition (not done here, owner only):** approval must be a protected owner action, not a string anyone with push
access can write. Before step 1, enable branch protection on `main` with a required review from the owner (or a CODEOWNERS
rule for `docs/audits/mythril-dispositions.json` and `.github/workflows/`). The checker validates the shape of an
approval, not who made it. The coordinator review on #819 asks that option A not be applied, and protections not be
changed, under coordinator authority.

Exact steps, in a pull request the owner reviews:

1. In [`mythril-dispositions.json`](mythril-dispositions.json), for each entry the owner accepts, replace
   `"ownerApproval": {"status": "pending", "approvedBy": null, "date": null, "prUrl": null}` with
   `"ownerApproval": {"status": "approved", "approvedBy": "<owner GitHub login>", "date": "<YYYY-MM-DD>", "prUrl": "https://github.com/djshellshoxxx/GhostPay/pull/<this PR>"}`.
   Approving a subset is allowed; every unapproved entry keeps the gate red. Optionally shorten `expiresAt`.
2. Make the checker the pass/fail authority: from the repository root run
   `git apply docs/audits/mythril-disposition-gate-authority.patch`, then
   `node --test scripts/tests/contract-analysis-workflow.test.mjs scripts/tests/mythril-*.test.mjs` (48 tests passed on
   the patched tree, 2026-12-02). The patch:
   - `contract-analysis.yml`: only runner exit **1** (issues reported) is handed to the disposition gate; crashes, kills,
     timeouts (any other nonzero exit) still fail the runner step. The recorded `exit-code.txt` stays the runner's own.
     The disposition step becomes the gate and runs the checker in **gate mode**: `--mode gate --expected-commit
     "$REQUESTED_COMMIT"` requires the collected metadata, both recorded commits equal to the analysed commit, and forge
     results in which every cited evidence test passed on that checkout (fuzz evidence at 10,000 runs).
   - `release.yml`: the analysis gate accepts Mythril `runnerExitCode` 1 only after re-running the checker in gate mode
     on this run's own artifact (report, metadata, `forge-evidence.json`) against the tagged commit's registry. Echidna
     is unchanged.
   - Tests for both; `run-mythril.sh`, detector settings and Solidity sources are untouched.
3. Commit both, open the PR, confirm `contract-analysis / mythril` is green. It turns red again by itself when any
   issue is new or moved, a cited test or any file it imports changes (same-name drift included) or fails, the analysed
   sources (import closure) or the runner/toolchain change, the metadata does not pin the analysed commit, or an entry
   expires.

Consequences: release and PR signal restored; new findings become visible. The four availability residuals are
accepted for the beta scope and must be revisited before any production scheme-2 deployment (#217, N1). The
dispositions remain AI-assisted analysis; an external audit is still required before mainnet.

### B. Remediate in source

Contracts are undeployed, so source changes are possible. Cheapest remediation per record:

| Records | Cheapest source change | Effect and cost |
|---|---|---|
| R1–R3 | None that keeps time-based expiry: the detector flags any `block.timestamp` branch. Block-number deadlines would remove it | Changes the signed-order and policy spec; L2 block times vary. Not recommended |
| R4 | Deploy full `PolicyAccount` contracts with CREATE2 instead of EIP-1167 clones | Much higher deploy gas (a full runtime copy per account instead of a 45-byte proxy; not measured here), new addresses and factory spec. Not recommended for an analyser artifact |
| R5, R9 | Collect the fee after clone creation and `initialize` | Small reorder; same atomicity (one transaction). R6 stays (guard release after any call) |
| R7, R8, R12, R13 | Remove the snapshot reads | **Weakens the exact balance-delta invariant** (`docs/CONTRACTS_SPEC.md`). Not acceptable |
| R11, R12 | Replace the waiver (`trySafeTransferFrom` + snapshots) with a strict `safeTransferFrom` that always reverts | Removes the waiver branch; a refusing token or recipient (e.g. blocklisted) then blocks fee-charging deploys. Spec change |
| R10 | None (the target is already immutable) | — |
| R5–R13 together | Remove the fee from the factory | Product and fee-schedule decision |

Any `packages/contracts/src` change invalidates every registry entry (shared import-closure digest) and requires:
new Mythril runs of all five targets, a refreshed registry and review, full `forge test` (10k fuzz), gas snapshot,
NatSpec, Slither, Echidna, spec/`DEVIATIONS.md` updates and a new review pass. Expect days of work and a new review
cycle; at best it removes R5, R9 and possibly R11/R12, so the gate would still need option A or C for the rest.

### C. Keep the gate red

No change. Consequences: every PR touching contracts and every nightly shows a red job; `release.yml` cannot build a
release; a genuinely new Mythril finding is indistinguishable from the known 13 unless someone reads the
report-only disposition summary this PR adds (which remains useful as a triage aid).

## Recommendation

**Option A for the beta scope**, approving all 13 entries in one owner-reviewed PR, with the four availability
residuals (R7, R8, R12, R13) accepted explicitly and tracked against #217 before any production scheme-2 deployment.
Reasoning: no record is a confirmed vulnerability; the remediations that would silence the detector either weaken a
security invariant (R7/R8/R12/R13), change the signed-order or fee spec (R1–R3, R11), or leave most records in place
(R5/R9); and option C blocks releases while hiding new findings. Option A keeps the runner strict, makes every new or
changed issue fail again, and expires on 2027-06-01 to force re-review.

## Controls and limitations

- Report mode (CI today) is advisory: it accepts absent metadata or forge results as notes. Gate mode (option A only)
  requires both, plus commit pins.
- The checker trusts the registry file in the checked-out commit. `main` has no branch protection or required reviews
  (remediation report §4 item 8): anyone who can push could set `approved`. Enabling branch protection with a required
  owner review (or a CODEOWNERS rule for `docs/audits/mythril-dispositions.json`) is recommended with option A.
- Targets are bound by the unchanged runner's output order; Mythril JSON omits internal exceptions and timeouts, so a
  clean document does not prove complete symbolic execution. Timeout-dependent records (R8, R12, R13) may be absent from a
  run; an unused entry is reported, not failed.
