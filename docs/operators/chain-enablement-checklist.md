# Chain enablement checklist

**Do not flip `enabled: true` for a chain** in `packages/chain-adapters/src/config/chains.ts`, add it to a relayer config, set `ALLOW_MAINNET=1`, or ship a manifest for it until every item below is done and recorded in the pull request. Seven testnets are configured for development. Payments stay disabled in an unconfigured Pages build. The [evidence matrix](chain-matrix.md) tracks qualification separately for each network. Mainnets remain disabled. Policy: [ADR-0011](../adr/ADR-LOG.md). Basis: MULTICHAIN_SPEC section 2, audit 01 G-24.

For the seven testnets, `finalityDepth` and `getLogsMaxRange` (1000) rest on [evidence from 2026-12-24](../chains/EVIDENCE-2026-12-24.md). For the mainnets they are **unchecked defaults** and must not be used as they are.

## A. Network facts (verify from primary sources, record links and dates)

- [ ] EIP-155 chain id, name, native symbol, block time and finality model from the network's own documentation (re-check; BNB and Arbitrum timings have changed).
- [ ] `finalityDepth` derived from the network's own finality documentation at its current block time (L2 finality includes L1 settlement; document what "final" means for sellers), and larger than the lag of the `finalized` block sampled from two providers. An upgrade that shortens the block time shortens the wait too: check again after each one.
- [ ] `getLogsMaxRange` measured against at least two intended RPC providers (`scripts/testnet/collect-evidence.mjs collect` for testnets).
- [ ] EIP-1559 behaviour and gas model understood (L2 data fees affect the relayer's `gasUnits` and the gas-buffer maths; Ethereum Sepolia charges several times more gas than the other testnets for new accounts, code and storage).
- [ ] The chain supports the EVM version the contracts target (`cancun`, see `foundry.toml`); confirm with a deployment and the test flow on that chain's testnet, not by assumption.
- [ ] Public ERC-5564 announcer present at the canonical address with the expected runtime code hash (or deployed with the ERC's deterministic salt and verified). Record the hash.
- [ ] If the ERC-6538 registry is used: canonical registry code present.

## B. Contracts

- [ ] Independent audit of the exact commit completed and findings resolved or accepted in writing (mainnets only; this has not happened).
- [ ] Router and sweep relayer deployed from the audited commit ([deployment runbook](deployment-runbook.md)); sources verified; immutables read back.
- [ ] Fee recipient meets the runbook requirements, including **can receive ETH** on this chain and is not blacklisted.
- [ ] Manifest reviewed, authenticated and compiled into the release ([DEPLOYMENT_MANIFEST.md](../DEPLOYMENT_MANIFEST.md)); read-back verification passes against two independent RPC providers.
- [ ] Testnet or fork smoke test of pay, scan, sweep (relayed and direct) recorded with hashes.

## C. Tokens (allowlist in `packages/chain-adapters/src/config/tokens.ts`)

Only addresses verified against the issuer's official documentation may be listed. The nine configured entries use six decimals. Check the [recorded issuer sources](../chains/SOURCES-2026-10-25.md) and repeat the following checks on each deployment.

- [ ] Address from the issuer's official page, checksummed; compared with the on-chain `symbol()`, `decimals()`.
- [ ] Not fee-on-transfer, rebasing, ERC-777-like or upgradeable-with-hook behaviour that the router rejects; test the real token against the router on a fork.
- [ ] Blacklist/pause capability noted (USDC/USDT): the effect on the fee recipient and the stealth addresses is documented (audit D5).
- [ ] `permit` support: ERC-2612 yes/no (DAI-style permit is unsupported; USDT has none). Domain separator read from the token at runtime.
- [ ] Check EIP-3009 authorization support and proxy implementation against each deployment. Record the result even when unsupported.
- [ ] Relayer: token is a USD stable (`usdStable`), since the relayer prices fees with the token fixed at 1.0.

## D. Quotes and oracles (ADR-0012)

The lean beta uses fixed token amounts. The four testnet [feed records](../chains/SOURCES-2026-11-04.md) passed a [live check on 2026-12-24](../chains/EVIDENCE-2026-12-24.md). For any separately authorized quote use, keep the following requirements.

- [ ] Chainlink feed addresses (for example ETH/USD, USDC/USD) taken from docs.chain.link for that chain, with decimals and heartbeat; `maxAgeSeconds` set to the heartbeat plus about 300 seconds, because rounds land up to a minute after it; `description()` compared with the pair; entries added to `FEEDS`.
- [ ] Staleness, zero/negative, round-integrity and decimals checks exercised against the real feed on a fork or testnet.
- [ ] For L2s, verify the sequencer feed on the same chain. Exercise the downtime and recovery grace period checks with the actual feed and configuration. Chainlink publishes no such feed for Base Sepolia; record that gap there instead.

## E. Relayer

- [ ] Operator numbers measured on this chain: `gasUnits` for `sweep` and `sweepWithPermit`, caps, daily budget, `nativeUsdPrice`.
- [ ] Hot key funded, `minBalanceWei` set, alerts wired ([relayer runbook](relayer-runbook.md)).
- [ ] Manifest present in `DEPLOYMENTS_DIR`; `ALLOW_MAINNET=1` only for non-testnets and only after items B.

## F. Client and operations

- [ ] Chain config changed in a reviewed pull request that links the evidence for A-E.
- [ ] Tests updated (chain config, token, manifest fixtures); `npm test` and `npm run build` pass; bundle scan passes.
- [ ] Release notes and the supported-chain matrix updated; user docs ([fees](../user/fees.md), troubleshooting) mention the chain.
- [ ] Rollback: how to disable the chain again in the next release (remove the manifest or set `enabled: false`); remember old builds keep working with the old manifest.
- [ ] Legal/compliance position for that jurisdiction considered (owner action).

## Current development configuration

| Testnet | Chain ID | Gas | Depth in blocks | Tokens | Feed pairs |
| --- | ---: | --- | ---: | --- | --- |
| Ethereum Sepolia | 11155111 | ETH | 128 | USDC, EURC | ETH/USD, USDC/USD |
| Base Sepolia | 84532 | ETH | 10000 | USDC, EURC | ETH/USD, USDC/USD |
| OP Sepolia | 11155420 | ETH | 1200 | USDC | — |
| Arbitrum Sepolia | 421614 | ETH | 14400 | USDC | — |
| Polygon Amoy | 80002 | POL | 128 | USDC | — |
| BNB Smart Chain Testnet | 97 | tBNB | 240 | — | — |
| Avalanche Fuji | 43113 | AVAX | 12 | USDC, EURC | — |

Run `node scripts/check-chain-matrix.mjs --pending-json` after building the libraries for the exact outstanding cells. The strict `--release` command must pass before release. Depths and log ranges are backed by the [evidence of 2026-12-24](../chains/EVIDENCE-2026-12-24.md). Polygon Amoy and Avalanche Fuji have no canonical announcer yet, so no router can be deployed there; BNB testnet, Amoy and Fuji have no canonical registry. A successful local simulation supplies no public-chain readback. First deployment: [Base Sepolia run sheet](chain-base-sepolia-first-deployment.md).

The seven disabled mainnets are Ethereum (1), Base (8453), OP Mainnet (10), Arbitrum One (42161), Polygon PoS (137), BNB Smart Chain (56) and Avalanche C-Chain (43114).
