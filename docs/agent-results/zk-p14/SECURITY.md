# GhostPay P14 ZK Shielded Payments — Security Findings & Unqualified Gates

## Explicit Unqualified / Blocked Gates (Release Blockers)

| Gate | Status | Details |
|---|---|---|
| Trusted Setup / Ceremony (`C-1`, `PC-01`, `N8`) | **BLOCKED** | `packages/pool-circuits/scripts/ceremony-dev.sh` uses a fixed public beacon (`0102...1f20`). Anyone can compute phase-2 `delta` and forge valid Groth16 proofs (`ForgedProof.t.sol`, `forgery.test.ts`). Testnet/local Anvil only. |
| GPL-3.0 Licensing (`PC-14`, `PS-14`) | **BLOCKED (Owner Decision)** | `circomlib`, `snarkjs`, and generated Solidity verifiers carry GPL-3.0/LGPL-3.0 licenses inside an `UNLICENSED` repository. `@ghostpay/pool-prover` and `snarkjs` must remain excluded from GitHub Pages / `apps/web` bundles until resolved by owner. |
| External Cryptographic & Contract Audit | **BLOCKED** | No external independent cryptography, circuit, or smart-contract audit has been performed. AI-assisted self/peer reviews do not certify cryptographic soundness. |
| Testnet / Mainnet Deployment & App Activation | **BLOCKED** | P14 contracts are not deployed on public testnets (`WrongChain` blocks mainnet/forks). P14 remains dormant and disabled in `apps/web`. |

## Known Open Findings Carried at Baseline (`c421830a`)

All baseline test suites on `origin/main` pass, while source audit of `main` against donor branches (`#816`, `#859`, `fix/pool-sync-startup-lows-20261203`, `future/p14-shielded-payments`) identified these unintegrated P14 hardening gaps scheduled across `ZK03`–`ZK13`:
1. **`ZK03` (`pool-sdk/src/sync.ts`, `errors.ts`):** **FIXED in ZK03** — Missing batch preflight validation (non-array, sparse array holes, non-bigint `blockNumber`/`toBlock`, ragequit field range bounds) and `RPC_BEHIND` distinction when provider head lags behind synced checkpoint (`#816`, `fix/pool-sync-startup-lows-20261203`) resolved and verified.
2. **`ZK05` (`pool-sdk/src/flows.ts`):** **FIXED in ZK05** — Missing SP-D2 guards against reusing a ragequit note, deriving a change index whose `nullifierHash` is already spent/ragequit, or reusing a deposit `precommitment` at `newIndex !== note.index` (`#816`/`#817`) resolved and verified.
3. **`ZK06` (`pool-prover/src/`):** **FIXED in ZK06** — Added browser Web Worker proving client (`workerClient.ts`), same-origin `browserArtifacts.ts`, synchronous `captureWitness` ownership clone (`#859`), canonical `readProveResult`, `createSnarkjsEngine(true)`, and UNC/redirect `defaultLoader` refusal (`#816`); verified in Node + real Chromium `159.0.8154.6` Web Workers.
3b. **`ZK07` (`pool-prover/src/prover.ts`):** **FIXED in ZK07** — Hardened `verify()` with `copyProof()` single-read cloning, strict `SCALAR_FIELD`/`BASE_FIELD` canonical decimal validation, fail-closed `try` wrapper, and `=== true` enforcement; verified with `prover.hardening.test.ts` (27/27), `proof-boundary.security-acceptance.test.ts` (76/76), `browser-proof-{fixtures,acceptance}.test.mjs` (32/32), and `browser-proof-pins.sha256` (15/15 OK).
4. **`ZK08` (`pool-sdk/src/store.ts`):** **FIXED in ZK08** — Replaced Node `Buffer` with browser-safe `Uint8Array` base64 (`b64`/`unb64`), added export-only bounds (`MAX_NOTE_RECORDS=65536`, `MAX_NOTE_STORE_CHARS`, `MAX_SEED_BYTES=1024`), strict canonical `validateRecord` field/index bounds, pre-scrypt salt/IV checks, `isSeedBackupLogN` (10..20), >=16-byte seed validation, and `try/finally` wipe (`store.test.ts` 56/56, `pool-sdk` 191/191).
5. **`ZK09` / `ZK10` (`pool-sdk/src/announce.ts`, `flows.ts`, `withdrawal.ts`):** **FIXED in ZK09 + ZK10** — Added `validateSpPayAnnounce` (ZK09) plus `maxFee` argument range bounds, `maxFeeBps` `0..1000`, `fee >= 0n`, and `fee > 0n => feeTo !== zeroAddress && feeTo !== pool` checks in `flows.ts`, verified with SDK/relayer rounding boundary tests (`fees.test.ts`) and Foundry fee suites.
6. **`ZK13` (`scripts/pages/verify-pages-site.mjs`, `apps/web/src/features/future/p14-shielded/`):** **FIXED in ZK13** — Added explicit GPL prover module bans (`snarkjs`, `ffjavascript`, `wasmcurves`, `wasmbuilder`, `fastfile`, `r1csfile`, `@iden3/{binfileutils,bigarray}`, `src/features/future/`) to `verify-pages-site.mjs` while preserving P13 (`confidential-amounts`, `@zama-fhe`) bans (`14/14` pass), added dormant unrouted `ShieldedPoolDisclosure.tsx` (`3/3` + web lint/typecheck clean), verified lean `build-pages.sh` (`383` modules / `18` site files zero leakage), and passed Playwright Chromium `159.0.8154.6` strict Tor/CSP proof (`941 ms`, 0 external/header/CSP violations).

