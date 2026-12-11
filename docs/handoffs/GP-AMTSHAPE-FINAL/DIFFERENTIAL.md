# GP-AMTSHAPE-FINAL: contract-level differential (anvil)

Scope: amount-blur plans executed on the COMPILED `GhostPayRouter` on a local anvil, compared with the independent
oracle (`packages/amount-blur/src/financial.oracle.testutil.ts`) and with chain-adapters `routerSplit`.
Closes DEVIATIONS item 9 and README "Unverified" bullet 3 for the arithmetic and sequencing cases listed below.
Synthetic data, testnet-only library, local anvil on 127.0.0.1 only. This is not a professional audit and makes no
claim of anonymity, hidden amounts or unlinkability.

Files: `packages/amount-blur/src/contract.differential.anvil.test.ts`, `packages/amount-blur/src/anvil.testutil.ts`.

## Commands (run from `packages/amount-blur`)

Post-merge runs, HEAD `727339eddd92d8b660d82ea34b4a71e3e6b39471`, 2026-12-09 (UTC). Raw output:
`evidence/differential-post-merge/default.txt`, `full.txt`, `router-integration.txt`. Figures from the earlier
pre-merge runs (7.8 s default, 26.8 s full, 434 / 1554 transactions, 201 / 777 part txs, 24 / 103 skipped plans) are
superseded and no longer apply.

| Command | Result |
|---|---|
| `ANVIL_BIN=/root/.foundry/bin/anvil REQUIRE_ANVIL=1 AMTSHAPE_REPORT=1 npx vitest run src/contract.differential.anvil.test.ts --coverage=false` | 7 passed, 8.6 s |
| same with `AMTSHAPE_FUZZ=full` (4x plans and random grosses) | 7 passed, 28.3 s |
| `ANVIL_BIN=/root/.foundry/bin/anvil REQUIRE_ANVIL=1 npx vitest run src/router.anvil.integration.test.ts --coverage=false` | 4 passed, 1.3 s |

Earlier-run results not repeated post-merge (kept for reference, not re-verified at this HEAD): `ANVIL_BIN=/nonexistent`
skips cleanly (1 passed, 6 skipped); with `REQUIRE_ANVIL=1` it fails as intended with "REQUIRE_ANVIL=1 but anvil or
contracts/out artifacts are missing".

## Environment fingerprints

- `anvil --version`: anvil Version 1.8.5, commit 51a52c59cffd940f76eddd0b4bb1791aa4b5ac7f, build 2026-10-05, profile dist.
- sha256 `packages/contracts/src/GhostPayRouter.sol`: `cc2fbfcc6c221ace6e7b888ca9bb3ca7886d0898dc33d40804dd3839067bffc8`
- Artifact JSON (whole file) / `deployedBytecode.object` string, sha256:

| Artifact | file | deployedBytecode.object |
|---|---|---|
| GhostPayRouter.sol/GhostPayRouter.json | `330af56825a7697a503a24db14d5b3e4e48f75031b22f5b07b76dfffc25e7f11` | `8b243bd0331a85f639082f2d539908cd26aca576ac0be9e457e69ac8e9a136b7` |
| ERC5564Announcer.sol/ERC5564Announcer.json | `ad65007727a4e4647797f328fd2e48a1cbb1e1d8722fe5e7def3a3ac92aced0e` | `782502eaea5f82cb6206ccca8173af0dea6abcb8a9073f16a1d76847d1ae1ea4` |
| MockERC20.sol/MockERC20.json | `5657c2f2a7d26648db7c6fdfeb3a13347b22fb72491a697962cdb19c57400dcc` | `c6cf16c19d9d5ba1cd8095686ac0fe1ed40139dd21f1c800192097652fc8626a` |

The deployment uses the artifact `bytecode.object` (creation code), so these hashes pin the code under test.

## Harness

