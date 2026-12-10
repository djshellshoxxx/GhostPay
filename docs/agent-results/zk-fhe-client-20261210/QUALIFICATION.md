# GhostPay ZK and FHE client qualification, December 10, 2026

Public payment activation is blocked for both features. This branch qualifies client and local-chain behavior based on main `bc5382a2dcc93f2a1680101774b7a9ba5e687ae0`. All transactions used synthetic assets on a disposable local chain. The client signs locally. The evidence covers no live network or deployed settlement service.

## Audited changes

| Area | Finding and correction | Verification |
| --- | --- | --- |
| Proving artifacts | A misleading or absent Content-Length could allow an oversized decoded body to be materialized. Both fetch paths now count decoded bytes as they arrive, cancel excess input at 64 MiB and retain the original digest and origin checks. | 205 prover tests passed. An independent seeded run checked 512 inputs and 9,274 chunks. |
| ZK fund recovery | Two tabs could choose the same next note or change index before a transaction settled. The browser planner reserves the index in encrypted IndexedDB under an exclusive Web Lock. Both signing paths require a strict committed write. Abort, stale epoch, and an observed counter rollback refuse the plan. | 287 SDK tests passed. Chromium, Firefox and WebKit each produced 51 unique indices across four tabs. Each engine also passed the encrypted restore and local-chain signing journey. |
| FHE recovery through a key-host outage | Recovering an encrypted record could unnecessarily depend on downloading the public encryption key. A purpose-bound decrypt-only session uses the existing consent, trust-pin, unlock and lease checks while omitting those downloads. Its public and injected ports both reject encryption. | Tested consent digest, lock precedence, missing pins, zero key-host requests and denied encryption. |
| Invoice mode and terms | The legacy format allowed a sidecar to be removed while an ordinary invoice signature remained valid. Newly issued confidential invoices bind the exact signed sidecar, mode, chain, signer and invoice using a separate signature domain. A bounded standalone encrypted file uses the existing WebCrypto sealer. | 132 focused tests, including both modes, strict UTF-8, wrong keys, stripped and conflicting terms, and the 16,384-byte boundary. All six targeted mutations were detected. Chromium, Firefox and WebKit completed six signed invoice round trips and rejected all 12 wrong-key and altered-ciphertext cases with no external requests. [Native browser exchange results](native-invoice-exchange.json) |
| Encrypted record throughput | Repeatedly enumerating the entire keyspace on insertion imposed quadratic work on the recovery stress test. The native adapters now use the database or Map count while the store falls back to namespace enumeration at the boundary. | Chromium prepared, listed, exported, restored and reconciled 2,000 records. All 25 two-tab races produced one winner. The in-memory 10,000-record suite passed all three tests. |
| FHE settlement evidence | The pure settlement verifier needed an authorized source of real receipt and block data. The new read-only viem reader binds consent to provider, chain, transaction and depth. It validates both payment subjects before egress, bounds and cancels responses and checks transaction, log and block ancestry before interpreting success or revert. | 430 settlement and boundary tests passed, including a 1,024-block confirmation check. Seven freshly generated Hardhat payments at depth three made 126 loopback RPC reads and matched all 14 verdicts. Independent final review passed 44 invoice, RPC and boundary tests. |
| Browser QA | The build process retained enough memory to crash a renderer on the constrained runner. Both browser qualification runners now build in a separate process and release it before browser startup. | The original proof, cancellation, recovery, egress and transaction assertions ran successfully. Chromium, Firefox and WebKit all passed the ZK browser and Anvil journeys. |

## Cryptography and settlement evidence

