# GP-ZK-FINAL deliverables 15–17: external requirements, owner decisions, integration and activation status

## 15. Requirements that cannot be met from inside this repository

| ID | Requirement | Why it is external | What unblocks it |
|---|---|---|---|
| X-1 | Trusted setup (C-1) | `packages/pool-circuits` keys come from a deterministic public-beacon `INSECURE-LOCAL` ceremony. Anyone can recompute phase-2 `delta` and forge proofs. Every proof result in this report holds for these keys only. | A real multi-party phase-2 ceremony with independent contributors, new zkeys, verifiers and pins. |
| X-2 | Independent cryptography and contract audit | Every review in this branch is AI-assisted. None is a professional audit. | An external audit of circuits, contracts, SDK and prover. |
| X-3 | GPL-3.0 licensing (PC-14 / PS-14) | `snarkjs`, `ffjavascript`, `wasmcurves`, `circomlib` and the generated verifiers are GPL-3.0 in an `UNLICENSED` repository (see `DEPENDENCIES.md`). | An owner licensing decision before any bundling, hosting or deployment of the prover or verifiers. |
| X-4 | Browser CSP for proving | Browser proving compiles WebAssembly. Under the app's real policy (`script-src 'self'`, `apps/web/public/_headers`) Chromium refuses that, on the main thread and in workers (`evidence/csp-probe.json`). The Pages gate forbids `'wasm-unsafe-eval'`. | An owner decision to allow `'wasm-unsafe-eval'` for a proving route or worker, with the gate and threat model updated. Otherwise move proving out of the page context. |
| X-5 | Tor Browser, Safari, Firefox, WebKit and Edge qualification | This machine has only Chromium (build 1243). No browser other than Chromium ran here. The #896 ledger reports Firefox 159.0 and WebKit 27.2 runs from another environment. They were not re-run here. | Runs on those browsers, including Tor Browser over an onion origin. That needs an artifact loader that accepts an http `.onion` origin; `createBrowserArtifactLoader` refuses non-loopback http today. |
| X-6 | Deployment, testnet or otherwise | No contract deployment or activation is authorised. | An explicit owner instruction. |

## 16. Owner decisions requested

| ID | Decision | Options and trade-off | Recommendation |
|---|---|---|---|
| D-1 | Contract guard against reused precommitments (GPZK-03, high) | (a) Add a `usedPrecommitments` check in `GhostPayShieldedPool.deposit`, as upstream 0xbow does. This needs a contract change, new deployment and re-qualification. A front-runner can then make a victim's deposit transaction revert (griefing): the victim must re-plan with a fresh index, and loses no funds. (b) Keep the SDK-only mitigation in this branch (`NOTE_SHADOWED`, `planDeposit` refusal). An honest client never loses funds that way, but a third-party wallet without the guard can still burn the larger sibling. | (a). A revert costs gas. The current state can lock funds permanently. |
| D-2 | P13 random fee (0.0900%–0.3199%, locked at authorization) for ZK mode | The pool contract has no protocol-fee recipient. The only fee is the relayer fee, which is capped at `value·bps/10000` with bps ≤ 1000. A protocol fee needs a contract fee sink, or a separate transfer that would link the payment publicly. | Decide whether ZK mode carries the P13 fee at all. If it does, specify the contract change. `planPaymentAmounts` (SDK) already makes relayer-fee liability explicit (sender or recipient). |
| D-3 | Circuit path aliasing (GPZK-02, info) | The circuit accepts a `stateTreeDepth` below the real depth and a non-canonical leaf index for propagated leaves. The nullifier stops double spends, so this is not a soundness break, but the D-2 / PC-03 claims were wrong (now corrected). Enforcing canonical paths needs a circuit change, a new ceremony and new zkeys. | Accept and keep it documented. Fold any fix into the X-1 ceremony if one happens. |
| D-4 | Make `synced` mandatory in `prepareRagequit` (GPZK-13) | With `synced`, ragequitting a change note needs `acknowledgeRelink`. Without it the SDK cannot tell a change note from a deposit. Making it mandatory breaks the API. | Make it mandatory in the next breaking SDK version. |
| D-5 | Cross-device note-index reservation (GPZK-15 remainder) | Two devices that plan the same index before either deposit is mined produce notes sharing one nullifier. `planDeposit(…, synced)` catches stale indexes, but not a race. | Per-device index ranges derived from the seed, or a manual "this device only" mode. Needs a spec change. |
| D-6 | Activation | Implementation and qualification do not authorise activation. X-1 to X-4 must be resolved first. | Keep dormant. |
| D-7 | Relayer-fee wording in P13 copy (finance-2, verifiers refuted the "silent" claim) | The SDK already makes the payer state the net amount: an SP-PAY whose announced amount is not `withdrawnValue − fee` fails `INVALID_INPUT`, and `planPaymentAmounts` grosses up for a sender-pays split. Only the wording is missing: `P13_MODE_ZK_FEES_1` (in FHE-owned `packages/confidential-amounts`) does not say who bears the relayer fee. This branch does not modify FHE-owned code. | Optional: the P13 owner adds one sentence on liability. |

## 17. Integration and activation status

- **Authoritative candidate.** PR #896 (`agent/zk-shielded-payments-qa2`, P14 ZK01–ZK20 + QA2). Its ledger records
  that it adopted the reviewed work of #816 (browser proving and encrypted recovery) and #817 (SP-D2 guards). #799 (an
  early browser proof worker) and #816 are still open as drafts based on `main`. **They still hold unique work that
  is not in #896** (each PR's file list was checked against #896's head `560a13f7`):
  - #799: `apps/web/e2e/pool-prover-worker.spec.ts` and its fixture (`apps/web/e2e/fixtures/pool-prover-worker/`), and
    `docs/handoffs/SHIELDED_BROWSER_PROVER_20261128.md`.
  - #816: Playwright browser e2e for the prover worker and note recovery (`packages/pool-circuits/e2e/*.spec.ts`,
    fixtures, `playwright.config.ts`), the CI workflow `.github/workflows/pool-browser-qualification.yml`, the design
    note `docs/design/SHIELDED_SP-D2_CHANGE_INDEX.md`, and four handoffs.

  Porting #816's specs needs a `@playwright/test` dev dependency in `pool-circuits` and a new workflow, which is
  dependency and CI work outside this branch. Do not close #799 or #816 until the coordinator has ported these files
  or decided to drop them.
- **This branch.** `nodata/bold-brown-i3n9zy` is stacked on #896's head `560a13f7` and opened as a draft PR into
  `agent/zk-shielded-payments-qa2`. No merge authority is held or used, and no integration lease is taken. The
  coordinator (#907 / #380) integrates.
- **Contracts, circuits, zkeys, verifiers and pins.** Unchanged (`SHA256SUMS` and `browser-proof-pins.sha256` verify).
  Contract-level findings are owner decisions (D-1).
- **FHE / P13 code.** Unchanged.
- **Activation.** Dormant. No app route, no Pages inclusion, no deployment. Gates preserved.
