# GhostPay P14 ZK Shielded Payments — Component Inventory & Acceptance Gates

## Existing Repository Inventory (Inspected at `c421830afb2082118ca07a249b7d805ab302dc95`)

### Workspace Packages on `main`
- `packages/pool-circuits`: Circom 2.2.0 (`Withdraw(32)` + `CommitmentHasher`), LeanIMT inclusion (`merkleTree.circom`), dev ceremony (`scripts/ceremony-dev.sh`), verifier contracts (`WithdrawVerifier.sol`, `RagequitVerifier.sol`), `INTERFACE.md`, `SHA256SUMS`, `vkeys/*.json`.
- `packages/pool-contracts`: Foundry project (`solc 0.8.28`, `cancun`), `GhostPayShieldedPool`, `GhostPayShieldedPoolERC20`, `GhostPayShieldedPoolNative`, `GhostPayAssociationSetRegistry`, `PoolLeanIMT`, `ProofLib`, `PoolConstants`.
- `packages/pool-prover`: GPL-3.0-isolated Groth16 `snarkjs 0.7.6` wrapper (`prove`, `verify`, `loadArtifacts`, `handleWorkerRequest`, `worker.ts`).
- `packages/pool-sdk`: Client SDK (`notes`, `poseidon`, `tree`, `sync`, `recover`, `inputs`, `withdrawal`, `flows`, `announce`, `asp`, `store`, `relayerClient`, `options`, `wire`, `abi`).
- `packages/pool-relayer`: Testnet withdrawal relayer (`PoolRelayerService`, `PoolRelayerHttpServer`, `quote`, `validate`, `chain`, `config`, `e2e.anvil.test.ts`).
- Cross-cutting references: `test-vectors/shielded-pool.json`, `scripts/privacy-test-lanes.json` (`zk-pool` lane), `scripts/privacy-completion/zk-pool.mjs`, `packages/privacy-profiles`, `packages/privacy-pipeline`, `scripts/pages/verify-pages-site.mjs`.

### Preserved Donor Refs & Specs (Read-Only Reference, Untouched)
- `origin/future/p14-shielded-payments` (`59432dbd`): `docs/future/modules/P14-shielded-payments/SPEC.md` (acceptance IDs `P14-A01..A11`, bounds, 16 KiB note record cap, 1000-record streaming cap).
- `origin/finish/shielded-source-review-20261201` (PR `#816`, head `406192ba`, +5020/-96 across 57 files): browser proving worker (`workerClient.ts`, `browserArtifacts.ts`, `createSnarkjsEngine`), `store.ts` browser base64 + validation + seed KDF parity, `flows.ts` spent/deposit change-index guards (`#817`/`#808`/`#802`), `sync.ts` malformed batch preflight (`#807`), `verify-pages-site.mjs` GPL prover exclusion, browser qualification fixtures/oracles (`#799`, `#803`, `#804`, `#805`), `recovery.adversarial.test.ts`, `sync.fuzz.test.ts`.
- `origin/test/privacy-acceptance-zk-20261205` (PR `#859`, head `b305eaa6`, +5526/-96 across 62 files): `captureWitness` witness ownership in `pool-prover/src/prover.ts` + `proof-boundary.security-acceptance.test.ts` + `prover-witness.security-acceptance.test.ts`.
- `origin/fix/pool-sync-startup-lows-20261203` (`a3662509`, +79/-10 across 6 files): `RPC_BEHIND` startup head-lag classification in `pool-sdk/src/sync.ts` and `errors.ts`.

### Protocol Architecture, Cryptography & Threat Model (`ZK01` Baseline)
- **Approved Crypto / Field Bounds:** BN254 Groth16 (`Withdraw(32)` = 17,904 non-linear constraints / 9 public signals `[newCommitment, nullifierHash, withdrawnValue, context, stateRoot, stateTreeDepth, ASPRoot, ASPTreeDepth, aspEnabled]`; `CommitmentHasher` = 714 non-linear constraints / 4 public signals `[commitment, nullifierHash, value, label]`). Field modulus `SNARK_SCALAR_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617`, `MAX_VALUE = 2^128 - 1`, `MAX_TREE_DEPTH = 32`, 64-root sliding history, `POOL_CHAIN_IDS = [31337, 11155111, 84532]`.
- **Threat & Non-Guarantee Envelope (`N1..N9`, `SP-GEN/CIR/CON/ASP/SDK/REL/UI`):** Deposits are public (`Deposited` emits depositor, value, label); relayer observes recipient, value, fee, proof, IP, and timing; ASP publisher is public on `Withdrawn` (`none` or allowlist root within `ASP_GRACE_SECONDS`); no mainnet chains (`WrongChain` / `WRONG_CHAIN`); zero GhostPay protocol fee (`SP-GEN-2`, verified via `check-static.sh` + storage layout pinning); dormant in `apps/web` lean/Pages output (`SP-GEN-4`).

### Explicit Non-Overlap
- Gemini FHE event logs (`#414`, `packages/confidential-amounts/**`)
- Opus P12 receipt history (`packages/selective-disclosure/**`)
- Integration lease (`#380`)
- All 10 stopped products (`F01/F02/F04/F08/F09/F11/F12/F13/F14/P07`)

---

## Component Queue & Acceptance Gates (ZK01–ZK20)