| Check | Result and scope |
| --- | --- |
| ZK artifacts | Circom 2.2.3 reproduced the development artifacts. Both generated verifiers matched and all ten pinned digests matched. The final circuit and helper selection passed 165 tests across nine files with real proof artifacts required. All six measured source files reported 100% statement, branch, function and line coverage. |
| ZK browser execution | Chromium 156.0.8078.4, Firefox 157.0 and WebKit 27.2 each generated commitment and withdrawal proofs, rejected digest and redirect controls, cancelled a running withdrawal worker and restored encrypted notes. The independent host verifier checked the real Groth16 proofs. A separate verifier page ran snarkjs inside Firefox and WebKit and accepted each real proof while rejecting changed public signals. That supplemental page allowed blob workers. One Firefox renderer crashed on an intermediate run and passed the same assertions on a two-core retry. The separate Anvil run checked browser-signed approval, deposit and withdrawal, balances, nullifier and fresh recovery. The browser harness has 32 passing fixture and acceptance tests and 16 verified content pins. |
| ZK contracts | 39 selected Foundry checks passed. Four fuzz properties ran 256 cases each. Three invariants each ran 32 sequences and 800 calls with zero reverts. Real positive withdrawal and depositor-recovery fixtures passed. The reference tests use development keys. [Contract measurements](contract-summary.json) |
| FHE cryptography | Chromium encrypted a synthetic uint64 and produced a compact proof using the pinned TFHE v1.5.3 WASM and a fresh 64-bit local CRS. Node verified, expanded and decrypted the result. The altered and truncated controls were rejected. The local run used 18,794 serialized proof bytes and contacted only loopback. An initial combined CLI run crashed. Deferring the local Node evaluation key until verification allowed a clean official CLI run to complete its Node round, eight negative checks and Chromium proof. The published commit `1a5e586cc651938be043ccf169836cd1c8089e4a` passed a clean run on stock Chromium. It took 9.155 seconds to encrypt and prove. The offline verifier confirmed the receipt digest `183b70f07f5db8e3c14dc5647ae564f90dd6bcae6e5dc3adb9d9939a66409317` with repository, clean-tree and browser requirements enabled. Stock WebKit 27.2 also passed the official CLI at the same commit, with 12.937 seconds to encrypt and prove. Its receipt passed the same offline verification for WebKit. [Chromium CLI receipt](tfhe-chromium-verified.json) · [WebKit CLI receipt](tfhe-webkit-verified.json) · [Earlier isolated browser measurement](chromium-tfhe.json) |
| FHE router and token | 37 Solidity files compiled, and all three ABIs matched. The CT-1 Hardhat mock passed 16 router scenarios, 11 boundary amounts, 100 randomized payments over nine batches, and two 30-step multi-actor sequences. Seven fresh transactions produced 14 correct payer and seller verdicts, including zero delivery. These checks use a mock coprocessor and trust set. [Contract measurements](contract-summary.json) |

The implementation reuses `iden3/snarkjs` 0.7.6, `iden3/circomlib` 2.0.5, `@zk-kit/lean-imt` 2.2.5, Zama's SDK 3.7.1 and TFHE code, noble 2.4.0 and viem 2.57.13. Existing GhostPay code supplies the invoice schema, WebCrypto sealer, note encryption and settlement verifier. No new proving system or encryption primitive was introduced. Existing independent work continues in [FHE PR 944](https://github.com/djshellshoxxx/GhostPay/pull/944) and [ZK PR 945](https://github.com/djshellshoxxx/GhostPay/pull/945).

## Open release gates and limits

