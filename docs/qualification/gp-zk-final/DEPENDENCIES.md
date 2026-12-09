# GP-ZK-FINAL deliverable 14: dependency and licensing report

Scope: the ZK shielded-payment workspaces `pool-sdk`, `pool-prover`, `pool-circuits`, `pool-relayer` and the Foundry project
`pool-contracts`, plus the qualification scripts in `scripts/zk-qualification/`. Checked on 2026-12-09.

## Changes in this branch

None. No `package.json`, `package-lock.json` or `THIRD_PARTY.md` change. Every fix uses existing dependencies:
`viem` (`getAddress`), `@noble/hashes`, `node:crypto` in tests, and `playwright` and `snarkjs` already present at the
repository root for the qualification scripts.

## Runtime dependencies of the ZK workspaces (exact pins)

| Workspace | Dependency | Version | Licence |
|---|---|---|---|
| pool-sdk | `@ghostpay/core-crypto`, `@ghostpay/secret-box` | 0.1.0 | UNLICENSED (own) |
| pool-sdk | `@noble/hashes` | 2.4.0 | MIT |
| pool-sdk | `@zk-kit/lean-imt` | 2.2.5 | MIT |
| pool-sdk | `poseidon-lite` | 0.3.0 | MIT |
| pool-sdk, pool-relayer | `viem` | 2.57.13 | MIT |
| pool-prover | `snarkjs` | 0.7.6 | **GPL-3.0** |
| pool-prover | `@noble/hashes` | 2.4.0 | MIT |
| pool-circuits | `poseidon-lite` | 0.3.0 | MIT |
| pool-relayer | `@ghostpay/pool-prover`, `@ghostpay/pool-sdk`, `@ghostpay/relayer-guard` | 0.1.0 | UNLICENSED (own) |

GPL-3.0 packages reached at runtime through `snarkjs` 0.7.6: `ffjavascript` 0.3.1, `wasmcurves` 0.2.2, `r1csfile`
0.0.48, `fastfile` 0.0.20, `@iden3/binfileutils` 0.0.12, `@iden3/bigarray` 0.0.2. `circomlib` 2.0.5 (GPL-3.0) is a
build-time dependency of `pool-circuits`, and the generated verifiers in `packages/pool-circuits/verifiers/` derive from
snarkjs templates. All of these already have `THIRD_PARTY.md` rows marked "GPL-3.0 copyleft: confirm it stays build-time
only".

## Findings

- **GPL-3.0 in a runtime path (activation blocker, unchanged).** `pool-prover` imports `snarkjs` at runtime, and browser
  proving would ship it. The repository is `UNLICENSED`. The Pages gate (`scripts/pages/verify-pages-site.mjs`) bans
  the prover modules from the lean site, so nothing ships today. Bundling or deploying the prover needs an owner
  licensing decision (PC-14 / PS-14 in the #896 ledger).
- **Known vulnerabilities.** `npm audit --omit=dev` on 2026-12-09: 0 info, 0 low, 0 moderate, 0 high, 0 critical.
  Development-only advisories were not re-triaged here.
- **Toolchain.** circom 2.2.3 (`/usr/local/bin/circom`), Foundry as pinned by the repository, Node v22.23.5.
- **Browser binary mismatch (test tooling only).** The repository pins `playwright` 1.64.1, which expects Chromium build
  1248. This machine has build 1243 at `/opt/pw-browsers/chromium`, and the qualification scripts here launch it with
  `executablePath`. Results are for that Chromium build.

## Qualification scripts

The `scripts/zk-qualification/*.mjs` scripts are development tooling. They are not part of any package and are not
published. They import `snarkjs`, `circomlib`-built artifacts, `playwright` and the workspaces' `dist/` from the
repository root. They add no dependency.
