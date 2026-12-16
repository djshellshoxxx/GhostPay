TASK: GP-RAILGUN-01 upstream RAILGUN research worker
SCOPE: wrote only /home/user/ghostpay/docs/qualification/gp-railgun-01/RESEARCH.md (about 330 lines). Scratch files are in the scratchpad dir. Nothing else was edited.
RESULT: RESEARCH.md covers all 13 items plus a "Facts I could not verify" list. Facts are cited by URL, npm version or commit.
EVIDENCE: I read these directly:
- npm view and npm pack of wallet 11.3.5, engine 9.9.1, shared-models 8.2.3 and waku-broadcaster-client-web 10.0.1
- NETWORK_CONFIG, loaded from the published shared-models 8.2.3 file
- wallet source: artifact-util.js, artifact-hash.js, tx-generator.js and the quick-sync endpoints
- docs.railgun.org wiki and developer-guide .md pages
- raw.githubusercontent.com LICENSE and package.json files
- GitHub MCP list_commits and search_issues
- a read-only eth_getCode call on Sepolia
- EIP and CFRG draft pages
`gh api` returned 403 for every Railgun repo, so I used the GitHub MCP tools and raw.githubusercontent.com instead. I ran no tests, so there are no pass/fail counts.
FINDINGS (severity):
- HIGH (provenance): public GitHub default branches are behind npm. wallet main is 10.9.0 (npm 11.3.5), engine main is 9.6.0 (npm 9.9.1), shared-models main last changed 2026-05-12, and the waku-broadcaster-client repo main is 9.1.1 (npm 10.0.1). The npm tarballs for the pinned versions cannot be matched to a public git commit.
- HIGH (licence): all circuit repos state "No License is provided for any party under any circumstances". The contract repo is UNLICENSED, with 38 of its 39 SPDX-tagged files UNLICENSED. engine depends on @railgun-community/circomlibjs 0.0.8, which is GPL-3.0. The wallet package does not depend on snarkjs (GPL-3.0); the integrator supplies it.
- HIGH (audits): I could not retrieve any audit report, advisory list or bounty page. Docs, railgun.org (client-rendered, no extractable text), the contract repo tree and the GitHub MCP issue searches gave nothing. No "audited" claim is possible.
- BN254: Snark.sol in the contract repo at 36bcf5ed uses the BN254 prime and precompiles 6, 7 and 8. I found no non-BN254 circuit, V3 or PPOI reference and no announced migration. The D1 gate stays open.
- Sepolia: the config lists a proxy, relay-adapt and registry. All 11155111 fields (proxy, relay-adapt, deployment block 5784866, POI launch 5944700, supportsV3 false, isDevOnly and isTestnet true) are in the doc. eth_getCode shows code at the proxy 0xeCFC...3fea and the relay adapt 0x7e3d...214D. No RAILGUN-documented Sepolia stablecoin exists in shared-models, wallet, engine or the docs. Only wrapped ETH, 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14, is configured.
- Self-submission (sendWithPublicWallet=true): the SDK emits no broadcaster fee output and generates no pre-transaction POIs (tx-generator.js:100-112). Whether such a transaction still needs POI-Valid inputs is unverified.
- Artifact hash validation: SHA-256 is checked for zkey, wasm and dat against hashes embedded in the npm package. vkey.json is not hash-checked.
- Smaller items: POI launchTimestamp values in shared-models look wrong (Ethereum 1383760800, Polygon 0). curve25519-scalarmult-wasm was last published 2023-07-10. The default PPOI node in the docs is https://ppoi.fdi.network, which returned HTTP 200.
UNVERIFIED: see the "Facts I could not verify" section of the file. In brief: audits and advisories, issue counts, production and testnet PPOI nodes, Tor and worker behaviour, the literal "about 100-bit" wording in the CFRG draft (the draft does name BN_SNARK1 and the exTNFS attack), V3 and PPOI circuit curves, Sepolia admin and verifier state, whether the engine 9.9.1 tarball contains the mnemonic-password supply change, and the licence of deployments and quickstart.
BLOCKERS: gh api is 403 for the Railgun orgs. GitHub MCP gave only commit and search results.
OWNER DECISIONS NEEDED: none by me. The licence gate (D7), the BN254 gate (D1) and any Sepolia test-token choice remain open for the owner.
FILES CHANGED: /home/user/ghostpay/docs/qualification/gp-railgun-01/RESEARCH.md (new)