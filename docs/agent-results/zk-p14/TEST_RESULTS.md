# GhostPay P14 ZK Shielded Payments — Test Results Ledger

Evidence labels distinguish execution contexts strictly:
- **[UNIT/MOCK]** — Unit/property/integration tests with stubbed engine/RPC/chain.
- **[REAL-CIRCUIT]** — Actual Circom v2.2.3 + snarkjs 0.7.6 witness/Groth16 proof (`INSECURE-LOCAL` dev ceremony).
- **[CONTRACT-EVM]** — Foundry `forge test` EVM execution (real verifiers in `RealProof.t.sol` / `ForgedProof.t.sol`, model verifiers in fuzz/invariant).
- **[LOCAL-ANVIL]** — Real Anvil JSON-RPC chain + real Groth16 proofs + HTTP relayer + viem client.
- **[BROWSER-REAL]** — Real Playwright Chromium / Firefox / WebKit execution.

## Environment & Toolchain Snapshot

- **Node / npm:** `v22.23.5` / `12.2.2`
- **Circom:** `v2.2.3` (SHA-256 verified `85342c7ff332d948df7c0c50ecf201e6129349aef550ce873f3c811b79fe53a3`)
- **Foundry / solc:** `forge 1.8.5` / `anvil 1.8.5` / `solc 0.8.28+commit.7893614a`
- **Playwright Preinstalled Engines:** Chromium `159.0.8154.6`, Firefox `159.0`, WebKit `27.2`

## Component Runs

### ZK01 — Baseline Verification & Deterministic Build (`c421830a` / `a86e3285`)
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `CIRCOM="$PWD/packages/pool-circuits/.tools/circom" npm run build:circuits -w @ghostpay/pool-circuits` + `bash packages/pool-circuits/scripts/ceremony-dev.sh` | `[REAL-CIRCUIT]` | PASS (exit 0) | Built `withdraw32` (17,904 constraints) + `commitment` (714 constraints) + `pot15_final.ptau` (`dbaf795a...70e565`); `git diff --exit-code SHA256SUMS vkeys verifiers` clean |
| `npm run check:verifiers -w @ghostpay/pool-circuits` | `[REAL-CIRCUIT]` | PASS (exit 0) | All 10 `SHA256SUMS` artifacts OK; `WithdrawVerifier` and `RagequitVerifier` byte-identical to snarkjs exports |
| `PATH="$HOME/.foundry/bin:$PATH" FOUNDRY_SOLC="$HOME/.svm/0.8.28/solc-0.8.28" forge build --root packages/pool-contracts` | `[CONTRACT-EVM]` | PASS (exit 0) | 100 Solidity files compiled cleanly with Solc 0.8.28 |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits` | `[REAL-CIRCUIT]` | PASS (exit 0) | 5 files, 82/82 tests passed (incl. `witness.test.ts` 1000 vectors, `proof.test.ts`, `forgery.test.ts`, `fixtures.test.ts`, `helpers.test.ts`); 100% Stmts/Branch/Funcs/Lines |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | 1 file, 8/8 tests passed (`prover.test.ts`); 98.61% Stmts, 95.31% Branch, 100% Funcs/Lines |
| `npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 6 files, 92/92 tests passed; 99.16% Stmts, 96.95% Branch, 99.15% Funcs, 100% Lines |
| `FOUNDRY_PROFILE=dev forge test --root packages/pool-contracts` | `[CONTRACT-EVM]` | PASS (exit 0) | 12 suites, 86/86 tests passed (256-run fuzzes, 64x50 invariants, `RealProofTest`, `ForgedProofTest`, `SharedVectorsTest`) |
| `bash packages/pool-contracts/scripts/check-static.sh && bash packages/pool-contracts/scripts/check-natspec.sh` | `[CONTRACT-EVM]` | PASS (exit 0) | Vocabulary, opcodes (no `DELEGATECALL`/`SELFDESTRUCT`/`CALLCODE`), pinned storage layouts, NatSpec (`70`/`59`/`8` ABI entries) all OK |
| `ANVIL_BIN=$HOME/.foundry/bin/anvil SOLC_BIN=$HOME/.svm/0.8.28/solc-0.8.28 REQUIRE_POOL_E2E=1 npm test -w @ghostpay/pool-relayer` | `[LOCAL-ANVIL]` + `[REAL-CIRCUIT]` | PASS (exit 0) | 7 files, 52/52 tests passed (`e2e.anvil.test.ts` 6/6: SP-EXIT, ASP Exit, SP-PAY, SP-RQ); 97.88% Stmts, 96.14% Branch, 100% Lines |
| `npm run lint && npm run typecheck` (across 4 `@ghostpay/pool-*` workspaces) | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |
| `npm run ci:scan-secrets && npm run ci:check-tx-origin` | `[UNIT/MOCK]` | PASS (exit 0) | Clean across 40 Solidity files; no committed secrets |
| `npm test -w @ghostpay/secret-box -w @ghostpay/privacy-profiles -w @ghostpay/privacy-pipeline` | `[UNIT/MOCK]` | PASS (exit 0) | `secret-box` 3 files 47/47 (98.85% stmts); `privacy-profiles` 15 files 556/556 (97.07% stmts); `privacy-pipeline` 12 files 747/747 (99.34% stmts) |
| `node --test scripts/pages/verify-pages-site.test.mjs && npm run test:dependency-tooling` | `[UNIT/MOCK]` | PASS (exit 0) | 14/14 Pages site verifier tests; 6/6 dependency tooling tests |
| `node scripts/privacy-completion/zk-pool.mjs` | `[UNIT/MOCK]` | BLOCKED (exit 1) | `status: "blocked"`, `unverifiedJourneys: 4`, `featureComplete: false` (`non-development-verifier-prerequisite`, `application-shielded-payment-consumer`) |

### ZK02 — Commitment & Nullifier Correctness (`17ec249a`)
- **Changed Files:** `packages/pool-sdk/src/poseidon.ts` (`BUG-ZK02-01` fix), `packages/pool-sdk/src/commitment-nullifier.test.ts`, `packages/pool-sdk/src/notes-retry.test.ts`, `packages/pool-circuits/test/commitment-parity.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 8 files, 97/97 tests passed (`commitment-nullifier.test.ts` 4/4 incl. 500 seeded derivations & out-of-field bounds, `notes-retry.test.ts` 1/1 HKDF zero-scalar retry); 99.17% Stmts, 97.42% Branch, 100% Lines (`poseidon.ts` & `notes.ts` 100%) |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits` | `[REAL-CIRCUIT]` | PASS (exit 0) | 6 files, 83/83 tests passed (`commitment-parity.test.ts` 103 real `CommitmentHasher` witness vectors + `witness.test.ts` 1,000 random vectors); 100% Stmts/Branch/Funcs/Lines |
| `PATH="$HOME/.foundry/bin:$PATH" FOUNDRY_SOLC="$HOME/.svm/0.8.28/solc-0.8.28" forge test --root packages/pool-contracts --match-contract SharedVectorsTest` | `[CONTRACT-EVM]` | PASS (exit 0) | 1 suite, 4/4 tests passed (`test_poseidon`, `test_noteHashes`, `test_leanImtRoots`, `test_contractScopeLabelsContext`) |
| `npm run lint -w @ghostpay/pool-sdk -w @ghostpay/pool-circuits && npm run typecheck -w @ghostpay/pool-sdk -w @ghostpay/pool-circuits` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |

