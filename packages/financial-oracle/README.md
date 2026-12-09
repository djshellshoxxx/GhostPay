# @ghostpay/financial-oracle (test-only)

Independent financial correctness oracle for GhostPay (mission GP-FINANCIAL-ORACLE). Development and
qualification tooling only: private, no `build` script, no `dist`, no runtime dependencies, and no
production workspace may depend on it (`src/isolation.test.ts` enforces this).

## Layout

| Path | Role |
|---|---|
| `src/oracle/` | Reference model: exact bigint/rational arithmetic, explicit rounding, values transcribed from `docs/CONTRACTS_SPEC.md` and `docs/FEE_SCHEDULE.md`. Imports nothing outside itself. |
| `src/differential/` | Oracle vs `@ghostpay/chain-adapters` vs the compiled contracts on a local anvil (synthetic funds). |
| `src/differential/crossfeature*.ts` | Boundary vectors, checked against the oracle fee split, for the amount paths in adapter request/build/decode/preview, router calldata, ux-vault reconciliation and web receipt binding. The CLI is checked by a static source guard only. Not covered (see REQUIREMENTS.md): web invoice entry, sweep fee display and gas, and on-chain log matching. Decimal parsers are tested in `decimal.differential.test.ts`. |
| `src/fuzz/` | Seeded fast-check campaigns (fees, decimal, ledger, cross-feature). Budgets scale with `FIN_ORACLE_SCALE` (1 = full mission budgets, default 2 %); seed via `FIN_ORACLE_SEED`; evidence appended under `FIN_ORACLE_EVIDENCE_DIR`. |
| `src/stress/` | Bounded stress, not scaled by `FIN_ORACLE_SCALE` (see Stress budgets). |
| `src/dormant/` | Read-only checks of stopped or dormant libraries (`@ghostpay/payer-sponsor`, `@ghostpay/ux-fiat`). Not part of beta acceptance. |
| `src/isolation.test.ts` | Oracle independence (sibling imports only, no floating point) and production-isolation guards. |
| `scripts/` | `stress.mjs` (stress runner) and `mutation.mjs` (mutates production files; run alone, never concurrently with tests). |

## Stress budgets

Stress is not controlled by `FIN_ORACLE_SCALE`.

- Model stress (`src/stress/model.stress.test.ts`): `FIN_STRESS_OPS` (operations, default 20,000), `FIN_STRESS_CHUNK` (lane number that seeds the
  generator, default 0), `FIN_STRESS_OUT` (directory for checkpoints, result and resume files).
- Contract workload on anvil (`src/stress/contract.stress.test.ts`): `FIN_CONTRACT_STRESS_OPS` (default 300), `FIN_CONTRACT_STRESS_OUT`.
- Runner: `node packages/financial-oracle/scripts/stress.mjs [--ops 100000] [--lanes 4] [--raw <empty dir>] [--out <summary.json>]`.
  It runs the lanes concurrently and solo (digest must match), then SIGKILLs a lane mid-run and resumes it from the last checkpoint. It
  reports `identical` only if the kill landed mid-run, the resumed run really resumed, and digest and counters equal the uninterrupted
  reference; otherwise it exits non-zero. `--raw` must be an empty or missing directory (default: a fresh `mkdtemp` directory). The summary
  defaults to `docs/handoffs/GP-FINANCIAL-ORACLE/stress-results.json`.

## Cross-workspace source reads

These edges bypass the npm dependency graph, so affected-check tooling and the generated package map do not see them:

- `src/differential/crossfeature.testutil.ts` and `src/differential/decimal.differential.test.ts` import `apps/web/src/lib` source by
  relative path (`errors.js`, `receipts.js`, `format.js`; the latter also reads `invoiceCreate.ts` as text). `src/fuzz/decimal.fuzz.test.ts`
  imports `apps/web/src/lib/format.js` the same way.
- The CLI static guard in `src/differential/crossfeature.test.ts` reads `packages/cli/src/commands/receipt.ts` (and `apps/web/src/lib/receipts.ts`)
  as text.

After any change to those files, run this package's tests (`npm test -w packages/financial-oracle`) even if the affected-check script did not select it.

## Commands

```bash
npm test -w packages/financial-oracle
```

Anvil differential and contract-stress tests need an anvil binary (`ANVIL_BIN`, otherwise `/root/.foundry/bin/anvil` or
`anvil` on `PATH`) and `packages/contracts/out` (`forge build`). They skip without them unless `REQUIRE_ANVIL=1`. A skip is not a pass. Evidence and results live in
`docs/handoffs/GP-FINANCIAL-ORACLE/`.
