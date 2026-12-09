# GP-FINANCIAL-ORACLE fuzz results (milestone E)

Seeded fast-check campaigns (`packages/financial-oracle/src/fuzz/campaign.testutil.ts`). Every count below is the
`numRuns` fast-check reported after the run, not a configured value. Evidence: `fuzz-campaigns.jsonl` (one record per
campaign), `fuzz-decimal-classification.json` (per-adapter outcome counts), `fuzz-fin-f01.jsonl`.
AI-assisted engineering evidence, not a professional audit.

## Reproduce

```bash
cd packages/financial-oracle
FIN_ORACLE_SCALE=1 FIN_ORACLE_SEED=20261209 FIN_ORACLE_EVIDENCE_DIR=/tmp/fuzz-evidence npx vitest run src/fuzz --coverage=false
```

Default `npm test` runs every campaign at `FIN_ORACLE_SCALE=0.02` (2% of each budget, minimum 200 cases) so CI stays fast.
Campaign seed = `FIN_ORACLE_SEED + offset`; a failing record prints its seed and counterexample path.

## Full-scale run (2026-12-09, Node v22.23.5, 4 shared cores)

Run 1 (`src/fuzz`, all four files) completed every property. Its `X1` test then failed vitest's 120 s timeout
(the property itself passed in 148.7 s, under load from a concurrent anvil stress run). The timeout was raised to a
15-minute wall budget for full-scale runs (`crossfeature.fuzz.test.ts`, commit `c8bdff6f`) and
`crossfeature.fuzz.test.ts` was rerun at full scale: 2 passed. The X1 and X2 rows below come from that rerun.

| Mission budget | Campaign | Cases | Time (ms) | Result |
|---|---|---|---|---|
| 250,000 arithmetic | E1a rational rounding (floor/ceil/round vs integer identities, n up to 2^260) | 125,000 | 1,557 | pass |
| | E1b router fee differential (oracle vs `routerFee`/`routerNet`/`routerSplit`, boundary-biased grosses) | 125,000 | 2,247 | pass |
| 100,000 gross/net | E2 gross-for-net differential (oracle closed form vs `grossForNet`) | 100,000 | 1,002 | pass |
| | E2b conversion stability (gross to net to gross is minimal and exact) | 20,000 | 169 | pass |
| 100,000 fee boundary | E3a sponsor fee in the oracle interval, cap and 50 bps floor | 60,000 | 745 | pass |
| | E3b sponsor quote acceptance equals the oracle rule | 40,000 | 293 | pass |
| 50,000 decimal | D1 conversion boundary (7 parsers vs oracle) | 50,000 | 5,330 | pass |
| | D2 round trip (12 formatters, parse(format(x)) = x) | 50,000 | 19,745 | pass |
| | D1 format extremes (0, 1..3, 2^256-1 +-3) | 10,000 | 759 | pass |
| | D1 rounding modes (77-80 digit texts reach the 10^78 bound) | 30,000 | 364 | pass |
| 50,000 invalid | D1 malformed input (every parser refuses or is a cited policy) | 50,000 | 5,342 | pass |
| | D1 grammar fail-closed (sign, exponent, hex, empty, `.5`, `1.`, unicode) | 10,000 | 851 | pass |
| 25,000 stateful | L oracle self-consistency sequences (router pay, sweep, credit, duplicates, bad metadata) | 25,000 | 8,882 | pass |
| | L settlement walk (unpaid/partial/paid/overpaid) | 5,000 | 228 | pass |
| | L `dedupeClaims` differential (chain-adapters) | 20,000 | 1,444 | pass |
| 25,000 cross-feature | X1 adapter, router, calldata, reconciliation and stale-terms guards | 25,000 | 137,846 | pass |
| | X2 web `receiptBindingForInvoice` | 5,000 | 36,563 | pass |
| **Total** | 17 campaigns | **750,000** | 223,367 | **17 pass, 0 fail** |

Every mission budget is met or exceeded. Peak RSS 211 MB.

## Non-vacuity evidence from the run

- Decimal classification (`fuzz-decimal-classification.json`, 88 outcome buckets): no `wrong-value` or `over-strict`
  bucket exists; such an outcome fails the test. FIN-F06 (ux-fiat accepts text above uint256 with the exact value)
  occurred 642 times.
- Rounding clauses: 22,011 accepted, 7,556 refused by the 10^78 overflow clause, 433 by the 78-whole-digit clause,
  7,023 accepted and 7,989 refused among 77-80 digit texts. The `fraction > 312 digits` clause was never reached
  (0); it is not asserted.
- FIN-F01 (`fuzz-fin-f01.jsonl`): X1 generated the single affected input 140 times and production refused it all 140
  times on both the adapter and the reconciliation path; X2 generated it 24 times with 24 web refusals. No other
  representable amount was refused.
- Ledger counters (router success, sweep success, revert, duplicate, credit, bad metadata, and each of the four
  statuses) and dedupe counters (duplicates, router logs, kept non-router items, mixed pairs) are asserted greater
  than zero in-test.

## Limits

- The L campaigns check the oracle's own ledger for consistency plus the production `dedupeClaims` function; there is
  no production ledger to compare against for the rest.
- Seeds are offsets of one base seed, so two campaigns in different files can share a seed (D1 conversion and X1 both
  use 20261329); their generators differ, so the case streams do not.
