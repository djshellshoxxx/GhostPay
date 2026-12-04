# Shielded change-note safety and independent source review

## Source and scope

- Main: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.
- Source-only candidate: `a929bb52d1bed08fb8d09c3968713c57d3c9bb48`.
- Qualification carrier #805: `9fa8fbbe89b0108a2d26092ac24450e70c75bef9`.
- Existing source review PR #816: `finish/shielded-source-review-20261201`,
  exact parent `53682bf34a0da7c3caaba217d8bd701659b9ddf0`, tree
  `dbcb829b22c64f144cbab71489efcdab1b9878d7`.
- Local repair branch: `fix/pool-spent-change-index-20261201`.
- Final runtime repair: `9a264cb0fd012fd8b65e1c80e0969eb14d082de1`.
- Reviewed repair tree before the documentation composition:
  `ff172c2e95f3fd4179d3e9a073e9999bd02bd42f`.
- Worker: `/root/privacy_completion`; independent worker `/root/payment_recovery`
  reviewed the exact repair and reported no blockers. Final child-composition
  review remains with `/root`. No donor ref, main, lock or production route was
  changed by this worker.

Current main AGENTS, WORKFLOW, STOP_WORK and HANDOFF were read. Fresh pool PRs,
#805, #807, #808 heads and the carrier ownership registry were inspected. All ten
stopped products remain outside this task. This is SDK safety for the existing
disabled shielded work, with no contract, circuit, dependency, workflow, service,
network or release activation changes.

## Demonstrated defect and repair

Using the real compiled SDK, a synthetic history containing a spent note at
index 1 allowed an unrelated live note at index 0 to create 600 units of change
at index 1. That change used the already-spent nullifier; recovery classified it
as spent and a later preparation returned NOTE_SPENT. Contract source confirms
withdraw and ragequit share the spent-nullifier map. No real transaction or
funds were used to demonstrate the defect.

`prepareWithdrawal` now rejects change whose nullifier appears in withdrawal
history. Ragequit logs omit the nullifier hash, so the same guard derives the
change precommitment once and compares it with each public ragequit tuple using
the existing commitment primitive. This catches original and change-note
ragequits without another seed access. The error is INVALID_INPUT. Partial and
full withdrawals both retain the never-used-index requirement; zero-value
change still consumes its fresh recovery index.

This does not reserve indices across concurrent callers or prove that an index
has never been used outside the synchronized history. Callers still must choose
a never-used index and check the current root. No privacy or anonymity claim is
added.

## Executed verification

- Native baseline regression, withdrawal-spent index: 2 expected failures,
  4 passing fresh/same-input controls; regression commit
  `a241dbf61677c119b24ed50d6adf2e43f587b6fb` before repair.
- Native ragequit regression: 4 expected failures, 4 passing fresh/zero-change
  controls; regression commit `cc0a7818` before the ragequit repair.
- `npm test -w @ghostpay/pool-sdk -- --maxWorkers=1`: 141/141 passed, zero skips,
  six files; coverage statements 99.19%, branches 97.15%, functions 99.17%,
  lines 100%. The first ragequit implementation failed because a local variable
  shadowed the imported primitive; the final runtime fixes it and passes all
  tests. One worker bounded memory pressure without excluding tests.
- SDK typecheck, lint, build, `npm run ci:scan-secrets` and `git diff --check`
  passed on the final runtime.
- Before repair, exact source-only candidate passed native SDK 127/127 and
  prover 155/155 with coverage, both packages' typecheck/lint/build. Unchanged
  core-crypto 76/76 and secret-box 47/47 also passed with coverage. These are
  separate library checks, not a whole-repository or real-proof rerun.

## Independent candidate and browser evidence review

Complete local Git tree inventories independently established that the original
candidate has exactly 28 changed paths, all byte/mode-identical to #805 and mode
100644. All other 5,042 existing main files were unchanged; no main file was
deleted. The sole parent is the recorded main SHA. Disposable proof workflow,
circuit runners, registry changes and contract changes were excluded. The
repair adds only the owned flows source/tests and documentation to that source
projection.

#816 was independently read before composition. Its four changes relative to
the prepared source parent are registry/source-handoff additions and prover
README/deviations corrections. They accurately separate historical local-browser
proof qualification from current source-candidate and activation gates; no
blocking documentation finding was identified. The child preserves those files
and the complete #816 registry entry. Only ACTIVE_WORK required a merge conflict
resolution, performed by exact prefix union above the unchanged main text.
The runtime and regression blobs are identical to the reviewed repair tree;
no heavy test was repeated for this documentation-only composition. The final
delta against #816 is exactly the four owned repair paths.

Actual logs from [proof run 46614449286](https://github.com/djshellshoxxx/GhostPay/actions/runs/46614449286)
were inspected for Chromium job 142527765765, Firefox 142527766115 and WebKit
142527766567. Each reports 82/82 mandatory circuit cases, real commitment and
withdrawal proofs, changed-signal negative controls, cancellation, encrypted
fresh-context recovery and direct browser self-signing on local contracts.
Chromium also ran the six-case Node local-chain suite with zero skips. This is
historical evidence for exact #805, not execution of the repaired candidate or
an external cryptographic audit. No physical-device, production ceremony,
distribution-license or activation gate is satisfied by this review.

## Next worker

Publish this four-path repair as a child of existing PR #816's exact parent
above, targeting `finish/shielded-source-review-20261201`; do not create a second
source-consolidation PR or move the existing owner's branch. Verify the final
child tree, then require its fresh hosted CI and applicable lean containment
gates. Do not copy the disposable proof workflow into a release candidate or
reinterpret historical carrier results as fresh child CI. Integration with
#816 and later main remains coordinator-owned, subject to independent review,
all required gates and legitimate integration-lock ownership. Keep unfinished
shielded application activation and all excluded products disabled.
