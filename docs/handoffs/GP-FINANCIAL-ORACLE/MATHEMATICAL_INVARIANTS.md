# GP-FINANCIAL-ORACLE mathematical invariants

Reference model: `packages/financial-oracle/src/oracle/`. All values are integers or exact rationals
(`bigint` numerator/denominator, always reduced, positive denominator). Rounding is a separate, named
step (`floor` toward negative infinity, `ceil` toward positive infinity). No floating point.

Sources: `docs/CONTRACTS_SPEC.md` (CS), `docs/FEE_SCHEDULE.md` (FS), `docs/adr/ADR-LOG.md` (ADR),
`packages/invoice-schema/src/schema.ts` (normative for invoice shapes per ADR-0010 text).

## Router checkout fee (F-PAY)

Let `U = 2^256 - 1`, rate `r = 25 / 10_000 = 1 / 400` (CS:11, FS section 2-3).

| Id | Invariant | Why it holds / source |
|---|---|---|
| R-1 | `fee(g) = floor(g * r) = floor(g / 400)` | CS:27 floor division; `25/10_000` reduces to `1/400` exactly |
| R-2 | `net(g) = g - fee(g)`, `fee + net = g` (conservation) | CS:27, spec invariant list CS:84 |
| R-3 | `fee(g) = 0` iff `g < 400`; first fee at `g = ceil(1/r) = 400` | FS section 3, ADR-0013 item 4 (399/400 vectors) |
| R-4 | `fee(g) <= g * r` and `fee(g) + 1 > g * r` (never above 25 bps, under by < 1 unit) | definition of floor |
| R-5 | `g` is chargeable iff `1 <= g <= G* = floor(U / 25)`; `g > G*` overflows the checked product `g * 25` | CS:27 + Solidity >= 0.8 checked arithmetic |
| R-6 | Success requires `net >= minNet`, `net > 0`, metadata net `== net`, payer balance and allowance `>= g`; otherwise revert with no state change | CS:27, CS:32 |
| R-7 | Value movements on success: payer `-g`, fee recipient `+fee`, stealth `+net`, router `0`; `FeeCollected(token, fee)` iff `fee > 0` | CS:24, CS:32, CS:78 |
| R-8 | Gas buffer goes to the stealth address with no fee; payer native debit `= buffer + gas` | CS:22, FS section 3 |

## Net-to-gross ("payer pays the fee")

Write `g = 400q + s` with `0 <= s < 400`. Then `net(g) = 399q + s`. On each block `[400q, 400q+399]`
`net` takes `[399q, 399q+399]`, so `net` is non-decreasing, surjective onto the non-negative integers,
and flat only across `400q - 1 -> 400q`.

| Id | Invariant |
|---|---|
| N-1 | Minimal gross for target `N >= 1`: with `q = floor(N/399)`, `t = N mod 399`: `g(N) = 400q - 1` if `t = 0`, else `400q + t`. |
| N-2 | `net(g(N)) = N` exactly (surjectivity), so a `payer_pays` invoice delivers exactly its amount, not "up to one unit more". |
| N-3 | `g(N) - 1` delivers `< N` (minimality); `g` is non-decreasing in `N`. |
| N-4 | `N` is representable iff `g(N) <= G*`; the maximum is `N* = net(G*)`, and `G* mod 400 = 397` so `g(N*) = G*`. |
| N-5 | Repeated conversion is stable: `net(g(N)) = N` and `g(net(g)) <= g` for every chargeable `g`. |

## Sweep relayer and sponsor fee (F-SPONSOR)

| Id | Invariant | Source |
|---|---|---|
| S-1 | Success requires `amount > fee`; owner `-amount`, destination `+(amount - fee)`, `feeTo` `+fee` | CS:53, FS section 3 |
| S-2 | `sweepWithPermit` requires `permit.value >= amount`; balance/allowance shortfall reverts with no change | CS:53 |
| S-3 | Sponsor policy term `T = max(1.10 * gas, 0.005 * amount)`; cap `C = floor(0.03 * amount)`; fee `= min(round(T), C)` | FS section 2 |
| S-ROUND | **Spec gap.** FS does not state how `T` rounds. The oracle accepts `[min(floor T, C), min(ceil T, C)]`; production (`chain-adapters` `sponsorFee`) rounds `T` up. Owner decision: confirm "round up" in FS. | FS section 2 |
| S-4 | A relayer quote is acceptable iff `quote < amount` and `quote <= C` | FS section 3 |
| B-1 | Buffer `= ceil(gas * maxFeePerGas * (10_000 + safetyBps) / 10_000)`, must be `1..U` | CS:59 |

## Amount text and decimals

| Id | Invariant |
|---|---|
| D-1 | A decimal string's value is the exact rational `digits / 10^k`; base units `= value * 10^decimals` must be an integer (else unrepresentable precision), `<= U`, and `> 0` for a payment. |
| D-2 | `parse(format(x, d), d) = x` for every `0 < x <= U`, `0 <= d <= 77`. |
| D-3 | Invoice `tokenAmount` is base units matching `^[1-9][0-9]{0,77}$` and `<= U` (schema.ts:109, 286). |

## Settlement and conservation

| Id | Invariant |
|---|---|
| L-1 | Expected net of an invoice of amount `A`: `payer_pays` -> `A` (N-2); `seller_pays` -> `net(A)`. Expected gross: `g(A)` or `A`. Unrepresentable amounts have no expectation and must fail closed. |
| L-2 | Each discovered payment (transaction hash + log position) is credited at most once. |
| L-3 | Status from received `R` and expected `E`: `R = 0` unpaid, `0 < R < E` partial, `R = E` paid, `R > E` overpaid. |
| L-4 | Across any sequence of payments and sweeps the sum of all synthetic balances is constant and no balance is negative; reverted steps change nothing. |
