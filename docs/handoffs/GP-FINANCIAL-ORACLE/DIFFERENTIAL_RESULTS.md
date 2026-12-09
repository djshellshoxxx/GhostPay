# GP-FINANCIAL-ORACLE differential results (milestones C and D)

Three legs per case: the independent oracle (`packages/financial-oracle/src/oracle`, exact integers and rationals, no
production imports), production TypeScript, and the compiled Solidity contracts run on a local anvil with synthetic
funds. AI-assisted engineering evidence, not a professional audit.

## Run

| Item | Value |
|---|---|
| Command | `cd packages/financial-oracle && ANVIL_BIN=/usr/local/bin/anvil REQUIRE_ANVIL=1 npx vitest run --coverage` (the six `src/differential` files within the full package run) |
| Result | 7 files, **80 passed, 0 failed, 0 skipped** (2026-12-09, full package run with anvil at `ca144581`) |
| Toolchain | anvil 1.8.5, forge 1.8.5 (artifacts from `packages/contracts` `forge build`), Node v22.23.5 |
| Chain | local anvil, chain id 31337, synthetic accounts and mock tokens only; nothing touches a public network |

## On-chain counts (tallies printed by each suite's `afterAll`)

| Contract | Mined cases | Other checks | Outcomes observed (oracle rule or success) |
|---|---|---|---|
| `GhostPayRouter` | 1,162 | 12 simulated with transfer traces (`eth_simulateV1`, native value above 2^127; not mined, see limits) | success 1,023; ZeroAmount 7; ArithmeticOverflow 16; SlippageExceeded 16; InvalidMetadata 35; InsufficientAllowance 33; InsufficientBalance 14; BufferRequired 6; BufferTooLarge 12 |
| `GhostPaySweepRelayer` | 290 | 19 signature/guard checks (tampered fields, replay, expiry, zero/self address, fee-on-transfer); domain separator equals the production EIP-712 domain, and a signature over the production typed data sweeps on-chain | success 170; FeeNotBelowAmount 58; InsufficientBalance 26; InsufficientAllowance 26; PermitBelowAmount 10 |
| `GhostPayPolicyRouter` | 148 | factory address prediction, NotPolicyAccount guard | success 111; ZeroAmount 2; ArithmeticOverflow 1; InsufficientBalance 6; InsufficientAllowance 18; SlippageExceeded 5; InvalidMetadata 5 |
| **Total** | **1,600** | 31 | **0 oracle/contract disagreements** |

Per mined case the harness asserts: success or revert equals the oracle; a revert's decoded custom error maps to one of
the oracle's violated rules (an unknown error becomes `NO_ORACLE_RULE:<label>` and fails); payer debit, stealth credit,
fee-recipient credit and router balance (always 0) equal the oracle exactly, including native gas
(`gasUsed * effectiveGasPrice`); `FeeCollected` is emitted only when the fee is non-zero; exactly one announcement per
success; a revert moves nothing.

Coverage of the mission's list: balances, events and reverts (all three contracts); 399/400 and 400k±1 fee transitions at
selected k (1, 2, 3, 7, 10, 25, 1,000, 123,457, 10^decimals and 2,500·10^decimals) plus seeded random 400k±1 grosses
(k < 2^30); decimals 0, 2, 6 and 18 for the router, 6 and 18 for the sweep relayer; the representable maximum
`ORACLE_MAX_GROSS` and `+1` (overflow); partial allowance and short balance (all-or-nothing); slippage and metadata
mismatch; buffer required, too large and valid; permit equal, above and below the amount; and a three-way check
(oracle = chain-adapters preview = on-chain).

## Production TypeScript legs