- **ZK** requires a reviewed multiparty ceremony and pinned replacement keys and verifier, a proving-stack licensing decision, independent circuit and contract review, and approved deployment and application integration. An original seed can recover confirmed notes with a sufficiently wide scan. Missing pending-index history blocks additional allocation with that seed. A restored older database after reopening, separate devices or storage partitions and callers using manual indices are outside the reservation guarantee.
- **FHE** requires reviewed Sepolia router, token, bytecode, public-key, CRS and signer pins and end-to-end qualification against that configuration. CT-1 fixes the fee at 0.25% and lacks a one-time on-chain payment intent. The approved randomized fee and replay protection require an approved router design and new contract review. [Settlement specification, section 8](../../future/modules/P13-confidential-amounts/SETTLEMENT-VERIFICATION.md)
- **Invoices and storage** retain specific trust boundaries. New envelopes authenticate the seller key embedded in the invoice. Identifying the intended seller and establishing a shared non-extractable transport key require separate authenticated steps. Existing v1/v2 signatures cannot gain a sidecar commitment retroactively. Concurrent distinct writes at a configured record cap retain the documented best-effort bound.
- **Unfinished FHE qualifications** include Firefox TFHE proof generation. Two Firefox attempts crashed. An earlier combined WebKit run ended under memory pressure before its successful isolated run. The pinned Rust arithmetic harness from PR 944 could not compile `tfhe 1.5.3` in two single-job builds on this runner. All 107 locked crate checksums matched. The planned real encrypted fee comparisons for gross 399, 400 and 401 produced no result here. The CT-1 fee stress numbers above use a mock coprocessor.
- **Receipt trust** depends on the disclosed RPC provider. A confirmation count checks parent-linked blocks as reported by that provider. Seller-side failure records a revert for the authorized transaction hash. It cannot identify which confidential invoice failed.
- **Release decision** remains blocked. The repository's `inspectFeature` reported four blocked P13 prerequisites and two blocked ZK prerequisites. The public web app has no active consumer for either feature. Independent professional review of an integrated candidate remains outstanding.

## Application and package QA

- The full P13 Vitest run at the first verification checkpoint passed 2,304 tests in 104 files. The final settlement source separately passed all 430 tests in its focused group. Tests from overlapping selections are counted once within each run.
- The ZK SDK reported 99.09% statement and 97.74% branch coverage. The pool prover reported 97.97% and 96.54% respectively. The entire confidential-amounts package passed TypeScript checking. Typed ESLint passed all 160 source, test and browser files in memory-bounded batches with the same 120 configured rules. The five changed JavaScript modules passed syntax checks.
- All 17 dependencies of the lean web app built from the checked-out source. The development bundle passed its exclusion scan over 384 rendered modules and all 18 file hashes. Chromium rendered all nine ordinary views and a fixture invoice with zero page errors or third-party requests. The full release wrapper's app-wide TypeScript process was killed before it emitted diagnostics, including on retry. No Pages deployment was made.
- The ordinary privacy planner's plan, validation, preset and serialization suites passed 78 tests. The separate combined FHE/ZK qualification lane names a test in a different candidate family that is absent from this branch. These results cover two individual privacy modes. No combined protocol is qualified.

## Reproducing local checks

Use Node 24, install the checked-in lockfile, and build the indicated workspaces from repository source. The QA runner needs native Playwright engines, local Anvil for self-signing, Circom 2.2.3 and the checked-in development setup. Generate development artifacts in a disposable checkout. The FHE commands use a local CRS and synthetic assets.

```sh
npm run build:circuits -w @ghostpay/pool-circuits
npm run check:verifiers -w @ghostpay/pool-circuits
npm run test -w @ghostpay/pool-prover -- --maxWorkers=1
npm run test -w @ghostpay/pool-sdk -- --maxWorkers=1
for engine in chromium firefox webkit; do
  POOL_BROWSER_ENGINE="$engine" node packages/pool-sdk/scripts/qualify-browser-indices.mjs || exit 1
  POOL_BROWSER_ENGINE="$engine" node packages/pool-circuits/scripts/run-browser-proof-qualification.mjs || exit 1
  POOL_BROWSER_ENGINE="$engine" POOL_BROWSER_CHAIN_ONLY=1 node packages/pool-circuits/scripts/run-browser-proof-qualification.mjs || exit 1
done
P13_BROWSER_STRESS=2000 npm run test:browser -w @ghostpay/confidential-amounts
npm run test -w @ghostpay/confidential-amounts -- --maxWorkers=1
```

To validate the published Chromium receipt, download `tfhe-chromium-verified.json` outside a clean checkout of `1a5e586cc651938be043ccf169836cd1c8089e4a`. Install the pinned dependencies, then run the following in that checkout.

```sh
node packages/confidential-amounts/qualification/tfhe-verify.mjs /path/to/tfhe-chromium-verified.json --check-repo --require-clean --require-browsers chromium
```
