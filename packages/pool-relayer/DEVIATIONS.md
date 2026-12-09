# Deviations from the spec

1. Package at `packages/pool-relayer` (spec: `apps/pool-relayer`), as assigned.
2. Quote is stateless but the relay endpoint accepts a fee up to `slackBps` (default 10 %) below the current quote, so a quote survives
   gas-price drift. The spec says "fee >= quote formula at current price" exactly.
3. Cheap rejection uses `@ghostpay/pool-prover` `verify` (snarkjs) with the committed verification key supplied at start-up
   (`POOL_RELAYER_VKEY`); there is no key-hash pinning.
4. Error body is `{ "error": { "code": "..." } }` as in `apps/relayer`. `PoolRelayerClient` accepts both shapes.
5. `/v1/relay` returns `{ txHash, status: 'confirmed' | 'pending' }`; a mined revert is a 502 `mined_revert`.
6. Fee conversion rate per pool is an operator-set rational (`rate: num/den` asset units per wei); there is no price oracle.
7. No persistence, no nonce store: one in-process lane per chain.
8. `main.ts` is excluded from coverage and has not been executed against a public network.
9. Loss budget sources (audit relayer-1, as `apps/relayer` L5-02): every relay reserves against the client network bucket in its abuse
   group (IPv4 /24, IPv6 /48), the note's nullifier (per chain and pool) and the recipient, and the default budget keeps a quarter of
   the global limit for sources with no loss in the window (`cleanReserve`). Nullifier and recipient enter the in-memory table only as
   HMAC-SHA256 under a per-process random key, for the loss window. `PRIVACY.md` still describes the counters as keyed by the
   network bucket only and needs this added. Open: a mined revert is still classed `mined_revert_state_changed` (neutral for the
   breaker) without the inclusion-block re-simulation `relayer-guard` expects for that class; the per-note and per-recipient limits
   bound such reverts instead. Contract recipients on native pools are not refused.
10. Quote ceiling (audit relayer-2): `/v1/quote` and `/v1/relay` answer 503 `gas_price_too_high` above
    `maxQuoteGasPrice = min(maxGasPrice, (lossPerKeyWei - l1FeeWei) / (gasEstimate * gasCapBps / 10000))`, so every quoted fee can be
    reserved by a clean client. With the defaults (0.01 ETH per source, 900k gas) that is about 11.1 gwei, below `maxGasPrice`
    (200 gwei); raise `POOL_RELAYER_LOSS_PER_KEY_WEI` to quote higher. `buildConfig` refuses a per-source limit below one worst-case
    withdraw. An injected `LossBudget` must not use a lower per-key limit than `lossPerKeyWei`.
11. Deadline margin (audit relayer-3) is checked at admission and again in the send lane against the latest block, before simulation,
    reservation and send (400 `deadline_too_soon`, neutral). It is not checked again after the simulation call; `minDeadlineSeconds`
    covers that and the inclusion delay.
12. OP-stack L1 data fee (audit relayer-4): a pool on 84532 needs an operator-set `l1FeeWei` allowance per withdraw (start-up fails
    without one). It is added to the quote and to the loss reservation. The receipt's actual `l1Fee` is added to the cost the loss
    budget settles; an OP-stack receipt without a valid `l1Fee` counts as a receipt timeout (whole reservation charged, relay reported
    `pending`). Open: no `GasPriceOracle.getL1Fee` estimate, so an L1 fee above the static allowance is under-quoted; the shortfall is
    charged to the loss budget, not reimbursed.
13. `/v1/info` (audit finance-3) publishes every quote input: `gasEstimate`, `marginBps`, `slackBps`, `maxGasPrice`, and per pool
    `rate`, `l1FeeWei` and `maxQuoteGasPrice`. Open: `@ghostpay/pool-sdk` `RelayerClient` does not read them yet, so the SDK still takes a
    quoted fee unchecked up to `maxFeeBps` (default the pool cap).
