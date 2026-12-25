# GhostPay for Claude Code

Start with [AGENTS.md](AGENTS.md) and its linked workflow and owner decisions, including on older branches. Use
`node scripts/agent/find.mjs payments` for one task or omit the name to list topics. For cross-package work
use [the workspace map](.claude/skills/ghostpay-package-map/PACKAGE_MAP.md). Check README status before
describing the project. Testnet only, experimental and unaudited.

## Setup and verification

Use Node 22+ and npm workspaces. Follow [the workflow](docs/ai/WORKFLOW.md) for setup and targeted checks.
[Local setup](docs/developer/local-setup.md) and [testing](docs/developer/testing.md) cover the wider environment.
See `ghostpay-affected-checks` for coverage, changed projects and Foundry checks. Never lower thresholds.

### Prerequisites for contract tests

Foundry v1.8.5 (`forge`, `anvil`) is needed for contracts and anvil-backed tests (see `.devcontainer/`).
- `packages/payer-hiding-contracts` tests need the ERC-4337 EntryPoint source first. Run `bash packages/payer-hiding-contracts/scripts/fetch-entrypoint.sh` (writes to gitignored `.vendor/`).
- `packages/chain-adapters` anvil tests need solc 0.8.28. Put it on `PATH` or export `SOLC_BIN` to its path (CI uses `$HOME/.svm/0.8.28/solc-0.8.28`). Without it those tests fail under `REQUIRE_ANVIL=1`.

### Commands

- `npm run test:e2e -w @ghostpay/web` runs web browser tests.
- `npm run typecheck && npm run lint && npm run build && npm test` checks all npm workspaces.
- Run `bash scripts/scan-secrets.sh` and `bash scripts/check-actions-pinned.sh`.
- After a workspace change, verify `node scripts/agent/package-map.mjs --check`. Regenerate without `--check`.

## Rules

- Load the `ghostpay-security-invariants` skill for any change to
  contracts, crypto, keys, signing, scanning, the relayer, CI, dependencies or user-facing claims.
- Contracts are immutable once deployed and have no owner/proxy/pause/admin. See `docs/CONTRACTS_SPEC.md`,
  `docs/APP_AND_RELAYER_SPEC.md`, [decisions](docs/adr/ADR-LOG.md) and [audits](docs/audits/).
- All packages are `UNLICENSED`. New runtime dependencies need an exact pin and a `THIRD_PARTY.md` entry.
- Workflow actions are pinned by full commit SHA with a version comment.
- Where a workspace has a `DEVIATIONS.md`, it records intentional departures from the spec; update it with the change.