### ZK03 — Merkle Membership & Root Validity (`98f888c2`)
- **Changed Files:** `packages/pool-sdk/src/errors.ts` (`RPC_BEHIND`), `packages/pool-sdk/src/sync.ts` (preflight + `RPC_BEHIND`), `packages/pool-sdk/DEVIATIONS.md`, `packages/pool-sdk/src/sync.test.ts`, `packages/pool-sdk/src/sync.fuzz.test.ts`, `packages/pool-sdk/src/merkle-root.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| TDD RED `npx vitest run src/sync.test.ts src/sync.fuzz.test.ts src/merkle-root.test.ts` | `[UNIT/MOCK]` | EXPECTED FAIL (exit 1) | 22 failures before fix proving unguarded batch preflight (`TypeError`s on non-array/sparse/bigint logIndex) and missing `RPC_BEHIND` classification |
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 10 files, 122/122 tests passed (`sync.test.ts` 62/62, `sync.fuzz.test.ts` 5/5 seeded runs with seeds `0x5f0c0001..0x00816816`, `merkle-root.test.ts` 2/2); 99.20% Stmts, 97.29% Branch, 100% Lines |
| `npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |
| `npx -w @ghostpay/pool-circuits vitest run src/helpers.test.ts` | `[UNIT/MOCK]` | PASS (exit 0) | 1 file, 19/19 passed (LeanIMT vs `@zk-kit/lean-imt` sizes 1..40) |
| `forge test --root packages/pool-contracts --match-test "test_rootHistoryWindow\|test_asp_"` | `[CONTRACT-EVM]` | PASS (exit 0) | 1 suite, 4/4 passed (`test_asp_graceBoundaries`, `test_asp_latestRootAccepted`, `test_asp_mismatches`, `test_rootHistoryWindow`) |
| `forge test --root packages/pool-contracts --match-contract "PoseidonAndTreeTest\|GhostPayAssociationSetRegistryTest"` | `[CONTRACT-EVM]` | PASS (exit 0) | 2 suites, 9/9 passed (default profile: **10,000 fuzz runs** on `testFuzz_leanIMT_differential` & `testFuzz_publisherIsolation`) |

### ZK04 — Circuit Constraints: Value Conservation & Range Checks (`529ec761`)
- **Changed Files:** `packages/pool-circuits/test/circuit-constraints.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits` | `[REAL-CIRCUIT]` | PASS (exit 0) | 7 files, 85/85 tests passed (`circuit-constraints.test.ts` 2/2: wrap-around `withdrawnValue > existingValue`, `2^128` overflow on both existing & withdrawn, `MAX_VAL = 2^128-1` real Groth16 prove/verify, `>= SNARK_SCALAR_FIELD` rejection on all 9 signals, cross-proof `pi_a`/`pi_b`/`pi_c` splicing); 100% Stmts/Branch/Funcs/Lines |
| `forge test --root packages/pool-contracts --match-contract RealProofTest` | `[CONTRACT-EVM]` | PASS (exit 0) | 1 suite, 7/7 tests passed (`test_verifierCheckField`, `test_realProof_tamperedSignalOrPointRejected`, `test_offCurvePointBurnsSubmitterGas`, `test_realWithdrawWithAsp`, `test_realRagequit`) |
| `git diff --exit-code packages/pool-circuits/SHA256SUMS packages/pool-circuits/vkeys packages/pool-circuits/verifiers` | `[REAL-CIRCUIT]` | PASS (exit 0) | Deterministic circuit/key/verifier checksums byte-identical |
| `npm run lint -w @ghostpay/pool-circuits && npm run typecheck -w @ghostpay/pool-circuits` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |

### ZK05 — Authorization, Domain Separation & Replay Protection (`eb9cff1c`)
- **Changed Files:** `packages/pool-sdk/src/flows.ts` (SP-D2 guards), `packages/pool-sdk/DEVIATIONS.md`, `packages/pool-sdk/src/flows.test.ts`, `packages/pool-sdk/src/auth-domain.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| TDD RED `npx vitest run src/flows.test.ts src/auth-domain.test.ts` | `[UNIT/MOCK]` | EXPECTED FAIL (exit 1) | 8/8 SP-D2 change-index collision/ragequit/spent cases failed prior to `flows.ts` guard addition |
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 11 files, 140/140 tests passed (`flows.test.ts` 35/35, `auth-domain.test.ts` 2/2); 99.21% Stmts, 97.56% Branch, 100% Lines |
| `npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |
| `forge test --root packages/pool-contracts --match-contract "GhostPayShieldedPoolTest\|DepositWithPermitTest\|RealProofTest"` | `[CONTRACT-EVM]` | PASS (exit 0) | 3 suites, 54/54 tests passed (ERC-20, EIP-712 `DepositWithPermit`, cross-pool/cross-chain replay, real verifier domain/replay) |

