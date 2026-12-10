# @ghostpay/amount-blur

Pure TypeScript logic for amount and timing "blur" options. Testnet PoC only (chain ids 31337, 11155111, 84532). No network, storage, clock or timers inside the package; the CSPRNG is injected. All amounts are `bigint`.

This is friction, not anonymity. Default mode everywhere is **Off**.

## Modes

| Mode | What it does | API |
|---|---|---|
| AB-ROUND | Round a gross UP to a multiple of the coarsest 1-2-5 grid step within `roundMaxBps` (default 100 = 1 %, range 0-500). Never down. | `gridFor`, `snapUp` |
| AB-SPLIT | k random parts (default 2-5, hard max 8) summing to `grossForNet(invoiceNet)`, random order, random gaps | `planSplit({mode:'split'})`, `planSchedule` |
| AB-DENOM | Parts drawn from `{1,2,5} x 10^e`; one remainder part absorbs the sub-floor rest and is marked `isRemainder` | `planSplit({mode:'denom'})`, `denominationSet` |
| AB-DELAY | k due offsets, gaps uniform in `[gapMin, gapMax]` (default 120-900 s), horizon default 3600 s, capped by invoice expiry minus deadline margin (default 600 s) | `planSchedule` |
| AB-HON | Honesty meter: coarse crowd label (`unknown`/`none`/`tiny`/`small`/`larger`) plus fixed copy. No numeric score is exposed. | `honestyMeter`, `estimateCrowd` |

Seller side: `matchSplitGroup` proposes sets of found payments that could be the parts of one invoice (never applies a label, returns every candidate, searches at most the 16 most recent payments). Payment ids must be unique ignoring letter case and, like tokens, at most `MAX_PAYMENT_ID_LENGTH` (256) characters; block times must be finite and non-negative.

Helpers: `reviewPlan` (review screen figures; refuses a plan whose part fee/net, part order, stated totals or fee delta do not match its parts, or whose overpay is outside `0..netTotal-1`; the overpay itself cannot be checked without the invoice net), `remainingAfter` (paid/unpaid after a stop), `pickBufferPart` (the single part allowed to carry the gas buffer), `assertDistinctPartKeys` (one stealth address and ephemeral key per part), `defaultMinPartBase`, `ABCopy`, `AB_NOT_PROTECTED`, `findForbiddenWords` (heuristic AB-H2 copy lint; stricter than the spec, see `DEVIATIONS.md` item 12).

## Defaults and limits

- `minPartBase` default `max(400, 10^(d-2))`; values below 400 are refused (`PART_BELOW_FLOOR`) so splitting cannot dodge the router fee.
- Seller net `>= invoiceNet` always; overpay `<= k + snap slack` (AB-S1; the derived bound `snap slack + k - 1` is checked by the oracle). Snap slack never exceeds `floor(G * roundMaxBps / 10000)` of the original gross `G`. Fee forgone by splitting is 0 to k-1 base units (AB-S3).
- `snapUp` is not idempotent (DEVIATIONS 4): snap only the original gross, never an already snapped amount.
- Nothing is signed, queued or persisted. The caller waits per part, rebuilds calldata, re-runs its preview check, then prompts the wallet.

## What this does NOT protect (normative, shown in UI)

1. No anonymity. Payer, token, every part amount, fee and block time stay public; the payer knows every stealth address.
2. No crowd, no gain. With the research 10.2 example (10 events/day, 3 days, 20 buckets) the estimate is 1.5, label `none`.
3. Fan-out is a fingerprint: k payments from one wallet in a short window link to each other.
4. Rounding up costs money, is invertible to a bucket, and there is no refund. Rounding down is not offered.
5. Seller sweeps through a relayer re-link the parts (relayer sees owner, destination, amount, timing).
6. Timing runs in the open tab; it does not hide the IP. Closing the tab cancels remaining parts.
7. No hidden amounts.

The same text is exported as `AB_NOT_PROTECTED`.

## Unverified

- Research figures (Umbra heuristics 48.5 % etc., Wang et al. 52 %/109 %) are carried from `docs/remote/anonymization-research.md`, not re-read; the package uses none of them in output.
- The crowd formula (research 10.2) is a derived estimate, not validated on any testnet. Event rates are never defaulted.
- Contract-level arithmetic (GP-AMTSHAPE-FINAL, merged with #912): `src/contract.differential.anvil.test.ts` (plans, boundary grosses 1 to `MAX_ROUTER_GROSS`, rejections, native payments, interrupted sequences, compared with the independent oracle in `src/financial.oracle.testutil.ts`) and `src/router.anvil.integration.test.ts` (#912) ran and passed on a local anvil (Foundry v1.8.5) against `packages/contracts/out` with `REQUIRE_ANVIL=1`. `src/router.differential.test.ts` (#912) checks the fee functions and router constants without anvil. Without anvil these skip unless `REQUIRE_ANVIL=1`. In hosted CI they run only because this package shares the `rest-1` shard with chain-adapters (contracts built, anvil on PATH), without `REQUIRE_ANVIL`. No live-testnet run. Evidence: `docs/handoffs/GP-AMTSHAPE-FINAL/`.
- Scan.tsx behaviour (spec Q3) not checked here.

## Qualification campaigns

Default `npm test` runs every campaign at reduced budgets. `AMTSHAPE_FUZZ=full npx vitest run <file> --coverage=false` runs the full budgets (financial 100,000 per property, malformed 50,000, payment state 20,000, matching 10,000, anvil differential 4x). Counts, seeds and durations: `docs/handoffs/GP-AMTSHAPE-FINAL/`.

See `DEVIATIONS.md` for differences from the spec.
