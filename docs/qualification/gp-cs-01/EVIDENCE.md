# GP-CS-01 qualification and owner handoff

**Integration scope** — offline fixture and regression tests only. No shipped capability, live settlement or release qualification. [Requirements and API](README.md) · [Protocol and licensing](PROTOCOL.md) · [Independent findings](AUDIT.md) · [Hosted checks](https://github.com/djshellshoxxx/GhostPay/pull/1003/checks).

## Reconciliation

Inspected main `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`, active work, remote branches, open PRs and the released integration lock (generation 88). Head prefixes below identify the source inspected. No change to a donor branch.

- #896 `560a13f7` and #875 `860cabd2` merged. Preserve ZK01–20, QA2 and their [historical evidence](../../agent-results/zk-p14/). #923's external pool baseline also merged. These are test pool and exit capabilities.
- #945 `a9181e17` is still a [separate draft](https://github.com/djshellshoxxx/GhostPay/tree/a9181e171fb03ccdeacf949b81886cf11a662ffc/docs/qualification/gp-zk-final). Its financial, privacy and recovery reports cite incomplete campaigns. Its SDK changes, including note discovery beyond 200, cannot be assumed on main. Retain its owner decisions on duplicate precommitments, path representation, device reservations and ragequit context. Its historical fee range is superseded. #996 `4c5d373c` owns calldata, worker, ASP, planner, manifest and adapter fixes. #926 `0927ed0b` owns Privacy Pools hardening. Keep them separate until reviewed against their actual bases.
- #990 `0799da94` overrides #866 `225c0688` and ADR-0030 where they differ. Preserve historical records and ordinary settlement. #963 `ab7a125f` is an isolated source of signed ZK request fixtures only. No mixed branch copied or merged.
- #897 `9dfda245` and #963 own invoice and signer integration. Require committed terms and authenticated seller identity. #908 `d693c7aa` retains durable attempts. Require one authorization, explicit disclosure and reconciliation against authenticated state before any retry. #931 `d2619d9e` and #941 `241d612f` retain ordinary recovery and key preservation. Keep spending, viewing and journal roles separate. Require an independently restorable encrypted journal, verified reimport and Tor download before risking a note.

## Execution ledger

Linux x86-64, Node 24.22.3 and npm 11.19.1. Coordinator installed with `npm ci --cache /tmp/gp-npm --no-audit --no-fund` after the default home cache failed. Isolated worktrees used the same lock. No new dependency. Tests used local synthetic data. Times are wall time under shared load.

| Source | Command or campaign | Evidence |
| --- | --- | --- |
| Unchanged SDK and prover at base | `node scripts/build-workspaces.mjs --workspace @ghostpay/pool-circuits`, then `npm test -w @ghostpay/pool-sdk -w @ghostpay/pool-prover` | 280 SDK tests in 55.09 s, 203 prover tests in 5.80 s. Unit and simulated boundary evidence. |
| Runtime `89a3a305501c2795e3ed677ed08827490d70c41d` | Build, typecheck, lint and `REQUIRE_ANVIL=1 ANVIL_BIN=$(command -v anvil) npm test -w @ghostpay/external-pools -- --maxWorkers=2` | All 152 passed in 119.90 s. The first run without Anvil skipped the reader. Required rerun executed it. V8 statements 96.76%, branches 95.98%, functions 100%, lines 99.65%. |
| Same accounting source, C | `vitest run src/shieldedAccounting.test.ts` from the package | Conservation alone initially failed four of six tests. All six passed after implementing exact invoice-basis checks. 10,000 lots and compensated mutations, fast-check seed 20261215, 1.431 s. [Independent matrices](AUDIT.md) use other oracles. |
| Unchanged RAILGUN adapter with review export at `5c2127a4` | `npm test -w @ghostpay/external-pools-railgun -- --maxWorkers=2` | 29/29 in 11.39 s. Real local v2 shield receipt, 997500 credited plus 2500 treasury from 1000000. Simulated wallet, no unshield or PPoI proof. |
| Privacy Pools at base | `npm test -w @ghostpay/external-pools-privacypools -- --maxWorkers=1` | 80/80 in 183.99 s. Local native deposit, exit, self-relay, ragequit and recovery with actual proofs, simulated ASP and relayer. Child peak RSS 1,115,660 KiB. |
| App `ab2a151ec3d48c36f0a8a0ab337be9a7df67a378` | In apps/web run `vitest run --maxWorkers=1 src/shieldedExclusion.test.ts src/AppLean.test.tsx src/views/Pay.test.tsx src/views/SellerKeys.recovery.test.tsx` | 88/88 jsdom tests in 135.24 s. Includes ordinary payments and seller key recovery. Web typecheck, changed-file lint and repository secret scan passed. |
| Same app | `bash scripts/pages/build-pages.sh /absolute/fresh/output` | DEMO, no deployments. 386 rendered modules, 19 site files. Module report SHA-256 `24d9447f584c4bb5aaafd71b86a3b024f15805b60d28070dfd37cdf3442e3a47`. No pool runtime or proving library rendered. |

For the two adapter rows, use `node scripts/integration/prepare-external-fixtures.mjs` with Forge/Anvil 1.8.5 and solc 0.8.28. Set `ANVIL_BIN`, `REQUIRE_ANVIL=1` and the relevant output paths from its paths.json. Local chain 31337 only. RAILGUN `36bcf5ed`, OpenZeppelin 4.9.6, Privacy Pools `d494b63e`, all six Privacy Pools circuit hashes matched. For Pages, build web workspace dependencies first. An initial targeted web build lacked the relayer-guard and ux-receipts test dependencies. Building both workspaces resolved it.

## Signed request and recovery

The first public review test failed because the function was missing. Eight review tests now pass. The [audit](AUDIT.md) includes the subsequent privacy correction. An isolated Vitest driver used #963's `signConfidentialInvoice` and `verifyConfidentialRequest` with `sampleInvoice`, the synthetic test key and an independent expected signer comparison. It passed the verified request to the compiled review API with local 31337, mock-pool, fixed 1,000,000 units, recipient liability and 100 ppm. A second invoice, missing terms, swapped terms, ordinary signature, changed mode and altered fee policy all failed. No claim that main provides this verifier.

An independent reviewer regenerated the entire committed Sepolia **fixture** using #963 and verified its canonical hash in `shieldedExclusion.test.ts`. On the emitted Pages site, Playwright 1.64.1 with Chromium 156.0.8078.79 loaded local files through intercepted loopback requests. At 1280×844 and 390×844, the complete envelope was rejected, the stripped signature was invalid with Continue disabled, and a separately signed ordinary control opened review. All six cleared the fragment. No unexpected request or page error was observed. The control reached review only.

A separate Chromium run used two fresh sessionStorage contexts at 390×844 with the existing encrypted external-pool vault. Wrong passphrase, exact amounts above 2^53, signer retention, incomplete scope and lock checks passed with no other page requests. The committed tests use real scrypt (N=16384, r=8, p=1) and AES-GCM, mock ledger and fresh in-memory storage. Reimport preserved an unresolved exit. A new seed scan recovered a missing deposit and kept that exit blocked. A failed write requires fresh staging (CS-02). No physical device, end-to-end wallet recovery or durable journal guarantee.

## Load and cryptography

On the same compiled `89a3a305` review and #963 verifier, a Vitest driver repeated the signed fixture 2,000 times. Every tenth call used another invoice's sidecar. All 1,800 valid requests returned a fixture-only summary and all 200 mismatches failed. Instrumented run 21.34 s, positive p50 7.44 ms and p95 30.15 ms, user CPU 13.38 s, system CPU 0.20 s. Process RSS started at 87,138,304 bytes and reached 107,212,800 sampled every 20 calls. This bounded sample cannot establish long-term memory stability. The existing external-pools fuzz file also ran 10,000 cases across seeds 20261210–20261224.

On unchanged main pool sources, `sha256sum -c packages/pool-circuits/scripts/browser-proof-pins.sha256` passed 15/15. [Artifact manifest](../../../packages/pool-circuits/SHA256SUMS) SHA-256 `e86af7241f0044b3da057bac43992b54600a6e16ca74f814c9abedcdfd6e3f7d`. Local Forge 1.8.5 with solc 0.8.28, `FOUNDRY_PROFILE=dev forge test --root packages/pool-contracts --summary --fuzz-seed 0x20261215` passed 86/86, including seven real verifier cases, eight 256-run fuzz tests and 64 invariant sequences with 3,200 calls. On **separate #945**, `node scripts/zk-qualification/fuzz-sdk-light.mjs --seed 20261215 --scale 0.1` passed 100,000 arithmetic and 10,000 serialization cases in 171.2 s. No donor behavior is attributed to main.

For final proof rebuilds, browser engines, stress, state campaigns, skips, hosted CI and the exact integration SHA, use the [source-pinned run record on PR #1003](https://github.com/djshellshoxxx/GhostPay/pull/1003). Keep the reproduction separate from the insecure development-ceremony pins. The browser harness does not establish compatibility with Pages CSP. Existing #945 CSP evidence blocks that claim. No live or physical-device qualification.

## Release disposition

- **Implemented and tested** — fixture-only local review, exact pricing hypothesis, recovery and lean refusal regressions. [Independent engineering review](AUDIT.md) verified the correction and identified two pre-existing owner actions. This is not a professional cryptographic audit.
- **Blocked** — no approved internal transfer with verified eligibility, hidden atomic fee and change, durable authorization, independent recovery or demonstrated live deployment. Keep all protocol, BN254, ceremony, licence, professional audit, supported browser and app gates. No owner acceptance implied by passing tests.
- **Awaiting owner approval** — final protocol, exact Ethereum testnet deployment and stablecoin pins, fee enforcement and rounding, any contract or proof-system change, licensing exceptions, live testnet, mainnet, confidential activation and release. No part of this mission is release-qualified for funds.
- **Rollback** — revert the isolated review and its exports together with the dependent tests. No persisted format or application state migration. Retain the evidence and all donor refs.