### ZK06 — Real Browser-Compatible Witness & Proof Generation (`50082451`)
- **Changed Files:** `packages/pool-prover/package.json`, `packages/pool-prover/DEVIATIONS.md`, `packages/pool-prover/src/{prover.ts,workerClient.ts,browserArtifacts.ts,worker.ts,index.ts,snarkjs.d.ts}`, `packages/pool-prover/src/{snarkjsEngine.test.ts,browserArtifacts.test.ts,workerClient.test.ts,workerClient.race.test.ts,prover-witness.security-acceptance.test.ts}`, `packages/pool-circuits/package.json`, `packages/pool-circuits/test/prover-witness.security-acceptance.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| TDD RED `npx vitest run src/snarkjsEngine.test.ts src/prover-witness.security-acceptance.test.ts src/browserArtifacts.test.ts src/workerClient.test.ts` | `[UNIT/MOCK]` | EXPECTED FAIL (exit 1) | Missing `browserArtifacts.ts`/`workerClient.ts`/`createSnarkjsEngine` + 4/4 `prover-witness` late-capture failures before fix |
| `npm run build -w @ghostpay/pool-prover && REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | 6 files, 163/163 tests passed (`browserArtifacts` 43, `workerClient` 101, `workerClient.race` 5 seeded runs, `snarkjsEngine` 2, `prover-witness` 4, `prover` 8); 98.03% Stmts, 93.08% Branch, 100% Funcs, 99.39% Lines |
| `REQUIRE_CIRCUITS=1 npx -w @ghostpay/pool-circuits vitest run test/prover-witness.security-acceptance.test.ts` | `[REAL-CIRCUIT]` | PASS (exit 0) | 1 file, 3/3 tests passed (`22.44s`; async barrier mutation resistance + `verify` `true`) |
| `node --input-type=module - < scratch/zk06-chromium-prove.mjs` (Playwright Chromium `159.0.8154.6`, strict CSP `default-src 'none'`, `serviceWorkers: 'block'`) | `[BROWSER-REAL]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Dedicated Web Workers created=2, closed=2, external requests=0, page errors=0; `commitment` proved in **1092 ms** (verified `true`), `withdraw` (`withdraw32`) proved in **8880 ms** (verified `true`) |
| `npm run lint -w @ghostpay/pool-prover -w @ghostpay/pool-circuits && npm run typecheck -w @ghostpay/pool-prover -w @ghostpay/pool-circuits` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |

### ZK07 — Real Proof Verification & Artifact Integrity (`b86f38bf`)
- **Changed Files:** `packages/pool-prover/src/prover.ts` (`verify` + `copyProof`), `packages/pool-prover/{DEVIATIONS.md,README.md}`, `packages/pool-prover/src/{prover.hardening.test.ts,prover.test.ts}`, `packages/pool-circuits/package.json`, `packages/pool-circuits/test/proof-boundary.security-acceptance.test.ts`, `packages/pool-circuits/scripts/{browser-proof-fixtures.mjs,browser-proof-fixtures.test.mjs,browser-proof-acceptance.mjs,browser-proof-acceptance.test.mjs,run-browser-proof-qualification.mjs,browser-chain-qualification.mjs,browser-proof-pins.sha256,browser-proof-page/{index.html,main.mjs}}`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| TDD RED `npx -w @ghostpay/pool-prover vitest run src/prover.hardening.test.ts src/prover.test.ts` | `[UNIT/MOCK]` | EXPECTED FAIL (exit 1) | 15 failed / 24 passed prior to `verify()` hardening (hostile getters, post-await mutation, base/scalar overflow, non-boolean `1` accepted) |
| `npm run build -w @ghostpay/pool-prover && REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | 7 files, 194/194 passed (`prover.hardening.test.ts` 27/27, `prover.test.ts` 12/12); 99.53% Stmts, 97.64% Branch, 100% Funcs, 100% Lines |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits` | `[REAL-CIRCUIT]` | PASS (exit 0) | `node --test` 32/32 (`browser-proof-fixtures.test.mjs` + `browser-proof-acceptance.test.mjs`) + Vitest 9 files, 164/164 passed (`proof-boundary.security-acceptance.test.ts` 76/76 real Groth16 boundary & calldata/wire roundtrip checks); 100% Stmts/Branch/Funcs/Lines |
| `sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` | `[REAL-CIRCUIT]` | PASS (exit 0) | 15/15 pinned circuit/vkey/verifier/vector/harness files verified OK |
| `npm run lint -w @ghostpay/pool-prover -w @ghostpay/pool-circuits && npm run typecheck -w @ghostpay/pool-prover -w @ghostpay/pool-circuits` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |

### ZK08 — Shielded Note Encryption & Lifecycle (`42266862`)
- **Changed Files:** `packages/pool-sdk/src/{store.ts,index.ts,store.test.ts,fixtures.testutil.ts}`, `packages/pool-sdk/DEVIATIONS.md` (note 15).
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| TDD RED `npx -w @ghostpay/pool-sdk vitest run src/store.test.ts` | `[UNIT/MOCK]` | EXPECTED FAIL (exit 1) | 44 failed / 12 passed prior to `store.ts` hardening (`Buffer` global reliance, unvalidated record/seed lengths & scrypt cost bounds) |
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 11 files, 191/191 passed (`store.test.ts` 56/56 including Buffer-less browser archive roundtrip & 16..64-byte seeds); 98.37% Stmts, 96.60% Branch, 99.19% Funcs, 100% Lines |
| `npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |

### ZK09 — Deposit & Shielded Transfer Accounting (`0e9fb5b9`)
- **Changed Files:** `packages/pool-sdk/src/{announce.ts,flows.ts,index.ts,accounting.test.ts,flows.test.ts}`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| TDD RED `npx -w @ghostpay/pool-sdk vitest run src/accounting.test.ts` | `[UNIT/MOCK]` | EXPECTED FAIL (exit 1) | 3 failed / 1 passed prior to `validateSpPayAnnounce` and `flows.ts` SP-PAY announce check |
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 12 files, 195/195 passed (`accounting.test.ts` 4/4, `flows.test.ts` 35/35); 98.31% Stmts, 96.62% Branch, 99.20% Funcs, 99.82% Lines |
| `npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |
| `forge test --root packages/pool-contracts --match-contract "GhostPayShieldedPoolTest\|NativeAndReentrancyTest"` | `[CONTRACT-EVM]` | PASS (exit 0) | 2 suites, 45/45 passed (`GhostPayShieldedPoolTest` 38/38, `NativeAndReentrancyTest` 7/7) |

### ZK10 — Fee Enforcement & Rounding (`088f8235`)
- **Changed Files:** `packages/pool-sdk/src/{withdrawal.ts,flows.ts,fees.test.ts}`, `packages/pool-relayer/src/fees.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| TDD RED `npx -w @ghostpay/pool-sdk vitest run src/fees.test.ts` | `[UNIT/MOCK]` | EXPECTED FAIL (exit 1) | 3/3 failed prior to `maxFee` range check and `flows.ts` `maxFeeBps`/`fee`/`feeTo` enforcement |
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 13 files, 198/198 passed (`fees.test.ts` 3/3); 98.34% Stmts, 96.73% Branch, 99.20% Funcs, 99.82% Lines |
| `npm run build -w @ghostpay/pool-relayer && npm test -w @ghostpay/pool-relayer` | `[UNIT/MOCK]` | PASS (exit 0) | 7 unit files, 48/48 passed (`fees.test.ts` 2/2; `e2e.anvil.test.ts` 6 skipped without `REQUIRE_POOL_E2E`); 97.65% Stmts, 95.78% Branch, 96.59% Funcs, 100% Lines |
| `npm run lint -w @ghostpay/pool-sdk -w @ghostpay/pool-relayer && npm run typecheck -w @ghostpay/pool-sdk -w @ghostpay/pool-relayer` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors |
| `forge test --root packages/pool-contracts --match-contract "GhostPayShieldedPoolTest\|DepositWithPermitTest"` | `[CONTRACT-EVM]` | PASS (exit 0) | 2 suites, 47/47 passed (`DepositWithPermitTest` 9/9, `GhostPayShieldedPoolTest` 38/38) |

### ZK11 — Recovery, Backup & Session Isolation (`3d3a0e38`)
- **Changed Files:** `packages/pool-sdk/src/{recovery.adversarial.test.ts,session-isolation.test.ts}`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `npm test -w @ghostpay/pool-sdk && npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 15 files, 256/256 passed (`recovery.adversarial.test.ts` 55/55 seeded tests with seeds `0x5eed0001..0x7e57f00d`, `session-isolation.test.ts` 3/3); 99.17% Stmts, 97.82% Branch, 99.20% Funcs, 99.82% Lines (`store.ts` 99.15%); lint/typecheck clean |
| `npm test -w @ghostpay/secret-box && REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | `@ghostpay/secret-box` 3 files 47/47 passed (98.85% Stmts); `@ghostpay/pool-prover` 7 files 194/194 passed (99.53% Stmts) |

