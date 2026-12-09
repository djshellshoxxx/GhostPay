# GP-FINANCIAL-ORACLE mutation results (milestone F)

Runner: `packages/financial-oracle/scripts/mutation.mjs` (hardened after the independent audit, findings C04-C07,
C12, C13). Each mutant applies ONE temporary financial defect to production source, rebuilds the affected workspace
or the forge artifacts (no build for the two `apps/web` mutants M08, M12 and M14, whose source the oracle tests
import directly), runs the oracle tests that should catch it, then restores the original bytes, rebuilds where the
mutant has a build and checks the file against HEAD. **No mutant is committed**: the run starts and ends on a clean
tree at the same HEAD. Evidence: `mutation-results.json` (per mutant: exit code, counts of failing tests and of tests
that newly fail against the clean baseline, with up to the first 5 names of each, first failure, duration).
AI-assisted engineering evidence, not a professional audit.

## Reproduce

```bash
ANVIL_BIN=$(command -v anvil) node packages/financial-oracle/scripts/mutation.mjs           # full run, clean tree required
node packages/financial-oracle/scripts/mutation.mjs --list                                  # mutants, builds, test sets
```

Requires built libraries (`npm run build:libs`), `forge` on PATH for the Solidity mutants and anvil for the on-chain
differentials. The runner sets `REQUIRE_ANVIL=1`, so a missing anvil fails the clean baseline (exit 4, no mutant
applied, no results written), and anvil becoming unavailable during a mutant's tests makes that mutant ERROR; never a
pass.

## Run (2026-12-09 09:01-09:08 UTC, HEAD `ca144581`, Node v22.23.5, anvil/forge 1.8.5)

- Start: `git status --porcelain` empty (`cleanTree: true`); HEAD at the end equal to HEAD at the start.
- Baseline: every touched build rebuilt from clean source; all 10 test sets passed with the JSON reporter
  (0 tests not run), including the 3 anvil suites with `REQUIRE_ANVIL=1`.
- End: only `mutation-results.json` changed; no production file differs from HEAD; the restore journal is gone.
- Fuzz campaigns inside the test sets run at the default `FIN_ORACLE_SCALE` (0.02).

