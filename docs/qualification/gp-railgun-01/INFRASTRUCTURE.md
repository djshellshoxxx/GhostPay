# GP-RAILGUN-01 external infrastructure and submission options

Covers mission section 8 (broadcaster and external dependency assessment) and acceptance criterion 14 (documented
external infrastructure requirements).

Status: evidence document for the owner. RAILGUN stays dormant, disabled by default and unrouted. Nothing here
approves a service, operator, network or token.
Date: 2026-12-16.

## Basis and conventions

- **Code basis.** Integration head `6867d3e1` (branch `nodata/quirky-franklin-vz6apa`), which contains remediation
  round 1 (R1, merge `48938cc4`). The previous version of this file described the pre-R1 head `96f099b3`. Status words
  (**FIXED**, **ACCEPTED-RESIDUAL** with an `R1-*` id, **open**), test-count rules and the R1 commit list are as in
  `PRIVACY.md` ("How to read this document"). The only runs on `6867d3e1` itself are CI on its merge ref `bc9244a`
  (49 check runs: 45 success, 3 skipped, 1 neutral, 0 failure; settlement-provider 164/164, settlement-railgun 354/354,
  apps/web unit suite passed; `EVIDENCE.md` section 3.6). The harness E2E was not run on it.
- **Sources.** Shorthands, upstream versions and W6 citation rules are as in `PRIVACY.md` ("How to read this
  document").
  - `rg:` = `packages/settlement-railgun/src/`, `sp:` = `packages/settlement-provider/src/`.
  - `ev:` = `tools/railgun-qualification/evidence/`, `bev` = `tools/railgun-qualification/browser/evidence/browser-perf.json`.
  - `wl`/`eng`/`sm` = wallet 11.3.5, engine 9.9.1 and shared-models 8.2.3. `wk` = waku-broadcaster-client-web 10.0.1.
  - `sev` = `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`.
  - `rep:` = `docs/qualification/gp-railgun-01/sources/reports/` (R1 worker reports).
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
  (`packages/settlement-railgun/README.md:6-8`; `rg:provider.ts:146`; `rg:port.ts:24-26`).
- Its chain access is read-only (`rg:port.ts:229-234`).
- It still depends on third-party services that GhostPay does not run:
  - an EVM RPC;
  - a Private POI node on POI chains;
  - the quick-sync indexer, which the wallet SDK hard-wires;
  - the IPFS gateway, which the SDK hard-codes.

  Each of these is a new trust assumption that needs owner approval before it becomes mandatory (section 5). Since R1
  the adapter names all four in its capabilities and guarantees (`rg:disclosures.ts:17-19`, `:51-55`;
  `rg:provider.ts:363-376`; W6 RG-PRIV-01 FIXED, `55d08397`).

**The upstream Waku broadcaster would not need a GhostPay service either, but it is not enabled.**
- Relayed submission is `CAPABILITY_UNSUPPORTED` unless the chain is not 31337 *and* a broadcaster port is injected
  (`rg:provider.ts:350`, `:380-381`, `:391`, `:425`).
- No broadcaster port exists (`tools/railgun-qualification/src/port.mjs:8`, `:74-77`, `:302`).
- The current interfaces cannot carry the pre-transaction POI data that broadcasters need (`rg:port.ts:116-120`,
  `:199-201`; `rg:provider.ts:141-150`).

**A GhostPay-operated relayer is forbidden** (owner mission section 5). It is listed in section 4 only to record
why.

## 2. External services the SDK and adapter contact

"Host as hard-coded upstream" lists only hosts found in the pinned upstream code. "None" means the integrator must
supply one.

**1. EVM JSON-RPC, adapter `ChainReader`**
- *Host:* none hard-coded. The integrator injects it (`rg:provider.ts:90`). Qualification used loopback anvil, plus
  read-only Sepolia via `https://ethereum-sepolia-rpc.publicnode.com` (`sev` `egress.rpc`).
- *Purpose:* deployment pins and token decimals (`rg:deployment.ts:184-212`), vkey on chain, root and nullifier checks,
  gas estimate and simulation from the submitter, receipts, transactions by hash and `Shield` logs (`rg:port.ts:229-247`).
- *Required?* Required.
- *What it sees:*
  - IP and timing, and the public address in self-submission;
  - the merkle root and nullifiers before submission, in both modes (`rg:verify.ts:62-65`);
  - in self-submission, a full-calldata `eth_estimateGas` and `eth_call` from the user's address
    (`rg:provider.ts:640-646`; `rg:verify.ts:66-68`);
  - receipt, transaction, log and nullifier lookups in reconcile and abandon (`rg:provider.ts:859-902`, `:931`,
    `:959`, `:990-1003`).
- *Failure in the adapter:*
  - `DEPENDENCY_UNAVAILABLE` / `RPC_UNAVAILABLE` (`rg:errors.ts:37`; `rg:chain.ts:65-73`). Pre-R1 this was
    `CAPABILITY_BLOCKED`; W3-D7 is closed in R1 (`packages/settlement-railgun/DEVIATIONS.md:13`).
  - The journal record goes to `failed` (`ev:port-e2e.json` `g.rootHistoryRpcFailure`).
  - `availability()` reports `unavailable` (`rg:provider.ts:537-542`).
- *Trust:* honest answers and liveness. The pins are read through the same RPC, so a lying RPC can mislead the
  adapter's checks (inference). The contract still verifies every proof on chain.

**2. EVM JSON-RPC, engine provider (`loadProvider`)**
- *Host:* none at runtime. Public RPC URLs appear only in `wl tests/mocks.test.js`.
- *Purpose:* scanning, gas estimates, populating transactions.
- *Required?* Required.
- *What it sees:* IP, scan ranges from the creation or start block, and gas-estimate calls from the public address.
  What estimates send for unproven transfers is `[UNVERIFIED]`.
- *Failure in the adapter:*
  - `DEPENDENCY_UNAVAILABLE` / `WALLET_UNAVAILABLE` (`ev:port-e2e.json` `g.engineRpcFailure`), or `SYNC_FAILED`
    (`rg:provider.ts:778-783`).
  - A port call that hangs is stopped by the watchdog: `PORT_TIMEOUT`, `DEPENDENCY_UNAVAILABLE`
    (`rg:provider.ts:82`; `rg:errors.ts:42`). W5 watchdog extra: FIXED, `55d08397` (`rep:r1-b.md`).
- *Trust:* as row 1.

**3. The user's public wallet and its RPC**
- *Host:* chosen by the user.
- *Purpose:* signs and sends `approve`, the shield-key signature, `shield` and (self-submission) `transact`
  (`rg:provider.ts:464-473`).
- *Required?* Required for shields. Required for spends in self-submission.
- *What it sees:* the signed transactions and the signature request.
- *Failure in the adapter:* outside the adapter. A transaction that is never sent stays `submitted` until reconcile or
  abandon. W6-04 [CONFIRMED, medium]: FIXED + ACCEPTED-RESIDUAL R1-W6-04.
  - `abandon` needs the user's acknowledgement and chain evidence: no receipt, no `Shield` log or spent nullifier, and
    at least `minConfirmations` blocks since submission (12 for the Sepolia candidate) (`rg:provider.ts:968-1010`;
    `rg:deployment.ts:155`; `sp:lifecycle.ts:312-336`).
  - The record then stays watched for late inclusion. `83af3d8a`, `55d08397`, `9aeaccc9`; tests "W6-04: ..."
    (`rg:remediation-r1.test.ts:141-188`, `rg:integration-r1.test.ts:233-290`).
  - Residual: the signed copy has no deadline and may still land, and a retried deposit can shield twice
    (R1-W6-04-DEPOSIT) (`packages/settlement-provider/DEVIATIONS.md:34`; `packages/settlement-railgun/DEVIATIONS.md:30`).
- *Trust:* the user's own choice.

**4. Private POI node (aggregator)**
- *Host:* none. `startRailgunEngine(poiNodeURLs?)` defaults to undefined (`sev` `poi.poiNodeUrlDefaultsInSdk`).
  Documented candidates:
  - `https://ppoi.fdi.network` (`docs/qualification/gp-railgun-01/RESEARCH.md:145`, HTTP 200 on 2026-12-16);
  - `https://ppoi-agg.horsewithsixlegs.xyz`, a test aggregator. It was never reached: the current evidence did not
    probe it (`sev` `poi.documentedPublicAggregator.probe.run` = false, opt-in `--poi-probe`). Earlier probes were
    refused by the session egress proxy (`sev` at `96f099b3`; `rep:r1b-d.md` FINDINGS).

  Which one the docs currently name is `[UNVERIFIED]`.
- *Purpose:* POI status of the user's notes, POI submission, POI merkle proofs.
- *Required?* Required for spends on POI chains (Sepolia launch block 5944700, `sev` `poi.sepoliaPoiLaunchBlock`). Not
  used on 31337 (`ev:local-e2e.json` `egress.poiSentinelRequests` is empty).
- *What it sees:* IP, timing, and batches of all the wallet's blinded commitments plus submitted POIs
  (`wl services/poi/poi-node-request.js:131-140`, `wallet-poi-node-interface.js:131-140`). See `PRIVACY.md` section 6.
  W6 RG-PRIV-01 [CONFIRMED, medium]: the disclosure is FIXED (`rg:disclosures.ts:12`, `:53`; `55d08397`). The
  upstream behaviour is unchanged.
- *Failure in the adapter:* eligibility becomes `unavailable` (`rg:provider.ts:493-499`), then `ELIGIBILITY_NOT_MET`
  (`sp:eligibility.ts:51`). This happens before the journal write (`rg:provider.ts:785-793`), so there is no journal
  record and no transaction.
  - Evidence: unit test with a fake port (`rg:provider.test.ts:432`); `availability()` reports `degraded`
    (`rg:provider.ts:548-551`; `rg:provider.test.ts:422`).
  - The pre-R1 E2E key `f.cases["v.poiNodeUnreachable"]` no longer exists in `ev:port-e2e.json`.
- *Trust:* operator liveness and honest list results.
  - The adapter now requires the engine to enforce exactly the pinned POI list keys, refreshed within 600 s
    (`rg:provider.ts:500-509`; `rg:deployment.ts:154`).
  - It still accepts the POI buckets the port reports. W1c D1: ACCEPTED-RESIDUAL R1-W1c-D1 (`ev:port-e2e.json`
    `residuals[0]`; `packages/settlement-railgun/DEVIATIONS.md:29`).

**5. Quick-sync indexer (UTXO events and TXID tree)**
- *Host:* `https://rail-squid.squids.live/squid-railgun-eth-sepolia-v2/graphql` and the `-ethereum`, `-bsc`,
  `-polygon` and `-arbitrum` variants (`wl services/railgun/quick-sync/V2/graphql/index.js:108-148`;
  `railgun-txids/graphql/index.js:108-148`). Base: `https://base-indexer.railgun.org/graphql`
  (`wl quick-sync/V2/quick-sync-events-rainder-v2.js:13`). Wired at engine start (`wl services/railgun/core/init.js:90`).
- *Purpose:* fast event sync; TXID tree for POI.
- *Required?* Used by default. `RESEARCH.md:179` says the fallback is a full RPC log scan `[UNVERIFIED: not tested]`.
  Not used on 31337: Hardhat has no source (`tools/railgun-qualification/src/engine.mjs:165`).
- *What it sees:* IP, chain, query start block and timing (`wl quick-sync-events-graph-v2.js:44-61`). No viewing keys.
- *Failure in the adapter:* not modelled separately.
  - The adapter now declares the indexer (`rg:disclosures.ts:18`, `:54`; `rg:provider.ts:376`, `:535`). W6 RG-PRIV-01
    (b): FIXED, `55d08397`.
  - An engine sync error surfaces as `SYNC_FAILED` (`rg:provider.ts:778-783`) `[UNVERIFIED for indexer outages]`.
- *Trust:* availability. Whether the engine checks indexer data against on-chain roots is `[UNVERIFIED]`.

**6. IPFS circuit-file gateway**
- *Host:* `https://ipfs-lb.com`, transaction root `QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU`, POI root
  `QmZ2MyM6TKxffkv6stuo2hFwmUfs3q4xgMYN164Sje8new` (`wl services/artifacts/artifact-util.js:9-11`).
- *Purpose:* downloads zkey, wasm and vkey for each circuit shape just in time (`wl init.js:90`).
- *Required?* Required for the first proof of each shape on each device. After that the cache is used
  (`wl artifact-downloader.js:41-42`).
- *What it sees:* IP, timing just before proving, and the circuit shape in the URL. Evidence:
  `ev:local-e2e-run1-clean-cache.json` `egress.artifactDownloads` (6 files, 10,082,188 B). The adapter now declares
  the artifact host for spends (`rg:disclosures.ts:19`, `:55`).
- *Failure in the adapter:*
  - Proving fails, giving `PROOF_GENERATION_FAILED` with the journal at `failed` (`rg:provider.ts:800-812`).
  - Or `port.artifacts()` throws, giving `WALLET_UNAVAILABLE` (`rg:verify.ts:34-39`).
  - `[UNVERIFIED: no gateway-outage test]`.
- *Trust:* integrity.
  - zkey and wasm hashes come from the npm tarball (`wl artifact-hash.js`). The vkey is not checked upstream
    (`:39-40`), and cached files are not re-hashed.
  - The adapter pins the vkey and compares it with the on-chain key (`rg:verify.ts:42-45`). It compares zkey and wasm
    hashes only as the port attests them (`rg:verify.ts:19-21`, `:41`; port contract `rg:port.ts:134-148`).
  - W6S-06 [PLAUSIBLE, low]: ACCEPTED-RESIDUAL R1-W6S-06 in the package. FIXED in the harness port, which hashes the
    loaded bytes (`tools/railgun-qualification/DEVIATIONS.md:40` P2; `ev:port-e2e.json`
    `f.cases["vi.tamperedCachedArtifact"]`, `0d2ce3a2`).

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
- *Failure in the adapter:*
  - With no port: `CAPABILITY_UNSUPPORTED`, with zero port calls (`ev:port-e2e.json` `g["relayed.noBroadcaster"]`).
  - A quote failure gives `BROADCASTER_UNAVAILABLE` (`rg:provider.ts:437-438`). That branch is unreachable on 31337 and
    untested (`ev:port-e2e.json` `g.note`).
  - A relayed `authorize` now makes no broadcaster call before activation and consent (`rg:provider.ts:709-724`;
    W6-02 FIXED, `55d08397`).
  - There is never a fallback to self-submission (`rg:provider.ts:110`; `rg:disclosures.ts:15`).
- *Trust:* liveness and a fair fee. The broadcaster holds no custody and cannot change proof-bound fields
  (`fx Globals.sol:57-67`), but it can delay or refuse.

**10. GhostPay static host**
- *Host:* whoever serves the GhostPay files.
- *Purpose:* would serve the app and any RAILGUN bundle.
- *Required?* Not used by RAILGUN today. No GhostPay build imports it
  (`apps/web/src/features/future/railgun-settlement/dormant.test.ts:80-170`).
- *What it sees:* page and asset requests.
- *Failure in the adapter:* n/a.
- *Trust:* serves untampered code. Same-origin script could read the engine database (`PRIVACY.md` section 3).

**GhostPay-operated?** Rows 1-9: **never**. Row 10 is the GhostPay static host; it serves files only and is not a
backend.

Not contacted at runtime:
- The V3 quick-sync URL `api.thegraph.com/.../railgun-v3-mumbai` (`wl quick-sync/V3/graphql/index.js:101`), because
  `supportsV3` is false on Sepolia (`sev` `poi.supportsV3ByNetwork`).
- The npm registry, which is used only to install the harness (`npm ci --ignore-scripts`,
  `tools/railgun-qualification/README.md:43`).
- PPOI list providers. Only a description string names Chainalysis (`sm models/proof-of-innocence.js:37-44`); no
  client call to a list provider was found.

Every hostname above is also visible to the DNS resolver in use.

## 3. Dependencies per configuration

| Configuration | External services contacted | Evidence |
|---|---|---|
| C1 self-submission (POI chain, for example the Sepolia candidate) | Rows 1-6 | Built for this mode. Never run on Sepolia: no transaction was ever sent (`packages/settlement-railgun/README.md:312-315`). Only read-only Sepolia reads were made (section 6) |
| C2 upstream Waku broadcaster | Rows 1-2 and 4-9. Shields still need row 3 (`rg:provider.ts:368`) | NOT enabled, not tested (`packages/settlement-railgun/README.md:316`) |
| C3 local anvil 31337 | Loopback anvil instead of rows 1-3. Row 6 only on a cold cache (Node harness) or from a local mirror (browser harness: `tools/railgun-qualification/browser/README.md:6`; requests recorded in `bev runs.baseline.egress`). No POI node, indexer, Waku or broadcaster | `ev:local-e2e.json` `egress`; `ev:port-e2e.json` `egress` (`engineRpc`: "loopback fault proxy -> anvil only"; `poiSentinelRequests`: []) |

## 4. Submission options compared

| Dimension | Self-submission via the user's public wallet | External upstream Waku broadcaster (described, NOT enabled) | GhostPay-operated relayer (FORBIDDEN) |
|---|---|---|---|
| Status in the adapter at `6867d3e1` | Implemented. Port E2E latest run: 73/73 checks, plus residual `R1-W1c-D1.engineAssertedPoi` (`ev:port-e2e.json` `summary`, `residuals`; label `node-test-2026-12-16T11:04:30.706Z`; committed in `0d2ce3a2`). Local E2E 55/55 (`ev:local-e2e.json` `summary`, label `r1-fix-d`). The browser flow was verified on chain before R1 (`bev summary.baseline.sdkFlowOnChainVerified`; the browser harness was not re-run in R1) | `CAPABILITY_UNSUPPORTED`. No broadcaster port. The interfaces lack pre-transaction POI data (section 1) | Not built. Forbidden by owner mission section 5 |
| Required external services | RPC, the user's wallet, a POI node on POI chains, the quick-sync indexer (default), the IPFS gateway (first proof per shape) | All of the self-submission services, plus Waku discovery, Waku service nodes and at least one broadcaster for the chain and token | Would add a GhostPay backend |
| User-controlled signing | Yes. The user's wallet signs every EVM transaction. 0zk keys stay in the engine port (`rg:port.ts:24-26`). The adapter never signs (`packages/settlement-railgun/README.md:6-8`) | The proof and notes are made on the device. The broadcaster signs the outer EVM transaction. Shields are still signed by the user | The outer transaction would be signed by a GhostPay hot key |
| Infrastructure ownership | Third parties: RPC, POI and indexer operators, the IPFS gateway. None GhostPay | Third parties, plus the Waku service-node operator (`rootedinprivacy.com`, identity `[UNVERIFIED]`) and community broadcasters | GhostPay |
| Submission requirements | A public wallet holding native gas. Spendable (POI-valid) private balance on POI chains. Shields need `approve(proxy, exact amount)` and a shield-key signature (`rg:provider.ts:464-469`). The user must review the prepared quote, and `authorize` refuses a changed one (`QUOTE_CHANGED`, `rg:provider.ts:622-628`; W6-08 FIXED) | Spendable balance covering amount plus broadcaster fee (`rg:provider.ts:789`). Pre-transaction POIs (`wl tx-generator.js:112-113`; `wk broadcaster-transaction.js:89`). `minGasPrice` from the quote (`rg:provider.ts:481`, `:798`, `:819`) | n/a |
| Fees | Gas paid by the public wallet, disclosed as a bounded value (`rg:provider.ts:456-457`). Shield and unshield protocol fee 25 bps on Sepolia (`sev` `deployment.proxy.viaProxy.shieldFee`, `.unshieldFee`; same on local, `ev:local-e2e.json` `deployment.fees`). It is read on chain when quoted, "as of" `feeAsOfBlock`, with the 50% governance caveat (`rg:provider.ts:448-452`, `:477-479`; `rg:disclosures.ts:26`). No transfer fee (`rg:provider.ts:454`; `rg:disclosures.ts:20`). GhostPay service fee exactly 0, "not applied (D5 open)" (`rg:provider.ts:459`, `:480`) | Broadcaster fee as a private note in the settlement token (`wl tx-generator.js:100-105`). Capped at `maxBroadcasterFeeBps` (default 100 bps, `rg:provider.ts:114-115`, `:325`, `:440`) and disclosed exactly (`rg:provider.ts:458`). The user pays no network gas (`rg:provider.ts:457`). Protocol and GhostPay fees as for self-submission | Would make GhostPay a gas sponsor or fee recipient |
| Availability dependencies | RPC; POI node (unreachable means spends are refused); indexer (default); IPFS gateway (first proof per shape) | Everything self-submission needs, plus Waku reachability and a live broadcaster for the chain and token. Sepolia coverage is `[UNVERIFIED]` (`RESEARCH.md:170`) | GhostPay uptime |
| Metadata disclosure | The public wallet is `msg.sender` of every operation. The RPC sees nullifiers before submission, the gas estimate and the simulation. The POI node, indexer and IPFS gateway see IP and timing, and the POI node sees blinded commitments (`PRIVACY.md` sections 2, 4, 6) | Shields still show the public wallet. For spends, `msg.sender` is the broadcaster. That is not an unlinkability guarantee: amount and timing correlation remain (`rg:disclosures.ts:60`). Service nodes see IP, topic and timing. The broadcaster sees calldata, fee and timing. The RPC still sees nullifiers before submission (`rg:verify.ts:64-65`) | GhostPay would see IP, calldata and timing |
| Trust assumptions | RPC honesty and liveness; POI node operator and list; indexer; IPFS integrity (hashes from the npm tarball, vkey pinned by the adapter); npm tarball provenance (published versions are ahead of public git, `RESEARCH.md:14`) | Those, plus broadcaster liveness and fee honesty (no custody; proof-bound fields cannot change) and the Waku operators | Trust GhostPay as an operator |
| Protocol integrity requirements | Unchanged upstream contracts. The adapter verifies the proof, vkey, root and nullifiers, estimates gas and simulates from the submitter (`rg:verify.ts:31-69`; `rg:provider.ts:640-646`). The injected verifier must pass a known-answer test (`rg:provider.ts:346`). POI is enforced by the engine's Spendable bucket, not by the contract (`PRIVACY.md` section 8). No pre-transaction POIs (`wl tx-generator.js:112-113`) | Unchanged upstream contracts. Broadcasters check POI before relaying (`RESEARCH.md:149`, docs). No simulation and no chain gas estimate from the user in this mode (`rg:provider.ts:824-827`, `:833`) | Custom relayer logic; excluded |
| Compatible with GhostPay restrictions | Yes on signing, custody, static hosting and backend. Needs approval for new egress and CSP changes (section 5) | No GhostPay service, so compatible in principle. Needs the same approvals plus third-party broadcasters, an adapter change, and an untested network path (Tor untested, `bev notTested.torBrowser`) | **Incompatible**: "No GhostPay-operated relayer" and "No GhostPay-operated backend" (owner mission section 5). GhostPay's existing `apps/relayer` is a sweep gas-sponsorship relay (`apps/relayer/README.md:1-5`). Using it for RAILGUN would be this forbidden option |

## 5. Conflicts and new trust assumptions that need owner approval

### 5.1 Conflicts with existing owner decisions and repo rules (architectural blockers)

These block activation in every configuration. None of them blocks the dormant code.

| Conflict | Sources |
|---|---|
| D1: "block activation pending independently verified BN254 security resolution". Every configuration uses BN254 Groth16 | GP-CS-001 rev3 (commit `0799da94`); `BN254.md` |
| The owner scope note of 2026-12-15 says "RAILGUN is deferred", while the 2026-12-16 mission asks for dormant RAILGUN work. The owner must ratify which governs | open PR #1008; coordinator record |
| GhostPay web rule "no telemetry, remote fonts, third-party scripts or new egress". Every RAILGUN configuration adds egress to the POI node, indexer and IPFS gateway, and C2 adds Waku too | `.claude/skills/ghostpay-security-invariants/SKILL.md:24-25` |
| The production CSP blocks the SDK. It needs `'wasm-unsafe-eval'` and `worker-src blob:`. R1 did not change the CSP | `apps/web/index.html:13`; `apps/web/public/_headers:5`; `bev cspScenarios`, `summary.ghostpayCsp*` |
| The rule against posting secrets to workers conflicts with snarkjs multi-thread proving | `SKILL.md:22-23`; `PRIVACY.md` section 1 |
| EP-VAULT-1 conflicts with upstream plaintext note storage. W6 RG-PRIV-02 is ACCEPTED-RESIDUAL R1-RG-PRIV-02: disclosed, and an encrypting or in-memory store is a port duty. No product storage adapter exists | `docs/remote/privacy-specs/external-pools.md:234`; `rg:port.ts:168-170`; `PRIVACY.md` section 3 |
| Licence gate D7: GPL-3.0 prover stack and unlicensed circuits. This limits shipping the SDK and rules out self-hosting circuit files instead of using the IPFS gateway without counsel. W6S-09: ACCEPTED-RESIDUAL (blocker) (`rep:r1b-d.md`) | `RESEARCH.md` section 12; `tools/railgun-qualification/NOTICE.md:26-31` |
| PPOI must not be circumvented, so a POI node is mandatory for spends on POI chains | owner mission section 5 |

### 5.2 New trust assumptions (approval needed before any becomes mandatory)

| # | Assumption | Needed by | State at `6867d3e1` | Decision needed |
|---|---|---|---|---|
| T1 | An EVM RPC operator sees IP-linked, transaction-specific reads before submission | C1, C2 | Injected by the integrator; no default. `TXT.rpc` says the RPC sees "the transactions you read or send" (`rg:disclosures.ts:17`), but the structured RPC entry does not name the pre-submission reads (`rg:disclosures.ts:51`). R1 added a full-calldata `eth_estimateGas` from the user (`rg:provider.ts:640-646`) | Who runs the RPC (user-supplied or a named provider), and how it is disclosed |
| T2 | A Private POI node operator decides spend eligibility and receives the wallet's blinded commitments | C1, C2 on POI chains | No SDK default. The documented test aggregator was never reached (row 4). Disclosure FIXED (W6 RG-PRIV-01, `55d08397`). POI list keys pinned and refresh within 600 s required (`rg:provider.ts:500-509`). The adapter still trusts port-reported buckets: ACCEPTED-RESIDUAL R1-W1c-D1 | Which node; whether "POI trusts the port" is acceptable |
| T3 | PPOI list provider ("Chainalysis OFAC Sanctions API") | C1, C2 on POI chains | Fixed in `sm models/proof-of-innocence.js:37-44`; its list key is pinned for the Sepolia candidate (`rg:deployment.ts:154`) | Accept the list as an eligibility rule |
| T4 | The quick-sync indexer `rail-squid.squids.live` (and `base-indexer.railgun.org`) | C1, C2 | Hard-wired by `wl init.js:90`. Declared by the adapter since R1 (`rg:disclosures.ts:18`, `:54`; W6 RG-PRIV-01 FIXED) | Accept and disclose, or require a configuration without it. Whether that is possible without patching upstream is `[UNVERIFIED]` |
| T5 | The IPFS gateway `ipfs-lb.com`, with circuit-file hashes trusted from the npm tarball | All configurations (first proof per shape) | Hard-coded. Declared since R1 (`rg:disclosures.ts:19`, `:55`). vkey pinned by the adapter; zkey and wasm hashes are port-attested: ACCEPTED-RESIDUAL R1-W6S-06 (harness port measures loaded bytes, P2) | Accept the gateway, or self-host the files (needs D7/licence counsel) |
| T6 | Waku service nodes (`rootedinprivacy.com`) and third-party broadcasters | C2 only | Not enabled | Only if relayed submission is ever proposed |
| T7 | RAILGUN contract governance: the owner can change fees (up to 50%), vkeys and the implementation between quote and inclusion | All configurations | Pins re-checked after proving or populating, before the transaction is returned (`rg:provider.ts:752`, `:831`). The fee is disclosed as `exact` "as of" `feeAsOfBlock` with the governance caveat, and reconcile flags a `fee-discrepancy` (`rg:provider.ts:477-479`, `:883-894`). W6-CRYPTO-04 [CONFIRMED, low]: FIXED (disclosure, detection) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 (prevention). Sepolia owner and admin: `sev` `deployment.proxy.viaProxy.owner`, `deployment.proxy.admin` | Accept the governance trust with detection only |
| T8 | npm tarballs as the audit unit (published versions cannot be matched to public git) | All configurations | Pinned in the harness lockfile only; install with `npm ci --ignore-scripts` (`tools/railgun-qualification/README.md:43`; W6S-08 FIXED, doc). Five packages ship native prebuilds that load without install scripts (`tools/railgun-qualification/NOTICE.md:59-66`; W6S-04 FIXED, doc) | Accept tarball-hash provenance |
| T9 | The source of the owner approval record | Any activation | The adapter now uses the bound form: provider version `0.2.0`, deployment digest, `issuedAt`, and an injected `ApprovalVerifier` required off 31337 (`sp:activation.ts:139-194`; `rg:provider.ts:598-602`). W6S-10 [PLAUSIBLE, info]: FIXED (bound API, `83af3d8a`) + ACCEPTED-RESIDUAL R1-W6S-10: the legacy unbound `evaluateActivation` remains for compatibility (`sp:activation.ts:91-111`). No verifier, scheme or key exists | Signature scheme and pinned key (R1-W6S-10) |
| T10 | Static-host code integrity now also protects plaintext note history in the browser | Any shipped build | No build ships RAILGUN | Accept this larger static-host trust only after an encrypting or in-memory engine store exists (R1-RG-PRIV-02 port duty; OD-12) |

## 6. Not verified

- Live behaviour of any POI node, the quick-sync indexer, Waku or a broadcaster. Everything above comes from reading
  source and docs, or from local runs.
- Whether the engine falls back to RPC log scans when the indexer is down, and whether it checks indexer data
  against on-chain roots.
- Which POI aggregator the current upstream docs name. Liveness of a Sepolia POI node and of Sepolia broadcasters.
- Operator identity of `rootedinprivacy.com` and `ipfs-lb.com`. Whether broadcasters see the user's IP.
- Gateway-outage and indexer-outage behaviour of the adapter. Gas-estimate request contents.
- The POI-required spend path end to end. It cannot run on 31337 (`ev:port-e2e.json` `residuals[0]`).
- Any transaction on Sepolia or another public chain. None was sent, by design.
- Read-only Sepolia runs were made, with no transaction:
  - W1b, the pre-R1 `sev` at `96f099b3`, pinned block 12347890 (`rep:phase1-4.md`).
  - W1c, the provenance read in `ev:provenance-sepolia.json` (block 12348244; commit `99456de8`).
  - R1 worker D run 1 (block 12349112, liveness incomplete) and run 2 (block 12349130, the current `sev`)
    (`rep:r1b-d.md` EVIDENCE).
  - One accidental run of the old `verify.mjs` during R1 worker D's red tests, pinned block 12348980. It made read-only
    RPC and IPFS reads; its one `ppoi_health` POST was refused by the session egress proxy, so nothing reached the
    aggregator. Its output was moved to session scratch and the committed evidence restored (`rep:r1b-d.md` FINDINGS).
  - Fix: `verify.mjs` now runs only when executed directly (`tools/railgun-qualification/sepolia/verify.mjs:321`), and
    the POI probe is opt-in (`:9-11`, `:35`, `:132`).
- The harness E2E (port, recovery, local) on the merged head. The harness counts above come from R1 worker D's runs at
  `0d2ce3a2` (`PRIVACY.md` section 11). CI on `6867d3e1` ran only the repository workspaces: settlement-provider
  164/164, settlement-railgun 354/354 and the apps/web unit suite; "Release gates" was skipped (`EVIDENCE.md`
  section 3.6).
