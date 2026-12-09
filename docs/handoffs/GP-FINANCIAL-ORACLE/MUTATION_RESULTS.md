# GP-FINANCIAL-ORACLE mutation results (milestone F)

Runner: `packages/financial-oracle/scripts/mutation.mjs` (hardened after the independent audit, findings C04-C07,
C12, C13). Each mutant applies ONE temporary financial defect to production source, rebuilds the affected workspace
or the forge artifacts, runs the oracle tests that should catch it, then restores the original bytes, rebuilds and
checks the file against HEAD. **No mutant is committed**: the run starts and ends on a clean tree at the same HEAD.
Evidence: `mutation-results.json` (per mutant: exit code, failing tests, the tests that newly fail against the clean
baseline, first failure, duration). AI-assisted engineering evidence, not a professional audit.

## Reproduce

```bash
ANVIL_BIN=$(command -v anvil) node packages/financial-oracle/scripts/mutation.mjs           # full run, clean tree required
node packages/financial-oracle/scripts/mutation.mjs --list                                  # mutants, builds, test sets
```

Requires built libraries (`npm run build:libs`), `forge` on PATH for the Solidity mutants and anvil for the on-chain
differentials (the runner sets `REQUIRE_ANVIL=1`, so a missing anvil is an ERROR, never a pass).

## Run (2026-12-09 08:17-08:21 UTC, HEAD `36471565`, Node v22.23.5, anvil/forge 1.8.5)

- Start: `git status --porcelain` empty (`cleanTree: true`); HEAD at the end equal to HEAD at the start.
- Baseline: every touched build rebuilt from clean source; all 8 test sets passed with the JSON reporter
  (0 tests not run), including the 3 anvil suites (42 tests) with `REQUIRE_ANVIL=1`.
- End: only `mutation-results.json` is new; no production file differs from HEAD; the restore journal is gone.
- Fuzz campaigns inside the test sets run at the default `FIN_ORACLE_SCALE` (0.02).

| Id | Defect injected | Production file | Verdict | Newly failing tests | First failure (shortened) |
|---|---|---|---|---|---|
| M01 | router fee rounds up instead of down | `chain-adapters/src/fees.ts` | DETECTED | 3 | `fee(1)`: 1n, expected 0n |
| M02 | off-by-one fee for non-dust gross | `chain-adapters/src/fees.ts` | DETECTED | 3 | `fee(400)`: 2n, expected 1n |
| M03 | recipient credited one unit too much (net) | `chain-adapters/src/fees.ts` | DETECTED | 10 | `buildPaymentRequest` payer_pays 1196: wrong split |
| M04 | missing 300 bps sponsor cap | `chain-adapters/src/fees.ts` | DETECTED | 2 | sponsor fee outside the oracle interval |
| M05 | gross-for-net truncates (no upward adjustment) | `chain-adapters/src/fees.ts` | DETECTED | 10 | `buildPaymentRequest` payer_pays 399: net short |
| M06 | wrong maximum gross bound | `chain-adapters/src/fees.ts` | DETECTED | 5 | representable bound differs from the oracle's `ORACLE_MAX_GROSS` |
| M07 | gas buffer rounds down | `chain-adapters/src/fees.ts` | DETECTED | 1 | `buffer(1,1,1)`: 1n, expected 2n |
| M08 | decimal scaling off by one digit (web `parseUnits`) | `apps/web/src/lib/format.ts` | DETECTED | 6 | 28 boundary vectors disagree with the oracle |
| M09 | duplicate settlement credit: router duplicates kept | `chain-adapters/src/payments.ts` | DETECTED | 1 | `L-dedupeClaims-differential` counterexample (seed 20261351) |
| M10 | authorization binding ignores calldata fields | `chain-adapters/src/router.ts` | DETECTED | 5 | stale amount: preview for T2 accepted calldata of T1 |
| M11 | partial payment accepted as a match | `ux-vault/src/reconciliation-portable.ts` | DETECTED | 3 | received 1 vs expected 2 proposed as `exact` |
| M12 | receipt binding accepts an overpaid seller amount | `apps/web/src/lib/receipts.ts` | DETECTED | 3 | metadata net 2 accepted where the oracle net is 1 |
| S01 | contract fee rounds up | `GhostPayRouter.sol` | DETECTED | 17 | gross=1: oracle success, chain reverted `SlippageExceeded` |
| S02 | contract `FEE_BPS` 26 | `GhostPayRouter.sol` | DETECTED | 18 | `FEE_BPS()` 26n, expected 25n |
| S03 | sweep relayer accepts fee == amount | `GhostPaySweepRelayer.sol` | DETECTED | 6 | amount=1 fee=1: oracle `FeeNotBelowAmount`, chain succeeded |
| S04 | policy router fee rounds up | `GhostPayPolicyRouter.sol` | DETECTED | 5 | gross=1: oracle success, chain reverted `SlippageExceeded` |
| **Total** | 16 mutants (12 TypeScript, 4 Solidity) | | **16 DETECTED, 0 SURVIVED, 0 ERROR, 0 NOT RUN** | | |

DETECTED means vitest exited 1 and at least one test that passed in the clean baseline failed for a reason other than
a per-test timeout or anvil availability. Every mutant was caught by an assertion that compares production or
on-chain behaviour with the oracle, not by a crash.

## Limits

- 16 hand-written mutants, chosen to cover each financial rule the oracle checks (rounding direction, off-by-one,
  bounds, caps, buffer, decimal scaling, duplicate credit, stale-terms binding, partial-payment matching, receipt
  binding, contract fee constant and rounding, sweep fee guard). This is not a generated mutation score over all code.
- No repeat run per mutant: a flaky test that fails in a mutant run would count as detecting. Every first failure
  above is a deterministic value assertion naming the mutated rule.
- The runner has no automated test of its own; its restore and classification rules were verified by reading the code
  and by targeted manual runs during the audit fixes (`--list`, `--only` without `--out`, unknown ids, dirty tree).
- SIGKILL, OOM or power loss cannot be handled in-process; the journal restores the bytes on the next start of the
  script (documented in the runner header).
