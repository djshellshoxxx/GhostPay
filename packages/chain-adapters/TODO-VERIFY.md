# TODO-VERIFY

Verification follow-ups for the configured chain adapters. The testnet items were checked on 2026-12-24;
results, sources and limits are in `docs/chains/EVIDENCE-2026-12-24.md`. Source-backed configuration and
live deployment/provider qualification are separate. The dated retrieval attempt below
is retained as historical evidence; current token and feed inventories follow.

## Token addresses (`src/config/tokens.ts`)

`src/config/tokens.ts` contains nine testnet entries: USDC on Ethereum Sepolia, Base Sepolia,
OP Sepolia, Arbitrum Sepolia, Polygon Amoy and Avalanche Fuji; EURC on Ethereum Sepolia,
Base Sepolia and Avalanche Fuji. All nine entries use six decimals. Recorded issuer-owned
source evidence is in `docs/chains/SOURCES-2026-10-25.md` (token section). On 2026-12-24 all nine matched
Circle's pages and were read back as FiatTokenV2_2 proxies with ERC-2612 permit, EIP-3009 and a blacklist.
The proxies are upgradeable: repeat the readback before a release. No mainnet token is listed.

NOT listed, to be verified from official issuer documentation:

- USDC native: Ethereum, Base, OP Mainnet, Arbitrum One, Polygon PoS, Avalanche C-Chain, BNB Smart Chain (and
  whether Circle issues native USDC on BNB at all).
- USDT (Tether): every chain, including decimals (6 vs 18 on BNB) and the absence of ERC-2612 (`permit: false`).
- DAI (MakerDAO/Sky): every chain; DAI-style permit is unsupported by the sweep relayer, so `permit: false`.
- WETH / wrapped native (WPOL, WBNB, WAVAX): every chain.
- Testnet USDT/DAI/WETH on Sepolia and Base Sepolia.

## Historical retrieval attempt — 2026-10-21 (G-03)

This paragraph records the configuration and network limitation at that time. Its two-token
and empty-feed statements are superseded by the current inventories above and below.

Tried to verify Sepolia and Base Sepolia USDC and Chainlink feed addresses from official sources. `docs.chain.link`, `developers.circle.com` and
`reference-data-directory.vercel.app` are blocked by the sandbox proxy (HTTP 403 on CONNECT; WebFetch: host not resolvable). `raw.githubusercontent.com` is reachable and
the official `smartcontractkit/documentation` repo was read (`src/content/data-feeds/getting-started.mdx`, `using-data-feeds.mdx`), but it only mentions the Sepolia BTC / USD
proxy (`0x1b44F3514812d835EB1BDB0acB33d3fA3351Ee43`) in prose; the ETH / USD and USDC / USD feeds the app needs are not in any reachable official file. Nothing was
added to `FEEDS`. The two USDC addresses in `tokens.ts` stay as listed above (taken earlier from search snippets of Circle's page, still to be re-checked). Because `FEEDS`
is empty the web app does not offer "Fiat price" on any chain (`hasFeedsForChain`).

## Chainlink feeds (`src/quote.ts`)

`FEEDS` contains four testnet entries: ETH/USD and USDC/USD on Ethereum Sepolia and Base Sepolia.
Proxy addresses, decimals and heartbeat metadata are recorded in the superseding saved-primary-evidence
section of `docs/chains/SOURCES-2026-11-04.md`; that section also records saved source hashes.
Mainnet feeds and other pairs remain absent. Pair, decimals and round freshness were read live on 2026-12-24.
That does not prove later freshness or replace the explicit `maxAgeSeconds` check applied by `readPrice` callers.
Rounds land up to a minute after the heartbeat, so set the limit to the heartbeat plus about 300 seconds. Open:

- The web app uses the invoice's quote lifetime as the limit (`apps/web/src/lib/pay.ts`), not the feed's heartbeat.
- The relayer documentation suggests 300 seconds. Over one week that refused ETH/USD about 90% of the time on Ethereum
  Sepolia and 38% on Base Sepolia.
- `readPrice` does not compare `description()` with the configured pair.
- Base Sepolia has no official sequencer uptime feed.

## Chain parameters (`src/config/chains.ts`)

Testnets: `finalityDepth` follows each network's finality documentation, `getLogsMaxRange` (1000) was served by at least
two operators per chain, and `blockTimeMs` was measured. Sources and derivations: `config/evidence-sources.json`.
Mainnets: all three are unchecked defaults, and some are known to be out of date (Base Mainnet has produced a block every
200 ms since 2026-11-05, so 100 blocks are 20 seconds there). Open:

- A depth is a stand-in for the `finalized` tag. Arbitrum's documentation advises against a fixed depth. Reading the tag
  would need a scanner and relayer change.
- Arbitrum Sepolia makes 4 blocks per second on an average day and up to 8 under load. 14400 blocks are 30 minutes at full
  speed and about an hour otherwise.
- The relayer and the web app also use `finalityDepth` as the tolerated distance between two providers. That distance is
  now 26 to 63 minutes on Ethereum Sepolia and the rollups, and needs its own, smaller limit. Until then:
  - A scan with a second RPC that is stuck says "Finished" without the lag note (`apps/web/src/lib/scanClient.ts`).
  - The relayer accepts a provider that is that far behind (`apps/relayer/src/sourceChecks.ts`).
  - A start block that far above the head is accepted and saved as a checkpoint (`src/logs.ts`).
- The scanner reads the last `finalityDepth` blocks again on every run. Announcement spam in that window can delay when a
  payment is first shown (25 minutes with 10 foreign announcements per block in a simulation). Nothing is lost.

## Not verified

- Runtime code hashes of the canonical ERC-5564 announcer (`0x55649E01B5Df198D18D95b5cc5051630cfD45564`) and ERC-6538
  registry (`0x6538E6bf4B0eBd30A8Ea093027Ac2422ce5d6538`) are recorded in `config/matrix.json` where the contract exists.
  The announcer does not exist on Polygon Amoy and Avalanche Fuji; the registry does not exist on those two and on BNB
  testnet. The runtime checks still do not compare the hashes: the announcer check requires the canonical address and
  nonempty code; registry checks require code and, in `verifyRegistry`, the expected entry-type-hash response. This is
  separate from `verifyDeployment`: Router and SweepRelayer hashes (plus the configured policy
  factory) must match the supplied manifest, and router fee/recipient/announcer readback must agree.
  Manifest authenticity and live provider/deployment qualification remain separate requirements.
- This checklist does not establish current public-network or provider qualification.
  `router.anvil.test.ts` exercises the compiled router on a local Anvil chain; that evidence
  does not qualify a public deployment.
