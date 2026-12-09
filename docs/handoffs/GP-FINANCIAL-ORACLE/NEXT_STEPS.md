# GP-FINANCIAL-ORACLE next steps

Updated at each checkpoint. The exact next action comes first.

1. Integrate the anvil differential (`wf_33000af2-b1a`) and the cross-feature/decimal/stateful (`wf_c923e19a-f58`)
   worker files after their skeptic reviews. Run them with `ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1`, then commit.
2. Run the mutation campaign serially, with no other test run touching the tree:
   `node packages/financial-oracle/scripts/mutation.mjs` (needs built libs, `forge`, `ANVIL_BIN`). Write
   MUTATION_RESULTS.md from `mutation-results.json`. Strengthen tests for every SURVIVED mutant.
3. Measure a local contract workload (sequential router payments on anvil) for STRESS_RESULTS.md.
4. Full-budget fuzz: `FIN_ORACLE_SCALE=1 FIN_ORACLE_EVIDENCE_DIR=<dir> npm test -w packages/financial-oracle`; record counts in FUZZ_RESULTS.md.
5. Independent Opus audit (Milestone H) over the oracle and harness; fix oracle defects with a failing regression first.
6. QA (Milestone I): typecheck, lint, test with coverage, package-map check, secret scan, exact-head hosted CI on #918.

## Owner and coordinator actions (not this worker's to take)

- CI owner: add `packages/financial-oracle` to the anvil-workspace list in `.github/workflows/ci.yml` (same branch as
  `packages/chain-adapters`) so hosted CI runs the contract differential with `REQUIRE_ANVIL=1` instead of skipping it.
- #796 / #897 (C05): FIN-F01, FIN-F02.
- Fee policy owner: FIN-D01..FIN-D04.
- Integration coordinator (#380 lease): merge decision for #918.