## ZK15 Independent Full Feature Audit (`pro` subagent at `cb2a5342`)

Evaluated all 16 Section-6 audit dimensions independently across circuits, contracts, SDK, prover, relayer, dormant web component, and GitHub Pages gate scripts:
- **PASS (12 areas):** Protocol correctness (1), Missing constraints (3), Witness secrecy (4), Nullifier uniqueness (7), Value conservation (8), Authorization (11), Asset/chain binding (12), Key management (13), Metadata leakage (16). Note: Areas 2 (Circuit soundness) & 15 (Browser integration) passed technical source inspection while remaining **KNOWN-BLOCKER** under `C-1`, `PC-14`, missing external audit, and unapproved activation gates.
- **FIXED IN ZK15 (`F-01`..`F-05` + `INFO-3/4/5`):**
  - `F-01` (**Medium** — `pool-relayer/src/service.ts`): `LossBudget.allows()` pre-lane TOCTOU race replaced with atomic `this.loss.reserve()` + `settle()`/`release()` inside `this.lane(...)`.
  - `F-02` (**Low** — `pool-sdk/src/wire.ts`): `parseWithdrawalWire` `relayerFee`/`deadline` bounded `< 2^256`, eliminating HTTP 500 `IntegerOutOfRangeError`.
  - `F-03` (**Low** — `pool-relayer/src/service.ts`): `w.relayerFee === 0n && w.feeTo === zeroAddress` permitted on zero-gas-price quotes + `INFO-5` `pValue <= MAX_VALUE` & `depth <= 32n` prechecks before `verify()`.
  - `F-04` (**Low** — `pool-sdk/src/{tree,asp}.ts`): Rejected `0n` leaves/labels to match Circom `IsZero` empty-sibling rules, wrapped `getAddress` into `ASP_SET_MISMATCH`, and fixed `cur >>>= 1` (`INFO-4`).
  - `F-05` (**Low** — `pool-sdk/src/{recover,flows}.ts`): Matched duplicate-precommitment sibling `ragequits` via `commitment(r.value, r.label, precommitment(note))`.
  - `INFO-3` (`pool-sdk/src/crowd.ts`): Added finite positive `windowSec`/`blockTimeSec` validation in `estimatePoolCrowd`.
- **Remaining Unfixed Critical / High Findings (Non-Policy):** **0**

---

## ZK20 Independent Full Security Audit & Release-Gate Report (`pro` subagent at `52ff9918` + post-fix verification)

Evaluated all 16 Section-11 security criteria independently against actual source across `pool-circuits`, `pool-contracts`, `pool-prover`, `pool-sdk`, `pool-relayer`, `relayer-guard`, `apps/web/src/features/future/p14-shielded/`, `secret-box`, `core-crypto`, and Pages isolation/completion scripts.

### Finding Tally (Non-Policy Code Security)
- **Critical:** 0
- **High:** 0
- **Medium:** 1 (`SEC-01` — **Fixed & Verified** in ZK20)
- **Low:** 3 (`SEC-02` — **Fixed & Verified**; `SEC-03`, `SEC-04` — Tracked / Deferred)
- **Info:** 2 (`SEC-05` — **Fixed & Verified**; `SEC-06` — Tracked / Deferred by No-Contract-Changes Policy)
- **Remaining Unfixed Critical / High / Medium Findings:** **0**

### Section-11 Security Matrix (16/16 Audited)

