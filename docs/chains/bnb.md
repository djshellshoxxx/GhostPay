# BNB Smart Chain

Config: `packages/chain-adapters/src/config/chains.ts`. Researched 2026-10-21.

| Network | chainId | enabled |
|---|---|---|
| BNB Smart Chain Testnet | 97 | true (testnet) |
| BNB Smart Chain | 56 | false (mainnet gate, see CHECKLIST.md) |

## Verified testnet tokens

None. Circle does not list USDC/EURC for this chain in anything verified; no token is allowlisted.

## Not allowlisted (unverified, intentionally omitted)

All mainnet tokens; USDT, DAI, PYUSD, FDUSD, USDe, WETH/wrapped native, WBTC. Addresses must come from the issuer docs (Tether, Sky, PayPal/Paxos, First Digital, Ethena, canonical bridge docs) fetched directly. Mainnet USDC figures seen only in unverified secondary text are NOT used.

## Price feeds

None configured for this chain, so fiat pricing stays disabled there.

## Parameters

Testnet: `finalityDepth` and `getLogsMaxRange` were checked on 2026-12-24 against the network's documentation and at least two providers, see [the evidence](EVIDENCE-2026-12-24.md). Mainnet: `finalityDepth`, `getLogsMaxRange` and `blockTimeMs` are unchecked defaults. Check them the same way before enabling it.