| Suite | What is compared | Result |
|---|---|---|
| `fees.differential.test.ts` | `routerFee`, `routerNet`, `routerSplit`, `MAX_ROUTER_GROSS`, `grossForNet`, `sponsorFee`, `assertSponsorFeeAcceptable`, `calculateBuffer` at all boundary grosses and nets | equal, except FIN-F01 (single net, fails closed) |
| `crossfeature.test.ts` | adapter `buildPaymentRequest` / `build` / decode / `assertPreviewMatchesCalldata`, reconciliation registration and matching (`ux-vault`), `summarizeInvoicePayments`, `proposeInvoiceMatch`, web `receiptBindingForInvoice`, CLI `fixedNetAmount` (static source guard only) | equal; stale amount, fee policy, token, minNet, stealth, deadline and router target are each refused with `PREVIEW_MISMATCH field <name>`; an unchanged preview is accepted (control) |
| `decimal.differential.test.ts` | 5 beta parsers and 10 beta formatters (web, payment-uri, ux-links, ux-export, merchant-billing, ux-connect, ux-fees, ux-privacy, ux-receipts) against the oracle's exact decimal grammar | no parser returns a different value where both accept; refusals are explained by a cited per-adapter cap or policy, otherwise the test fails; texts over the oracle's 200-character domain are counted outside it and any accepted value is still checked against an independent bigint value |
| `invoiceAmount.differential.test.ts` (D-3, AMT-01-TOKEN-AMOUNT) | invoice-schema `validateInvoice` on a fixed_token `tokenAmount` against the oracle (canonical base units, 1..2^256-1): 37 boundary vectors plus the D3 campaign (20,000 at full budget) | accepts exactly the oracle-valid texts with the exact value; refuses all others with `SchemaError`; 2^256-1 accepted, 2^256 and 78 nines refused |
| `src/dormant/uxFiatDecimal.test.ts` (stopped F13, not beta acceptance) | `@ghostpay/ux-fiat` parse/format against the oracle, read-only | FIN-F06 pinned (accepts text above uint256 with the exact value); out-of-domain accepts are value-checked |

Cross-feature fuzz (`src/fuzz/crossfeature.fuzz.test.ts`) and decimal fuzz are reported in FUZZ_RESULTS.md.

## Known limits (not counted as passes)

- Native router payments above 2^127 wei cannot be mined on anvil (`Insufficient funds for gas * price + value`
  even with an ample balance). Those 12 grosses, up to `ORACLE_MAX_GROSS + 2`, are checked by `eth_simulateV1` with
  `traceTransfers` (anvil 1.8.5, `validation: false`) and cross-checked by `eth_call`: status equals the oracle; on
  success the native transfers are exactly payer→router gross, router→fee recipient fee (only when non-zero) and
  router→stealth net, `FeeCollected` iff fee > 0, one announcement; on revert the rule is an oracle violation. This
  depends on the node's simulation fidelity, so it is reported separately from mined cases. The ERC-20 path covers
  the same grosses fully on-chain.
- Policy router: buffer and permit entry points are not exercised; the native overflow bound is not reachable for the
  same reason as above.
- CLI `fixedNetAmount` is module-private; only a static source-shape guard compares it with the web path.
- **Hosted CI does not run the on-chain suites for this workspace today.** In `.github/workflows/ci.yml` the `ts-test`
  job installs anvil in every shard, but runs `forge build` and sets `REQUIRE_ANVIL=1` only for the shard containing
  `packages/chain-adapters` or `packages/policy-scheme` (currently `rest-1`). This workspace lands in `rest-2`, where
  the contract artifacts are missing, so the anvil suites and the contract stress skip and CI still passes. The outcome
  depends on shard placement: a workspace added or removed upstream can move this package into `rest-1`, where the
  suites would run, but still without `REQUIRE_ANVIL=1`. A skip is not a pass: the on-chain evidence above is local.
  Adding this workspace to the anvil condition is a shared CI change for the CI owner (exact patch in NEXT_STEPS.md;
  the whole default suite with anvil and coverage takes about 40 s).

## Discrepancies

None between the oracle and the compiled contracts. Production TypeScript discrepancies are FIN-F01 and FIN-F06; see
FINDINGS.md.
