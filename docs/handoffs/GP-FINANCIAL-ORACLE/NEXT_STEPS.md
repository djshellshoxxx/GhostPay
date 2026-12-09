# GP-FINANCIAL-ORACLE next steps

Updated at each checkpoint. The exact next action comes first.

Mission scope is complete. Item 1 is this worker's to do now. Items 2 and 3 are also this worker's, but only after the CI
owner applies the patch below and #796/#897 merge. The actions in the next section are outside this worker's authority.

1. Watch hosted CI on the final head of #918 and record the result in the PR body. A failure in this package is fixed
   here; a failure elsewhere is reported to its owner with the run link. The owner authorized the merge once every
   check on the exact head is green (2026-12-09): mark the PR ready, then merge with the tested head pinned (REST
   `PUT pulls/918/merge` with `sha`, merge commit). The integration lock is not adopted or edited.
   Hosted Actions throughput on 2026-12-09 was about one job at a time, with 86 runs queued (oldest from 2026-12-08
   19:08 UTC), so the exact-head result can take hours.
2. After the CI owner applies the change below, confirm that hosted CI runs the three anvil suites and the contract
   stress with `REQUIRE_ANVIL=1` (look for the `[router.anvil] on-chain cases=` lines in the `rest-*` shard log), then
   change milestones C and G to PASS in STATUS.md, and in verification.json change `hosted-ci-anvil-legs` to PASS and
   update `summary.qualification`.
3. When #796/#897 merge (FIN-F01 fixed), tighten the tolerance. The FIN-F01 tests accept either outcome at the single
   net `ORACLE_MAX_NET` (oracle gross, or an `INVALID_INPUT "net too large"` refusal) and record which one occurred
   (`FIN-F01 observed ...` log line, `fuzz-fin-f01.jsonl`); they do not fail when the fix lands. After it lands,
   require the oracle gross there: `fees.differential.test.ts` (FIN-F01 test), `crossfeature.test.ts` /
   `crossfeature.testutil.ts` (FIN-F01 tag paths), `crossfeature.fuzz.test.ts` (X1/X2 refusal-count checks),
   `fees.fuzz.test.ts` (E2) and `model.stress.test.ts` (mismatch rule). Also re-target mutant M05 in
   `scripts/mutation.mjs`, whose find text both PRs remove.

## Owner and coordinator actions (not this worker's to take)

- **CI owner** (shared workflow; not edited here): run the on-chain suites in hosted CI with `REQUIRE_ANVIL=1`.
  Proposed one-line change in `.github/workflows/ci.yml` (line 176, `ts-test` job, `rest-*` case):

  ```diff
  -                if [[ "$workspace" == "packages/chain-adapters" || "$workspace" == "packages/policy-scheme" ]]; then
  +                if [[ "$workspace" == "packages/chain-adapters" || "$workspace" == "packages/policy-scheme" || "$workspace" == "packages/financial-oracle" ]]; then
  ```

  Open draft #932 (hops anvil e2e, lane E) edits the same line to add `packages/hops`. Whichever lands second extends
  that condition; this worker opens no competing edit.
  Measured cost: the default-scale package suite with anvil and coverage takes about 40 s (vitest duration 39-42 s for
  17 files / 135 tests at `7149e59a`).
- **C05 owner** (#796 / #897): FIN-F01 and the `fees.ts` part of FIN-F02 are already in both PRs; the same false
  sentence remains in `packages/chain-adapters/DEVIATIONS.md:16`.
- **Integration coordinator** (#380 lease holder): FIN-F05 (dormant payer-sponsor fee copy) and FIN-F06 (stopped F13
  `ux-fiat` above-uint256 acceptance) have no live owner. The #380 lease and the integration lock stay with their holder.
- **Fee policy owner**: FIN-D01 sponsor fee rounding, FIN-D02 zero fee below 34 base units, FIN-D03 decimal grammar
  differences, FIN-D04 tax half-up rounding without an ADR.