| ID | Scope | Measurable Acceptance Criteria |
|---|---|---|
| ZK01 | Protocol / threat model / inventory | Full spec, threat matrix (T1–T4, N1–N9), donor diffs, baseline build/test counts recorded (`SHA256SUMS` byte-identical). |
| ZK02 | Commitment & nullifier correctness | Cross-language Poseidon t=2/3/4 & `deriveNoteSecrets` HKDF parity against `test-vectors/shielded-pool.json` and 1,000+ circom witness checks; zero-scalar retry & field bounds verified. |
| ZK03 | Merkle membership & root validity | Depth `0..32` bounds, canonical empty-sibling index bit `0`, 64-root sliding window, ASP grace & mismatch, `rollbackTo`, malformed batch preflight & `RPC_BEHIND` checks pass. |
| ZK04 | Circuit constraints: value conservation & range | Real `Withdraw(32)` + `CommitmentHasher` witness & proof boundary tests reject wrap-around, `>= 2^128`, reused nullifier, label mutation, stray ASP fields, non-canonical signals (`>= P`). |
| ZK05 | Authorization, domain separation & replay | `SCOPE`, `context`, EIP-712 `depositWithPermit`, depositor-only `ragequit`, shared `_spent`, Groth16 malleability non-replay, SP-D2 change-index/deposit/ragequit collision guards verified. |
| ZK06 | Real browser-compatible witness & proof generation | `proveInWorker` (abort/timeout/cleanup/expectedSignals), `createBrowserArtifactLoader` (same-origin, no creds/referrer/redirect), synchronous `captureWitness` ownership, single-thread browser snarkjs pass in Node & headless Chromium. |
| ZK07 | Real proof verification & artifact integrity | `verify()` copies & field-bounds inputs before engine call, fails closed (`=== true`), strict real-proof positive/negative acceptance oracle for both circuits, SHA-256 tamper/redirect rejection; C-1 dev-ceremony forgery PoC documented. |
| ZK08 | Shielded note encryption & lifecycle | Browser `Uint8Array` base64 (no `Buffer` dependency), legacy v1 archive decrypt compatibility, strict `validateRecord` canonical decimals/bounds/chain, seed KDF `logN` & min-seed guards, buffer wiping verified. |
| ZK09 | Deposit & shielded transfer accounting | Exact value conservation across deposit, `SP-EXIT`, `SP-PAY`, change notes (incl. `0`), ERC-20 balance-delta, native `msg.value`, and client-side `SP-PAY` `announce` pre-validation before proving. |
| ZK10 | Fee enforcement & rounding | `maxFeeBps` bounds (`0..1000`), `feeTo` rules, rounding consistency across `pool-sdk`, `pool-relayer` (`quoteFee`, `minAcceptableFee`, `feeCap`, `rate`), and `GhostPayShieldedPool` (`withdraw`, `depositWithPermit`). |
| ZK11 | Recovery, backup & session isolation | Fresh-seed `recoverNotes` across multi-hop/zero-change/ragequit/reorg/griefing, abort/lock during proving discards late results & kills workers, disposed `SecretBox` fails closed. |
| ZK12 | Supported exit/withdrawal flows & leakage disclosures | `SP-EXIT` destination hygiene, `CROWD_TOO_SMALL`, `SP-PAY` pool-caller announcement scan, `SP-RQ` recovery, `LIMIT_COPY` N1–N9 & `BANNED_COPY` enforced across copy/UI/docs. |
| ZK13 | UI integration, privacy warnings & Tor/CSP compatibility | Dormant unrouted `apps/web/src/features/future/p14-shielded/`, `verify-pages-site.mjs` GPL/P14 exclusion verified on lean Pages build, static proof fixture under strict Tor/CSP (zero external requests, subpath-safe, fail-closed without WASM/Worker). |
| ZK14 | End-to-end integration & regression qualification | Real circuits + `check:verifiers` + Foundry contracts + local Anvil E2E + `zk-pool` lane (0 skips) + `privacy-completion/zk-pool.mjs` + workspace `typecheck`/`lint`/`build`/`ci:scan-secrets`. |
| ZK15 | Full feature audit | Independent `Model: "pro"` audit across all 16 Section 6 audit points; all confirmed Critical/High/Medium findings fixed with regressions. |
| ZK16 | Feature-wide fuzz testing | Seeded reproducible fuzzing across circuits/prover, Foundry (`10,000` fuzz / `256x50` invariant), SDK stateful model, and relayer HTTP/validation; seeds & counts recorded. |
| ZK17 | Feature-wide stress testing | Bounded stress runs (1,000+ event trees, worker concurrency, rapid abort, crash/restart, session lock, storage corruption/contention, relayer queue saturation, browser memory/CPU); metrics recorded. |
| ZK18 | Feature-wide QA & actual browser testing | Real Playwright across Chromium, Firefox, and WebKit (real prove/verify, full flows, fresh-browser recovery, strict Tor/CSP, mobile/a11y, core web regression). |
| ZK19 | Full independent bug hunt | Fresh `Model: "pro"` second-pass bug hunt across races, async stale state, arithmetic, serialization, crash windows, storage, recovery; all confirmed bugs reproduced and fixed. |
| ZK20 | Full security audit & release-gate report | Fresh `Model: "pro"` security audit across all 16 Section 11 areas + static/security scripts; all confirmed Critical/High fixed; final release gates truthfully documented (`BLOCKED` where external). |