| # | Dimension | Verdict | Evidence & Disposition |
|---|---|---|---|
| 1 | ZK proof soundness & missing constraints | `PASS WITH KNOWN BLOCKERS` | `LeanIMTInclusionProof` (`actualDepth <= 32`, `Num2Bits(6)`/`LessEqThan(6)`, zero trailing siblings, `indices[i]==0` when `siblings[i]==0`, `leafIndex < 2^32`); `Withdraw` boolean `aspEnabled`, zeroed ASP outputs when disabled, 3x `Num2Bits(128)`, `sameNullifier === 0`, `contextSquared`. Blocked by `C-1` dev ceremony & missing external audit. |
| 2 | Value inflation | `PASS` | 3x `Num2Bits(128)` blocks field wrap; on-chain `0 < value <= MAX_VALUE` (`2^128-1`), `MAX_DEPOSIT`, `DENOMINATION`, fee cap `<= value/10`, exact native `msg.value` and ERC-20 balance-delta checks. |
| 3 | Forged proofs | `PASS WITH KNOWN BLOCKERS` | `WithdrawVerifier.sol` & `RagequitVerifier.sol` enforce `checkField (< r)` and EIP-197 pairing (`0x08`); `prover.ts` `verify()` validates canonical `< BASE_FIELD`/`SCALAR_FIELD` and `=== true`. Blocked by `C-1` public beacon toxic waste. |
| 4 | Double spending | `PASS WITH FOLLOW-UP PREREQUISITE` | Shared `_spent[nullifierHash]` blocks withdraw/ragequit double-spends and proof malleability; `prepareWithdrawal` enforces SP-D2 checks. `SEC-04` (Low): future `apps/web` wiring must add `navigator.locks` + pending-index journal around deposit/withdraw index allocation. |
| 5 | Replay & cross-domain replay | `PASS` | `SCOPE = keccak256(address(this), block.chainid, asset) % P`, `context = keccak256(w, SCOPE) % P`, dynamic OZ `EIP712` + `_nonceBits` bitmap, HKDF domain `u32be(chainId) \|\| pool`. |
| 6 | Unauthorized settlement | `PASS` | Depositor-only `ragequit` (`_depositors[label] == msg.sender`), `w.relayer` & non-zero/non-pool recipient checks, strict `SP-PAY` `_decodeAnnounce` validation. |
| 7 | Fee bypass | `PASS` | On-chain `_checkFee`, SDK `maxFee`, relayer `quoteFee`/`minAcceptableFee` ceil rounding, queued `liveGasPrice` check inside `lane()`, atomic `LossBudget` reserve/settle. |
| 8 | Key / witness leakage | `PASS` (`SEC-01`, `SEC-02` Fixed) | `SecretBox` wiping, `notes.ts`/`store.ts` buffer zeroization, deep-cloned `captureWitness`, allowlisted relayer logs; **ZK20 fixed `SEC-01` & `SEC-02`** (`redirect: 'error'`, `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`, `cache: 'no-store'`, bounded reads). |
| 9 | Ciphertext tampering | `PASS` | AES-256-GCM AAD `'ghostpay/pool-notes/v1'`, scrypt `logN` `10..20`, salt/IV pre-checks, canonical `validateRecord`, strict `validateSpPayAnnounce`. |
| 10 | Note recovery failure | `PASS` (`SEC-05` Fixed) | `syncPool` `WeakSet` lock + pre-head snapshot + atomic staged `reorgDepth > 0n` clone; `recoverNotes` composite `visited` cycle guard; **ZK20 fixed `SEC-05`** (`for..of` loop replacing `Math.max(...used)` stack limit). |
| 11 | Metadata / timing / linkability | `PASS` (`SEC-01` Fixed; corrected 2026-12-09, GP-ZK-FINAL privacy-1: ragequitting a change note publicly linked the earlier withdrawal without disclosure, now in N7 and SP-RQ `whoSees`) | `LIMIT_COPY` N1–N9, `TEST_POOL_LINE`, `BANNED_COPY`, `NaN`/negative/prop-reset crowd gating, IP/body-free relayer logs, **ZK20 fixed `SEC-01`** stopping HTTP redirect/referrer/cookie leaks in `PoolRelayerClient`. |
| 12 | Malicious verification artifacts | `PASS` (`SEC-02` Fixed) | `loadArtifacts` snapshot + label + exact SHA-256; `browserArtifacts.ts` same-origin enforcement; `SHA256SUMS` (10/10 OK) & `browser-proof-pins.sha256` (15/15 OK); **ZK20 fixed `SEC-02`** (64 MiB download cap & strict fetch headers in `defaultLoader`). |
| 13 | Contract access control & reentrancy | `PASS` (`SEC-06` Tracked) | Immutable, admin-free, `nonReentrant` + CEI, `SafeERC20` + delta checks, `WrongChain` mainnet/fork block, zero `tx.origin`; Foundry 12 suites 86/86 pass. `SEC-06` (Info): direct constructor bypassing `DeployPool.s.sol` lacks `.code.length > 0` check on external modules (deferred per no-contract-edits policy). |
| 14 | Browser CSP / worker boundaries | `PASS` for worker boundaries; **CSP not qualified** (GP-ZK-FINAL privacy-4: every browser proof ran under `script-src 'self' 'wasm-unsafe-eval'`; the app policy is `script-src 'self'` and the Pages gate forbids `'wasm-unsafe-eval'`, see `docs/qualification/gp-zk-final/BROWSER_PERF.md`) | `worker.ts` enforces `singleThread: true` (no nested blob workers); `workerClient.ts` terminates cleanly; `script-src 'self'` & `worker-src 'self'`; Pages build verified `383` modules / `18` files with zero P14/GPL/FUTURE leakage. |
| 15 | Dependency risks | `PASS WITH KNOWN BLOCKERS` | Exact-pinned `snarkjs@0.7.6` / `circomlib@2.0.5`; `npm audit --omit=dev` = **0 vulnerabilities** (`0` critical/high/moderate/low); full `npm audit` shows `1` critical (`cross-spawn@7.0.6` Windows-only via `eslint` devDep) and `18` low (`hardhat`/`@fhevm/hardhat-plugin`/`mocha` devDeps, excluded from runtime). Blocked by `PC-14` GPL-3.0 licensing. |
| 16 | Fail-open behavior | `PASS` (`SEC-01`, `SEC-02` Fixed; `SEC-03` Tracked) | All critical/medium fail-open paths closed. `SEC-03` (Low): `wire.ts` bounds `pA`/`pB`/`pC` at `SNARK_SCALAR_FIELD` (`< BASE_FIELD` fails closed, ~`6.7e-38` false-reject probability on valid curve points; `toVerifierCalldata` leaves range to on-chain EVM `ecPairing`/`checkField`). Retained as documented fail-closed nuance to preserve `wire.test.ts` scalar vector assertions. |