### ZK12 — Supported Exit/Withdrawal Flows & Leakage Disclosures (`d347dff0`)
- **Changed Files:** `packages/pool-sdk/src/exits-disclosures.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk && npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 16 files, 260/260 passed (`exits-disclosures.test.ts` 4/4: `SP-EXIT`, `SP-PAY` `checkAnnouncement`, `SP-RQ` 4-signal witness & calldata, `LIMIT_IDS` N1–N9, zero `BANNED_COPY`); 99.17% Stmts, 97.82% Branch, 99.20% Funcs, 99.82% Lines |
| `npm test -w @ghostpay/privacy-profiles && npm test -w @ghostpay/privacy-pipeline` | `[UNIT/MOCK]` | PASS (exit 0) | `@ghostpay/privacy-profiles` 15 files 556/556 passed (97.07% Stmts); `@ghostpay/privacy-pipeline` 12 files 747/747 passed (99.34% Stmts) |

### ZK13 — UI Integration (Dormant), Privacy Warnings & Tor/CSP Compatibility (`a9e07dae`)
- **Changed Files:** `scripts/pages/verify-pages-site.{mjs,test.mjs}`, `apps/web/src/features/future/p14-shielded/ShieldedPoolDisclosure.{tsx,test.tsx}`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `node --test scripts/pages/verify-pages-site.test.mjs` | `[UNIT/MOCK]` | PASS (exit 0) | 14/14 passed (both P13 `@zama-fhe`/`confidential-amounts` and P14 GPL prover bans + non-match lookalikes) |
| `npx -w @ghostpay/web vitest run src/features/future/p14-shielded/ShieldedPoolDisclosure.test.tsx && npm run lint -w @ghostpay/web && npm run typecheck -w @ghostpay/web` | `[UNIT/MOCK]` | PASS (exit 0) | 1 file, 3/3 passed (N1–N9 limits, `TEST_POOL_LINE`, small-crowd gate, zero `BANNED_COPY`, ARIA region/alert roles); web lint/typecheck clean |
| `npm run build:libs && GHOSTPAY_PAGES_DEV=1 bash scripts/pages/build-pages.sh "$out"` | `[BUILD-RELEASE]` | PASS (exit 0) | `Release exclusions verified: 383 rendered modules and 18 site files contain no F01, F02, F04, F08, F09, F11, F12, F13, F14, P07, FUTURE module`; `Pages site verified: 18 files`; zero P14/GPL/disclosure strings in `$out/site` |
| `node --input-type=module - < scratch/zk13-tor-csp.mjs` (Chromium `159.0.8154.6`) | `[BROWSER-REAL]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Strict CSP (`default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'none'; style-src 'self'; base-uri 'none'`), `serviceWorkers: 'block'`; redirect (`ARTIFACT_LOAD`), cross-origin (`ARTIFACT_LOAD`), real `commitment` proof verified (`true`, `941 ms`), 3 workers created/closed, 0 external requests, 0 header leaks, 0 CSP/page errors |

