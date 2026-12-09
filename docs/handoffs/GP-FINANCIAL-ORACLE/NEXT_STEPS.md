# GP-FINANCIAL-ORACLE next steps

Updated at each checkpoint. The exact next action comes first.

1. Land the audit-fix workflow (`wf_ff7c2aad-0a1`): ledger cross-invoice dedupe, isolation guard, decimal 200-character
   domain limit, ux-fiat checks moved to `src/dormant`, mutation-runner hardening, stress counters, anvil
   `eth_simulateV1` transfer traces, sweep domain separator, requirement coverage column. Review, run, commit.
2. Mutation campaign, alone on the machine (no other test run touching the tree):
   `node packages/financial-oracle/scripts/mutation.mjs` (needs built libs, `forge`, `ANVIL_BIN`). It writes
   `mutation-results.json`; write MUTATION_RESULTS.md and strengthen tests for every SURVIVED mutant.
3. QA on the final head (milestone I): `npm run typecheck -w packages/financial-oracle`, `lint`, `test` (with coverage),
   `ANVIL_BIN=$(command -v anvil) REQUIRE_ANVIL=1` differential and stress, `node scripts/agent/package-map.mjs --check`,
   `bash scripts/scan-secrets.sh`, `bash scripts/check-actions-pinned.sh`, then exact-head hosted CI on #918.
4. Update STATUS.md, WORKER_LEDGER.md, verification.json and the #918 body with final numbers.

## Owner and coordinator actions (not this worker's to take)

- **CI owner** (shared workflow; not edited here): run the on-chain suites in hosted CI with `REQUIRE_ANVIL=1`.
  Proposed one-line change in `.github/workflows/ci.yml` (line 176, `ts-test` job, `rest-*` case):

  ```diff
  -                if [[ "$workspace" == "packages/chain-adapters" || "$workspace" == "packages/policy-scheme" ]]; then
  +                if [[ "$workspace" == "packages/chain-adapters" || "$workspace" == "packages/policy-scheme" || "$workspace" == "packages/financial-oracle" ]]; then
  ```

  Measured cost: the default-scale package suite with anvil takes about 50 s.
- **C05 owner** (#796 / #897): FIN-F01 and the `fees.ts` part of FIN-F02 are already in both PRs; the same false
  sentence remains in `packages/chain-adapters/DEVIATIONS.md:16`.
- **Integration coordinator** (#380 lease holder): FIN-F05 (dormant payer-sponsor fee copy) and FIN-F06 (stopped F13
  `ux-fiat` above-uint256 acceptance) have no live owner; merge decision for #918 (this worker does not merge).
- **Fee policy owner**: FIN-D01 sponsor fee rounding, FIN-D02 zero fee below 34 base units, FIN-D03 decimal grammar
  differences, FIN-D04 tax half-up rounding without an ADR.
