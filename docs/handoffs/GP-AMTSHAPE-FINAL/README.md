# GP-AMTSHAPE-FINAL evidence ledger

Mission: financial correctness, safety and qualification of `@ghostpay/amount-blur`. Package-local. The package stays dormant, default-off and testnet-only (chain ids 31337, 11155111, 84532). This is AI-assisted engineering review, not a professional audit or security certification.

## Source pins

| Item | Value |
|---|---|
| Base main | `b40f2eca49318539a3c118d5a5bc797d7bd08f25` |
| Branch | `nodata/modest-goodall-pci2ph` |
| Foundry | v1.8.5 (`forge` commit `51a52c59`), tarball SHA-256 `6c66ffcc…b226` as pinned in `infra/integration/Dockerfile.runner` |
| Node | 22, `npm ci --ignore-scripts && npm run build:libs` |

## Ownership (verified 2026-12-09)

- PR #907 matrix: AMTSHAPE, impl 54 %, qual 30 %, no live owner, eligible.
- 208 open PRs scanned by changed files. Only C05 (#796 head `ce2b3418`, #897 head `9dfda245`) touches amount-blur source: it adds `src/split.feeBoundary.test.ts` and changes `chain-adapters/src/fees.ts` `grossForNet` near `MAX_ROUTER_GROSS`. Both are excluded from this mission. Seven other PRs only bump `packages/amount-blur/package.json`.
- No app or package outside amount-blur imports `@ghostpay/amount-blur` (grep at base). The library is unwired.

## Baseline

`npx vitest run` in `packages/amount-blur` at base: 10 files, 102 tests, PASS.

## Milestones

| # | Milestone | Commit | Result |
|---|---|---|---|
| 0 | Ownership claim and ledger | (this commit) | recorded |

## Worker ownership

| Worker | Model | Owned files |
|---|---|---|
| Lead | Opus | oracle, defect repairs, ledger, integration |

## Continuation

Next step: requirement reconciliation (`REQUIREMENTS.md`), then the differential anvil harness.
