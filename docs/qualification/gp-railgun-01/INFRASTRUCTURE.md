# GP-RAILGUN-01 external infrastructure and submission options

Covers mission section 8 (broadcaster and external dependency assessment) and acceptance criterion 14 (documented
external infrastructure requirements).

Status: evidence document for the owner. RAILGUN is disabled by default and limited to the local chain 31337. Nothing
here approves a service, operator, network or token. Date: 2026-12-31. First version: 2026-12-16.

## Basis and conventions

- **Code basis.** Commit `c86102383`, which contains the six fix rounds, the isolated runtime (`tools/railgun-runtime`)
  and the opt-in app view. Read a cited line with `git show c86102383:<path>`. Earlier versions of this file described
  `96f099b3`, `6867d3e1`, `0d8d5d3ba` and `62c0025e1`. Status words (**FIXED**, **ACCEPTED-RESIDUAL** with an id,
  **OPEN**) are as in `OWNER_DECISIONS.md`. The harness (`tools/railgun-qualification`) has committed evidence from
  `0497a5010` (2026-12-30). It also passed in each finished run of the RAILGUN workflow, the newest one on `c86102383`
  (`EVIDENCE.md` section 10.2).
- **Sources.** Shorthands, upstream versions and W6 citation rules are as in `PRIVACY.md` ("How to read this
  document").
  - `rg:` = `packages/settlement-railgun/src/`, `sp:` = `packages/settlement-provider/src/`, `rt:` =
    `tools/railgun-runtime/`.
  - `ev:` = `tools/railgun-qualification/evidence/`, `bev` =
    `tools/railgun-qualification/browser/evidence/browser-perf.json`.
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
  (`packages/settlement-railgun/README.md:6-8`; `rg:provider.ts:168`; `rg:port.ts:24-26`).
- Its chain access is read-only (`rg:port.ts:232-237`).
- With the unchanged wallet SDK it still depends on third-party services that GhostPay does not run:
  - an EVM RPC;
  - a Private POI node on POI chains;
  - the quick-sync indexer, which the wallet SDK hard-wires;
  - the IPFS gateway, which the SDK hard-codes.

  Each of these is a new trust assumption that needs owner approval before it becomes mandatory (section 5). Since R1
  the adapter names all four in its capabilities and guarantees (`rg:disclosures.ts:17-20`, `:51-62`;
  `rg:provider.ts:525-538`; W6 RG-PRIV-01 FIXED, `55d08397`).
- The isolated runtime of this lane contacts none of the last three. Its page policy allows requests to its own origin
  only (`rt:src/csp.mjs:3`), the quick-sync functions return nothing (S3, `rt:DEVIATIONS.md:11`), and the circuit files
  are part of the build (S4, `:12`). Its RPC requests go to the path `/rpc` of the loopback server, which forwards to a
  loopback node and refuses methods that send (test RT-V01). It works on chain 31337 only, where there is no POI
  requirement.

**The upstream Waku broadcaster would not need a GhostPay service either, but it is not enabled.**
- Relayed submission is `CAPABILITY_UNSUPPORTED` unless the chain is not 31337 *and* a broadcaster port is injected
  (`rg:provider.ts:510`, `:542-543`, `:553`, `:591`).
- No broadcaster port exists (`tools/railgun-qualification/src/port.mjs:8`, `:84-87`, `:312`).
- The current interfaces cannot carry the pre-transaction POI data that broadcasters need (`rg:port.ts:119-123`,
  `:202-204`; `rg:provider.ts:163-172`).

**A GhostPay-operated relayer is forbidden** (owner mission section 5). It is listed in section 4 only to record
why.

## 2. External services the SDK and adapter contact

"Host as hard-coded upstream" lists only hosts found in the pinned upstream code. "None" means the integrator must
supply one.

**1. EVM JSON-RPC, adapter `ChainReader`**
- *Host:* none hard-coded. The integrator injects it (`rg:provider.ts:100`). Qualification used loopback anvil, plus
  read-only Sepolia via `https://ethereum-sepolia-rpc.publicnode.com` (`sev` `egress.rpc`).
- *Purpose:* deployment pins and token decimals (`rg:deployment.ts:187-215`), the token balance and the allowance of the
  public wallet before a deposit, whether the contract blocks the token (for each deposit quote, `rg:provider.ts:595`),
  vkey on chain, root and nullifier checks, gas estimate and simulation from the submitter, receipts, transactions by
  hash and `Shield` logs (`rg:port.ts:232-250`).
- *Required?* Required.
- *What it sees:*
  - IP and timing, and the public address in self-submission;
  - the merkle root and nullifiers before submission, in both modes (`rg:verify.ts:62-65`);
  - in self-submission, a full-calldata `eth_estimateGas` and `eth_call` from the user's address
    (`rg:provider.ts:872-881`; `rg:verify.ts:66-68`);
  - receipt, transaction, log and nullifier lookups in reconcile (`rg:provider.ts:1328-1466`) and abandon
    (`:1471-1540`).
- *Also read by the app:* the allowance of the public wallet after the approval of a deposit (`approvalState` in
  `apps/web/src/features/railgun/flow/submit.ts`; V5-FIX-1, W6-APPROVAL-1). The view uses the loopback path `/rpc` for
  it.
- *Failure in the adapter:*
  - `DEPENDENCY_UNAVAILABLE` / `RPC_UNAVAILABLE` (`rg:errors.ts:38`; `rg:chain.ts:67-75`). Pre-R1 this was
    `CAPABILITY_BLOCKED`; W3-D7 is closed in R1 (`packages/settlement-railgun/DEVIATIONS.md:13`).
  - The runtime client has its own checked reader over JSON-RPC (`rg:runtime/json-rpc-reader.ts`, test RT-N01).
  - The journal record goes to `failed` (`ev:port-e2e.json` `g.rootHistoryRpcFailure`).
  - `availability()` reports `unavailable` (`rg:provider.ts:707-712`).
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
    (`rg:provider.ts:1040-1045`).
  - A port call that hangs is stopped by the watchdog: `PORT_TIMEOUT`, `DEPENDENCY_UNAVAILABLE`
    (`rg:provider.ts:88`; `rg:errors.ts:43`). W5 watchdog extra: FIXED, `55d08397` (`rep:r1-b.md`).
- *Trust:* as row 1.

**3. The user's public wallet and its RPC**
- *Host:* chosen by the user.
- *Purpose:* signs and sends `approve`, the shield-key signature, `shield` and (self-submission) `transact`
  (`rg:provider.ts:632-641`).
- *Required?* Required for shields. Required for spends in self-submission.
- *What it sees:* the signed transactions and the signature request.
- *Failure in the adapter:* outside the adapter. A transaction that is never sent stays `submitted` until reconcile or
  abandon. W6-04 [CONFIRMED, medium]: FIXED + ACCEPTED-RESIDUAL R1-W6-04.
  - `abandon` needs the user's acknowledgement, chain evidence and at least `minConfirmations` blocks since submission
    (12 for the Sepolia candidate) (`rg:provider.ts:1471-1540`; `rg:deployment.ts:155`; `sp:lifecycle.ts:354-391`). The
    plain case is: no receipt and no `Shield` log or spent nullifier. Cases with weaker evidence each need a separate
    acknowledgement (OD-14 in `OWNER_DECISIONS.md`).
  - The record then stays watched for late inclusion. `83af3d8a`, `55d08397`, `9aeaccc9`, `01d6a70c`; tests "W6-04: ..."
    in `rg:remediation-r1.test.ts` and `rg:integration-r1.test.ts`, "REG-08: ..." in `rg:remediation-r2.test.ts`.
  - Residual: the signed copy has no deadline and may still land, and a retried deposit can shield twice
    (R1-W6-04-DEPOSIT) (`packages/settlement-provider/DEVIATIONS.md:34`; `packages/settlement-railgun/DEVIATIONS.md:30`).
- *Trust:* the user's own choice.

**4. Private POI node (aggregator)**
- *Host:* none. `startRailgunEngine(poiNodeURLs?)` defaults to undefined (`sev` `poi.poiNodeUrlDefaultsInSdk`).
  Documented candidates:
  - `https://ppoi.fdi.network`. On 2026-12-30 it answered the read-only status call `ppoi_node_status` for
    `Ethereum_Sepolia` (`RESEARCH.md` section 8). Operator, terms and service level are `[UNVERIFIED]`;
  - `https://ppoi-agg.horsewithsixlegs.xyz`, the example in the developer guide. It was never reached: HTTP 502 on
    2026-12-30, and the committed evidence did not probe it (`sev` `poi.documentedPublicAggregator.probe.run` = false,
    opt-in `--poi-probe`). Earlier probes were refused by the session egress proxy (`sev` at `96f099b3`; `rep:r1b-d.md`
    FINDINGS).
- *Purpose:* POI status of the user's notes, POI submission, POI merkle proofs.
- *Required?* Required for spends on POI chains (Sepolia launch block 5944700, `sev` `poi.sepoliaPoiLaunchBlock`). Not
  used on 31337 (`ev:local-e2e.json` `egress.poiSentinelRequests` is empty).
- *What it sees:* IP, timing, and batches of all the wallet's blinded commitments plus submitted POIs
  (`wl services/poi/poi-node-request.js:131-140`, `wallet-poi-node-interface.js:131-140`). See `PRIVACY.md` section 6.
  W6 RG-PRIV-01 [CONFIRMED, medium]: the disclosure is FIXED (`rg:disclosures.ts:12`, `:59`; `55d08397`). The
  upstream behaviour is unchanged.
- *Failure in the adapter:* eligibility becomes `unavailable` (`rg:provider.ts:662-668`), then `ELIGIBILITY_NOT_MET`
  (`sp:eligibility.ts:51`). This happens before the journal write (`rg:provider.ts:1047-1056`), so there is no journal
  record and no transaction.
  - Evidence: unit test with a fake port (`rg:provider.test.ts:432`); `availability()` reports `degraded`
    (`rg:provider.ts:718-721`; `rg:provider.test.ts:422`).
  - The pre-R1 E2E key `f.cases["v.poiNodeUnreachable"]` no longer exists in `ev:port-e2e.json`.
- *Trust:* operator liveness and honest list results.
  - The adapter now requires the engine to enforce exactly the pinned POI list keys, refreshed within 600 s
    (`rg:provider.ts:669-678`; `rg:deployment.ts:154`).
  - It still accepts the POI buckets the port reports. W1c D1: ACCEPTED-RESIDUAL R1-W1c-D1 (`ev:port-e2e.json`
    `residuals[0]`; `packages/settlement-railgun/DEVIATIONS.md:29`).

**5. Quick-sync indexer (UTXO events and TXID tree)**
- *Host:* `https://rail-squid.squids.live/squid-railgun-eth-sepolia-v2/graphql` and the `-ethereum`, `-bsc`,
  `-polygon` and `-arbitrum` variants (`wl services/railgun/quick-sync/V2/graphql/index.js:108-148`;
  `railgun-txids/graphql/index.js:108-148`). Base: `https://base-indexer.railgun.org/graphql`
  (`wl quick-sync/V2/quick-sync-events-rainder-v2.js:13`). Wired at engine start (`wl services/railgun/core/init.js:90`).
- *Purpose:* fast event sync; TXID tree for POI.
- *Required?* Used by default in the SDK. A configuration without it exists: in the runtime the quick-sync functions
  return nothing, and the engine reads the logs over RPC (S3, `rt:DEVIATIONS.md:11`). That works on 31337 (test RT-W03
  in `rt:test/runtime.e2e.test.mjs`). It was not tried on a public chain. There the TXID tree for POI comes from the
  indexer: the contract implementation on Sepolia emits no `Action` event from which it could be read (`RESEARCH.md`
  section 10).
- *What it sees:* IP, chain, query start block and timing (`wl quick-sync-events-graph-v2.js:44-61`). No viewing keys.
- *Failure in the adapter:* not modelled separately.
  - The adapter now declares the indexer (`rg:disclosures.ts:19`, `:60`; `rg:provider.ts:538`, `:705`). W6 RG-PRIV-01
    (b): FIXED, `55d08397`.
  - An engine sync error surfaces as `SYNC_FAILED` (`rg:provider.ts:1040-1045`) `[UNVERIFIED for indexer outages]`.
- *Trust:* availability. Whether the engine checks indexer data against on-chain roots is `[UNVERIFIED]`. The runtime
  makes its own comparison of tree number, note count, root and nullifiers with the contract after each scan (S11,
  `rt:DEVIATIONS.md:19`).

**6. IPFS circuit-file gateway**
- *Host:* `https://ipfs-lb.com`, transaction root `QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU`, POI root
  `QmZ2MyM6TKxffkv6stuo2hFwmUfs3q4xgMYN164Sje8new` (`wl services/artifacts/artifact-util.js:9-11`).
- *Purpose:* downloads zkey, wasm and vkey for each circuit shape just in time (`wl init.js:90`).
- *Required?* With the unchanged SDK, for the first proof of each shape on each device. After that the cache is used
  (`wl artifact-downloader.js:41-42`). The runtime does not contact it from the browser: the machine that builds the
  runtime downloads three shapes, checks their pinned SHA-256 and puts them into the build (`rt:README.md:36-37`, tests
  RT-B02). Each job of the RAILGUN workflow downloads and checks them too and keeps no copy, so an outage of the
  gateway fails that workflow.
- *What it sees:* IP, timing just before proving, and the circuit shape in the URL. Evidence:
  `ev:local-e2e-run1-clean-cache.json` `egress.artifactDownloads` (6 files, 10,082,188 B). The adapter now declares
  the artifact host for spends (`rg:disclosures.ts:20`, `:61`).
- *Failure in the adapter:*
  - Proving fails, giving `PROOF_GENERATION_FAILED` with the journal at `failed` (`rg:provider.ts:1062-1074`).
  - Or `port.artifacts()` throws, giving `WALLET_UNAVAILABLE` (`rg:verify.ts:34-39`).
  - `[UNVERIFIED: no gateway-outage test]`.
- *Trust:* integrity.
  - zkey and wasm hashes come from the npm tarball (`wl artifact-hash.js`). The vkey is not checked upstream
    (`:39-40`), and cached files are not re-hashed.
  - The adapter pins the vkey and compares it with the on-chain key (`rg:verify.ts:42-45`). It compares zkey and wasm
    hashes only as the port attests them (`rg:verify.ts:19-21`, `:41`; port contract `rg:port.ts:137-151`).
  - W6S-06 [PLAUSIBLE, low]: ACCEPTED-RESIDUAL R1-W6S-06 in the package. FIXED in the harness port, which hashes the
    loaded bytes (`tools/railgun-qualification/DEVIATIONS.md:40` P2; `ev:port-e2e.json`
    `f.cases["vi.tamperedCachedArtifact"]`), and in the runtime, which hashes each file at every use (S4).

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
  (`RESEARCH.md` section 9).
- *Purpose:* signs and pays the outer `transact` in exchange for a private fee note.
- *Required?* Relayed submission only. Not enabled.
- *What it sees:* the decrypted calldata, chain, fee id and pre-transaction POIs
  (`wk dist/transact/broadcaster-transaction.js:77-90`), plus the fee note and timing.
- *Failure in the adapter:*
  - With no port: `CAPABILITY_UNSUPPORTED`, with zero port calls (`ev:port-e2e.json` `g["relayed.noBroadcaster"]`).
  - A quote failure gives `BROADCASTER_UNAVAILABLE` (`rg:provider.ts:605-606`). That branch is unreachable on 31337 and
    untested (`ev:port-e2e.json` `g.note`).
  - A relayed `authorize` now makes no broadcaster call before activation and consent (`rg:provider.ts:968-975`;
    W6-02 FIXED, `55d08397`).
  - There is never a fallback to self-submission (`rg:provider.ts:127`; `rg:disclosures.ts:15`).
- *Trust:* liveness and a fair fee. The broadcaster holds no custody and cannot change proof-bound fields
  (`fx Globals.sol:57-67`), but it can delay or refuse.

**10. GhostPay static host**
- *Host:* whoever serves the GhostPay files.
- *Purpose:* would serve the app and any RAILGUN bundle.
- *Required?* Not used by RAILGUN today. Release and Pages outputs refuse every runtime file (RT-G01,
  `scripts/release/verify-paused-exclusions.mjs:310-311`), the lean build refuses the feature, and the runtime has only
  a server on the address 127.0.0.1 (`rt:serve/server.mjs:148`).
- *What it sees:* page and asset requests.
- *Failure in the adapter:* n/a.
- *Trust:* serves untampered code. Someone who can change the page can read what the user types and what the runtime
  decrypts. Encryption of the stores does not help against that (`PRIVACY.md` section 3).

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
| C1 self-submission (POI chain, for example the Sepolia candidate) | Rows 1-6 | Built for this mode. Never run on Sepolia: no transaction was ever sent (`packages/settlement-railgun/README.md:546-549`). Only read-only Sepolia reads were made (section 6) |
| C2 upstream Waku broadcaster | Rows 1-2 and 4-9. Shields still need row 3 (`rg:provider.ts:530`) | NOT enabled, not tested (`packages/settlement-railgun/README.md:550`) |
| C3 local anvil 31337, harness | Loopback anvil instead of rows 1-3. Row 6 only on a cold cache (Node harness) or from a local mirror (browser harness: `tools/railgun-qualification/browser/README.md:6`; requests recorded in `bev runs.baseline.egress`). No POI node, indexer, Waku or broadcaster | `ev:local-e2e.json` `egress`; `ev:port-e2e.json` `egress` (`engineRpc`: "loopback fault proxy -> anvil only"; `poiSentinelRequests`: []) |
| C4 local anvil 31337, isolated runtime | The browser contacts only the loopback server that serves the page, the circuit files and `/rpc`. That server contacts a loopback node. The machine that builds the runtime needs row 6 | Page policy (`rt:src/csp.mjs:3`); the end-to-end test asserts that the page made no request to another origin, apart from the refused probe of the policy check (`rt:test/runtime.e2e.test.mjs:122-125`); RT-W01 shows that other ways out are refused |

## 4. Submission options compared

| Dimension | Self-submission via the user's public wallet | External upstream Waku broadcaster (described, NOT enabled) | GhostPay-operated relayer (FORBIDDEN) |
|---|---|---|---|
| Status in the adapter at `c86102383` | Implemented. Last committed harness evidence, from 2026-12-30 on `0497a5010`: port E2E 80/80 checks, plus residual `R1-W1c-D1.engineAssertedPoi` (`ev:port-e2e.json` `summary`, `residuals`), local E2E 55/55 (`ev:local-e2e.json` `summary`), recovery E2E 60/60 (`ev:recovery-e2e.json` `summary`). The harness job on GitHub passed on `62c0025e1`, `dcc58121f`, `be2e9a639` and `c86102383`; that evidence is not committed (`EVIDENCE.md` section 10.2). The runtime does the same flow in a browser (RT-W03), and so does the app view (RT-E04 to RT-E06). Runs on the final head: to be filled by the qualification run (`EVIDENCE.md` section 10.4) | `CAPABILITY_UNSUPPORTED`. No broadcaster port. The interfaces lack pre-transaction POI data (section 1) | Not built. Forbidden by owner mission section 5 |
| Required external services | RPC, the user's wallet, a POI node on POI chains, the quick-sync indexer (default), the IPFS gateway (first proof per shape) | All of the self-submission services, plus Waku discovery, Waku service nodes and at least one broadcaster for the chain and token | Would add a GhostPay backend |
| User-controlled signing | Yes. The user's wallet signs every EVM transaction. 0zk keys stay in the engine port (`rg:port.ts:24-26`). The adapter never signs (`packages/settlement-railgun/README.md:6-8`) | The proof and notes are made on the device. The broadcaster signs the outer EVM transaction. Shields are still signed by the user | The outer transaction would be signed by a GhostPay hot key |
| Infrastructure ownership | Third parties: RPC, POI and indexer operators, the IPFS gateway. None GhostPay | Third parties, plus the Waku service-node operator (`rootedinprivacy.com`, identity `[UNVERIFIED]`) and community broadcasters | GhostPay |
| Submission requirements | A public wallet holding native gas. Spendable (POI-valid) private balance on POI chains. Shields need `approve(proxy, exact amount)` and a shield-key signature (`rg:provider.ts:632-637`). The user must review the prepared quote, and `authorize` refuses a changed one (`QUOTE_CHANGED`, `rg:provider.ts:855-861`; W6-08 FIXED) | Spendable balance covering amount plus broadcaster fee (`rg:provider.ts:1051`). Pre-transaction POIs (`wl tx-generator.js:112-113`; `wk broadcaster-transaction.js:89`). `minGasPrice` from the quote (`rg:provider.ts:649`, `:1060`, `:1081`) | n/a |
| Fees | Gas paid by the public wallet, disclosed as a bounded value (`rg:provider.ts:624-625`). Shield and unshield protocol fee 25 bps on Sepolia (`sev` `deployment.proxy.viaProxy.shieldFee`, `.unshieldFee`; same on local, `ev:local-e2e.json` `deployment.fees`). It is read on chain when quoted, "as of" `feeAsOfBlock`, with the 50% governance caveat (`rg:provider.ts:616-620`, `:645-647`; `rg:disclosures.ts:27`). No transfer fee (`rg:provider.ts:622`; `rg:disclosures.ts:21`). GhostPay service fee exactly 0, "not applied (D5 open)" (`rg:provider.ts:627`, `:648`) | Broadcaster fee as a private note in the settlement token (`wl tx-generator.js:100-105`). Capped at `maxBroadcasterFeeBps` (default 100 bps, `rg:provider.ts:131-132`, `:489`, `:608`) and disclosed exactly (`rg:provider.ts:626`). The user pays no network gas (`rg:provider.ts:625`). Protocol and GhostPay fees as for self-submission | Would make GhostPay a gas sponsor or fee recipient |
| Availability dependencies | RPC; POI node (unreachable means spends are refused); indexer (default); IPFS gateway (first proof per shape) | Everything self-submission needs, plus Waku reachability and a live broadcaster for the chain and token. Sepolia coverage is `[UNVERIFIED]` (`RESEARCH.md` section 9) | GhostPay uptime |
| Metadata disclosure | The public wallet is `msg.sender` of every operation. The RPC sees nullifiers before submission, the gas estimate and the simulation. The POI node, indexer and IPFS gateway see IP and timing, and the POI node sees blinded commitments (`PRIVACY.md` sections 2, 4, 6) | Shields still show the public wallet. For spends, `msg.sender` is the broadcaster. That is not an unlinkability guarantee: amount and timing correlation remain (`rg:disclosures.ts:66`). Service nodes see IP, topic and timing. The broadcaster sees calldata, fee and timing. The RPC still sees nullifiers before submission (`rg:verify.ts:64-65`) | GhostPay would see IP, calldata and timing |
| Trust assumptions | RPC honesty and liveness; POI node operator and list; indexer; IPFS integrity (hashes from the npm tarball, vkey pinned by the adapter); npm tarball provenance (the `.js` and `.json` files of the three SDK packages match their source tags, the dependencies were not compared; OD-19) | Those, plus broadcaster liveness and fee honesty (no custody; proof-bound fields cannot change) and the Waku operators | Trust GhostPay as an operator |
| Protocol integrity requirements | Unchanged upstream contracts. The adapter verifies the proof, vkey, root and nullifiers, estimates gas and simulates from the submitter (`rg:verify.ts:31-69`; `rg:provider.ts:872-881`). The injected verifier must pass a known-answer test (`rg:provider.ts:506`). POI is enforced by the engine's Spendable bucket, not by the contract (`PRIVACY.md` section 8). No pre-transaction POIs (`wl tx-generator.js:112-113`) | Unchanged upstream contracts. Broadcasters check POI before relaying (`RESEARCH.md` section 8, docs). No simulation and no chain gas estimate from the user in this mode (`rg:provider.ts:1086-1089`, `:1095`) | Custom relayer logic; excluded |
| Compatible with GhostPay restrictions | Yes on signing, custody, static hosting and backend. Needs approval for new egress and CSP changes (section 5) | No GhostPay service, so compatible in principle. Needs the same approvals plus third-party broadcasters, an adapter change, and an untested network path (Tor untested, `bev notTested.torBrowser`) | **Incompatible**: "No GhostPay-operated relayer" and "No GhostPay-operated backend" (owner mission section 5). GhostPay's existing `apps/relayer` is a sweep gas-sponsorship relay (`apps/relayer/README.md:1-5`). Using it for RAILGUN would be this forbidden option |

## 5. Conflicts and new trust assumptions that need owner approval

### 5.1 Conflicts with existing owner decisions and repo rules (architectural blockers)

These block activation off chain 31337 in every configuration. None of them blocks the default-off code.

| Conflict | Sources |
|---|---|
| D1: "block activation pending independently verified BN254 security resolution". Every configuration uses BN254 Groth16 | GP-CS-001 rev3 (commit `0799da94`); `BN254.md` |
| Resolved: the scope note of 2026-12-15 deferred RAILGUN. The owner directive of 2026-12-29 approves the development work, testnet only and off by default (OD-01) | `docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md`; `docs/ai/OWNER_SCOPE_20261229_SUPPLEMENTAL.md` |
| GhostPay web rule "no telemetry, remote fonts, third-party scripts or new egress". Every RAILGUN configuration adds egress to the POI node, indexer and IPFS gateway, and C2 adds Waku too | `.claude/skills/ghostpay-security-invariants/SKILL.md:24-25` |
| The app policy blocks the SDK, which needs `'wasm-unsafe-eval'` and `worker-src blob:`. The app policy is unchanged. The runtime is a separate page with its own policy, served on a loopback address only. A hosted runtime page needs an owner decision (OD-10) | `apps/web/index.html:13`; `apps/web/public/_headers:5`; `rt:src/csp.mjs:3`; `bev cspScenarios`, `summary.ghostpayCsp*` |
| The rule against posting secrets to workers. In the runtime the SDK and the prover run in one worker and the prover is single-threaded, so no witness goes to more workers. The recovery words and the store key do go to that worker (OD-11, ADR-0032 Proposed) | `SKILL.md:22-23`; `rt:src/prover.mjs:4`; `PRIVACY.md` section 1 |
| EP-VAULT-1 against upstream plaintext note storage. The runtime encrypts every engine record, and the app storage is encrypted too. The app storage uses WebCrypto directly and not the package that EP-VAULT-1 names (OD-12) | `docs/remote/privacy-specs/external-pools.md:234`; `rg:port.ts:171-173`; `PRIVACY.md` section 3 |
| Licence gate D7: GPL-3.0 prover stack and unlicensed circuits. This limits shipping the SDK or the runtime and rules out self-hosting circuit files instead of using the IPFS gateway without counsel. W6S-09: ACCEPTED-RESIDUAL (blocker) (`rep:r1b-d.md`) | `RESEARCH.md` section 12; `tools/railgun-qualification/NOTICE.md:26-31` |
| PPOI must not be circumvented, so a POI node is mandatory for spends on POI chains | owner mission section 5 |

### 5.2 New trust assumptions (approval needed before any becomes mandatory)

| # | Assumption | Needed by | State at `c86102383` | Decision needed |
|---|---|---|---|---|
| T1 | An EVM RPC operator sees IP-linked, transaction-specific reads before submission | C1, C2 | Injected by the integrator; no default. The text (`rg:disclosures.ts:17`) and the structured entry (`:52-57`) now name what the reads before submission show: the token, the public address, the calldata, and amount or recipient where the operation is public (DOC-3 FIXED, `01d6a70c`) | Who runs the RPC (user-supplied or a named provider), and how it is disclosed |
| T2 | A Private POI node operator decides spend eligibility and receives the wallet's blinded commitments | C1, C2 on POI chains | No SDK default. One public node answered a status call for Sepolia on 2026-12-30; the example of the guide did not (row 4). No POI request with wallet data was ever sent. Disclosure FIXED (W6 RG-PRIV-01, `55d08397`). POI list keys pinned and refresh within 600 s required (`rg:provider.ts:669-678`). The adapter still trusts port-reported buckets: ACCEPTED-RESIDUAL R1-W1c-D1 | Which node; whether "POI trusts the port" is acceptable |
| T3 | PPOI list provider ("Chainalysis OFAC Sanctions API") | C1, C2 on POI chains | Fixed in `sm models/proof-of-innocence.js:37-44`; its list key is pinned for the Sepolia candidate (`rg:deployment.ts:154`) | Accept the list as an eligibility rule |
| T4 | The quick-sync indexer `rail-squid.squids.live` (and `base-indexer.railgun.org`) | C1, C2 | Hard-wired by `wl init.js:90`. Declared by the adapter since R1 (`rg:disclosures.ts:19`, `:60`; W6 RG-PRIV-01 FIXED). A configuration without it exists: the runtime replaces the quick-sync modules at build time and reads the logs over RPC (S3, `rt:DEVIATIONS.md:11`). Tested on 31337 only (RT-W03) | For a public chain: accept and disclose the indexer, or name another source of the TXID tree that POI needs. A log scan alone does not give it on Sepolia (row 5) |
| T5 | The IPFS gateway `ipfs-lb.com`, with circuit-file hashes trusted from the npm tarball | C1, C2 (first proof per shape); the machine that builds the runtime, which can be a job of the RAILGUN workflow (C4) | Hard-coded in the SDK. Declared since R1 (`rg:disclosures.ts:20`, `:61`). vkey pinned by the adapter; zkey and wasm hashes are port-attested: ACCEPTED-RESIDUAL R1-W6S-06 (the harness port and the runtime measure the loaded bytes) | Accept the gateway, or self-host the files (needs D7/licence counsel) |
| T6 | Waku service nodes (`rootedinprivacy.com`) and third-party broadcasters | C2 only | Not enabled | Only if relayed submission is ever proposed |
| T7 | RAILGUN contract governance: the owner can change fees (up to 50%), vkeys and the implementation between quote and inclusion | All configurations | Pins re-checked after proving or populating, before the transaction is returned (`rg:provider.ts:1014`, `:1093`). The fee is disclosed as `exact` "as of" `feeAsOfBlock` with the governance caveat, and reconcile flags a `fee-discrepancy` (`rg:provider.ts:645-647`, `:1151-1162`). `feeAsOfBlock` is now read before the fees, so the shown fee is never older than the block it names (`rg:deployment.ts:208-211`; DOC-2 FIXED, `01d6a70c`). W6-CRYPTO-04 [CONFIRMED, low]: FIXED (disclosure, detection) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 (prevention). Sepolia owner and admin: `sev` `deployment.proxy.viaProxy.owner`, `deployment.proxy.admin` | Accept the governance trust with detection only |
| T8 | npm tarballs as the unit that is pinned. The source has tags for the pinned versions on GitLab; the `.js` and `.json` files of the three SDK packages match them (OD-19), the dependencies were not compared | All configurations | Pinned in the lockfiles of the harness and the runtime; install with `npm ci --ignore-scripts` (`tools/railgun-qualification/README.md:43`; W6S-08 FIXED, doc). Five packages ship native prebuilds that load without install scripts (`tools/railgun-qualification/NOTICE.md:62-69`; W6S-04 FIXED, doc) | Accept tarball-hash provenance |
| T9 | The source of the owner approval record | Any activation | The adapter uses the bound form: provider version `0.3.0` (`rg:provider.ts:36`), deployment digest, `issuedAt`, and an injected `ApprovalVerifier` required off 31337 (`sp:activation.ts:154-187`; `rg:provider.ts:831-835`). W6S-10 [PLAUSIBLE, info]: FIXED (bound API, `83af3d8a`) + ACCEPTED-RESIDUAL R1-W6S-10: the legacy unbound `evaluateActivation` remains for compatibility (`sp:activation.ts:91-111`). No verifier, scheme or key exists | Signature scheme and pinned key (R1-W6S-10) |
| T10 | The host of the app and the runtime page is trusted with recovery words, passphrase and note history: changed code can read them after unlock | Any shipped build | No build ships RAILGUN. The stores are encrypted at rest (OD-12), which does not help against changed code. The app binds the runtime files to one build by the SHA-256 of `manifest.json` (test RT-B02); nothing binds the app itself. The runtime worker shares the origin with the app; its guards are not a hard boundary (W4-RUNTIME-01) | Accept this trust in the host before any hosted use. Whether the runtime needs an origin of its own is OD-10 |

## 6. Not verified

- Behaviour of a POI node with real requests, of the quick-sync indexer under load, of Waku and of a broadcaster. Status
  reads on 2026-12-30 show only that one POI node and the indexer answer (`RESEARCH.md` sections 8 and 10). Everything
  else comes from reading source and docs, or from local runs.
- Whether the unchanged SDK falls back to RPC log scans when the indexer is down, and whether it checks indexer data
  against on-chain roots.
- Liveness of Sepolia broadcasters.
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
    aggregator. The committed evidence was restored afterwards (`rep:r1b-d.md` FINDINGS).
  - A read of the same pins on 2026-12-30 at block 12441075: all still match. That output is not committed. Two more
    reads on the same day, at blocks 12443161 and 12443162, gave the same result and are committed as
    `ev:provenance-sepolia-2026-12-30.json` and
    `tools/railgun-qualification/sepolia/evidence/sepolia-verification-2026-12-30.json` (`EVIDENCE.md` section 10.3).
  - Fix: `verify.mjs` now runs only when executed directly (`tools/railgun-qualification/sepolia/verify.mjs:324`), and
    the POI probe is opt-in (`:9-11`, `:38`, `:135`).
- The harness E2E (port, recovery, local) and the runtime on the final head. To be filled by the qualification run:
  `harness.localE2e`, `harness.portE2e`, `harness.recoveryE2e`, `runtime.e2e` (`EVIDENCE.md` section 10.4).
