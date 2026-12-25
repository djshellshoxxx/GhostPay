# OP Mainnet

Config: `packages/chain-adapters/src/config/chains.ts`. Researched 2026-10-21.

| Network | chainId | enabled |
|---|---|---|
| OP Sepolia | 11155420 | true (testnet) |
| OP Mainnet | 10 | false (mainnet gate, see CHECKLIST.md) |

## Verified testnet tokens

| Symbol | Address (EIP-55) | Decimals | Source | Verified |
|---|---|---|---|---|
| USDC | `0x5fd84259d66Cd46123540766Be93DFE6D43130D7` | 6 | https://developers.circle.com/stablecoins/usdc-contract-addresses | 2026-12-24, on the official page and [on chain](EVIDENCE-2026-12-24.md). Repeat before release: the proxy is upgradeable. |

## Not allowlisted (unverified, intentionally omitted)

All mainnet tokens; USDT, DAI, PYUSD, FDUSD, USDe, WETH/wrapped native, WBTC. Addresses must come from the issuer docs (Tether, Sky, PayPal/Paxos, First Digital, Ethena, canonical bridge docs) fetched directly. Mainnet USDC figures seen only in unverified secondary text are NOT used.

## Price feeds

None configured for this chain, so fiat pricing stays disabled there.

## Parameters

Testnet: `finalityDepth` and `getLogsMaxRange` were checked on 2026-12-24 against the network's documentation and at least two providers, see [the evidence](EVIDENCE-2026-12-24.md). Mainnet: `finalityDepth`, `getLogsMaxRange` and `blockTimeMs` are unchecked defaults. Check them the same way before enabling it.
