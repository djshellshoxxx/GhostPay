# GP-FINANCIAL-ORACLE stress results (milestone G)

Two legs: a model-level stress (oracle against production TypeScript, many concurrent lanes, a real SIGKILL and resume)
and a local contract workload (a long, non-isolated sequence of router payments on anvil, compared against cumulative
oracle totals, with an interrupt and resume of the chain itself). Synthetic funds on a local anvil only.
AI-assisted engineering evidence, not a professional audit.

## Model stress (`scripts/stress.mjs`, `src/stress/model.stress.test.ts`)

```bash
node packages/financial-oracle/scripts/stress.mjs --ops 100000 --lanes 4
```

Summary: `stress-results.json` (2026-12-09 08:11 UTC, Node v22.23.5, after the audit fixes). Raw lane checkpoints went to a temporary directory and are
not kept.

| Item | Result |
|---|---|
| Operations | 4 concurrent lanes x 100,000 = **400,000**, plus a 100,000-op solo rerun of lane 0 and a 100,000-op reference lane for the interrupt test |
| Per operation | router outcome from the oracle vs `routerSplit` (fee and net), oracle gross-for-net vs `grossForNet`, and every 16th op a settlement step on a 512-invoice ledger (ids `floor(i/16) mod 512`, so all 512 occur; partial payments, duplicate discovery, conservation asserted after each step) |
| Mismatches | **0** in every lane. Only `n = ORACLE_MAX_NET` may be refused by production (FIN-F01 tolerance); every other refusal of a representable net is a mismatch |
| Outcome mix per lane | about 39.2% success, 52.3% revert, 8.4% invalid input. Gross-for-net edge draw: 1/8 of ops near `ORACLE_MAX_NET` (a quarter of those exactly at it: 3,120-3,183 per lane), 1/8 strictly above it; together with the near-max draws that land above it, 17,097-17,140 ops per lane have n > `ORACLE_MAX_NET`, all refused by both; 82.9% representable overall |
| Determinism | lane 0 run concurrently and solo produced the same digest (`934fd871...`) |
| Interrupt and resume | a reference lane was killed with SIGKILL mid-run after 3 checkpoints (op 15,000; `killedMidRun` true); the rerun resumed from the last on-disk checkpoint (`resumedFlag` true) and finished with the reference digest `06a84e6b...` and equal per-outcome counts (`identical` requires all of these; `stress.mjs` exits 1 otherwise) |
| Cost | 1.6-1.7 s wall time per 100,000-op lane with 4 lanes concurrent (1.3 s solo), including vitest startup; in-lane compute 0.54-0.65 s; heap growth 8-9 MB per concurrent lane, 18 MB in the solo run |

Limit: the resumed digest covers router outcomes and gross-for-net results in 5,000-op blocks. The settlement leg is
oracle self-consistency (oracle ledger against its own invariants, not against production); its ledger is rebuilt from
empty on resume, so its state is not part of the digest or the resume comparison. The stateful ledger campaigns, which
include the ledger-wide payment-key rule (L-2), are covered separately in FUZZ_RESULTS.md. Budgets are set by
`--ops`/`FIN_STRESS_OPS`, not by `FIN_ORACLE_SCALE`; the default `npm test` size is 20,000 ops per lane and asserts at
least 1% of ops land exactly on `ORACLE_MAX_NET`.

## Local contract workload (`src/stress/contract.stress.test.ts`)

```bash
cd packages/financial-oracle
ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1 FIN_CONTRACT_STRESS_OPS=10000 FIN_CONTRACT_STRESS_OUT=<dir> \
  npx vitest run src/stress/contract.stress.test.ts --coverage=false
```

Summary: `contract-stress-results.json` (2026-12-09, anvil 1.8.5).

| Item | Result |
|---|---|
| Workload | **10,000 sequential payments** on one compiled `GhostPayRouter` with no snapshot or rollback: ERC-20 (6 and 18 decimals) and native, 3 stealth addresses, faults injected (minNet+1, metadata net +-1, zero gross, gross above the payer's balance, gross around `ORACLE_MAX_GROSS`) |
| Outcomes | 6,166 success; 3,834 reverts: InvalidMetadata 1,941, SlippageExceeded 983, InsufficientBalance 543, ArithmeticOverflow 301, ZeroAmount 66 |
| Per payment | mined status equals the oracle; a revert's decoded error is one of the oracle's violations; exactly one announcement per success |
| Every 500 payments and at the end | every party's balance (fee recipient, 3 stealth addresses, payer, in all three assets) equals its starting balance plus the oracle's cumulative credits, payer native gas included; the router holds 0 of every asset |
| Interrupt and resume | a second chain ran 5,000 payments, was dumped (`anvil_dumpState`, 148.6 MB of state JSON) and killed; a fresh anvil started with `--load-state` re-checked every balance, ran payments 5,000-9,999, and finished with the reference digest `50bf7e6b...` and identical outcome counts |
| Cost | reference run 264 s (about 26 ms per mined payment, while other jobs shared the 4 cores); whole test 471 s; RSS 568 MB |
| Negative control | adding 1 unit to the model's fee-recipient credit for fees above 5 failed at the first checkpoint (op 25) |

The default `npm test` size is 300 payments (resume at 150); without anvil it skips, and with `REQUIRE_ANVIL=1` a
missing anvil fails. Like the differential suites, it does not run in hosted CI for this workspace (see
DIFFERENTIAL_RESULTS.md).
