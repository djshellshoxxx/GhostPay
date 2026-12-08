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