### ZK14 — End-to-End Integration & Regression Qualification (`e6f98875`)
- **Changed Files:** `packages/pool-relayer/src/e2e.extra.anvil.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `npm run build -w @ghostpay/pool-circuits -w @ghostpay/pool-sdk -w @ghostpay/pool-prover -w @ghostpay/pool-relayer` | `[UNIT/MOCK]` | PASS (exit 0) | All 4 P14 TypeScript packages built cleanly |
| `npm run check:verifiers -w @ghostpay/pool-circuits && sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` | `[REAL-CIRCUIT]` | PASS (exit 0) | Verifiers byte-equal + 10/10 `SHA256SUMS` OK + 15/15 `browser-proof-pins.sha256` OK |
| `forge test --root packages/pool-contracts` | `[CONTRACT-EVM]` | PASS (exit 0) | 12 suites, 86/86 tests passed, 0 failed, 0 skipped (includes 10k Foundry fuzz runs) |
| `REQUIRE_POOL_E2E=1 npm test -w @ghostpay/pool-relayer` | `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | 9 files, 58/58 tests passed, 0 skipped (`e2e.anvil.test.ts` 6/6 ERC-20 + `e2e.extra.anvil.test.ts` 4/4 Native ETH pool + backup recovery + on-chain guards + ragequit); 97.88% Stmts, 96.14% Branch, 97.72% Funcs, 100% Lines |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-sdk -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | `pool-sdk`: 16 files 260/260 (99.17% Stmts, 97.82% Branch); `pool-prover`: 7 files 194/194 (99.53% Stmts, 97.64% Branch) |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits` | `[REAL-CIRCUIT]` | PASS (exit 0) | `node --test` 32/32 + Vitest 9 files 164/164 passed (100% Stmts/Branch/Funcs/Lines) |
| `npm run lint` + `npm run typecheck` (`pool-circuits`, `pool-sdk`, `pool-prover`, `pool-relayer`, `web`) | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors across all 5 workspaces |
| `node scripts/privacy-test-lanes.mjs zk-pool` | `[REAL-CIRCUIT]` | PASS (exit 0) | 618 assertions passed (`pool-sdk` 260 + `pool-prover` 194 + `pool-circuits` 164), 0 skipped |
| `node scripts/privacy-completion/zk-pool.mjs` | `[LOCAL-CHAIN]` | EXPECTED BLOCKED (exit 1) | `status: "blocked"`, `unverifiedJourneys: 4`, `featureComplete: false` (`non-development-verifier-prerequisite` + `application-shielded-payment-consumer` blocked by policy) |
| `npm run ci:scan-secrets && npm run ci:check-tx-origin` | `[STATIC-ANALYSIS]` | PASS (exit 0) | No committed env files/keys; no `tx.origin` across 40 Solidity files |

### ZK15 — Full Feature Audit & Finding Remediation (`cb2a5342`)
- **Changed Files:** `packages/pool-relayer/src/{service.ts,service.test.ts,http.test.ts,fees.test.ts}`, `packages/pool-sdk/src/{wire.ts,tree.ts,asp.ts,recover.ts,flows.ts,crowd.ts,wire.test.ts,merkle-root.test.ts,flows.test.ts,session-isolation.test.ts,exits-disclosures.test.ts}`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| Independent `pro` subagent Section-6 audit | `[STATIC-ANALYSIS]` | COMPLETED | 16 areas audited at `cb2a5342`: 0 Critical, 0 High, 1 Medium (`F-01`), 4 Low (`F-02..F-05`), 5 Info (+ 4 policy blockers) |
| `npm run build -w @ghostpay/pool-sdk -w @ghostpay/pool-prover -w @ghostpay/pool-relayer` | `[UNIT/MOCK]` | PASS (exit 0) | Clean TypeScript builds after `F-01..F-05` fixes |
| `npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 16 files, 261/261 passed (99.18% Stmts, 97.87% Branch, 99.21% Funcs, 99.83% Lines) |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | 7 files, 194/194 passed (99.53% Stmts, 97.64% Branch, 100% Funcs, 100% Lines) |
| `REQUIRE_POOL_E2E=1 npm test -w @ghostpay/pool-relayer` + `npx -w @ghostpay/pool-relayer vitest run src/service.test.ts` | `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | 9 files, 59/59 passed (0 skips, includes `F-01` concurrent `LossBudget.reserve()` race + `F-02`/`F-03`/`INFO-5` + 10 real Anvil E2E tests); 97.70% Stmts, 95.97% Branch; `service.test.ts` 19/19 re-verified after lint bind fix |
| `npm run lint -w @ghostpay/pool-sdk -w @ghostpay/pool-relayer && npm run typecheck -w @ghostpay/pool-sdk -w @ghostpay/pool-relayer && sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` | `[UNIT/MOCK]` | PASS (exit 0) | Zero ESLint or TypeScript errors; 15/15 pins OK |

### ZK16 — Deterministic Feature-Wide Fuzz Campaigns (`11840b0f` -> `6b4d13dc`)
- **Changed Files:** `packages/pool-sdk/src/zk16.fuzz.test.ts`, `packages/pool-prover/src/zk16.fuzz.test.ts`, `packages/pool-relayer/src/zk16.fuzz.test.ts`, `packages/pool-circuits/test/zk16.fuzz.test.ts`.
| Check / Command | Context Tag | Outcome | Details / Coverage |
|---|---|---|---|
| `npm run lint` + `npm run typecheck` (`pool-circuits`, `pool-sdk`, `pool-prover`, `pool-relayer`) | `[UNIT/MOCK]` | PASS (exit 0) | Clean ESLint & TypeScript on all 4 packages after pre-campaign suites committed (`6b4d13dc`) |
| `sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` | `[REAL-CIRCUIT]` | PASS (exit 0) | 15/15 browser-proof pins OK |
| `npm test -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | 17 files, 267/267 passed (99.18% Stmts, 97.87% Branch, 99.21% Funcs, 99.83% Lines); seeds `2026120801..06` (commitment/nullifier injectivity, LeanIMT parity, SP-PAY roundtrip/tamper, value conservation & fee caps, wire/context binding, encrypted note/seed backup tamper) |
| `REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | 8 files, 197/197 passed (99.53% Stmts, 97.64% Branch, 100% Funcs, 100% Lines); seeds `2026120811..13` (fail-closed `verify`, canonical `readProveResult`, strict same-origin `createBrowserArtifactLoader`) |
| `npm test -w @ghostpay/pool-relayer` | `[UNIT/MOCK]` + `[REAL-CIRCUIT]` | PASS (exit 0) | 8 unit+fuzz files, 52/52 passed (10 Anvil E2E skipped without `REQUIRE_POOL_E2E`); 97.47% Stmts, 95.63% Branch; seeds `2026120821..23` (parser fail-closed 400s, quote/fee rounding monotonicity, concurrent `LossBudget` never overspends) |
| `REQUIRE_CIRCUITS=1 npx -w @ghostpay/pool-circuits vitest run test/zk16.fuzz.test.ts` | `[REAL-CIRCUIT]` | PASS (exit 0) | 1 file, 2/2 passed (55.59s); seed `2026120831` (30 random `Withdraw(32)` witnesses + single-invariant failure mutations) & `2026120832` (30 real Groth16 proof public-signal mutations fail `snarkjs.groth16.verify`) |
| `forge test --root packages/pool-contracts --match-contract "GhostPayShieldedPoolFuzzTest\|PoseidonAndTreeTest\|GhostPayAssociationSetRegistryTest" --fuzz-seed 0x20261208` | `[CONTRACT-EVM]` | PASS (exit 0) | 3 suites, 15/15 tests passed (166.63s; 80,000+ fuzz runs across `GhostPayAssociationSetRegistryTest` 10k, `GhostPayShieldedPoolFuzzTest` 6x10k, `PoseidonAndTreeTest` 10k LeanIMT differential) |
| `forge test --root packages/pool-contracts --match-contract "GhostPayShieldedPoolInvariantTest" --fuzz-seed 0x20261208` | `[CONTRACT-EVM]` | PASS (exit 0) | 1 suite, 256 runs x 50 depth = 12,800 calls, 0 reverts, 4/4 invariants passed (`invariant_noAttackSucceeds`, `invariant_nullifierSet`, `invariant_rootHistory`, `invariant_valueConservation`) |

### ZK17 — Feature-Wide Stress Testing & `BUG-ZK17-01` Fix (`f2f735ae`)
- **Changed Files:** `packages/pool-prover/src/{prover.ts,snarkjs.d.ts,snarkjsEngine.test.ts}`.
| Check / Scenario | Context Tag | Outcome | Measured Metrics / Coverage |
|---|---|---|---|
| `npm run build -w @ghostpay/pool-prover && REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover && npm run lint -w @ghostpay/pool-prover && npm run typecheck -w @ghostpay/pool-prover` | `[UNIT/MOCK]` | PASS (exit 0) | 8 files, 198/198 passed (98.71% Stmts, 97.29% Branch, 97.36% Funcs, 100% Lines); `dist/prover.js` `fullProve` markers intact; `BUG-ZK17-01` serialized BN128 pool init & drain verified |
| `S1_large_tree_4096` (`zk17-stress.mjs`) | `[UNIT/MOCK]` | PASS (exit 0) | Wall `12556.62 ms`, CPU `12623.55/35.53 ms`, RSS `156.05 MB`, Heap `72.01 MB`; 4,096 leaves, depth `12`, proofs verified at `0/2047/4095`, `recoverNotes` 500/500 owned |
| `S2_high_volume_transfer_prep_500` (`zk17-stress.mjs`) | `[UNIT/MOCK]` | PASS (exit 0) | Wall `3204.23 ms`, CPU `3255.31/12.26 ms`, RSS `156.92 MB`, Heap `82.04 MB`; 500 `prepareWithdrawal` calls, 500 distinct nullifiers, exact value conservation (`totalChange: 4000000`) |
| `S3_concurrent_node_groth16_9` (`zk17-stress.mjs`) | `[REAL-CIRCUIT]` | PASS (exit 0) | Wall `15898.36 ms`, CPU `27739.18/542.15 ms`, RSS `395.43 MB` (`-262 MB` vs pre-fix), Heap `65.36 MB`; 6 commitment + 3 withdraw proofs proved concurrently & verified (`9/9`, `0.57 proofs/s`), clean `terminateProver()` |
| `S4_browser_worker_cancel_concurrent_csp` (`zk17-stress.mjs`) | `[BROWSER-REAL]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Chromium `159.0.8154.6`; Wall `14875.59 ms`, CPU `1699.66/1508.94 ms`, RSS `610.18 MB`, Heap `82.08 MB`; 8/8 aborts (`ABORTED`, `<= 2.6 ms` max settle), 3/3 concurrent real proofs verified, 11/11 DOM workers spawned/terminated, 11/11 CDP closed, 0 external/CSP/page errors |
| `S5_storage_pressure_10k_records` (`zk17-stress.mjs`) | `[UNIT/MOCK]` | PASS (exit 0) | Wall `454.92 ms`, CPU `474.08/67.88 ms`, RSS `672.61 MB`, Heap `127.29 MB`; 10,000 records sealed (`1.82 MB` / `1,903,795` chars) & opened, `65_537` rejected (`INVALID_INPUT`), 11/11 truncated/tampered stores rejected (`STORE_CORRUPT`) |
| `S6_session_switching_and_cross_tab` (`zk17-stress.mjs`) | `[UNIT/MOCK]` | PASS (exit 0) | Wall `129.17 ms`, CPU `127.96/12.19 ms`, RSS `672.86 MB`, Heap `126.42 MB`; 100 `SecretBox` create/seal/dispose cycles (`DISPOSED`), cross-tab stale double-spend blocked (`NOTE_SPENT`) |
| `S7_relayer_http_burst_60` (`zk17-stress.mjs`) | `[UNIT/MOCK]` | PASS (exit 0) | Wall `205.20 ms`, CPU `297.69/4.23 ms`, RSS `684.11 MB`, Heap `126.51 MB`; 60 concurrent HTTP requests (`200`: 10, `400`: 5, `413`: 5, `429`: 38, `502`: 2; **0 HTTP 500s**), post-burst `/healthz` = `200` |
| `S8_crash_restart_partial_sync` (`zk17-stress.mjs`) | `[UNIT/MOCK]` | PASS (exit 0) | Wall `1977.59 ms`, CPU `2022.18/15.26 ms`, RSS `686.36 MB`, Heap `132.33 MB`; 200 blocks crash-at-100 & clean replay, out-of-order (`INVALID_INPUT`) + lagging RPC (`RPC_BEHIND`) rejected, exact root & 200-note parity; process peak `686.36 MB` RSS / `132.33 MB` heap, **exit 0** |

