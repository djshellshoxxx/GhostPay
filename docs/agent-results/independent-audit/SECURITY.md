# Independent Audit Security Summary

## Active Security Blockers & Residual Risks

1. **Governance / Merge Gate**: `main` branch has no GitHub branch protection (`404 Branch not protected`); PR #380 holds `external lease generation81`. Fixes must be queued as reviewed draft PRs and never merged without coordinator/owner approval.
2. **Environment Tooling Limit**: `forge` and `anvil` are absent in this VM, so Solidity contract tests (`packages/contracts`, `packages/pool-contracts`, `packages/payer-hiding-contracts`) and `REQUIRE_ANVIL=1` integration tests are `SKIP`ped locally and must run in hosted CI on each PR.
3. **Immutable / Architectural Items (`DOC-ONLY`)**:
   - `packages/scan-source/src/quorum.ts:40`: `best` head selection picks the highest `head.number` without requiring `k`-source confirmation of that height; pinned by existing `composition.security-stress.test.ts:69` (`[1000n, 1001n, 1001n, 1002n]` -> `1002n`). Unverified highest-head adoption remains a single-source metadata risk if `k` agreement on height is desired later.
   - `apps/web/src/features/policy/withdrawalState.ts:17,93,209`: `MAX_PAGES = 50` caps scan range at 50,000 blocks from `deploymentStartBlock`, bricking policy withdrawals on older testnet deployments (experimental, default-off feature).
   - `packages/payer-hiding-contracts/src/RouterCall.sol:22-24`: `MIN_POLICY` constant is 260 (`4 + 8*32`) instead of 292 (`4 + 9*32`); non-exploitable because `GhostPayPolicyRouter` ABI decoding reverts on truncated calldata, and contracts are immutable/out of scope.
   - `apps/web/src/lib/sweepAttemptJournal.ts`: Already tracked under `REC-P1-03` (`docs/audits/fund-recovery-register-20261203.md`).

## Confirmed Unowned Findings Queue

- **Resolved P1 (`3ded1d49`, PR #875)**: `AUD-P1-01` & `AUD-P1-02` in `packages/external-pools-railgun` (async HKDF entropy preservation + fail-closed `artifactSha256` verification), `pro` reviewed and approved (`8724c559`).
- **Resolved P1 (`0010ff69`, PR #876)**: `AUD-P1-03` & `AUD-P1-04` in `packages/btc-payjoin` (BIP-174 `sighashType` validation before sender signing + splicing settled/timed-out receiver sessions out of `queue`), `pro` reviewed and approved (`5272028b`).
- **Resolved P1 (`153634d6`, PR #877)**: `AUD-P1-05` in `packages/core-crypto` (canonical `Uint8Array` & `isScalarBytes` guards in `checkAnnouncement`, `deriveStealthSecret`, `unsafeRevealSecret`, `parseCompressedPoint`, plus nullish `parseAnnouncement` guard), `pro` reviewed and approved (`f5cad21f`).
- **Resolved P1 (`638b8f1c`, PR #878)**: `AUD-P1-06` in `packages/payer-sponsor` (`{ validated: true }` half-open breaker acquire + atomic `LossBudget.reserve` inside `inLane`), `pro` reviewed and approved (`2de7dbd0`).
- **Resolved P1 (`426c7cf7`, PR #879)**: `AUD-P1-07` in `packages/relayer-guard/src/breaker.ts` + `packages/pool-relayer` (`AcquireOptions` forwarded on `breaker.run`, `{ validated: true }`, atomic `LossBudget.reserve`, `receipt_timeout` settlement), `pro` reviewed and approved (`718745db`).
- **Resolved P1 (`159e54ae`, PR #880)**: `AUD-P1-08` in `packages/net-transport` (`host: bare` in `tls.connect` for IP-SAN verification + canonical strict distinct-host quorum check), `pro` reviewed and approved (`37625ffc`).
- **Resolved P1 (`377f3d39`, PR #881)**: `AUD-P1-09` in `packages/scan-source` (testnet & block-range guards, `OUT_OF_RANGE` / `SOURCE_DISAGREE` head & coverage shrink checks, case-insensitive head hashes), `pro` reviewed and approved (`84b98ea2`).

See [FINDINGS.md](FINDINGS.md) for full P1–P3 evidence, reproduction cases, and ownership status.


