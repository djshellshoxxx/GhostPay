# @ghostpay/pool-relayer

Withdrawal relayer for the GhostPay **testnet** shielded pool. A package, not an app. HTTP-agnostic core plus a small `node:http`
entry. Private, `UNLICENSED`, not audited, never run on a public network.

## Core: `PoolRelayerService`

- `quote({chainId, pool, withdrawnValue})`: stateless fee `ceil((gasEstimate * min(gasPrice, maxGasPrice) + l1FeeWei) * (10000 + marginBps) * rate.num / (10000 * rate.den))`. Every input is in `/v1/info` (`gasEstimate`, `marginBps`, `maxGasPrice`, and per pool `rate`, `l1FeeWei`), so a client can recompute it (SP-REL-5). Above the pool's `maxQuoteGasPrice` (also in `/v1/info`: `maxGasPrice`, lowered so one worst-case send fits in a clean client's loss budget) it answers 503 `gas_price_too_high`.
- `relay({chainId, pool, withdrawal, proof})`: checks in this order: per-client rate limit (cost 5), pool allowlist, `withdrawal.relayer == own address`, `feeTo == configured`, ASP flag consistency, fee <= cap, gas price <= `maxQuoteGasPrice`, fee >= quote at current price minus `slackBps`, deadline margin, `context == keccak256(abi.encode(w, SCOPE)) % P`, state root known, nullifier unspent, **local Groth16 verification** (`@ghostpay/pool-prover`), loss budget; then in the per-chain lane: circuit breaker, live gas price and fee again, deadline margin again, `estimateGas` simulation, loss reservation, send, wait. Only `withdraw` is ever sent (SP-REL-2).
- Abuse controls from `@ghostpay/relayer-guard`: `GuardedBreaker` (simulation reverts and request errors are neutral, only operational failures count), `TokenBucketLimiter`, `LossBudget` (unreimbursed gas, including mined reverts, is charged to the client network bucket and its /24 or /48 group, to the note's nullifier and to the recipient; a quarter of the global limit is kept for sources with no loss yet), trusted-proxy client address (`resolveClientIp`, `bucketKey`).
- OP stack (Base Sepolia, 84532): each pool needs an `l1FeeWei` allowance, added to the quote and the loss reservation; the receipt's actual L1 data fee is charged to the loss budget. See `DEVIATIONS.md` 12.
- One send at a time per chain (nonce safety).
- Chain guard: configuration refuses chains other than 31337 / 11155111 / 84532; `/v1/*` bodies with another chain id get `wrong_chain`; `verifyChain()` checks `eth_chainId` against the configured id at start.

## Server (`src/main.ts`)

`node:http`, routes `/healthz`, `/v1/info`, `/v1/quote`, `/v1/relay`; 16 KiB body cap; CORS allowlist (default none); security headers. Environment variables are documented at the top of `src/main.ts`. The hot key is read from a mode-600 file named by `POOL_RELAYER_KEY_FILE` (preferred; same descriptor-bound loader as `apps/relayer`, from `@ghostpay/relayer-guard/secrets`) or from `POOL_RELAYER_KEY`, which is refused under `NODE_ENV=production` unless `ALLOW_SECRET_ENV=1`. Deleting the variable from `process.env` after parsing does not scrub `/proc/<pid>/environ`; prefer the file. Use testnet-only keys.

## Tests

`npm test -w @ghostpay/pool-relayer` (coverage thresholds 95/90/95/95). `chain.test.ts` runs the viem port against an in-test fake JSON-RPC node. `e2e.anvil.test.ts` runs the real flow on local anvil when `anvil`, `packages/pool-contracts/out` and the circuit artifacts are present; it skips otherwise (and says so).

Privacy: see `PRIVACY.md`. Deviations: `DEVIATIONS.md`.
