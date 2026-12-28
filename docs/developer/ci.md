# CI map

Workflows live in `.github/workflows/`; composite actions in `.github/actions/` (`setup-node-libs`, `setup-forge`,
`release-verify`). Every `uses:` is pinned to a full commit SHA with a `# vX.Y.Z` comment, enforced per push by
`scripts/check-actions-pinned.sh` (job `secrets-and-egress`). Release and publish workflows are documented in
`release-and-repro.md`.

## Per push and pull request (`ci.yml`)

A `changes` job classifies pull requests. If every changed file is under `docs/` or is a `*.md`, the heavy jobs are
skipped. Pushes to `main` and manual CI runs take the code path. `secrets-and-egress` never depends on `changes`.
A new push to a PR cancels the superseded run; runs on `main` are never cancelled.

| Job | What it does | Reproduce locally |
| --- | --- | --- |
| `ts-typecheck` and `ts-lint` | Separate TypeScript and ESLint jobs | After `npm ci --ignore-scripts && npm run build:libs`, run `npm run typecheck` and `npm run lint` |
| `ts-check` | Production dependency tree, build, chain matrix, build profile, merchant parity, locales and high-severity production audit | `npm ls --all --omit=dev && npm run build && node scripts/check-chain-matrix.mjs && node scripts/i18n/check.mjs` plus the Node tests listed in the workflow and `npm audit --omit=dev --audit-level=high` |
| `ts-test` (7 shards) | Workspace tests and the rest-0 script suites. Web runs coverage and a second Vitest pass, with Anvil and solc 0.8.28 | `npm test -w <workspace>` (anvil on PATH, `REQUIRE_ANVIL=1`) |
| `ts-test-relayer` | Relayer tests with the anvil e2e required | `cd packages/contracts && forge build`, then `REQUIRE_ANVIL=1 npm test -w apps/relayer` |
| `e2e` (full and lean) | Playwright and build identity. Lean checks both standalone readers, full checks native reconciliation in IndexedDB | Set `GHOSTPAY_LOCAL_BUILD_PROFILE` to the target profile and run `npm run test:e2e -w @ghostpay/web` with Chromium installed |
| `ghostid-native` | Offline profile gating in three configurations | Use the scenario-specific build flags in CI and run `e2e/future-ghostid.spec.ts` on desktop |
| `lean-candidate` | Reproducible unsigned build | `bash scripts/qualify-lean.sh <empty-output-dir>` |
| `contracts-test` | `forge build --sizes`, `forge test` | `cd packages/contracts && forge test` |
| `contracts-coverage` | `forge coverage --ir-minimum` (lcov artifact) | as in the workflow |
| `contracts-static` | `forge fmt --check`, NatSpec check, gas snapshot check | `forge fmt --check; bash scripts/check-natspec.sh; forge snapshot --check --no-match-test "testFuzz\|invariant"` |
| `contracts-slither` | Slither 0.11.6 with solc 0.8.28, Python 3.12 | `pip install slither-analyzer==0.11.6 solc-select==1.2.0; slither . --filter-paths "lib\|test\|script" --fail-medium --exclude-informational --exclude-low` |
| `contracts-extra` | `pool-contracts` and `payer-hiding-contracts` build, test, fmt, NatSpec, static | per project directory |
| `secrets-and-egress` | Secrets, action pins, privacy retention, Solidity origin checks, proxy headers, self-host and audit CLI fixtures | Run the checks in the job, including `node scripts/release/verify-core-privacy-retention.mjs` and `bash scripts/check-tx-origin.sh` |

### Required gates

Use the check names emitted for the candidate when configuring branch protection. The workflow defines these gates.

- `typescript` aggregates `ts-typecheck`, `ts-lint`, `ts-check`, `ts-test` and `ts-test-relayer`.
- `contracts` aggregates `contracts-test`, `contracts-coverage`, `contracts-static`, `contracts-slither`, `contracts-extra`.
- `e2e (full)`, `e2e (lean)`, the `ghostid-native` scenarios, `lean-candidate` and `secrets-and-egress` report separately.

