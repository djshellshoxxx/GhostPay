# PR #796: payment and recovery caller qualification

**Status: locally qualified on current main; draft for the existing integration coordinator.** The owner accepted the recommendation to retain the fee fix and carry these tests into the existing PR on December 6, 2026 Pacific. This continuation updates the existing task branch without acquiring the integration lease.

## Source and history

- Existing PR: [#796](https://github.com/djshellshoxxx/GhostPay/pull/796).
- Existing branch: `automation/20261129-fee-boundary/root/gross-for-net`.
- Original PR head: `f9b0fe3f5d2ddb9d985005505ca18d68904d8ff2`.
- Current-main parent: `c421830afb2082118ca07a249b7d805ab302dc95`.
- GitHub caller-test commit: `b7caa1a169deb536976ea09fd4f22e6ec85cdc4e`; tree `8f75d3f7516bca11a00065fbc3c76ec003acefbb`, identical to local test commit `54e7baf24dd544cef335d8fc0cab1e13a75a09a1`.
- GitHub merge implementation commit: `345add603c8ba19554d33e5fd607fb676f127ee6`; Git tree `4e0a1691b702c2e39a9428b26e892fae482f6f66`.
- Actual local merge tested and independently reviewed: `7b1b63fd7c9d0e58d1312583290794fa31b89e92`, with that exact same complete Git tree. Authenticated publication preserves both source ancestries and the exact reviewed trees; commit metadata accounts for the different IDs. This handoff is a subsequent documentation-only addition.
- Corrected fee-source blob retained exactly: `e291f257cad816be52bb06758dbe4067869f1663`.
- Original PR fee-test blob retained exactly: `be9843d54201006a2aa160ca1d6abeca7bc2db32`.
- Current-main lockfile retained exactly: `41d0f966b8bfbc71f9ef357a147390aa62df9fc8`.

A normal merge was performed after fetching enough ancestry. Both the original PR and current main are ancestors of the tested commit. The only conflict was the shared work registry: the 3,458-byte task prefix was retained, followed by the complete 736,197-byte current-main registry, both byte-for-byte. The result's SHA-256 is `0a041dfcba4233a30a91e325dbc62320068508628c030f419fda8a497a4e7b96`.

The diff against current main contains the original fee source/test changes, six additive test files, additive work claims, and this handoff. The fee rate remains 25 basis points. All other production code, dependency manifests, workflows, contracts, activation gates and owner exclusions match current main.

## What the regressions establish

The original fix computes the smallest gross directly, before checking the router's maximum. Expected amounts in the new tests come from the forward floor-fee rule and an independent binary search, rather than the inverse under test.

| New test file | Cases |
| --- | ---: |
| `packages/chain-adapters/src/fee-callers.regression.test.ts` | 97 |
| `apps/web/src/lib/pay.feeBoundary.test.ts` | 58 |
| `apps/web/src/lib/receipts.feeBoundary.test.ts` | 48 |
| `packages/ux-vault/src/reconciliation-fees.test.ts` | 52 |
| `packages/cli/src/receipt-fee-boundary.test.ts` | 56 |
| `packages/amount-blur/src/split.feeBoundary.test.ts` | 8 |
| **New cases** | **319** |

Coverage reaches the real payment adapter and transaction builder, signed invoice import, web final payment construction, receipt binding, portable reconciliation, encrypted vault round trips and CLI receipt handlers. Native/ERC-20 assets, both fee policies, small fee thresholds, the maximum representable amount and the next invalid amount are covered. Assertions pin exact seller net, minimum payer gross, fee conservation, ABI arguments, approvals, transaction value and native-buffer separation.

Signed imported invoices are used at the maximum because the amount-entry form has a smaller input limit. Recovery preserves exact decimal amounts; imported history does not become fresh payment evidence until a separate synthetic verified observation is supplied. Offline receipt binding still reports `paymentVerified: false` and `recipientOwnershipVerified: false`.

The preserved split caller stays dormant. Its tests retain per-part floor fees, conservation, minimum part size and the existing permitted net overdelivery of at most `k - 1` base units. Existing sweep tests cover native/token transfers, gas reserves, insufficient gas, sponsor limits and signing. Direct recovery sweeps do not charge the checkout fee again.

## Actual merged-candidate execution

The refreshed checkout used its unchanged current-main lockfile with `npm ci --ignore-scripts --no-audit --no-fund`. Runtime: Node 24.22.3, npm 11.19.1, TypeScript 5.9.3 and Vitest 5.0.5. The orchestration used Python's standard library only.

| Selected caller group | Passed | Failed | Pending/skipped |
| --- | ---: | ---: | ---: |
| Chain fees, adapter, router, payment checks and sweeps | 258 | 0 | 0 |
| Web payment, receipt, reconciliation, recovery export and sweeps | 422 | 0 | 0 |
| Portable reconciliation and aggregation | 75 | 0 | 0 |
| CLI receipt binding, creation and recovery | 124 | 0 | 0 |
| Preserved split caller | 35 | 0 | 0 |
| **Total on the actual merge** | **914** | **0** | **0** |

The complete selected run exited zero on `7b1b63fd7c9d0e58d1312583290794fa31b89e92`. It recorded the source and built fee-module hashes, lockfile hash, Git head, per-workspace commands, exit codes and JSON results. Source and test bytes also match the previously qualified current-main candidate.

Additional checks passed:

- Web dependency/build pipeline, including TypeScript and the static bundle scan (21 emitted files).
- Existing relayer-guard dependency build required by web tests.
- Type checks for chain-adapters, ux-vault, CLI and amount-blur.
- ESLint for all six new test files.
- Repository secret scan, production dependency-tree validation and patch whitespace checks.

This is the selected caller suite, not the entire repository test matrix. No fresh Anvil/Foundry/Solidity or browser end-to-end run was executed. Synthetic scan observations do not establish live chain inclusion or finality. No live RPC or real funds were used.

### Negative control retained from the preceding qualification

On untouched current main with the 311 core additions, **292 passed and 19 failed**. A supplemental old-fee-source alias control for the eight split cases produced **five passes and three failures**. All 22 failures came from the premature maximum-net rejection; all pass with the original PR's exact fee source.

The old-source blob was `4008c66a0ecf84b59c656bf0607734e9c5d3be07`. The supplemental split control used the old source in the PR dependency environment and is distinguished from the complete current-main core control. Ordinary amounts and invalid-above-maximum controls were retained. Source/build identity was checked to avoid a stale `dist` false pass.

The preceding run on the older PR dependency tree passed 913 selected tests. Current main adds an existing invoice-expiry test, giving 914. These repeated runs must not be added together as distinct test counts.

## Independent review and ownership

An independent worker reviewed the actual merged diff, the fee formula, the six test files, both source ancestries, the exact lockfile/fee blobs and registry preservation. No blocking finding was returned. This is source review within the task, not a formal GitHub approval.

A separate read-only audit checked 39 relevant open-PR file inventories and their current heads. None overlaps the six new test filenames. The fee source/test also appear in integration PR [#818](https://github.com/djshellshoxxx/GhostPay/pull/818), head `fd87c060cb3ac851d9ee6fcef90f28e9da0f0d56`; both blobs are identical to #796. All 39 inventories touch the shared registry. This was a scoped ownership review, not an exhaustive branch or semantic census.

Existing production caller claims were preserved. In particular, CLI `run.ts` overlaps #218/#278/#262/#264, receipt source overlaps #372/#278/#262/#264/#238, web payment source overlaps #847, and portable reconciliation source overlaps #587/#840. None of those source files was changed by this continuation.

## Separate pre-existing CLI diagnostic follow-up

The public CLI returns `INTERNAL` for an unrepresentable invoice amount even though the receipt handler correctly throws the chain adapter's `INVALID_INPUT`. This was reproduced through `run()` on both untouched main and the original PR, for native/ERC-20 and both policies. Exit code remains 1, stdout is empty, input files are unchanged, and no RPC occurs. The failure remains closed.

The independent recommendation is a narrow mapping for an actual `ChainAdapterError` whose code is `INVALID_INPUT`, preserving sanitized static wording and existing exit semantics. Any repair needs its own public-`run()` regression, valid maximum control, redaction checks and controls preserving unrelated network/internal errors, with those source owners reconciled. The diagnostic harness is excluded from the 914 acceptance total. No CLI production repair is included here.

## Reproduce the selected run

From a checkout containing this handoff:

```bash
npm ci --ignore-scripts --no-audit --no-fund
node scripts/build-workspaces.mjs --workspace @ghostpay/relayer-guard
node scripts/build-workspaces.mjs --workspace @ghostpay/web

gp796_vitest="$PWD/node_modules/.bin/vitest"
(cd packages/chain-adapters && "$gp796_vitest" run \
  src/fee-callers.regression.test.ts src/fees.test.ts src/adapter.test.ts \
  src/router.test.ts src/payments.test.ts src/sweep.test.ts \
  --coverage.enabled=false --maxWorkers=2)
(cd apps/web && "$gp796_vitest" run \
  src/lib/pay.feeBoundary.test.ts src/lib/receipts.feeBoundary.test.ts \
  src/lib/pay.test.ts src/lib/payExec.test.ts src/lib/payExec.acceptance.test.ts \
  src/lib/receipts.test.ts src/lib/reconciliationMatch.test.ts \
  src/lib/reconciliationVault.invoices.test.ts src/lib/sweep.test.ts \
  src/lib/paymentKeyExport.recovery.test.ts --coverage.enabled=false --maxWorkers=2)
(cd packages/ux-vault && "$gp796_vitest" run \
  src/reconciliation-fees.test.ts src/reconciliation-amounts.test.ts \
  src/reconciliation-amounts.fuzz.test.ts --coverage.enabled=false --maxWorkers=2)
(cd packages/cli && "$gp796_vitest" run \
  src/receipt-fee-boundary.test.ts src/receipt-parity.test.ts \
  src/receipt-create.test.ts src/b0-receipt-recovery.test.ts \
  --coverage.enabled=false --maxWorkers=2)
(cd packages/amount-blur && "$gp796_vitest" run \
  src/split.feeBoundary.test.ts src/split.test.ts \
  --coverage.enabled=false --maxWorkers=2)
```

The selection explicitly disables aggregate coverage because it is a focused subset; the package scripts and hosted coverage gates are unchanged. Rebuild chain-adapters whenever changing `fees.ts`, because web callers import its built package.

## Integration handoff

Keep PR #796 draft for the established coordinator [#380](https://github.com/djshellshoxxx/GhostPay/pull/380). The latest reviewed coordinator [caller-boundary handoff](https://github.com/djshellshoxxx/GhostPay/pull/380#issuecomment-7469556903) requested this qualification. Integration-lock generation 81 is held externally; elapsed expiry does not transfer authority, and this continuation performed no lease operation.

The updated branch needs hosted checks on its new exact head. The original head's 41 successful checks and three publishing/release skips are historical evidence, not a substitute. Main/shared integration still requires legitimate coordinator authority, fresh overlap and review, and all applicable gates; strict Mythril and release policy are not cleared by local caller tests.

The branch update does not merge into or update main, change draft status, dispatch paid/manual workflows, deploy, activate dormant modules or change fees/contracts. Preserve the ten owner exclusions and normal noncustodial/testnet/consent boundaries.