### ZK18 — Feature-Wide Multi-Browser QA, Accessibility & Regressions (`b6b29a55`)
- **Changed Files:** `apps/web/src/features/future/p14-shielded/ShieldedPoolDisclosure.test.tsx`.
| Check / Command | Context Tag | Outcome | Details / Engine / Metrics |
|---|---|---|---|
| `ANVIL_BIN=$HOME/.foundry/bin/anvil POOL_BROWSER_ENGINE=chromium RUN_CHAIN=1` (`zk18-multi-browser-qa.mjs`) | `[BROWSER-REAL]` + `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Chromium `159.0.8154.6` (`b6b29a55`): 12/12 negative controls (`ARTIFACT_HASH`/`ARTIFACT_LOAD`), commitment `987.4 ms` (`1/1` workers), withdraw `9061.1 ms` (`1/1`), mid-proof cancel `ABORTED` (`0.8 ms`, `2/2`), fresh-context recovery (3 negs + 2 proofs `2/2`), SDK journey (`originalSpent: true, changeValue: "34", nextIndex: 2, staleSeedAccesses: 0`), mobile `375x667@2x` `939.3 ms` (`1/1`), Anvil browser self-signed deposit + withdraw + fresh recovery (`chain.ok: true`), 0 CSP/page/header violations, 0 external requests |
| `ANVIL_BIN=$HOME/.foundry/bin/anvil POOL_BROWSER_ENGINE=firefox RUN_CHAIN=1` (`zk18-multi-browser-qa.mjs`) | `[BROWSER-REAL]` + `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Firefox `159.0` (`b6b29a55`): 12/12 negative controls, commitment `1215.7 ms` (`1/1`), withdraw `10193.3 ms` (`1/1`), cancel `ABORTED` (`0 ms`, `2/2`), recovery (`2/2`), SDK journey (`changeValue: "34", nextIndex: 2`), mobile `375x667@2x` `1299.5 ms` (`1/1`), Anvil browser-chain settled & recovered (`chain.ok: true`), 0 violations/external requests |
| `ANVIL_BIN=$HOME/.foundry/bin/anvil POOL_BROWSER_ENGINE=webkit RUN_CHAIN=1` (`zk18-multi-browser-qa.mjs`) | `[BROWSER-REAL]` + `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | WebKit `27.2` (`b6b29a55`): 12/12 negative controls, commitment `1016.2 ms` (`1/1`), withdraw `8452.9 ms` (`1/1`), cancel `ABORTED` (`1 ms`, `2/2`), recovery (`2/2`), SDK journey (`changeValue: "34", nextIndex: 2`), mobile `375x667@2x` `1051.2 ms` (`1/1`), Anvil browser-chain settled & recovered (`chain.ok: true`), 0 violations/external requests |
| `npx -w @ghostpay/web vitest run src/features/future/p14-shielded/ShieldedPoolDisclosure.test.tsx && npm run lint -w @ghostpay/web && npm run typecheck -w @ghostpay/web` | `[UNIT/MOCK]` | PASS (exit 0) | 1 file, 4/4 passed (added `axe-core` WCAG check with `color-contrast` disabled in jsdom: 0 violations); `@ghostpay/web` ESLint & `tsc --noEmit` clean |
| `REQUIRE_POOL_E2E=1 npm test -w @ghostpay/pool-relayer` (`ANVIL_BIN`, `SOLC_BIN`) | `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | 10/10 files, 62/62 tests passed, **0 skips** (`137.19s`; ERC-20 `e2e.anvil.test.ts` 6/6 + Native ETH `e2e.extra.anvil.test.ts` 4/4 + unit/fuzz 52/52; 97.70% Stmts, 95.97% Branch, 97.72% Funcs, 100% Lines) |
| `npm run build:libs && GHOSTPAY_PAGES_DEV=1 bash scripts/pages/build-pages.sh "$out"` | `[BUILD-RELEASE]` | PASS (exit 0) | `Release exclusions verified: 383 rendered modules and 18 site files contain no F01, F02, F04, F08, F09, F11, F12, F13, F14, P07, FUTURE module`; `Pages site verified: 18 files`; `build-pages: OK` |
| `GHOSTPAY_CHROMIUM=... GHOSTPAY_LOCAL_BUILD_PROFILE=lean npx -w @ghostpay/web playwright test --project=desktop e2e/accessibility.spec.ts` | `[BROWSER-REAL]` | PASS (exit 0) | Chromium `159.0.8154.6` + `axe-core 4.14.0`: 4/4 Playwright specs passed (`1.6m`): all supported routes axe + keyboard focus, error alerts/disabled signing, 320px 100%/200% reflow, forced-colors + reduced-motion; 0 axe violations |
| `sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` | `[REAL-CIRCUIT]` | PASS (exit 0) | 15/15 browser-proof pins OK |

### ZK19 — Independent Second-Pass Bug Hunt & Remediations (`ea8d2249`)
- **Methodology:** Independent `pro` subagent second-pass code/behavior audit (`783a05ac`) at `ea8d2249`: identified **0 Critical, 2 High (`BH-01`, `BH-02`), 9 Medium (`BH-03`–`BH-11`), 5 Low/Info (`BH-12`–`BH-16`)**; all 16 confirmed findings fixed and verified with regression tests.
- **Changed Files:** `packages/relayer-guard/src/{breaker.ts,breaker.test.ts}`, `packages/pool-prover/src/{prover.ts,snarkjsEngine.test.ts,prover.hardening.test.ts}`, `packages/pool-sdk/src/{crowd.ts,inputs.ts,recover.ts,relayerClient.ts,store.ts,sync.ts,wire.ts,zk19.regressions.test.ts}`, `packages/pool-relayer/src/{service.ts,server.ts,validate.ts,service.test.ts,http.test.ts}`, `packages/pool-circuits/src/leanImt.ts`, `apps/web/src/features/future/p14-shielded/{ShieldedPoolDisclosure.tsx,ShieldedPoolDisclosure.test.tsx}`.
| Check / Command | Context Tag | Outcome | Details / Metrics |
|---|---|---|---|
| `npm run build -w @ghostpay/relayer-guard && npm test -w @ghostpay/relayer-guard && npm run lint -w @ghostpay/relayer-guard && npm run typecheck -w @ghostpay/relayer-guard` | `[UNIT/MOCK]` | PASS (exit 0) | `5` test files, `168/168` passed (`98.62%` Stmts), lint & typecheck clean (`BH-01`) |
| `npm run build -w @ghostpay/pool-prover && grep -F "return groth16.fullProve(" packages/pool-prover/dist/prover.js && grep -F "undefined, undefined, singleThread === true ? { singleThread: true } : undefined);" packages/pool-prover/dist/prover.js && REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover && npm run lint -w @ghostpay/pool-prover && npm run typecheck -w @ghostpay/pool-prover` | `[UNIT/MOCK]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Both dist pin invariants matched; `8` test files, `201/201` passed (`98.07%` Stmts, `97%` Branch, `97.87%` Funcs, `99.59%` Lines), lint & typecheck clean (`BH-02`, `BH-03`, `BH-07`) |
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk && npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | `18` test files, `275/275` passed (`98.99%` Stmts, `97.74%` Branch, `99.21%` Funcs, `99.68%` Lines), lint & typecheck clean (`BH-04`, `BH-05`, `BH-10`, `BH-11`, `BH-13`, `BH-14`, `BH-15`, `BH-16(1/3)`) |
| `npm run build -w @ghostpay/pool-relayer && PATH="$HOME/.foundry/bin:$PATH" FOUNDRY_SOLC="$HOME/.svm/0.8.28/solc-0.8.28" ANVIL_BIN="$HOME/.foundry/bin/anvil" SOLC_BIN="$HOME/.svm/0.8.28/solc-0.8.28" REQUIRE_POOL_E2E=1 npm test -w @ghostpay/pool-relayer && npm run lint -w @ghostpay/pool-relayer && npm run typecheck -w @ghostpay/pool-relayer` | `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | `10` test files, `65/65` passed, **0 skips** (`126.76s`; ERC-20 `e2e.anvil.test.ts` `6/6` + Native ETH `e2e.extra.anvil.test.ts` `4/4` + unit/fuzz `55/55`; `98.04%` Stmts, `96.49%` Branch, `97.72%` Funcs, `100%` Lines), lint & typecheck clean (`BH-01`, `BH-06`, `BH-09`, `BH-16(2)`) |
| `npm run build -w @ghostpay/pool-circuits && REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-circuits && npm run lint -w @ghostpay/pool-circuits && npm run typecheck -w @ghostpay/pool-circuits` | `[REAL-CIRCUIT]` | PASS (exit 0) | `32/32` node harness/pin tests + `10` vitest files `166/166` passed (`100%` Stmts, `100%` Branch, `100%` Funcs, `100%` Lines), lint & typecheck clean (`BH-12`) |
| `npx -w @ghostpay/web vitest run src/features/future/p14-shielded/ShieldedPoolDisclosure.test.tsx && npm run lint -w @ghostpay/web && npm run typecheck -w @ghostpay/web` | `[UNIT/MOCK]` | PASS (exit 0) | `1` file, `5/5` passed (incl. `axe-core` + `BH-08` NaN/negative/prop-reset), `@ghostpay/web` ESLint & `tsc --noEmit` clean |
| `sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` | `[REAL-CIRCUIT]` | PASS (exit 0) | `15/15` browser-proof pins OK |

