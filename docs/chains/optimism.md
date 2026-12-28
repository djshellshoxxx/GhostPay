# OP Mainnet

Config: `packages/chain-adapters/src/config/chains.ts`. Researched 2026-10-21.

| Network | chainId | enabled |
|---|---|---|
| OP Sepolia | 11155420 | true (testnet) |
| OP Mainnet | 10 | false (mainnet gate, see CHECKLIST.md) |

## Verified testnet tokens

| Symbol | Address (EIP-55) | Decimals | Source | Verified |
|---|---|---|---|---|
| USDC | `0x5fd84259d66Cd46123540766Be93DFE6D43130D7` | 6 | https://developers.circle.com/stablecoins/usdc-contract-addresses | 2026-10-21, via web-search snippet of the official page only; direct page fetch was blocked by the sandbox proxy. Re-check before release. |

## Not allowlisted (unverified, intentionally omitted)

All mainnet tokens; USDT, DAI, PYUSD, FDUSD, USDe, WETH/wrapped native, WBTC. Addresses must come from the issuer docs (Tether, Sky, PayPal/Paxos, First Digital, Ethena, canonical bridge docs) fetched directly. Mainnet USDC figures seen only in unverified secondary text are NOT used.

## Price feeds

None. Chainlink feed addresses/heartbeats unverified (docs.chain.link unreachable). `FEEDS` stays empty; fiat pricing hard-disabled in the UI.

## Parameters

On OP Sepolia, GhostPay uses a `finalityDepth` of 1,200 blocks and a nominal `blockTimeMs` of 2,000 ms. See the [2026-12-24 testnet depth evidence](EVIDENCE-2026-12-24.md). The `getLogsMaxRange` default of 1,000 blocks remains unverified. Mainnet parameters remain unverified defaults.
