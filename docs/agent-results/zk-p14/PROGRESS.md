# GhostPay P14 ZK Shielded Payments — Progress Ledger

- **Branch:** `agent/zk-shielded-payments`
- **Worktree:** `/home/antigravity/djshellshoxxx/ghostpay-zk`
- **Base `origin/main` SHA:** `c421830afb2082118ca07a249b7d805ab302dc95`
- **Current Head SHA:** updated after ZK01 checkpoint commit
- **Remote Sync Status:** SYNCED (updated per checkpoint)
- **Dormancy & Release Policy:** P14 remains **dormant / off by default**, excluded from `apps/web` lean/production routes and Pages emitted artifacts. Dev ceremony keys (`INSECURE-LOCAL`) are forgeable by design (`C-1`); production use, contract deployment, and activation remain blocked.

## Component Status Table

Status values: `NOT_STARTED` | `ACTIVE` | `IMPLEMENTED` | `TESTED` | `QUALIFIED` | `BLOCKED`

| ID | Component | Status | Start SHA | Final SHA | Checkpoint Commit | Notes / Remaining Gates |
|---|---|---|---|---|---|---|
| ZK01 | Protocol / threat model / existing implementation inventory | QUALIFIED | `a86e3285` | `17ec249a` | `17ec249a` | Phase 0 deterministic ceremony SHA256SUMS exact match; all 5 pool packages + Foundry + Anvil E2E baseline pass; 4 hard gates remain BLOCKED |
| ZK02 | Commitment and nullifier correctness | QUALIFIED | `17ec249a` | `98f888c2` | `98f888c2` | Fixed `BUG-ZK02-01` (`assertField` in `poseidonT2/3/4`); 1,103+ real `CommitmentHasher` witness parity checks + HKDF zero-scalar retry + `SharedVectorsTest` pass |
| ZK03 | Merkle membership and root validity | QUALIFIED | `98f888c2` | `529ec761` | `529ec761` | Hardened `SyncedPool.append` preflight (`#816`) + `RPC_BEHIND` (`fix/pool-sync-startup-lows-20261203`); `pool-sdk` 122/122 + 5 fuzz seeds + 10k Foundry differential `testFuzz_leanIMT_differential` pass |
| ZK04 | Circuit constraints: value conservation and range checks | QUALIFIED | `529ec761` | `eb9cff1c` | `eb9cff1c` | Real `Withdraw(32)` witness & Groth16 boundary suite (`circuit-constraints.test.ts`), `pool-circuits` 85/85 (100% cov), `RealProofTest` 7/7, `SHA256SUMS` unchanged |
| ZK05 | Authorization, domain separation, replay protection | QUALIFIED | `529ec761` | `50082451` | `50082451` | Adopted `#816`/`#817` SP-D2 change-index/ragequit/spent guards in `flows.ts` + `auth-domain.test.ts`; `pool-sdk` 140/140 (99.21% stmts) + Foundry 54/54 pass |
| ZK06 | Real browser-compatible witness and proof generation | QUALIFIED | `50082451` | `b86f38bf` | `b86f38bf` | Added `workerClient.ts`, `browserArtifacts.ts`, `worker.ts`, `captureWitness`, `createSnarkjsEngine(true)`, `readProveResult`; `pool-prover` 163/163 + `prover-witness` 3/3 + real Chromium `159.0.8154.6` worker proves (`commitment` 1092ms, `withdraw` 8880ms) pass |
| ZK07 | Real proof verification and artifact integrity | QUALIFIED | `b86f38bf` | `42266862` | `42266862` | Hardened `verify()` (`copyProof`, canonical `SCALAR_FIELD`/`BASE_FIELD`, `=== true`) + `prover.hardening.test.ts` (27/27) + `proof-boundary` (76/76) + `browser-proof` pin/acceptance tests (32/32) + `sha256sum -c` (15/15 OK) |
| ZK08 | Shielded note encryption and lifecycle | QUALIFIED | `42266862` | `0e9fb5b9` | `0e9fb5b9` | Hardened `store.ts` (browser-safe `Uint8Array` base64 without Node `Buffer`, export-only resource bounds, strict `validateRecord` bounds, pre-scrypt salt/IV checks, key/plaintext `finally` wipe, v1 legacy compatibility); `pool-sdk` 191/191 pass |
| ZK09 | Deposit and shielded transfer accounting | QUALIFIED | `0e9fb5b9` | `088f8235` | `088f8235` | Added `validateSpPayAnnounce()` in `announce.ts` + pre-proving enforcement in `flows.ts` + `accounting.test.ts` (4/4); `pool-sdk` 195/195 + Foundry 45/45 pass |
| ZK10 | Fee enforcement and rounding | QUALIFIED | `088f8235` | `3d3a0e38` | `3d3a0e38` | Added `maxFee` arg range bounds in `withdrawal.ts`, `maxFeeBps` `0..1000` / `fee >= 0n` / non-zero `feeTo` checks in `flows.ts`, `pool-sdk/fees.test.ts` (3/3) + `pool-relayer/fees.test.ts` (2/2); `pool-sdk` 198/198, `pool-relayer` 48/48 unit (`e2e.anvil.test.ts` skipped without `REQUIRE_POOL_E2E`), Foundry 47/47 pass |
| ZK11 | Recovery, backup, session isolation | QUALIFIED | `3d3a0e38` | `d347dff0` | `d347dff0` | Adopted `#816` `recovery.adversarial.test.ts` (55/55 seeded tests) + added `session-isolation.test.ts` (3/3); `pool-sdk` 256/256 (99.17% stmts), `secret-box` 47/47, `pool-prover` 194/194 pass |
| ZK12 | Supported exit/withdrawal flows and leakage disclosures | QUALIFIED | `d347dff0` | `a9e07dae` | `a9e07dae` | Verified `SP-EXIT`, `SP-PAY` (`checkAnnouncement`), `SP-RQ`, `LIMIT_IDS` N1–N9, `TEST_POOL_LINE`, and `BANNED_COPY` in `exits-disclosures.test.ts`; `pool-sdk` 260/260 (99.17% stmts), `privacy-profiles` 556/556, `privacy-pipeline` 747/747 pass |
| ZK13 | UI integration, privacy warnings, Tor/CSP compatibility | QUALIFIED | `a9e07dae` | `e6f98875` | `e6f98875` | Added GPL prover module bans to `verify-pages-site.mjs` preserving P13 FHE bans (14/14 pass), dormant `ShieldedPoolDisclosure.{tsx,test.tsx}` (3/3 + web lint/typecheck clean), lean `build-pages.sh` (383 modules / 18 files zero P14/GPL/FUTURE leakage), Playwright Chromium `159.0.8154.6` strict Tor/CSP proof (`941 ms`, 0 external requests, 0 header leaks, 0 CSP violations) |
| ZK14 | End-to-end integration and regression qualification | QUALIFIED | `e6f98875` | `cb2a5342` | `cb2a5342` | Added native ETH pool Anvil E2E (`e2e.extra.anvil.test.ts` 4/4 preserving `e2e.anvil.test.ts` pin); `check:verifiers` 10/10, `browser-proof-pins` 15/15, Foundry 12 suites 86/86, `pool-relayer` (`REQUIRE_POOL_E2E=1`) 9 suites 58/58 (0 skips), `pool-sdk` 260/260, `pool-prover` 194/194, `pool-circuits` 32+164/164, 5-pkg lint+typecheck, `privacy-test-lanes zk-pool` 618 assertions, `ci:scan-secrets`, `ci:check-tx-origin` all pass; `zk-pool.mjs` exit 1 (`blocked`, expected) |
| ZK15 | Full feature audit | QUALIFIED | `cb2a5342` | `11840b0f` | `11840b0f` | Independent `pro` subagent Section-6 audit (16 areas: 0 Critical, 0 High, 1 Medium `F-01`, 4 Low `F-02..F-05`, 5 Info + policy blockers); fixed `F-01..F-05` + safe `INFO-3/4/5`; `pool-sdk` 261/261, `pool-prover` 194/194, `pool-relayer` 59/59 (0 skips), lint/typecheck & 15/15 pins pass |
| ZK16 | Feature-wide fuzz testing | QUALIFIED | `11840b0f` | `6b4d13dc` | `pending` | Seeds `2026120801..06` (`pool-sdk` 267/267, 99.18% stmts), `2026120811..13` (`pool-prover` 197/197, 99.53% stmts), `2026120821..23` (`pool-relayer` 52/52 unit+fuzz, 10 E2E skipped without `REQUIRE_POOL_E2E`), `2026120831..32` (`pool-circuits` real Withdraw32 witness + Groth16 fuzz 2/2), Foundry `--fuzz-seed 0x20261208` (80k+ runs across Registry/Pool/Poseidon 15/15 + Invariants 256x50 = 12,800 calls 4/4, 0 reverts), 15/15 pins OK |
| ZK17 | Feature-wide stress testing | ACTIVE | `6b4d13dc` | — | — | Executing S1–S8 stress suite (4096-leaf tree, 500 transfer preps, 9 concurrent Node Groth16 proofs, Chromium worker abort/CSP stress, 10k store cap/corrupt, session/cross-tab contention, relayer 60-req HTTP burst, crash/partial sync) |
| ZK18 | Feature-wide QA and actual browser testing | NOT_STARTED | — | — | — | — |
| ZK19 | Full independent bug hunt | NOT_STARTED | — | — | — | — |
| ZK20 | Full security audit and release-gate report | NOT_STARTED | — | — | — | — |

## Hard Release-Gate Blockers (Unqualified Until Owner Action)

1. **Trusted setup / ceremony (`C-1`):** `packages/pool-circuits` uses deterministic public-beacon `INSECURE-LOCAL` keys; anyone can recompute phase-2 `delta` and forge proofs.
2. **GPL-3.0 licensing (`PC-14` / `PS-14`):** `circomlib`/`snarkjs`/generated verifiers are GPL-3.0/LGPL-3.0 in an `UNLICENSED` repository; requires explicit owner decision before bundling or deployment.
3. **External cryptographic audit:** No independent professional cryptography or contract audit exists; AI reviews do not replace external audit.
4. **Deployment / activation:** No contract deployment, no mainnet activation, no `apps/web` lean activation without explicit owner approval.