anvil `--port 0 --host 127.0.0.1 --chain-id 31337`, killed in `afterAll`. Accounts are anvil's unlocked defaults
(deployer #0, fee recipient #1, payer #2), sent with `eth_sendTransaction` and a forced gas limit so reverting calls are
mined and inspected (`debug_traceTransaction` callTracer for the mined revert reason, `eth_call` for the pre-flight reason).
Two MockERC20 tokens (6 and 18 decimals), 2^255 minted to the payer each (supply stays below 2^256-1; the largest router
gross is about 2^251.7). Native payer balance 10^30 wei; native debit is checked net of `gasUsed * effectiveGasPrice`.
Every payment goes to a distinct synthetic stealth address and ephemeral key derived from a label by keccak256;
plan parts are checked with `assertDistinctPartKeys`. Chain id 31337 for `planSplit`.
Time-dependent checks pin the block timestamp with `evm_setNextBlockTimestamp`.
Seeds: random grosses `0x61a0001`; plans `0xc0ffee`; native plan `0xd00d`; interrupted `0xe0e0e0` (subset choice `0x1234`);
per-plan `planSplit` random source is `seeded(seedBase*1000 + attempt)`.

Gating: the file keeps a non-skipped `has anvil and artifacts when REQUIRE_ANVIL=1` test; everything else is
`describe.skipIf(!AVAILABLE)`.

CI dependency, stated plainly: in hosted CI this test runs only because amount-blur shares runner `rest-1` with
chain-adapters, where contracts are built (`packages/contracts/out`) and anvil is on PATH, and `REQUIRE_ANVIL` is not set
for it. If that runner layout changes, the test silently skips (it does not fail) unless `REQUIRE_ANVIL=1` is added to
the amount-blur job.

## Counts per category

Reported counts JSON (post-merge, from `evidence/differential-post-merge/`):
default `{"boundary":13,"random":150,"rejection":21,"boundaryAccepted":1,"plans":48,"planParts":197,"planAttemptsSkipped":18,"native":14,"nativePlanParts":2,"interrupted":12,"expiredParts":12,"txs":431,"allTxs":439}`;
full `{"boundary":13,"random":600,"rejection":21,"boundaryAccepted":1,"plans":192,"planParts":766,"planAttemptsSkipped":103,"native":14,"nativePlanParts":2,"interrupted":48,"expiredParts":48,"txs":1541,"allTxs":1549}`.

| Category | Default | `AMTSHAPE_FUZZ=full` (4x) |
|---|---|---|
| (a) boundary grosses (ERC-20) | 13 | 13 |
| (a) seeded random grosses (bit lengths 1..251 spread evenly, alternating 6/18-decimals tokens) | 150 | 600 |
| (b) rejections (each checked by eth_call reason, mined revert reason, no FeeCollected/Announcement logs, balances unchanged; see (b)) | 21 | 21 |
| (b) boundary acceptance (deadline == block.timestamp, a success, not a rejection) | 1 | 1 |
| (c) planSplit plans executed (12 mode x decimals x roundMaxBps combos, 4 / 16 each) | 48 (197 part txs) | 192 (766 part txs) |
| (c) plans skipped by the generator (typed `AmountBlurError` refusals, e.g. denom cap) | 18 | 103 |
| (d) native payNative payments | 14 + 1 plan (2 parts) | same |
| (e) interrupted plans (strict subset paid + one expired part each) | 12 | 48 |
| `txs`: router payment and rejection transactions (all `payERC20`/`payNative` sends, including the 21 rejections, the boundary acceptance and the 12 / 48 expired parts) | 431 | 1541 |
| `allTxs`: every transaction sent to anvil, i.e. `txs` plus 4 contract deployments, 2 mints and 2 approvals | 439 | 1549 |
| wall time | about 8 s | about 28 s |

Plan coverage: modes split and denom; decimals 6 and 18; roundMaxBps 0, 100, 500; part counts 2..8 all observed;
invoiceNet from 799 (smallest splittable, minimal gross 801) up to about 1.2e30.
Note on the 798 edge: net 798 has minimal gross 799 (net(799) = 798), below 2 x 400, so it is correctly refused
(`PART_BELOW_FLOOR`, asserted in the test); 799 is the smallest splittable invoice.

## (a) Boundary vectors, expected (oracle) vs observed (chain), ERC-20

All 13 rows: payer debit == gross, stealth delta == net, fee-recipient delta == fee, announcement metadata net == net,
`routerSplit` == oracle. `FeeCollected` absent when fee is 0.

| gross | oracle fee | observed fee | oracle net | observed net | FeeCollected |
|---|---|---|---|---|---|
| 1 | 0 | 0 | 1 | 1 | absent |
| 2 | 0 | 0 | 2 | 2 | absent |
| 399 | 0 | 0 | 399 | 399 | absent |
| 400 | 1 | 1 | 399 | 399 | 1 |
| 401 | 1 | 1 | 400 | 400 | 1 |
| 799 | 1 | 1 | 798 | 798 | 1 |
| 800 | 2 | 2 | 798 | 798 | 2 |
| 801 | 2 | 2 | 799 | 799 | 2 |
| 10^6 | 2500 | 2500 | 997500 | 997500 | 2500 |
| 10^18 | 2500000000000000 | 2500000000000000 | 997500000000000000 | 997500000000000000 | 2500000000000000 |
| 2^128 | 850705917302346158658436518579420528 | same | 339431661003636117304716170913188790928 | same | same as fee |
| ORACLE_MAX_GROSS-1 | 11579208923731619542357098500868790785326998466564056403945758400791312963 | same | 4620104360568916197400482301846647523345472388159058505174357601915733872633 | same | same as fee |
| ORACLE_MAX_GROSS (4631683569492647816942839400347516314130799386625622561578303360316525185597) | 11579208923731619542357098500868790785326998466564056403945758400791312963 | same | 4620104360568916197400482301846647523345472388159058505174357601915733872634 | same | same as fee |

(ORACLE_MAX_GROSS-1 is 4631683569492647816942839400347516314130799386625622561578303360316525185596.)

## (b) Rejections (21 reverting cases) and one boundary acceptance

Every one of the 21 rejection cases is checked the same way: (1) `eth_call` revert reason equals the expected error;
(2) the transaction is mined with status reverted; (3) the mined revert reason (callTracer) equals the expected error;
(4) the receipt has no `FeeCollected` and no `Announcement` log; (5) balances are unchanged. For the 16 ERC-20 cases (15
listed plus the stale-deadline case) the watched balances are payer, stealth, fee recipient and router in the token.
For the 4 native cases the stealth, fee recipient and router native balances are unchanged and the payer's native
balance falls by exactly `gasUsed * effectiveGasPrice` (gas only, no value moved). For the pinned-T2 Expired case the
`eth_call` reason check runs after the pinned block was mined (the latest block timestamp is then >= T2, above the
deadline), because a pre-flight call before it would see the earlier timestamp.

| Case | Expected | Observed |
|---|---|---|
| gross 0 | ZeroAmount | ZeroAmount |
| ORACLE_MAX_GROSS + 1 | Panic(0x11) | Panic(0x11) |
| minNet = net + 1 (ERC-20, native) | SlippageExceeded | same |
| metadata net(g) - 1; net(g + 400) (ERC-20); native net - 1 | InvalidMetadata | same |
| wrong marker, wrong asset, 56-byte metadata | InvalidMetadata | same |
| ephemeral key 32 / 34 bytes, prefix 0x04, 0x00 (ERC-20); prefix 0x05 (native) | InvalidEphemeralKey | same |
| stealth = fee recipient, router, zero | InvalidStealth | same |
| native value 0 | ZeroAmount | same |
| deadline = latest block timestamp - 1 | Expired | Expired |
| deadline = T2 - 1 mined at pinned T2 | Expired | Expired |

Boundary acceptance (not counted as a rejection, counter `boundaryAccepted`): deadline == block.timestamp (pinned T)
succeeds; the test asserts block timestamp == T, payer debit == gross, stealth delta == net and fee delta == fee, as for
every other ERC-20 payment.

## (c), (d), (e) summary

- (c) per part: on-chain fee/net equal `part.fee`/`part.net` and the oracle; sum of stealth credits == `plan.netTotal`
  >= invoiceNet; fee recipient total == `plan.feeTotal`; payer debit == `plan.grossTotal`; `reviewPlan` figures
  (gross, fee, net, overpay, `feeDeltaBase` == oracleFee(gross) - fee, wallet prompts) equal observed; overpay ==
  `plan.overpayNet` <= `snapSlackGross + k - 1`; `oracleCheckPlan(plan, opts)` == [] (also checked at generation).
  All 48 / 192 plans passed (post-merge runs); no deviation found.
- (d) 14 native payments (1, 399, 400, 401, 799, 800, 801, 10^6, 10^15+3, 10^18, 5*10^18+17, 2^70+5, 10^21-1,
  3*10^22+401) plus one native plan executed natively: debit, stealth and fee deltas matched the oracle; `FeeCollected`
  asset is the native sentinel.
- (e) per plan: a random strict subset (1..k-1 parts) paid, then one unpaid part sent at a pinned block timestamp one
  second after its deadline: reverted `Expired`, balances unchanged, stays unpaid. `remainingAfter(plan, paid)`
  `paidGross` == observed debit, `unpaidGross` == `grossTotal` - observed debit, and equals `oracleRemaining`.

## Limits (what this does not show)

Fee-on-transfer and permit/buffer entry points are not covered here (chain-adapters and contracts tests own them).
Only floor-rounded 25 bps fee arithmetic, metadata binding, deadline and slippage sequencing of the listed cases are
verified, on one local anvil with synthetic keys. No claim about mainnet, deployment, privacy or anonymity.
