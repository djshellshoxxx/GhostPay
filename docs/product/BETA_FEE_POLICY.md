# Beta fee baseline

**Baseline:** the current checkout fee is **25 basis points (0.25%)**. Owner priority #6, as quoted in unmerged PR #791 (`integration/owner-priority-20261128`), asks to preserve it through beta; this file records that request and the enforced baseline, not a new decision. It changes no price, contract, manifest, supported asset or deployment, and approves no future incentive. Source-checked against main `09af80e` on 2026-12-03.

## Current enforceable behaviour

- The [router](../../packages/contracts/src/GhostPayRouter.sol) declares `FEE_BPS = 25`.
- The [client fee schedule](../../packages/chain-adapters/src/fees.ts) mirrors it (`ROUTER_FEE_BPS: 25n`).
- [Deployment parsing](../../packages/chain-adapters/src/deployments.ts) rejects any manifest whose `feeBps` is not 25, and [on-chain verification](../../packages/chain-adapters/src/verify.ts) checks the deployed router against the manifest.

For a gross amount `G` in the asset's smallest units: `protocolFee = floor(G × 25 / 10_000)` and `recipientNet = G − protocolFee`. Payments below 400 base units therefore pay no fee, and a `G` above `MAX_UINT256 / 25` is rejected.

This is the protocol fee, not an all-in price. Network gas, rollup data charges, approval transactions, recovery/sweep gas and any third-party relayer quote are separate. Direct transfers to a stealth address do not pass through the checkout router. See the broader [fee schedule](../FEE_SCHEDULE.md) and the user-facing [Fees](../user/fees.md) guide.

## Constraints on any later change

- A percentage cannot be changed on an existing router; the constant is immutable once deployed.
- A variable-rate design needs an explicit owner decision, contract and interface work, versioned signed deployment data, matching client verification, preview/receipt/recovery compatibility and fresh independent review. Do not relax the 25 bp validator to display a proposed price.
- A lower fee does not make a public transfer more private, and a fee must not be raised to imply a stronger guarantee.
- Any pricing evaluation must not add identifying telemetry or link payer histories, and must not revive an owner-stopped product ([stop-work record](../ai/STOP_WORK_20261125.md)).

GhostPay is experimental, testnet-only and not audited; no payment chain is qualified for real funds.
