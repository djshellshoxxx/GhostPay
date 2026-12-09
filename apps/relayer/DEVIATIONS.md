# Deviations, assumptions and findings (apps/relayer)

Contract code wins over docs. Items for the lead to confirm or reject.

1. **`chainId` is a top-level field of `POST /v1/sweep`.** The spec body is `{sweep, sweepSig, permit?, quoteToken}`, but
   the `Sweep` struct has no chain id and the relayer serves several chains. The chain also selects the EIP-712 domain.
2. **Fee price inputs are configuration, not oracles.** `chain-adapters` ships an empty Chainlink feed registry, so
   the native-coin USD price is a fixed operator value (`nativeUsdPrice`), the stablecoin is fixed at 1.0 USD, and
   the gas estimate is operator-set `gasUnits` x live `eth_gasPrice` (not a per-order estimate). The `GasPriceSource` and
   `TokenPriceSource` interfaces allow an oracle later. No numeric defaults are shipped for these (no invented measurements).
3. **Additional rejection: `sweep.fee` above the 300 bps cap** (`fee_above_cap`). The spec only requires `fee >= quote.fee`;
   the cap is the published policy and what the client refuses (`assertSponsorFeeAcceptable`).
4. **Quote refused when even the capped fee cannot cover raw gas cost** (`amount_too_small`); not in the spec, avoids
   guaranteed-loss sweeps.
   On OP Stack chains (`opStack: true` in `chain-adapters`: Base Sepolia, OP Sepolia) "gas cost" includes the L1 data fee and
   operator fee, priced from the GasPriceOracle predeploy (`getL1FeeUpperBound` for a quote, `getL1Fee` of the exact
   unsigned transaction before sending, `getOperatorFee`, which is absent and read as zero before Isthmus) and kept back at
   twice today's answer. If the oracle cannot be read, the quote and the sweep are refused (503 `rpc_unavailable`), never
   priced at zero. The daily budget and loss reservation include the same amount. Settlement charges `gasUsed * gasPrice`
   plus the receipt's `l1Fee` and operator fee (`gasUsed * operatorFeeScalar * 100 + operatorFeeConstant`, the OP Stack
   Jovian formula, live on Base Sepolia and OP Sepolia since 2025-11-19 16:00:01 UTC, Unix 1763568001, per the OP Stack
   network-upgrades page and Upgrade 17 notice on docs.optimism.io, checked 2026-12-03; absent receipt fields are zero, and the value is
   never below the Isthmus one, so a pre-Jovian chain fails closed); a receipt on such a chain without `l1Fee` is treated as
   fully spent (the whole reservation is kept). Spend above the reservation is charged to the daily budget at actual cost
   (`DailyBudget.charge`), to the day the receipt settles in and saturating at 2^256 - 1 (78 decimal digits, within the 78-digit wei field the state journal accepts), so it stays a cap on real spend and one absurd receipt cannot make the state unreadable. `getOperatorFee` reads as zero only when the node itself answers with a
   revert (before Isthmus): JSON-RPC code 3, or code -32000 with a message starting "execution reverted". Any -32603
   (internal error, upstream timeout), "gas required exceeds allowance", an empty or undecodable answer and any transport
   error are unreadable and refuse. The quote's oracle reads are cached for
   `quoteCacheSeconds` and shared by concurrent quotes, like the gas price; a failure is never cached. Other chains are unchanged.
5. **Quote token format** `v2.<keyId>.<expiresAt>.<fee>.<mac>` (fee readable inside the token so the server stays stateless;
   a verify-only previous key can be configured for one quote-TTL rotation window).
   Expired quote is HTTP 410; tampered/malformed is 400; the spec lists no codes for these.
6. **Signature is exactly 65 bytes.** The contract's `ECDSA.recover` also accepts 64-byte EIP-2098 signatures; the
   relayer rejects them in validation. High-s signatures pass recovery here and are rejected by the simulation
   (`invalid_signature` class, as the contract reverts with `ECDSAInvalidSignatureS`).
7. **One in-flight transaction means one per receipt.** The lane slot is held until the receipt (or
   `receiptTimeoutSeconds`), so throughput is about one sweep per block per chain. The HTTP response is sent as soon as the
   transaction is broadcast. After a timeout or send failure the nonce is re-read from the pending count. A receipt
   timeout is recorded as a breaker failure and alerted; the transaction's reservations are kept until a later job's
   receipt lookup finds it (L5-06). Fee bumping or cancelling a stuck transaction is not implemented.
   While such a transaction is unmined its `(owner, sweep nonce)` is refused with 409 `nonce_used` (an in-memory set, independent of the
   capped receipt lookups; an entry clears only when the receipt of the send that set it settles, or at the order's deadline
   plus a 120 s grace; a late receipt of an earlier, dropped send of the same order does not clear it), because the node
   reads order state at `latest` and would otherwise accept the same signed order again, broadcast a second transaction and
   pay for its revert. Orders re-adopted from the journal after a restart carry no owner or nonce (the journal does not keep
   them), so this guard does not cover them: a replay of the same order after a restart can still be sent once.
8. **Legacy (`gasPrice`) transactions** so the configured cap bounds the price on every chain type. EIP-1559 is not used.
9. **Per-owner rate limit is applied after signature verification** so nobody can exhaust a victim's quota with forged
   requests; `/v1/quote` is limited per client network only (per IP, per /24 or /48 group, and process-wide).