| Id | Rule | Defect injected | Production file | Verdict | Newly failing tests | First failure (shortened) |
|---|---|---|---|---|---|---|
| M01 | R-1 | router fee rounds up instead of down | `chain-adapters/src/fees.ts` | DETECTED | 3 | `fee(1)`: 1n, expected 0n |
| M02 | R-1 | off-by-one fee for non-dust gross | `chain-adapters/src/fees.ts` | DETECTED | 3 | `fee(400)`: 2n, expected 1n |
| M03 | R-2 | recipient credited one unit too much (net) | `chain-adapters/src/fees.ts` | DETECTED | 10 | `buildPaymentRequest` payer_pays 1196: wrong split |
| M04 | S-3 | missing 300 bps sponsor cap | `chain-adapters/src/fees.ts` | DETECTED | 2 | sponsor fee outside the oracle interval |
| M05 | N-1 | gross-for-net truncates (no upward adjustment) | `chain-adapters/src/fees.ts` | DETECTED | 10 | `buildPaymentRequest` payer_pays 399: net short |
| M06 | R-5 | wrong maximum gross bound | `chain-adapters/src/fees.ts` | DETECTED | 5 | representable bound differs from the oracle's `ORACLE_MAX_GROSS` |
| M07 | B-1 | gas buffer rounds down | `chain-adapters/src/fees.ts` | DETECTED | 1 | `buffer(1,1,1)`: 1n, expected 2n |
| M08 | D-1 | decimal scaling off by one digit (web `parseUnits`) | `apps/web/src/lib/format.ts` | DETECTED | 6 | 28 `web.parseUnits` (vector, decimals) parse cases (9 distinct vectors) disagree with the oracle |
| M09 | L-2 | duplicate settlement credit: router duplicates kept | `chain-adapters/src/payments.ts` | DETECTED | 1 | `L-dedupeClaims-differential` counterexample (seed 20261351) |
| M10 | X | authorization binding ignores calldata fields | `chain-adapters/src/router.ts` | DETECTED | 5 | stale amount: preview for T2 accepted calldata of T1 |
| M11 | L-3 | partial payment accepted as a match | `ux-vault/src/reconciliation-portable.ts` | DETECTED | 3 | received 1 vs expected 2 proposed as `exact` |
| M12 | L-1 | receipt binding accepts an overpaid seller amount | `apps/web/src/lib/receipts.ts` | DETECTED | 3 | metadata net 2 accepted where the oracle net is 1 |
| M13 | S-4 | sponsor quote acceptance cap rounds up | `chain-adapters/src/fees.ts` | DETECTED | 2 | `accept(2,1)`: accepted, oracle refuses |
| M14 | D-2 | web `formatUnits` drops the last fractional digit above 6 decimals | `apps/web/src/lib/format.ts` | DETECTED | 5 | 33 formatter cases disagree with the oracle text |
| M15 | D-3 | invoice `tokenAmount` above 2^256-1 accepted | `invoice-schema/src/schema.ts` | DETECTED | 2 | 78 nines (above 2^256-1) accepted, oracle refuses |
| S01 | R-1 | contract fee rounds up | `GhostPayRouter.sol` | DETECTED | 17 | gross=1: oracle success, chain reverted `SlippageExceeded` |
| S02 | R-1 | contract `FEE_BPS` 26 | `GhostPayRouter.sol` | DETECTED | 18 | `FEE_BPS()` 26n, expected 25n |
| S03 | S-1 | sweep relayer accepts fee == amount | `GhostPaySweepRelayer.sol` | DETECTED | 6 | amount=1 fee=1: oracle `FeeNotBelowAmount`, chain succeeded |
| S04 | R-1 | policy router fee rounds up | `GhostPayPolicyRouter.sol` | DETECTED | 5 | gross=1: oracle success, chain reverted `SlippageExceeded` |
| S05 | R-6 | slippage guard off by one (net = minNet - 1 accepted) | `GhostPayRouter.sol` | DETECTED | 2 | minNet=net+1: oracle `SlippageExceeded`, chain succeeded |
| S06 | R-7 | ERC-20 `FeeCollected` reports fee + 1 | `GhostPayRouter.sol` | DETECTED | 13 | gross=400: `FeeCollected` amount 2n, expected 1n |
| S07 | R-7 | native payment keeps 1 wei in the router for net > 1000 | `GhostPayRouter.sol` | DETECTED | 4 | gross=1199: stealth credit 1196n, expected 1197n |
| S08 | R-8 | gas buffer charged a 1/400 fee kept by the router | `GhostPayRouter.sol` | DETECTED | 1 | buffer to stealth short by 1/400 |
| S09 | S-2 | sweep permit value one below the amount accepted | `GhostPaySweepRelayer.sol` | DETECTED | 2 | permit value = amount - 1: chain `InsufficientAllowance`, oracle `PermitBelowAmount` |
| **Total** | | 24 mutants (14 TypeScript, 10 Solidity) | | **24 DETECTED, 0 SURVIVED, 0 ERROR, 0 NOT RUN** | | |

DETECTED means vitest exited 1 and at least one test that passed in the clean baseline failed for a reason other than
a per-test timeout or anvil availability. Every first failure above is a value or outcome assertion against the
oracle, not a crash. S09 was first written as `permit.value + 1 < amount`, which was detected only through an
arithmetic overflow at a max-value permit; it was rewritten (`ca144581`) so that detection comes from the
value = amount - 1 case, as shown.

Rule ids refer to MATHEMATICAL_INVARIANTS.md (X = cross-feature stale-terms binding). M13-M15 and S05-S09 were added
after the final doc review found rules without a mutant; M15 needed a new oracle test first
(`src/differential/invoiceAmount.differential.test.ts`, requirement AMT-01-TOKEN-AMOUNT).

## Limits

- 24 hand-written mutants covering R-1, R-2, R-5 to R-8, N-1, S-1 to S-4, B-1, D-1 to D-3, L-1 to L-3 and the
  cross-feature binding. The derived rules R-3, R-4 and N-3 to N-5 follow from R-1 and N-1 and have no mutant of their
  own. L-4 (conservation across a sequence of payments and sweeps) has no production implementation to mutate: it is
  checked as oracle self-consistency only. This is not a generated mutation score over all code.
- No repeat run per mutant: a flaky test that fails in a mutant run would count as detecting. Every first failure
  above is a deterministic value assertion naming the mutated rule.
- The runner has no automated test of its own; its restore and classification rules were verified by reading the code
  and by targeted manual runs during the audit fixes (`--list`, `--only` without `--out`, unknown ids, dirty tree).
- SIGKILL, OOM or power loss cannot be handled in-process; the journal restores the bytes on the next start of the
  script (documented in the runner header).
