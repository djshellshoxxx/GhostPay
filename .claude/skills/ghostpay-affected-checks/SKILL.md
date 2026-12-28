---
name: ghostpay-affected-checks
description: Select local workspace, script and Foundry checks for changed files. Use during iteration and before review. Retain full CI and release qualification.
---

# GhostPay affected checks

Plan from the root without installing. For workspace tests run `npm ci --ignore-scripts` once. The runner
builds workspace dependencies in order because consumers read `dist/`. Web checks also need
`ux-receipts` and `relayer-guard` through tests outside the web manifest.

Node script tests import built libraries outside the workspace graph. After install or relevant changes,
run `npm run build -w packages/chain-adapters` before the full script suite or direct `tests` / `testnet`
checks. This builds core-crypto and invoice-schema too. A direct Pages run needs only
`npm run build -w packages/invoice-schema`. Direct agent checks need no library build. The testnet suite needs Foundry `cast` (v1.8.5).

```bash
node scripts/agent/affected.mjs                         # vs origin/main + local changes
node scripts/agent/affected.mjs --base HEAD~1 --json    # baseSha, mergeBase, paths and check plan
node scripts/agent/affected.mjs --files packages/sdk/src/index.ts  # explicit list instead of Git
node scripts/agent/affected.mjs --direct --run           # iteration only
node scripts/agent/affected.mjs --run --checks typecheck,lint,test # before review
```

Pass a pinned commit to `--base` for reproducibility. Git mode includes committed changes since the merge
base, both sides of renames, staged and unstaged edits and non-ignored untracked files.

- Default checks include changed workspaces and all transitive dependents. Changes under
  `scripts/{agent,pages,regtest,testnet,tests}` select all five Node test suites.
- `--direct` limits checks to direct workspaces and changed script directories. Keep prerequisites and
  coverage. Rerun without it before review. Root configuration, lockfile, build orchestrator and
  `.github/actions/` changes always widen to all targets.
- `packages/contracts` also selects its TS consumers. Changed Foundry projects run build, test (dev
  profile, 256 fuzz runs) and format checks. Missing Forge exits 2. Anvil tests can skip locally
  without `ANVIL_BIN` (CI sets `REQUIRE_ANVIL=1`). Report skips explicitly.
- Inspect unmapped paths and documentation separately. No local selection replaces CI or release checks.

For focused tests, run `node scripts/agent/affected.mjs --prepare apps/web` after install or dependency
changes. Pass multiple directories together, e.g. `--prepare apps/web packages/cli`, to share prerequisite
builds. This standalone command runs no checks. It builds a requested workspace only when another target
depends on it. Both `--prepare` and `--direct` reuse plain TypeScript builds completed in that invocation.
Custom scripts and lifecycle hooks still run through npm. Run `npx --no -- vitest run <path> --coverage=false` inside the workspace.
For Solidity use `forge test --match-path test/X.t.sol --match-test name` inside a Foundry project.

Before push run `bash scripts/scan-secrets.sh`. For contract changes also run
`forge snapshot --check --no-match-test "testFuzz|invariant"` and `bash scripts/check-natspec.sh` in
`packages/contracts`. CI still requires the default 10,000 fuzz runs, coverage, NatSpec, gas snapshot,
Slither, e2e and secret scan.
