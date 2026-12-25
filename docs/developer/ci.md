# CI map

Workflows live in `.github/workflows/`; composite actions in `.github/actions/` (`setup-node-libs`, `setup-forge`,
`release-verify`). Every `uses:` is pinned to a full commit SHA with a `# vX.Y.Z` comment, enforced per push by
`scripts/check-actions-pinned.sh` (job `secrets-and-egress`). Release and publish workflows are documented in
`release-and-repro.md`.

## Per push and pull request (`ci.yml`)

The `plan` job (`.github/actions/ci-plan/plan.mjs`) reads the event, the draft state and the changed files and picks a
tier. Every other job runs only when the plan lists it. `secrets-and-egress` runs on every push and never depends on it.

| Tier | When | Jobs |
| --- | --- | --- |
| `docs` | pull request against `main` (or a draft) that changes only `docs/` or `*.md` | none |
| `draft` | push to a draft pull request | `draft-gate` |
| `full` | pull request that is ready for review, push to `main` | the full matrix; frozen suites only when their own files changed |
| `all` | manual run (or a release caller) | the full matrix with the frozen suites |
| `frozen` | called by `nightly.yml` | only the frozen suites |

Mark a pull request ready when it is finished: that starts the full matrix on the same commit. While it stays ready,
every push runs the full matrix again; convert it back to a draft before a series of pushes. A newer push cancels the
superseded pull request run. A run on `main` is never cancelled once it has started; one that is still queued is
replaced by the next push, and frozen suites it would have added run in the nightly.

A documentation change stacked on another branch gets the full matrix when it is ready. Changing the base of a pull
request starts no run, so its checks would otherwise vouch for the code below it after a retarget.

`draft-gate` (`draft-gate.mjs`, scope from `scripts/agent/affected.mjs`) builds the libraries, typechecks every affected
workspace, lints the changed ones, and tests the affected ones. The web suite takes 17 minutes, so the gate runs only
the web test files that reach the change, without coverage and without the CPU-heavy `*.nocov.test.*` files, and only
when the web app itself changed. Changed Foundry projects are built and tested with the `dev` fuzz profile. Script,
workflow and unmapped changes run the repository script tests, and hosting kit changes run its own checks. A changed
root input such as the lockfile typechecks everything and tests only the changed workspaces. The gate is a fast signal,
not qualification.

Frozen suites are canceled FHE (`confidential-amounts`, `confidential-contracts`), frozen P14 (`pool-*`) and the stopped
GhostID review (`ghostid-native (opt-in-full)`, which only prints a notice when it is not planned). They also run when
their vectors, `ci.yml` or a composite action change. Nothing active depends on them, and
`scripts/tests/ci-plan.test.mjs` fails if that changes. The two checks that GhostID is absent (`default-full`,
`lean-with-flag`) are always part of the full matrix.

| Job | What it does | Reproduce locally |
| --- | --- | --- |
| `ts-build` | `npm ls --all --omit=dev` (dependency-integrity gate), builds every workspace once; the other TypeScript and browser jobs download the libraries | `npm ci --ignore-scripts && npm ls --all --omit=dev && npm run build` |
| `ts-check` | typecheck, chain matrix, build-profile, example and locale checks, `npm audit --omit=dev` | `npm run typecheck` and the commands in the job |
| `ts-lint` | lint | `npm run lint` |
| `ts-test` | `web`: the web suite. `rest-0`, `rest-1`: every other active workspace, the relayer with its anvil e2e included; `rest-0` also runs the repository script tests. `frozen`: the frozen workspaces | `npm test -w <workspace>` (anvil on PATH, `REQUIRE_ANVIL=1`) |
| `e2e` | Playwright against the built web app, full and lean profile | `npx playwright install chromium && npm run test:e2e -w @ghostpay/web` |
| `ghostid-native` | GhostID absence checks, and the stopped review itself when planned | as in the workflow |
| `lean-candidate` | two clean lean builds must match | `bash scripts/qualify-lean.sh <dir>` |
| `contracts-test` | `forge build --sizes`, `forge fmt --check`, NatSpec check, gas snapshot check, `forge test` | `cd packages/contracts`, then the same commands |
| `contracts-coverage` | `forge coverage --ir-minimum` (lcov artifact) | as in the workflow |
| `contracts-slither` | Slither 0.11.6 with solc 0.8.28, Python 3.12 | `pip install slither-analyzer==0.11.6 solc-select==1.2.0; slither . --filter-paths "lib\|test\|script" --fail-medium --exclude-informational --exclude-low` |
| `contracts-extra` | `payer-hiding-contracts`, and `pool-contracts` when planned: build, test, fmt, NatSpec, static | per project directory |
| `secrets-and-egress` | Secret scan, action pin check, static privacy and proxy checks | `bash scripts/scan-secrets.sh; bash scripts/check-actions-pinned.sh` |

No build output is cached between runs. `workspace-libs` is an artifact of the same run; the only caches are npm
downloads, the hash-checked solc binary, Playwright browsers and the Slither tools.

### Required gates

Use these stable names as the required status checks:

- `typescript` aggregates `ts-build`, `ts-check`, `ts-lint`, `ts-test`.
- `contracts` aggregates `contracts-test`, `contracts-coverage`, `contracts-slither`, `contracts-extra`.
- `e2e` aggregates `ts-build`, both `e2e` profiles, `ghostid-native` and `lean-candidate`.
- `secrets-and-egress` is standalone.

The aggregate gates run with `if: always()` and compare every needed job with the plan: a planned job must have ended as
`success` and any other job as `skipped`. A failed, cancelled or timed-out job, an unplanned skip and a failed `plan` job
all fail the gate.