### ZK20 — Full Independent Security Audit, Remediations & Final Release-Gate Verification (`52ff9918`)
- **Methodology:** Independent `pro` security auditor (`97eb51a4`) reviewed all 16 Section-11 domains at `52ff9918`: identified **0 Critical, 0 High, 1 Medium (`SEC-01`), 3 Low (`SEC-02`, `SEC-03`, `SEC-04`), 2 Info (`SEC-05`, `SEC-06`)**. Fixed `SEC-01`, `SEC-02`, and `SEC-05` with regression tests and re-ran full cross-package, Anvil E2E, Foundry, Pages release-exclusion, static security, dependency audit, and pin verifications.
- **Changed Files:** `packages/pool-sdk/src/{relayerClient.ts,recover.ts,zk19.regressions.test.ts}`, `packages/pool-prover/src/{prover.ts,prover.hardening.test.ts}`.
| Check / Command | Context Tag | Outcome | Details / Metrics |
|---|---|---|---|
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk && npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | `18` test files, `277/277` passed (`99.03%` Stmts, `97.79%` Branch, `99.21%` Funcs, `99.70%` Lines), lint & typecheck clean (`SEC-01`, `SEC-05`) |
| `npm run build -w @ghostpay/pool-prover && grep -F "return groth16.fullProve(" packages/pool-prover/dist/prover.js && grep -F "undefined, undefined, singleThread === true ? { singleThread: true } : undefined);" packages/pool-prover/dist/prover.js && REQUIRE_CIRCUITS=1 npm test -w @ghostpay/pool-prover && npm run lint -w @ghostpay/pool-prover && npm run typecheck -w @ghostpay/pool-prover` | `[UNIT/MOCK]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Both dist pin invariants matched; `8` test files, `203/203` passed (`97.95%` Stmts, `96.81%` Branch, `97.87%` Funcs, `99.63%` Lines), lint & typecheck clean (`SEC-02`, `SEC-05`) |
| `npm run build -w @ghostpay/pool-relayer && REQUIRE_POOL_E2E=1 npm test -w @ghostpay/pool-relayer && npm run lint -w @ghostpay/pool-relayer && npm run typecheck -w @ghostpay/pool-relayer` (`ANVIL_BIN`, `SOLC_BIN`) | `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | `10` test files, `65/65` passed, **0 skips** (`115.60s`; ERC-20 `6/6` + Native ETH `4/4` + unit/fuzz `55/55`; `98.04%` Stmts, `96.49%` Branch, `97.72%` Funcs, `100%` Lines), lint & typecheck clean |
| `forge test --summary` in `packages/pool-contracts` | `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | `12` suites, `86/86` passed, `0` failed, `0` skipped (`10,000` fuzz runs each on Registry/Pool/Poseidon + Invariants `256x50 = 12,800` calls `0` reverts + `ForgedProof` + `RealProof` + `NativeAndReentrancy`) |
| `GHOSTPAY_PAGES_DEV=1 bash scripts/pages/build-pages.sh "$tmp" && node --test scripts/pages/verify-pages-site.test.mjs` | `[BUILD-RELEASE]` | PASS (exit 0) | `Release exclusions verified: 383 rendered modules and 18 site files contain no F01, F02, F04, F08, F09, F11, F12, F13, F14, P07, FUTURE module`; `Pages site verified: 18 files`; `verify-pages-site.test.mjs` `14/14` passed |
| `npm run ci:scan-secrets && npm run ci:check-tx-origin && npm run -w @ghostpay/pool-circuits check:verifiers && sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` | `[REAL-CIRCUIT]` + `[STATIC]` | PASS (exit 0) | `scan-secrets`: clean; `check-tx-origin`: `0` in `40` `.sol` files; `check:verifiers`: exact `WithdrawVerifier`/`RagequitVerifier` match + `10/10` `SHA256SUMS` OK; `browser-proof-pins`: `15/15` OK |
| `npm audit --omit=dev --json` / `npm audit --json` | `[STATIC]` | PASS (runtime `0`) / `dev` transitive alerts | Runtime (`--omit=dev`): **0 vulnerabilities** (`0` crit/high/mod/low); Full dev tree: `1` critical (`cross-spawn@7.0.6`, Windows-only via `eslint` devDep) + `18` low (`hardhat`/`@fhevm/hardhat-plugin`/`mocha` devDeps, excluded from P14 runtime & Pages) |
| `node scripts/privacy-completion/zk-pool.mjs` | `[STATIC]` | `status: "blocked"` (exit `1`, expected) | `non-development-verifier-prerequisite` + `application-shielded-payment-consumer` (`unverifiedJourneys: 4, featureComplete: false`) |

### Round-2 QA2 Extended Campaign (`agent/zk-shielded-payments-qa2` @ `a3d974f3` & `e6cb0499`)
- **Branch Tree:** `agent/zk-shielded-payments-qa2` (branched from `agent/zk-shielded-payments` @ `3d782c6ca5091e5feabb168699e5efda661d3520`; `ACTIVE_WORK.md` claim in `f739739c`, Round-2 fuzz suites in `a3d974f3`, `BH-17` fix + ledger in `e6cb0499`).
- **Changed Files (since `3d782c6c`):** `docs/ai/ACTIVE_WORK.md`, `packages/pool-sdk/src/{zk20.qa2.fuzz.test.ts,sync.ts,sync.test.ts}`, `packages/pool-relayer/src/zk20.qa2.fuzz.test.ts`, `docs/agent-results/zk-p14/{BUGS,TEST_RESULTS,PROGRESS,NEXT}.md`.
| Check / Command | Context Tag | Outcome | Details / Metrics |
|---|---|---|---|
| `npm run build -w @ghostpay/pool-sdk && npm test -w @ghostpay/pool-sdk && npm run lint -w @ghostpay/pool-sdk && npm run typecheck -w @ghostpay/pool-sdk` | `[UNIT/MOCK]` | PASS (exit 0) | Runs both at `a3d974f3` and post-`BH-17` (`e6cb0499`): `19` test files, `280/280` passed (`99.03%` Stmts, `97.79%` Branch, `99.21%` Funcs, `99.7%` Lines); includes Round-2 fuzz seeds `2026120901..03` + `viemPoolRpc` `{ cacheTime: 0 }` check; lint & typecheck clean |
| `node .../scratch/zk17-stress.mjs` (`S1`–`S8`, at `a3d974f3`) | `[UNIT/MOCK]` + `[REAL-CIRCUIT]` + `[BROWSER-REAL]` | PASS (exit 0) | `peakRssMb: 632.97`, `peakHeapMb: 138.56`; `S1` `13038.46 ms` (4,096 leaves / 500 recovered / depth 12), `S2` `3481.2 ms` (500 preps), `S3` `18740.82 ms` (9 concurrent proofs, `0.48/s`), `S4` Chromium `159.0.8154.6` `16904.19 ms` (8/8 aborts `<=24.5 ms`, 3/3 proofs, 11/11 DOM & CDP closed, 0 errors), `S5` `496.49 ms` (10k records / `1.82 MB` / 11 corrupt rejected), `S6` `101.51 ms` (100 session switches, cross-tab blocked), `S7` `217.26 ms` (60 HTTP burst `200:10, 400:5, 413:5, 429:38, 502:2`, 0 HTTP 500s, `/healthz` 200), `S8` `2093.03 ms` (200 blocks crash-at-100 exact parity) |
| `node scripts/privacy-test-lanes.mjs zk-pool` + `--stress` (at `a3d974f3`) | `[REAL-CIRCUIT]` | PASS (exit 0) | Functional lane: `649` assertions (`pool-sdk` `280`, `pool-prover` `203`, `pool-circuits` `166`), `0` skips; Stress lane: `148` assertions (`pool-sdk` `60`, `pool-prover` `9`, `pool-circuits` `79`), `0` skips |
| `ANVIL_BIN=... POOL_BROWSER_ENGINE=chromium RUN_CHAIN=1 node .../zk18-multi-browser-qa.mjs` (`e6cb0499`) | `[BROWSER-REAL]` + `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Chromium `159.0.8154.6`: `12/12` negative controls, commit `1010.5 ms` (`1/1`), withdraw `9633.9 ms` (`1/1`), cancel `ABORTED` `0.7 ms` (`2/2`), recovery (`3` negs + `2` proofs, `2/2`), sdkJourney (`changeValue: "34"`, `nextIndex: 2`, `staleSeedAccesses: 0`), mobile `375x667@2x` `1125.7 ms` (`1/1`), Anvil browser `chain.ok: true` (`settledAndRecovered: true`), `0` violations, `0` external requests |
| `ANVIL_BIN=... POOL_BROWSER_ENGINE=firefox RUN_CHAIN=1 node .../zk18-multi-browser-qa.mjs` (`e6cb0499`) | `[BROWSER-REAL]` + `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | Firefox `159.0`: `12/12` negative controls, commit `1543.7 ms` (`1/1`), withdraw `10840.9 ms` (`1/1`), cancel `ABORTED` `0 ms` (`2/2`), recovery (`2/2`), sdkJourney (`changeValue: "34"`, `nextIndex: 2`), mobile `375x667@2x` `1390.1 ms` (`1/1`), Anvil browser `chain.ok: true`, `0` violations, `0` external requests |
| `ANVIL_BIN=... POOL_BROWSER_ENGINE=webkit RUN_CHAIN=1 node .../zk18-multi-browser-qa.mjs` (`e6cb0499`) | `[BROWSER-REAL]` + `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | WebKit `27.2`: `12/12` negative controls, commit `1126.6 ms` (`1/1`), withdraw `9148.7 ms` (`1/1`), cancel `ABORTED` `2 ms` (`2/2`), recovery (`2/2`), sdkJourney (`changeValue: "34"`, `nextIndex: 2`), mobile `375x667@2x` `1093.3 ms` (`1/1`), Anvil browser `chain.ok: true`, `0` violations, `0` external requests |
| `FOUNDRY_SOLC=... FOUNDRY_INVARIANT_RUNS=512 forge test --fuzz-runs 25000 --fuzz-seed 0x20261209 --invariant-depth 50` (`e6cb0499`) | `[CONTRACT-EVM]` + `[REAL-CIRCUIT]` | PASS (exit 0) | `12` suites, `86/86` passed, `0` failed, `0` skipped (`449.15s` wall / `645.75s` CPU); `25,000` fuzz runs each on Registry, Pool Fuzz (6 tests), and `testFuzz_leanIMT_differential`; `GhostPayShieldedPoolInvariantTest` `512` runs x `50` depth = `25,600` calls, `0` reverts across 4 invariants |
| `npm run build -w @ghostpay/pool-prover && npm test -w @ghostpay/pool-prover && npm run lint && npm run typecheck` (`e6cb0499`) | `[UNIT/MOCK]` | PASS (exit 0) | `8` test files, `203/203` passed (`97.95%` Stmts, `96.81%` Branch, `97.87%` Funcs, `99.63%` Lines), lint & typecheck clean |
| `npm run build -w @ghostpay/pool-circuits && npm test -w @ghostpay/pool-circuits && npm run lint && npm run typecheck` (`e6cb0499`) | `[REAL-CIRCUIT]` | PASS (exit 0) | `node --test`: `32/32` passed; Vitest: `10` test files, `166/166` passed (`100%` Stmts/Branch/Funcs/Lines), lint & typecheck clean |
| `ANVIL_BIN=... SOLC_BIN=... REQUIRE_POOL_E2E=1 npm test -w @ghostpay/pool-relayer && npm run lint && npm run typecheck` (`e6cb0499`) | `[LOCAL-CHAIN]` + `[REAL-CIRCUIT]` | PASS (exit 0) | `11` test files, `67/67` passed, **0 skips** (`117.06s`; ERC-20 E2E `6/6` + Native ETH E2E `4/4` + Round-2 fuzz seeds `2026120904..05` + unit `55/55`; `98.04%` Stmts, `96.49%` Branch, `97.72%` Funcs, `100%` Lines), lint & typecheck clean |
| Cross-workspace `@ghostpay/{relayer-guard,secret-box,privacy-profiles,privacy-pipeline}` `test + lint + typecheck` (`e6cb0499`) | `[UNIT/MOCK]` | PASS (exit 0) | `relayer-guard`: `5` files `168/168` (`98.62%` Stmts); `secret-box`: `3` files `47/47` (`98.85%` Stmts); `privacy-profiles`: `15` files `556/556` (`97.07%` Stmts); `privacy-pipeline`: `12` files `747/747` (`99.34%` Stmts); lint & typecheck clean |
| `sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` & `git diff --stat 3d782c6c..HEAD` | `[STATIC]` | PASS (exit 0) | `15/15` pinned artifacts OK; zero contract, verifier, pin, or activation edits |
