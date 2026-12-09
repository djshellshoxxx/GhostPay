# @ghostpay/financial-oracle (test-only)

Independent financial correctness oracle for GhostPay (mission GP-FINANCIAL-ORACLE). Development and
qualification tooling only: private, no `build` script, no `dist`, no runtime dependencies, and no
production workspace may depend on it (`src/isolation.test.ts` enforces this).

## Layout

| Path | Role |
|---|---|
| `src/oracle/` | Reference model: exact bigint/rational arithmetic, explicit rounding, values transcribed from `docs/CONTRACTS_SPEC.md` and `docs/FEE_SCHEDULE.md`. Imports nothing outside itself. |
| `src/differential/` | Oracle vs `@ghostpay/chain-adapters` vs the compiled contracts on a local anvil (synthetic funds). |
| `src/fuzz/`, `src/stress/` | Seeded fast-check campaigns and bounded stress; budgets scale with `FIN_ORACLE_SCALE`. |

## Commands

```bash
npm test -w packages/financial-oracle
```

Anvil differential tests need `ANVIL_BIN` and `packages/contracts/out` (`forge build`). They skip
without them unless `REQUIRE_ANVIL=1`. A skip is not a pass. Evidence and results live in
`docs/handoffs/GP-FINANCIAL-ORACLE/`.
