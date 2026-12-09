# GP-FINANCIAL-ORACLE fuzz results (milestone E)

Seeded fast-check campaigns (`packages/financial-oracle/src/fuzz/campaign.testutil.ts`). Every count below is the
`numRuns` fast-check reported after the run, not a configured value. Evidence: `fuzz-campaigns.jsonl` (one record per
campaign), `fuzz-decimal-classification.json` (beta per-adapter outcome counts),
`fuzz-dormant-uxfiat-classification.json` (stopped F13 ux-fiat, not beta acceptance), `fuzz-fin-f01.jsonl`.
AI-assisted engineering evidence, not a professional audit.

## Reproduce

```bash
cd packages/financial-oracle
FIN_ORACLE_SCALE=1 FIN_ORACLE_SEED=20261209 FIN_ORACLE_EVIDENCE_DIR=/tmp/fuzz-evidence npx vitest run src/fuzz src/dormant --coverage=false
```

Default `npm test` runs every campaign at `FIN_ORACLE_SCALE=0.02` (2% of each budget, minimum 200 cases) so CI stays fast.
Campaign seed = `FIN_ORACLE_SEED + offset`; a failing record prints its seed and counterexample path.

## Full-scale run 2 (2026-12-09, after the audit fixes in `cce70243`, Node v22.23.5, 4 shared cores)

One invocation over `src/fuzz` and `src/dormant`: 6 files, 25 tests, all passed, no timeout. This run replaces run 1
(17 campaigns, 750,000 cases, all passed), because the audit fixes changed eight campaigns: the ledger sequences gained
a cross-invoice re-credit operation (L-2 is now ledger-wide), the five beta decimal campaigns (D1 conversion boundary,
D2 round trip, D1 format extremes, D1 malformed input, D1 grammar fail-closed) no longer include the stopped ux-fiat
library, and ux-fiat moved to two dormant campaigns (D1-rounding-modes became DORMANT-uxfiat-rounding with the same
seed; DORMANT-uxfiat-decimal is new).

### Beta campaigns (acceptance evidence)

| Mission budget | Campaign | Cases | Time (ms) | Result |
|---|---|---|---|---|
| 250,000 arithmetic | E1a rational rounding (floor/ceil vs integer identities, |n| up to 2^260) | 125,000 | 1,509 | pass |
| | E1b router fee differential (oracle vs `routerFee`/`routerNet`/`routerSplit`, boundary-biased grosses) | 125,000 | 1,903 | pass |
| 100,000 gross/net | E2 gross-for-net differential (oracle closed form vs `grossForNet`) | 100,000 | 893 | pass |
| | E2b conversion stability (gross to net to gross is minimal and exact) | 20,000 | 152 | pass |
| 100,000 fee boundary | E3a sponsor fee in the oracle interval, cap and 50 bps floor | 60,000 | 704 | pass |
| | E3b sponsor quote acceptance equals the oracle rule | 40,000 | 281 | pass |
| 50,000 decimal | D1 conversion boundary (5 beta parsers vs oracle) | 50,000 | 4,135 | pass |
| | D2 round trip (10 beta formatters, parse(format(x)) = x) | 50,000 | 16,393 | pass |
| | D1 format extremes (0, 1..3, 2^256-1 +-3) | 10,000 | 665 | pass |
| 50,000 invalid | D1 malformed input (every parser refuses or is a cited policy) | 50,000 | 4,539 | pass |
| | D1 grammar fail-closed (sign, exponent, hex, empty, `.5`, `1.`, unicode) | 10,000 | 475 | pass |
| 25,000 stateful | L oracle self-consistency sequences (router pay, sweep, credit, same-invoice duplicates, cross-invoice re-credit, bad metadata) | 25,000 | 7,227 | pass |
| | L settlement walk (unpaid/partial/paid/overpaid) | 5,000 | 225 | pass |
| | L `dedupeClaims` differential (chain-adapters) | 20,000 | 1,408 | pass |
| 25,000 cross-feature | X1 adapter, router, calldata, reconciliation and stale-terms guards | 25,000 | 135,402 | pass |
| | X2 web `receiptBindingForInvoice` | 5,000 | 37,111 | pass |
| **Total (beta)** | 16 campaigns | **720,000** | 213,022 | **16 pass, 0 fail** |
| (added after run 2) | D3 invoice `tokenAmount` vs invoice-schema (`src/differential/invoiceAmount.differential.test.ts`), run separately at full budget | 20,000 | 3,141 | pass |

Every mission budget is met or exceeded. Peak RSS 189 MB.

### Dormant campaigns (stopped F13 `@ghostpay/ux-fiat`; read-only, not beta acceptance)

| Campaign | Cases | Time (ms) | Result |
|---|---|---|---|
| DORMANT-uxfiat-decimal (parse vs oracle, FIN-F06 pinned) | 20,000 | 352 | pass |
| DORMANT-uxfiat-rounding (77-80 digit texts reach the 10^78 bound) | 30,000 | 368 | pass |

## Non-vacuity evidence from the run

- Beta decimal classification (`fuzz-decimal-classification.json`, 79 outcome buckets): no `wrong-value` or
  `over-strict` bucket exists; such an outcome fails the test. Texts longer than the oracle's 200-character domain
  occurred 7,777 times per parser and are counted as `policy:outside-oracle-domain`; any such text a parser accepted is
  still compared with an independent bigint value (a different value would be `wrong-value`).
- Dormant ux-fiat (`fuzz-dormant-uxfiat-classification.json`): FIN-F06 (accepts text above uint256 with the exact
  value) occurred 338 times; 2,722 out-of-domain cases, every accepted one value-checked; no `wrong-value` or
  `over-strict`. Rounding clauses: 22,011 accepted, 7,556 refused by the 10^78 overflow clause, 433 by the
  78-whole-digit clause, 7,023 accepted and 7,989 refused among 77-80 digit texts. The `fraction > 312 digits` clause
  was never reached (0); it is not asserted.
- FIN-F01 (`fuzz-fin-f01.jsonl`): X1 generated the single affected input 140 times and production refused it all 140
  times on both the adapter and the reconciliation path; X2 generated it 24 times with 24 web refusals. No other
  representable amount was refused.
- Ledger counters (router success, sweep success, revert, same-invoice duplicate, cross-invoice duplicate offer,
  credit, bad metadata, and each of the four statuses) and dedupe counters (duplicates, router logs, kept non-router
  items, mixed pairs) are asserted greater than zero in-test.

## Limits

- The L campaigns check the oracle's own ledger for consistency plus the production `dedupeClaims` function; there is
  no production ledger to compare against for the rest, and `dedupeClaims` is single-invoice, so the cross-invoice rule
  is checked against the oracle model only.
- Seeds are offsets of one base seed, so two campaigns in different files can share a seed (D1 conversion and X1 both
  use 20261329; D2 and X2 both use 20261330); their generators differ, so the case streams do not.