GitHub counts a skipped required check as passed. On a draft the gates therefore do not run and report under another name
(`typescript (not run on drafts)`), so the required names stay missing until the full matrix has run on that commit.

## Qualification workflows

These run beside `ci.yml` on the pull requests whose files they test. They share three rules, all tested by
`scripts/tests/ci-qualification-workflows.test.mjs`:

- A draft starts none of their jobs. Marking the pull request ready starts them on the same commit, and so does every
  later push while it stays ready.
- A newer push cancels the superseded pull request run. Manual, scheduled and called runs have a group of their own, so
  no other run cancels or replaces them.
- The path filter lists what the workflow builds or executes. For beta acceptance and the CLI that includes the workspace
  dependency closure, and for the mobile run the specs with their helpers. The test fails when one is missing.

| Workflow | Starts for | What only it runs | Also runs |
| --- | --- | --- | --- |
| `integration.yml` | Docker stack, `scripts/devnet`, Bitcoin and Solana packages | Bitcoin regtest and Solana validator suites, the EVM suite in containers | nightly |
| `beta-acceptance.yml` | web, relayer, CLI and their closure, contracts, devnet scripts | CLI devnet journey, browser journey against real contracts | manual |
| `mobile-browser-qualification.yml` | mobile specs, camera, restore and browser-check code | phone and tablet profiles, WebKit | manual |
| `tor-browser-compatibility.yml` | Tor scripts, session, key vault, QR readers | Tor Browser at three security levels, onion origin | manual |
| `cli-operator.yml` | CLI and its closure | compiled CLI tests, CLI suite on Windows and macOS | manual |
| `contract-analysis.yml` | contract sources, analyzer harnesses and scripts | Echidna, Mythril | nightly, release |
| `p13-settlement-browser.yml`, `p13-tfhe-qualification.yml` | their own files only (canceled FHE) | receipt check in Chrome on Windows and macOS, offline TFHE run | nightly |

Tests that used to run twice for the same pull request now run once:

- The Linux leg of `cli-operator.yml` skips the CLI unit tests, its typecheck and `build-cli.test.mjs`, which `ci.yml`
  runs on Linux. On a manual run it still runs them.
- `p13-tfhe-qualification.yml` no longer repeats `qualification/*.test.mjs`, the first half of
  `npm test -w packages/confidential-amounts`. It keeps the evidence hash check, because `ci.yml` does not run for a
  change to the evidence files alone.
- `tor-browser-compatibility.yml` builds the static site once and both origins test that artifact.
- A relayer, contract or chain-adapter change no longer starts `integration.yml`. The same EVM script runs in
  `beta-acceptance.yml`, the relayer e2e runs in `ci.yml`, and `integration.yml` still runs every suite at night.

Integration locally: `bash scripts/integration/run-all.sh up && bash scripts/integration/run-all.sh test`.

## Pages mirror (`pages.yml`)

`workflow_dispatch` only, main ref only, behind the `github-pages` environment. Nothing deploys automatically. The build
job rebuilds `apps/web`, runs the bundle scan, and checks the CSP meta and the absence of source maps before upload.

## Contract analysis (`contract-analysis.yml`)

Echidna 2.2.7 and Mythril 0.24.8 run in the reusable `contract-analysis.yml` workflow, which is triggered by ready pull
requests that touch contract sources, analyzer harnesses or analyzer scripts, is called by `nightly.yml`, and is called by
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
| `frozen-suites` | `ci.yml` with tier `frozen`: canceled FHE, frozen P14, stopped GhostID review | `npm test -w <workspace>`, `forge test` in `packages/pool-contracts` |
| `echidna` | Echidna 2.2.7 (checksum-verified) harnesses | `cd packages/contracts && bash scripts/run-echidna.sh` |
| `mythril` | Mythril 0.24.8 symbolic analysis | `cd packages/contracts && bash scripts/run-mythril.sh` |

### Mythril and Python pinning

Nightly run 42806095211 failed `mythril` because `pip install mythril==0.24.8` ran on the runner's system Python 3.14
and failed building `coincurve` ("Expected exactly one LICENSE file in cffi distribution"). Every job that pip-installs a
tool (`slither`, `echidna`, `mythril`, and the per-push `contracts-slither`) now uses `actions/setup-python` (Mythril additionally pins `setuptools<81`, because py-evm imports `pkg_resources`, which a 3.12 interpreter from setup-python does not ship) pinned to
Python 3.12, so a runner image upgrade cannot change the interpreter. Tool versions stay pinned.

### Dependency-integrity gate

The same run also failed `reproducibility` with `npm sbom` ESBOMPROBLEMS (invalid `zod` peer). `ts-build` now runs
`npm ls --all --omit=dev` right after install, so an invalid lockfile or peer tree fails the pull request. Verified
locally: it exits 0 on the fixed tree and exits 1 (ELSPROBLEMS, invalid `zod@4.6.7`) on the tree before the lockfile fix.

## Known gaps

- Mutation testing (gambit) and mainnet-fork tests have no CI configuration.
- The echidna install URL and checksum are unverified until a green nightly run.
- No dependency review on PRs. `.github/CODEOWNERS` names the release-gate paths; it is enforced only once branch
  protection on `main` requires code-owner review (`docs/handoffs/consolidation-20261118/BRANCH_PROTECTION.md`).
- Integration only runs on PRs for the path filter above, so a change outside it relies on the nightly run.
- The mobile and Tor filters list the code those checks exercise directly, not the whole web app, and neither workflow
  has a schedule. Start them by hand before a release.
