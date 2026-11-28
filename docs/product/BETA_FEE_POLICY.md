# Beta fee baseline and later incentives

**Decision for this work:** preserve the current **25 basis points (0.25%)** checkout fee through beta. The owner requested the fee evaluation after recovery, payment/device qualification and truthful documentation. This file proposes a later evaluation; it changes no price, contract, manifest, supported asset or deployment.

## Current enforceable behavior

The [router](../../packages/contracts/src/GhostPayRouter.sol) declares `FEE_BPS = 25`. The [client fee schedule](../../packages/chain-adapters/src/fees.ts) mirrors it. [Deployment parsing](../../packages/chain-adapters/src/deployments.ts) and [on-chain verification](../../packages/chain-adapters/src/verify.ts) require 25 basis points. The rate applies to supported native-coin and ERC-20 payments through that router. The current demonstration has no enabled payment chain.

For gross amount `G` in the asset's smallest units:

`protocolFee = floor(G × 25 / 10_000)` and `recipientNet = G − protocolFee`.

This is the protocol fee, not an all-in transaction price. Network gas, rollup data/operator charges where applicable, approval transactions, recovery/sweep gas and a configured third-party relayer quote are separate. Direct transfers to a stealth address do not pass through the checkout router. Local invoice, scan and backup tools are not made chargeable by this policy.

Changing a percentage in the website cannot change an existing router's constant. A later variable-rate design requires an explicit owner decision, contract/interface work, versioned signed deployment data, matching client verification, preview/receipt/recovery compatibility and renewed independent qualification. Preserve the existing 25-basis-point validator; do not relax it merely to display a proposed price.

The broader historical [fee schedule](../FEE_SCHEDULE.md) includes non-Pages and experimental fee types. Their presence in that document does not activate policy accounts, hosted sponsorship or another excluded feature in this beta.

## When different rates might make sense

Price a **qualified chain + asset + payment route**, not a ticker alone. The same token on different chains can have different approval, gas, recovery and support costs. A public stablecoin transfer does not become more private because its checkout rate is lower.

| Possible future incentive | Reason to evaluate it | Evidence needed |
| --- | --- | --- |
| Lower rate for a reliable, low-friction supported route | Encourage a route with measured completion/recovery success and lower support cost. | End-to-end qualification, total user cost, support burden and incremental completed payments. |
| Temporary introductory reduction | Test whether price changes adoption. | Fixed end date/budget, public terms, a baseline and a meaningful comparison period. |
| Premium for a separately qualified optional service | Recover a real incremental service cost. | Clear extra benefit, marginal cost and separately disclosed quote. Higher network gas alone is not extra GhostPay revenue cost. |
| Privacy-specific incentive | Encourage a concrete, independently qualified protection. | Defined threat model and actual working route. Do not reward a privacy label, unsupported coin or experimental package. |

Do not increase a charge to imply a stronger security/privacy guarantee. Do not fund incentives by weakening recovery checks, retaining identifying histories or requiring accounts. Current transparent EVM routes continue to expose payer, amount, timing and subsequent public transfers.

## Planning scenarios, not published prices

After beta qualification, compare the unchanged 0.25% baseline with a narrowly scoped 0.20% pilot; consider 0.15% only if the economics support it. A 0.30% premium is a scenario only when a separately disclosed service has a demonstrated additional cost/benefit. None is approved or implemented here.

| Hypothetical rate | Fee on 100 units | Fee on 1,000 units | Volume required for the same gross fee revenue as 0.25% |
| --- | ---: | ---: | ---: |
| 0.15% | 0.15 | 1.50 | 1.667×, approximately 66.7% more |
| 0.20% | 0.20 | 2.00 | 1.25×, 25% more |
| **0.25% baseline** | **0.25** | **2.50** | **1×** |
| 0.30% | 0.30 | 3.00 | 0.833×; adoption/recovery quality must still be assessed |

Illustrations ignore smallest-unit rounding, gas and operating costs. The revenue ratio is simply `0.25 / proposedRate`; it is not a prediction of customer behavior. A lower percentage can save very little on a small payment while network costs dominate its total cost.

## Evidence and decision gate

Use disposable test routes first. Record the route, payment size, protocol fee, total network costs through recovery/spend, approval/permit steps, success/failure outcome, support intervention and retry burden. For a later real pilot, prefer public aggregate data and voluntarily supplied redacted feedback; do not add identifying telemetry or link payer histories for pricing analysis.

Evaluate `protocol fee revenue − operator-paid marginal costs − support/maintenance allowance` separately from the user's total cost. Set a fixed budget, success criterion and review date before a pilot. Require a new owner-approved fee design and final artifact/contract verification before any price change. Extra chains, native privacy coins and shielded routes remain separate future scope; this document does not assign them a beta fee or revive stopped products.

## Verification of the retained baseline

On the #789 composition, the existing `fees.test.ts` and `deployments.test.ts` suites passed **46 tests**. Contract, client and deployment checks remain unchanged. The scenario arithmetic and source references above received independent source review; the five readiness/status documents passed relative-link checks. This is evidence for preserving the current fee, not approval or qualification of a variable-rate contract.
