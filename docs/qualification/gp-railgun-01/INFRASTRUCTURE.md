# GP-RAILGUN-01 external infrastructure and submission options

Covers mission section 8 (broadcaster and external dependency assessment) and acceptance criterion 14 (documented
external infrastructure requirements).

Status: evidence document for the owner. RAILGUN stays dormant, disabled by default and unrouted. Nothing here
approves a service, operator, network or token.
Date: 2026-12-16.

## Basis and conventions

- **Code basis.** Integration head `96f099b3` (branch `nodata/quirky-franklin-vz6apa`). A W6 remediation round is in
  progress in other worktrees. Items marked **open (remediation pending)** may change after it merges.
- **Sources.** Shorthands, upstream versions and W6 citation rules are as in `PRIVACY.md` ("How to read this
  document").
  - `rg:` = `packages/settlement-railgun/src/`, `sp:` = `packages/settlement-provider/src/`.
  - `ev:` = `tools/railgun-qualification/evidence/`, `bev` = `tools/railgun-qualification/browser/evidence/browser-perf.json`.
  - `wl`/`eng`/`sm` = wallet 11.3.5, engine 9.9.1 and shared-models 8.2.3. `wk` = waku-broadcaster-client-web 10.0.1.
  - `sev` = `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`.
- **Unchecked facts** are marked `[UNVERIFIED]`.
- **Owner mission.** "Owner mission 2026-12-16" is the owner's mission text. It is not committed to the repo. Its
  section 5 requires:
  - no GhostPay-operated backend, no GhostPay-operated relayer and no central GhostPay database;
  - static hosting and client-side signing;
  - that "any new trust assumption, external service requirement or architectural exception must be disclosed and
    approved before becoming mandatory";
  - that Private Proofs of Innocence are not circumvented.

## 1. Short answer

**Yes: self-submission can run without a GhostPay-operated backend or relayer.**
- The adapter returns unsigned transactions for the user's own wallet. It never signs or broadcasts
  (`packages/settlement-railgun/README.md:5-8`; `rg:provider.ts:77`).
- Its chain access is read-only (`rg:port.ts:171`).
- It still depends on third-party services that GhostPay does not run:
  - an EVM RPC;
  - a Private POI node on POI chains;
  - the quick-sync indexer, which the wallet SDK hard-wires;
  - the IPFS gateway, which the SDK hard-codes.

  Each of these is a new trust assumption that needs owner approval before it becomes mandatory (section 5).

**The upstream Waku broadcaster would not need a GhostPay service either, but it is not enabled.**
- Relayed submission is `CAPABILITY_UNSUPPORTED` unless the chain is not 31337 *and* a broadcaster port is injected
  (`rg:provider.ts:206`, `:235-236`, `:270`).
- No broadcaster port exists (`tools/railgun-qualification/src/port.mjs:7,44-47`).
- The current interfaces cannot carry the pre-transaction POI data that broadcasters need (`rg:port.ts:116-120`,
  `:167-169`; `rg:provider.ts:72-80`).

**A GhostPay-operated relayer is forbidden** (owner mission section 5). It is listed in section 4 only to record
why.

## 2. External services the SDK and adapter contact

"Host as hard-coded upstream" lists only hosts found in the pinned upstream code. "None" means the integrator must
supply one.

**1. EVM JSON-RPC, adapter `ChainReader`**
- *Host:* none hard-coded. The integrator injects it (`rg:provider.ts:38`). Qualification used loopback anvil, plus
  read-only Sepolia via `https://ethereum-sepolia-rpc.publicnode.com` (`sev` `rpc`).
- *Purpose:* deployment pins, vkey on chain, root and nullifier checks, simulation, receipts.
- *Required?* Required.
- *What it sees:* IP and timing; the public address in self-submission; the merkle root and nullifiers before
  submission in both modes (`rg:verify.ts:55-56`); a full-calldata `eth_call` from the user's address in
  self-submission (`rg:verify.ts:57`); receipt and nullifier lookups (`rg:provider.ts:556-560`).
- *Failure in the adapter:* `CAPABILITY_BLOCKED` / `RPC_UNAVAILABLE` (`rg:chain.ts:65-72`). The journal record goes to
  `failed` (`ev:port-e2e.json` `g.rootHistoryRpcFailure`). `availability()` reports `unavailable`
  (`rg:provider.ts:367-371`).
- *Trust:* honest answers and liveness. The pins are read through the same RPC, so a lying RPC can mislead the
  adapter's checks (inference). The contract still verifies every proof on chain.

**2. EVM JSON-RPC, engine provider (`loadProvider`)**
- *Host:* none at runtime. Public RPC URLs appear only in `wl tests/mocks.test.js`.
- *Purpose:* scanning, gas estimates, populating transactions.
- *Required?* Required.
- *What it sees:* IP, scan ranges from the creation or start block, and gas-estimate calls from the public address.
  What estimates send for unproven transfers is `[UNVERIFIED]`.
- *Failure in the adapter:* `CAPABILITY_BLOCKED` / `WALLET_UNAVAILABLE` (`ev:port-e2e.json` `g.engineRpcFailure`), or
  `SYNC_FAILED` (`rg:provider.ts:446-450`).
- *Trust:* as row 1.

**3. The user's public wallet and its RPC**
- *Host:* chosen by the user.
- *Purpose:* signs and sends `approve`, the shield-key signature, `shield` and (self-submission) `transact`
  (`rg:provider.ts:307-316`).
- *Required?* Required for shields. Required for spends in self-submission.
- *What it sees:* the signed transactions and the signature request.
- *Failure in the adapter:* outside the adapter. A transaction that is never sent stays `submitted` until reconcile.
  W6-04 [CONFIRMED, medium]: **open (remediation pending)**.
- *Trust:* the user's own choice.

**4. Private POI node (aggregator)**
- *Host:* none. `startRailgunEngine(poiNodeURLs?)` defaults to undefined (`sev` `poi.poiNodeUrlDefaultsInSdk`).
  Documented candidates: `https://ppoi.fdi.network` (`docs/qualification/gp-railgun-01/RESEARCH.md:145`, HTTP 200 on
  2026-12-16) and `https://ppoi-agg.horsewithsixlegs.xyz`, a test aggregator whose probe failed
  (`sev` `poi.documentedPublicAggregator`). Which one the docs currently name is `[UNVERIFIED]`.
- *Purpose:* POI status of the user's notes, POI submission, POI merkle proofs.
- *Required?* Required for spends on POI chains (Sepolia launch block 5944700, `sev` `poi.sepoliaPoiLaunchBlock`). Not
  used on 31337 (`ev:local-e2e.json` `egress.poiSentinelRequests` is empty).
- *What it sees:* IP, timing, and batches of all the wallet's blinded commitments plus submitted POIs
  (`wl services/poi/poi-node-request.js:131-140`, `wallet-poi-node-interface.js:131-140`). See `PRIVACY.md` section 6
  (W6 RG-PRIV-01 [CONFIRMED, medium], **open**).
- *Failure in the adapter:* eligibility becomes `unavailable` (`rg:provider.ts:333-339`), then `ELIGIBILITY_NOT_MET`
  (`sp:eligibility.ts:51`). There is no journal record and no transaction (`ev:port-e2e.json`
  `f.cases["v.poiNodeUnreachable"]`). `availability()` reports `degraded` (`rg:provider.ts:377-380`).
- *Trust:* operator liveness and honest list results. The adapter accepts the POI buckets the port reports, and a
  lying port passes (W1c D1, `ev:port-e2e.json` `defects[0]`).

**5. Quick-sync indexer (UTXO events and TXID tree)**
- *Host:* `https://rail-squid.squids.live/squid-railgun-eth-sepolia-v2/graphql` and the `-ethereum`, `-bsc`,
  `-polygon` and `-arbitrum` variants (`wl services/railgun/quick-sync/V2/graphql/index.js:108-148`;
  `railgun-txids/graphql/index.js:108-148`). Base: `https://base-indexer.railgun.org/graphql`
  (`wl quick-sync/V2/quick-sync-events-rainder-v2.js:13`). Wired at engine start (`wl services/railgun/core/init.js:90`).
- *Purpose:* fast event sync; TXID tree for POI.
- *Required?* Used by default. `RESEARCH.md:179` says the fallback is a full RPC log scan `[UNVERIFIED: not tested]`.
  Not used on 31337: Hardhat has no source (`tools/railgun-qualification/src/engine.mjs:165`).
- *What it sees:* IP, chain, query start block and timing (`wl quick-sync-events-graph-v2.js:44-61`). No viewing keys.
- *Failure in the adapter:* not modelled. The adapter does not declare the indexer (W6 RG-PRIV-01 (b), **open**).
  An engine sync error surfaces as `SYNC_FAILED` (`rg:provider.ts:446-450`) `[UNVERIFIED for indexer outages]`.
- *Trust:* availability. Whether the engine checks indexer data against on-chain roots is `[UNVERIFIED]`.

**6. IPFS circuit-file gateway**
- *Host:* `https://ipfs-lb.com`, transaction root `QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU`, POI root
  `QmZ2MyM6TKxffkv6stuo2hFwmUfs3q4xgMYN164Sje8new` (`wl services/artifacts/artifact-util.js:9-11`).
- *Purpose:* downloads zkey, wasm and vkey for each circuit shape just in time (`wl init.js:90`).
- *Required?* Required for the first proof of each shape on each device. After that the cache is used
  (`wl artifact-downloader.js:41-42`).
- *What it sees:* IP, timing just before proving, and the circuit shape in the URL. Evidence:
  `ev:local-e2e-run1-clean-cache.json` `egress.artifactDownloads` (6 files, 10,082,188 B).
- *Failure in the adapter:* proving fails, giving `PROOF_GENERATION_FAILED` with the journal at `failed`
  (`rg:provider.ts:466-472`); or `port.artifacts()` throws, giving `WALLET_UNAVAILABLE` (`rg:verify.ts:27-31`).
  `[UNVERIFIED: no gateway-outage test]`.
- *Trust:* integrity. zkey and wasm hashes come from the npm tarball (`wl artifact-hash.js`). The vkey is not checked
  upstream (`:39-40`), and cached files are not re-hashed. The adapter pins the vkey and compares it with the on-chain
  key (`rg:verify.ts:34-37`). It compares zkey and wasm hashes only as the port reports them (`rg:verify.ts:33`;
  W6S-06 [PLAUSIBLE, low], **open**).

**7. Waku DNS discovery**
- *Host:* `enrtree://...@discovery.rootedinprivacy.com` (`wk dist/models/constants.js:29`, used in
  `models/broadcaster-config.js:79`).
- *Purpose:* peer discovery for the Waku client.
- *Required?* Relayed submission only. Not enabled.
- *What it sees:* DNS lookups.
- *Failure in the adapter:* not reached. The adapter never starts Waku; an integration would (W6-02 verdict).
- *Trust:* availability.

**8. Waku service nodes**
- *Host:* `relay-a.rootedinprivacy.com`, `relay-b.rootedinprivacy.com` and `client-edge.rootedinprivacy.com`, port
  8000 over wss (`wk constants.js:31-33`).
- *Purpose:* light-push of the encrypted transaction (`wk waku/waku-broadcaster-waku-core-base.js:135`) and filter
  subscriptions (`waku/waku-observers.js:136,153`).
- *Required?* Relayed submission only. Not enabled.
- *What it sees:* IP, content topic and timing (W6 RG-DOC-01 [CONFIRMED]).
- *Failure in the adapter:* not reached.
- *Trust:* availability. Operator identity `[UNVERIFIED]`.

**9. Broadcasters (third-party EOAs on Waku)**
- *Host:* dynamic, found through fee topics. The upstream client picks the lowest advertised fee
  (`RESEARCH.md:155,159`).
- *Purpose:* signs and pays the outer `transact` in exchange for a private fee note.
- *Required?* Relayed submission only. Not enabled.
- *What it sees:* the decrypted calldata, chain, fee id and pre-transaction POIs
  (`wk dist/transact/broadcaster-transaction.js:77-90`), plus the fee note and timing.
- *Failure in the adapter:* no port gives `CAPABILITY_UNSUPPORTED`, with zero port calls (`ev:port-e2e.json`
  `g["relayed.noBroadcaster"]`). A quote failure gives `BROADCASTER_UNAVAILABLE` (`rg:provider.ts:280-281`). That
  branch is unreachable on 31337 and untested (`ev:port-e2e.json` `g.note`). There is never a fallback to
  self-submission (`rg:provider.ts:47`).
- *Trust:* liveness and a fair fee. The broadcaster holds no custody and cannot change proof-bound fields
  (`fx Globals.sol:57-67`), but it can delay or refuse.

**10. GhostPay static host**
- *Host:* whoever serves the GhostPay files.
- *Purpose:* would serve the app and any RAILGUN bundle.
- *Required?* Not used by RAILGUN today. No GhostPay build imports it
  (`apps/web/src/features/future/railgun-settlement/dormant.test.ts:27-56`).
- *What it sees:* page and asset requests.
- *Failure in the adapter:* n/a.
- *Trust:* serves untampered code. Same-origin script could read the engine database (`PRIVACY.md` section 3).

**GhostPay-operated?** Rows 1-9: **never**. Row 10 is the GhostPay static host; it serves files only and is not a
backend.

Not contacted at runtime:
- The V3 quick-sync URL `api.thegraph.com/.../railgun-v3-mumbai` (`wl quick-sync/V3/graphql/index.js:101`), because
  `supportsV3` is false on Sepolia (`sev` `poi.supportsV3ByNetwork`).
- The npm registry, which is used only to install the harness.
- PPOI list providers. Only a description string names Chainalysis (`sm models/proof-of-innocence.js:37-44`); no
  client call to a list provider was found.

Every hostname above is also visible to the DNS resolver in use.

## 3. Dependencies per configuration

| Configuration | External services contacted | Evidence |
|---|---|---|
| C1 self-submission (POI chain, for example the Sepolia candidate) | Rows 1-6 | Built for this mode. Never run on Sepolia: nothing was broadcast (`packages/settlement-railgun/README.md:204-206`) |
| C2 upstream Waku broadcaster | Rows 1-2 and 4-9. Shields still need row 3 (`rg:provider.ts:224`) | NOT enabled, not tested (`packages/settlement-railgun/README.md:207`) |
| C3 local anvil 31337 | Loopback anvil instead of rows 1-3. Row 6 only on a cold cache (Node harness) or from a local mirror (browser harness, `bev runs.baseline.egress`). No POI node, indexer, Waku or broadcaster | `ev:local-e2e.json` `egress`; `ev:port-e2e.json` `egress` (`engineRpc`: "loopback fault proxy -> anvil only"; `poiSentinelRequests`: []) |

## 4. Submission options compared

| Dimension | Self-submission via the user's public wallet | External upstream Waku broadcaster (described, NOT enabled) | GhostPay-operated relayer (FORBIDDEN) |
|---|---|---|---|
| Status in the adapter at `96f099b3` | Implemented. Local E2E passed 57/57 checks (`ev:port-e2e.json` `summary`); the browser flow was verified on chain (`bev summary.baseline.sdkFlowOnChainVerified`) | `CAPABILITY_UNSUPPORTED`. No broadcaster port. The interfaces lack pre-transaction POI data (section 1) | Not built. Forbidden by owner mission section 5 |
| Required external services | RPC, the user's wallet, a POI node on POI chains, the quick-sync indexer (default), the IPFS gateway (first proof per shape) | All of the self-submission services, plus Waku discovery, Waku service nodes and at least one broadcaster for the chain and token | Would add a GhostPay backend |
| User-controlled signing | Yes. The user's wallet signs every EVM transaction. 0zk keys stay in the engine port (`rg:port.ts:24-26`). The adapter never signs (`packages/settlement-railgun/README.md:5-7`) | The proof and notes are made on the device. The broadcaster signs the outer EVM transaction. Shields are still signed by the user | The outer transaction would be signed by a GhostPay hot key |
| Infrastructure ownership | Third parties: RPC, POI and indexer operators, the IPFS gateway. None GhostPay | Third parties, plus the Waku service-node operator (`rootedinprivacy.com`, identity `[UNVERIFIED]`) and community broadcasters | GhostPay |
| Submission requirements | A public wallet holding native gas. Spendable (POI-valid) private balance on POI chains. Shields need `approve(proxy, exact amount)` and a shield-key signature (`rg:provider.ts:307-311`) | Spendable balance covering amount plus broadcaster fee (`rg:provider.ts:456`). Pre-transaction POIs (`wl tx-generator.js:112-113`; `wk broadcaster-transaction.js:89`). `minGasPrice` from the quote (`rg:provider.ts:463`, `:479`) | n/a |
| Fees | Gas paid by the public wallet, disclosed as a bounded value (`rg:provider.ts:299-300`). Shield and unshield protocol fee 25 bps on Sepolia (`sev` `deployment.proxy.viaProxy.shieldFee`, `.unshieldFee`; same on local, `ev:local-e2e.json` `deployment.fees`). No transfer fee (`rg:provider.ts:112`, `:297`). GhostPay service fee exactly 0, "not applied (D5 open)" (`rg:provider.ts:302`, `:321`) | Broadcaster fee as a private note in the settlement token (`wl tx-generator.js:100-105`). Capped at `maxBroadcasterFeeBps` (default 100 bps, `rg:provider.ts:199`, `:283`) and disclosed exactly (`rg:provider.ts:301`). The user pays no network gas (`rg:provider.ts:300`). Protocol and GhostPay fees as for self-submission | Would make GhostPay a gas sponsor or fee recipient |
| Availability dependencies | RPC; POI node (unreachable means spends are refused); indexer (default); IPFS gateway (first proof per shape) | Everything self-submission needs, plus Waku reachability and a live broadcaster for the chain and token. Sepolia coverage is `[UNVERIFIED]` (`RESEARCH.md:170`) | GhostPay uptime |
| Metadata disclosure | The public wallet is `msg.sender` of every operation. The RPC sees nullifiers before submission and the simulation. The POI node, indexer and IPFS gateway see IP and timing, and the POI node sees blinded commitments (`PRIVACY.md` sections 2, 4, 6) | Shields still show the public wallet. For spends, `msg.sender` is the broadcaster. That is not an unlinkability guarantee: amount and timing correlation remain (`rg:provider.ts:128`). Service nodes see IP, topic and timing. The broadcaster sees calldata, fee and timing. The RPC still sees nullifiers before submission (`rg:verify.ts:55-56`) | GhostPay would see IP, calldata and timing |
| Trust assumptions | RPC honesty and liveness; POI node operator and list; indexer; IPFS integrity (hashes from the npm tarball, vkey pinned by the adapter); npm tarball provenance (published versions are ahead of public git, `RESEARCH.md:14`) | Those, plus broadcaster liveness and fee honesty (no custody; proof-bound fields cannot change) and the Waku operators | Trust GhostPay as an operator |
| Protocol integrity requirements | Unchanged upstream contracts. The adapter verifies the proof, vkey, root and nullifiers and simulates from the submitter (`rg:verify.ts:24-60`). POI is enforced by the engine's Spendable bucket, not by the contract (`PRIVACY.md` section 8). No pre-transaction POIs (`wl tx-generator.js:112-113`) | Unchanged upstream contracts. Broadcasters check POI before relaying (`RESEARCH.md:149`, docs). No simulation from the user in this mode (`rg:provider.ts:487`) | Custom relayer logic; excluded |
| Compatible with GhostPay restrictions | Yes on signing, custody, static hosting and backend. Needs approval for new egress and CSP changes (section 5) | No GhostPay service, so compatible in principle. Needs the same approvals plus third-party broadcasters, an adapter change, and an untested network path (Tor untested, `bev notTested.torBrowser`) | **Incompatible**: "No GhostPay-operated relayer" and "No GhostPay-operated backend" (owner mission section 5). GhostPay's existing `apps/relayer` is a sweep gas-sponsorship relay (`apps/relayer/README.md:1-5`). Using it for RAILGUN would be this forbidden option |

## 5. Conflicts and new trust assumptions that need owner approval

### 5.1 Conflicts with existing owner decisions and repo rules (architectural blockers)

These block activation in every configuration. None of them blocks the dormant code.

| Conflict | Sources |
|---|---|
| D1: "block activation pending independently verified BN254 security resolution". Every configuration uses BN254 Groth16 | GP-CS-001 rev3 (commit `0799da94`); `BN254.md` |
| The owner scope note of 2026-12-15 says "RAILGUN is deferred", while the 2026-12-16 mission asks for dormant RAILGUN work. The owner must ratify which governs | open PR #1008; coordinator record |
| GhostPay web rule "no telemetry, remote fonts, third-party scripts or new egress". Every RAILGUN configuration adds egress to the POI node, indexer and IPFS gateway, and C2 adds Waku too | `.claude/skills/ghostpay-security-invariants/SKILL.md:24-25` |
| The production CSP blocks the SDK. It needs `'wasm-unsafe-eval'` and `worker-src blob:` | `apps/web/index.html:13`; `apps/web/public/_headers:5`; `bev cspScenarios`, `summary.ghostpayCsp*` |
| The rule against posting secrets to workers conflicts with snarkjs multi-thread proving | `SKILL.md:22-23`; `PRIVACY.md` section 1 |
| EP-VAULT-1 conflicts with upstream plaintext note storage (W6 RG-PRIV-02, **open**) | `docs/remote/privacy-specs/external-pools.md:234`; `PRIVACY.md` section 3 |
| Licence gate D7: GPL-3.0 prover stack and unlicensed circuits. This limits shipping the SDK and rules out self-hosting circuit files instead of using the IPFS gateway without counsel | `RESEARCH.md` section 12 |
| PPOI must not be circumvented, so a POI node is mandatory for spends on POI chains | owner mission section 5 |

### 5.2 New trust assumptions (approval needed before any becomes mandatory)

| # | Assumption | Needed by | State at `96f099b3` | Decision needed |
|---|---|---|---|---|
| T1 | An EVM RPC operator sees IP-linked, transaction-specific reads before submission | C1, C2 | Injected by the integrator; no default. Not listed in the adapter's RPC disclosure (`rg:provider.ts:121`) | Who runs the RPC (user-supplied or a named provider), and how it is disclosed |
| T2 | A Private POI node operator decides spend eligibility and receives the wallet's blinded commitments | C1, C2 on POI chains | No SDK default. Sepolia probe failed. The disclosure understates what the node sees (W6 RG-PRIV-01, **open**). The adapter trusts port-reported buckets (W1c D1, **open**) | Which node; whether "POI trusts the port" is acceptable |
| T3 | PPOI list provider ("Chainalysis OFAC Sanctions API") | C1, C2 on POI chains | Fixed in `sm models/proof-of-innocence.js:37-44` | Accept the list as an eligibility rule |
| T4 | The quick-sync indexer `rail-squid.squids.live` (and `base-indexer.railgun.org`) | C1, C2 | Hard-wired by `wl init.js:90`. Not declared by the adapter (W6 RG-PRIV-01, **open**) | Accept and disclose, or require a configuration without it. Whether that is possible without patching upstream is `[UNVERIFIED]` |
| T5 | The IPFS gateway `ipfs-lb.com`, with circuit-file hashes trusted from the npm tarball | All configurations (first proof per shape) | Hard-coded. vkey pinned by the adapter; zkey and wasm hashes are port-reported (W6S-06, **open**) | Accept the gateway, or self-host the files (needs D7/licence counsel) |
| T6 | Waku service nodes (`rootedinprivacy.com`) and third-party broadcasters | C2 only | Not enabled | Only if relayed submission is ever proposed |
| T7 | RAILGUN contract governance: the owner can change fees (up to 50%), vkeys and the implementation between quote and inclusion | All configurations | Pins re-checked only before returning the transaction. The fee is disclosed as `exact`. W6-CRYPTO-04 [CONFIRMED, low], **open**. Sepolia owner and admin: `sev` `deployment.proxy.viaProxy.owner`, `deployment.proxy.admin` | Accept the governance trust, or require a reconcile check of the emitted fee |
| T8 | npm tarballs as the audit unit (published versions cannot be matched to public git) | All configurations | Pinned in the harness lockfile only | Accept tarball-hash provenance |
| T9 | The source of the owner approval record (unauthenticated plain data) | Any activation | `sp:activation.ts:6-9`; W6S-10 [PLAUSIBLE, info], **open** | Bind approvals to the release-signed manifest |
| T10 | Static-host code integrity now also protects plaintext note history in the browser | Any shipped build | No build ships RAILGUN | Accept this larger static-host trust only after the encrypted engine-storage fix (W6 RG-PRIV-02) is in place |

## 6. Not verified

- Live behaviour of any POI node, the quick-sync indexer, Waku or a broadcaster. Everything above comes from reading
  source and docs, or from local runs.
- Whether the engine falls back to RPC log scans when the indexer is down, and whether it checks indexer data
  against on-chain roots.
- Which POI aggregator the current upstream docs name. Liveness of a Sepolia POI node and of Sepolia broadcasters.
- Operator identity of `rootedinprivacy.com` and `ipfs-lb.com`. Whether broadcasters see the user's IP.
- Gateway-outage and indexer-outage behaviour of the adapter. Gas-estimate request contents.
- Any run on Sepolia or another public chain. None was made, by design.