The aggregate gates run with `if: always()` and accept only `success` or `skipped` from every needed job (the `changes`
job included). `failure`, `cancelled`, or any unknown result fails the gate. Skipped passes only for the docs-only case,
because a failed `changes` job is itself a failing result.

## Integration (`integration.yml`)

Docker stack with anvil, bitcoind regtest and solana-test-validator. Runs nightly, on manual dispatch, and on pull
requests that touch the paths listed in the workflow. Runs are queued, not cancelled, on purpose: each run is slow and
every result is useful. Locally: `bash scripts/integration/run-all.sh up && bash scripts/integration/run-all.sh test`.

## Pages mirror (`pages.yml`)

Matching pull requests and manual runs build the lean site, run local smoke checks, verify the uploaded archive
and exercise the Pages build with Anvil. The path filter excludes Markdown. Only a manual dispatch on `main` with
`deploy` enabled can run the additional release gates and publish through the `github-pages` environment. The
post-deployment smoke job depends on deployment. A passing PR run supplies local artifact evidence only.

## Contract analysis (`contract-analysis.yml`)

Echidna 2.2.7 and Mythril 0.24.8 run in the reusable `contract-analysis.yml` workflow, which is triggered by pull
requests that touch contract, analyzer or caller-workflow paths, is called by `nightly.yml`, and is called by
`release.yml` on every `v*` tag. The release `build` job needs it and re-checks this run's uploaded metadata for exactly
the tagged commit, so a failed, cancelled, skipped or absent analyzer result blocks the release. Per-push `ci.yml` does
not run these analyzers. Pull-request runs cancel superseded runs; release and nightly runs are never cancelled by a
newer run. As of 2026-11-18 both analyzers fail on the current contract source (Echidna native-policy canary not
reached; Mythril reports 11 issues), so a release is blocked until each is resolved or an approved disposition exists.

## Nightly only (`nightly.yml`)

| Job | Purpose | Reproduce locally |
| --- | --- | --- |
| `fuzz` | `forge test --fuzz-runs 100000` | `cd packages/contracts && forge test --fuzz-runs 100000` |
| `slither` | Same as the per-push job | see above |
| `dependency-audit` | Prod audit (gating), full audit (non-gating), `npm audit signatures` | `npm ci --ignore-scripts && npm audit signatures` |
| `reproducibility` | Two clean builds must be byte-identical (needs a valid `npm sbom`) | `bash scripts/repro-check.sh --head` |
| `echidna` | Echidna 2.2.7 (checksum-verified) harnesses | `cd packages/contracts && bash scripts/run-echidna.sh` |
| `mythril` | Mythril 0.24.8 symbolic analysis | `cd packages/contracts && bash scripts/run-mythril.sh` |

### Mythril and Python pinning

Nightly run 42806095211 failed `mythril` because `pip install mythril==0.24.8` ran on the runner's system Python 3.14
and failed building `coincurve` ("Expected exactly one LICENSE file in cffi distribution"). Every job that pip-installs a
tool (`slither`, `echidna`, `mythril`, and the per-push `contracts-slither`) now uses `actions/setup-python` (Mythril additionally pins `setuptools<81`, because py-evm imports `pkg_resources`, which a 3.12 interpreter from setup-python does not ship) pinned to
Python 3.12, so a runner image upgrade cannot change the interpreter. Tool versions stay pinned.

### Dependency-integrity gate

The same run also failed `reproducibility` with `npm sbom` ESBOMPROBLEMS (invalid `zod` peer). `ts-check` now runs
`npm ls --all --omit=dev` right after install, so an invalid lockfile or peer tree fails the pull request. Verified
locally: it exits 0 on the fixed tree and exits 1 (ELSPROBLEMS, invalid `zod@4.6.7`) on the tree before the lockfile fix.

## Known gaps

- Mutation testing (gambit) and mainnet-fork tests have no CI configuration.
- The echidna install URL and checksum are unverified until a green nightly run.
- No dependency review on PRs. `.github/CODEOWNERS` names the release-gate paths; it is enforced only once branch
  protection on `main` requires code-owner review (`docs/handoffs/consolidation-20261118/BRANCH_PROTECTION.md`).
- Integration only runs on PRs for the path filter above, so a change outside it relies on the nightly run.