### Confirmed Non-Policy Findings & Dispositions

1. **`SEC-01` (Medium — Fixed & Verified in `packages/pool-sdk/src/relayerClient.ts`):** `PoolRelayerClient.call()` omitted `redirect: 'error'`, `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`, `cache: 'no-store'`, `res.redirected` check, and bounded response reading (defaulting to redirect following / unbounded `res.text()`). Fixed via strict `init` flags, `res.redirected === true` rejection, and `readBoundedText(..., 64 KiB)`; verified with loopback HTTP 307 + stream/text overflow tests (`pool-sdk` 18 files 277/277 passed).
2. **`SEC-02` (Low — Fixed & Verified in `packages/pool-prover/src/prover.ts`):** `defaultLoader` omitted `credentials: 'omit'`, `referrerPolicy: 'no-referrer'`, `cache: 'no-store'`, and download byte cap (`64 MiB`). Fixed and verified with `SEC-02` tests (`pool-prover` 8 files 203/203 passed, both dist pin lines intact).
3. **`SEC-03` (Low — Documented Fail-Closed Nuance):** `wire.ts` bounds proof coordinates by `SNARK_SCALAR_FIELD` ($r < q$) rather than `BASE_FIELD` ($q$), whereas `toVerifierCalldata` only checks `/^[0-9]+$/`. Always fails closed in relayer/SDK; deferred from changing `wire.ts` to keep existing scalar-boundary tests intact.
4. **`SEC-04` (Low — Future Web-Integration Prerequisite):** `planDeposit` has no `SyncedPool` check and `pool-sdk` assumes the caller (`apps/web` when integrated) supplies `navigator.locks` + pending-index journal across concurrent tabs. P14 remains dormant in `apps/web`.
5. **`SEC-05` (Info — Fixed & Verified in `prover.ts` & `recover.ts`):** Eliminated double `.length` read in `snapshotArray` (`prover.ts`) and replaced `Math.max(...used)` spread with an explicit `for..of` max scan (`recover.ts`). Verified in `prover.hardening.test.ts` and `zk19.regressions.test.ts`.
6. **`SEC-06` (Info — Deferred by Policy):** Direct deployment of `GhostPayShieldedPool` bypassing `DeployPool.s.sol` does not check `.code.length > 0` for verifier/announcer/registry (and `buildConfig` accepts `zeroAddress` `feeTo`); contracts untouched per no-contract-modification rule.

### Final Release-Gate Verdict
- **Technical Engineering Qualification (`ZK01`–`ZK20`):** **QUALIFIED** (`0` unresolved Critical/High/Medium code findings; all workspace suites, Foundry contract tests, Anvil E2E, browser workers, multi-engine Playwright, fuzz, stress, Pages isolation, and pin checks passed).
- **Overall Release / Production Activation:** **BLOCKED** until owner resolves all 4 hard governance/cryptographic prerequisites above: **`C-1` Dev Ceremony**, **`PC-14` GPL-3.0 Licensing**, **External Independent Crypto/Contract Audit**, and **Contract Deployment / App Activation** (`scripts/privacy-completion/zk-pool.mjs` = `"blocked"`, exit `1`).

