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
| 0 | Ownership claim and ledger, draft PR #913 | `d7ea781c` | recorded |
| 1 | Defects D1-D4: failing regressions, then repairs (`FINDINGS.md`) | `7337922f` | red 24/26 on base, green 26/26; package 11 files / 128 tests PASS; typecheck, lint PASS; coverage 98.37 / 96.35 / 100 / 99.73 |
| 2 | Independent financial oracle (`src/financial.oracle.testutil.ts`) | `f4a6193d` | smoke: 3,000 seeded plans, 0 violations; fee and minimal gross equal chain-adapters on boundary vectors |

## Worker ownership

| Worker | Model | Owned files |
|---|---|---|
| Lead | Opus | `src/financial.oracle.testutil.ts`, `src/input-safety.regression.test.ts`, repairs in `src/{split,group,index}.ts`, `FINDINGS.md`, this ledger, integration |
| differential | Sonnet | `src/contract.differential.anvil.test.ts`, `src/anvil.testutil.ts`, `DIFFERENTIAL.md` |
| fuzz | Sonnet | `src/{financial,matching,payment-state}.fuzz.test.ts`, `FUZZ.md` |
| partial-stress | Sonnet | `src/partial-payment.test.ts`, `src/financial.stress.test.ts`, `PARTIAL_AND_STRESS.md` |
| requirements | Haiku | `REQUIREMENTS.md` |
| reviewer | Opus (independent, did not implement) | `REVIEW.md` |

## Continuation

Running: workflow `wf_6da93fd0-61f` (differential, fuzz, partial-stress, requirements). Next: integrate worker files, repair any confirmed defect (failing regression first), independent review, final QA.

To resume in a new session: `git fetch origin nodata/modest-goodall-pci2ph && git checkout nodata/modest-goodall-pci2ph`, `npm ci --ignore-scripts && npm run build:libs`, install Foundry v1.8.5 (SHA-256 above), `cd packages/contracts && forge build`, then `cd packages/amount-blur && ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1 npx vitest run`.