10. **Mainnet gate.** `chain-adapters` marks mainnets `enabled: false` until manifests exist. The relayer starts a mainnet
    chain only with a valid manifest in `DEPLOYMENTS_DIR` AND `ALLOW_MAINNET=1`, and then does not consult the `enabled`
    flag. No mainnet token is in the adapter allowlist, so mainnet tokens must be listed in the relayer config with
    symbol/decimals/permit, which are NOT verified by this package.
11. **Local development chain 31337** (not in `CHAINS`) is accepted only with `allowDevChain: true`; plain-http RPC
    only for loopback with `allowInsecureLocalhostRpc: true`.
12. **Manifest incompatibility found:** `deployments/README.md` now documents optional `policy*` manifest fields, but
    `loadDeployment`/`validateManifest` in `chain-adapters` rejects unknown keys, so a manifest containing them makes the relayer
    refuse to start until chain-adapters is updated. Not changed here (out of ownership).
13. **Dependencies:** `viem` and the workspace package `@ghostpay/chain-adapters` only (plus Node built-ins). The
    pre-existing `package.json` pins `@types/node` 26 while `engines` says Node >= 22; left as found. `package.json`
    scripts were edited (`lint --config ../../eslint.config.js`, `build`, `start`), no dependency was added.
14. **`/healthz`** answers 503 when every chain breaker is open or during shutdown (orchestrator-friendly); the spec just says
    `GET /healthz`. HSTS is sent although TLS terminates upstream (harmless there).
15. **Balance alerts** are limited to a log event (`breaker_tripped_low_balance`) and the breaker; there is no pager/metrics
    integration.
16. **Coverage scope:** `src/main.ts` (process wiring, signal handlers) is excluded from coverage; its refuse-to-start paths
    were smoke-tested manually against a built `dist`, not by the test suite.

## relayer-guard wiring (audit S3-05, S3-06, S3-07)

- `trustProxyHops` was removed in favour of `trustedProxies` (CIDR list): a hop count cannot tell a real proxy from a client that reached the port directly. Operators must migrate their config; an unknown `trustProxyHops` key is rejected at startup with an error that names it and points to `trustedProxies` (L5-07). The compose recipe in `deploy/` trusts its pinned backend subnet (L5-05).
- A mined revert after a passing simulation is treated as attacker-attributable (neutral for the breaker) and charged to the loss budget. A genuine relayer-side revert (for example wrong gas) therefore no longer opens the breaker; it shows up as `relayer_mined_reverts_total` and as `mined_revert` alerts instead. There is no re-simulation at the inclusion block to tell the two apart.
- Loss budget keys: client network bucket (IPv4 /32, IPv6 /64, grouped by /24 and /48) and destination, hashed with the rotating salt. Rotation (default daily) forgets the accounting; the per-window default is 1 hour. Defaults (0.005 / 0.05 native units) are not tuned for any chain. One reservation per sweep charges the global cap once (it used to be charged per key, so it tripped at half the configured loss, L5-02). The quarter of `globalWei` kept for clean sources and the mined-revert-rate thresholds (the breaker's) are constants, not config; neither is tuned.
- The challenge module of relayer-guard is not wired.
- Secret files reject symlinks and ownership outside the service user/root; production environment secrets require
  `ALLOW_SECRET_ENV=1`. Process-level failures print only a fixed class to avoid exposing RPC URLs.
- The alert webhook accepts only HTTPS public DNS/IP targets and checks all DNS answers again at connection time; redirects
  are not followed, preventing internal-address and DNS-rebinding targets.
- `/metrics` and the alert webhook have only been exercised with fakes (no Prometheus scrape, no real webhook receiver). `/healthz` now reports `degraded` for any non-closed breaker.
- `getGasPrice` on the quote path is cached for 3 s (not on the sweep path).

## Permit griefing (spec 04, relayer side)

- Fallback ladder is server-side and needs no client change: when the owner's allowance already covers the amount the permit is dropped and plain `sweep` is used (a front-run permit therefore succeeds); an expired permit with short allowance is refused (`permit_expired`) before simulation, and so is one whose deadline is before the sweep deadline (L5-01: the permit is outside the sweep signature and the quote MAC and the contract swallows a failed permit, so a permit that lapsed before inclusion was a mined revert the relayer paid for; no margin is added because clients sign `permit.deadline == sweep.deadline`); a generic transfer revert while the permit is still needed is reported as `permit_failed`. The relayer does not rebuild the token's EIP-712 domain (it has no domain name/version), so `sig_invalid` and `nonce_consumed` are not told apart: both are `permit_failed`.
- The per-owner failure counter reuses `FailureBudgets` with the owner key only (`destinationMax: 0`): a destination key would let anyone block a victim's destination with self-signed failing orders, and destinations are already covered by `lossBudget`. 3 strikes per hour; `nonce_used` is not a strike (honest retries). Constants, not config.
- `gas.griefReserveBps` defaults to 0 (UNVERIFIED, to be tuned per chain); it raises the gas term only and stays bounded by the 300 bps cap.
- `quoteTtlSeconds` is now capped at 60 (was default 120, max 600); configs above 60 are refused at startup. `relayer.config.example.json` updated.
- Option C (`PermitSkipped` event) needs a contract change and is not done. The anvil owner-drains-first / front-run e2e was not run here.
