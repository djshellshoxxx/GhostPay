# GP-RAILGUN-01 privacy and trust assessment (mission section 10)

Status: evidence document for the owner. RAILGUN stays dormant, disabled by default and unrouted. Nothing here
activates it, approves a network, token or service, or makes a privacy promise to users.
Date: 2026-12-16.

## How to read this document

- Code basis: integration head `96f099b3` of branch `nodata/quirky-franklin-vz6apa`. A W6 remediation round is
  changing the packages in other worktrees right now. Where a W6 finding is still open at `96f099b3`, the text says
  **open (remediation pending)**. Re-check those lines after the remediation merges.
- Every statement has a source. `[UNVERIFIED]` means nobody checked it in this qualification.
- Path shorthands:
  - `sp:` = `packages/settlement-provider/src/`, `rg:` = `packages/settlement-railgun/src/`.
  - `ev:` = `tools/railgun-qualification/evidence/`, `bev` = `tools/railgun-qualification/browser/evidence/browser-perf.json`.
  - Evidence keys are written `file` + `key.path`.
- Upstream code:
  - `wl` = `@railgun-community/wallet@11.3.5`, `eng` = `@railgun-community/engine@9.9.1`,
    `sm` = `@railgun-community/shared-models@8.2.3`. These are npm tarballs as installed by the W1 harness
    (`tools/railgun-qualification/package-lock.json`; node_modules is gitignored). Paths are under `dist/`.
  - `wk` = `@railgun-community/waku-broadcaster-client-web@10.0.1`, from `npm pack`. W6 and this author read it; it was
    never executed.
  - `snarkjs@0.7.6` comes with its own nested `ffjavascript@0.3.1`.
  - `fx` = Railgun-Privacy/contract @ `36bcf5ed7cf94bfafb6e1a303e1832c769c16780`
    (https://github.com/Railgun-Privacy/contract, checkout `.integration-fixtures/railgun-contract`).
  - The Sepolia implementation matches upstream `4beb117`/`665a08e` modulo links and metadata, not `36bcf5ed`
    (`ev:provenance-sepolia.json` `verdict`, `matchingCommit`). The Shield, Transact, Unshield and Nullified event
    topics from the `36bcf5ed` ABI do match Sepolia logs (`tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`
    `liveness.counts`).
- W6 = the independent review of 2026-12-16. Each finding is cited by its ID, with the verifier's verdict and severity
  in brackets. The review result is a session artifact and is not committed to the repo.

## Configurations covered

| ID | Configuration | Status in the adapter at `96f099b3` |
|---|---|---|
| C1 | Self-submission: the user's public 0x wallet signs and pays gas | Supported. Deposits (shields) are self-submission only in every configuration (`rg:provider.ts:224`); spends offer self-submission (`rg:provider.ts:218`). Applies on a Private POI chain such as the Sepolia candidate, which is not approved, and nothing was ever broadcast to Sepolia (`rg:deployment.ts:98-110`, `packages/settlement-railgun/README.md:204-206`). |
| C2 | External upstream Waku broadcaster (relayed submission) | **Described, NOT enabled.** Relayed submission is offered only when the chain is not 31337 and a broadcaster port is injected (`rg:provider.ts:206`). Otherwise it is `unsupported` (`rg:provider.ts:235-236`), and a relayed intent fails with `CAPABILITY_UNSUPPORTED` (`rg:provider.ts:245`, `:270`). No broadcaster port exists in the repo or the harness: `tools/railgun-qualification/src/port.mjs:7,44-47` has `RELAYED_SUBMISSION.supported: false`. Evidence: `ev:port-e2e.json` `g["relayed.noBroadcaster"].code` and `g["relayed.unavailableBroadcaster"].code` are both `CAPABILITY_UNSUPPORTED`, with no port calls and no journal record. The broadcaster port has only `quote()` (`rg:port.ts:167-169`). Neither the port output nor `AuthorizedSubmission` carries pre-transaction POI data (`rg:port.ts:116-120`, `rg:provider.ts:72-80`), so even with an injected quote port the hand-off to a broadcaster would be incomplete (inference from the interfaces; not tested). |
| C3 | Local anvil 31337 qualification | Supported for synthetic assets only. No Private POI requirement (`rg:provider.ts:114`, `:332`). |

## 1. Cryptographic confidentiality

What the upstream design keeps out of clear on chain (under the BN254 and trusted-setup assumptions below), and what
depends on it:

- **Notes.** A note commitment is `Poseidon(npk, tokenID, value)` (`fx contracts/logic/RailgunLogic.sol:201-211`).
  Here `npk = Poseidon(Poseidon(spending public key, nullifying key), random)` (`fx contracts/logic/Globals.sol:79`).
  For a private transfer, amount, token and both 0zk parties are therefore not in clear on chain. The adapter
  declares the same (`rg:provider.ts:140-146`).
- **Note ciphertexts.** Each output carries `CommitmentCiphertext` (`fx Globals.sol:38-44`). Its fields:
  - `ciphertext[4]`: IV and tag, encoded master public key, random and amount, and token;
  - `blindedSenderViewingKey` and `blindedReceiverViewingKey`;
  - `annotationData` and `memo`.

  Holders of the matching viewing key can read it. The honest engine also encrypts `memo` and `annotationData`
  (`eng note/transact-note.js:153-176`, cited in W6-CRYPTO-01 [CONFIRMED, low]).
- **Proofs.** Groth16 over BN254 (alt_bn128). Every official vkey declares `groth16`/`bn128`
  (`docs/qualification/gp-railgun-01/BN254.md` section 2). The circuit takes merkle membership and note values as
  private inputs. Its public inputs are the merkle root, nullifiers, output commitments and the bound-params hash
  (`docs/qualification/gp-railgun-01/RESEARCH.md:117`, citing GP-CS-01 PROTOCOL.md / circuits-v2 @0aa2d13).
- **Security level.** BN254 is estimated at about 100 bits (CFRG draft @8187083d, quoted in `BN254.md` section 3).
  How that estimate maps to the cost of breaking privacy or forging proofs is `[UNVERIFIED]` (`BN254.md` section 3).
  Owner decision D1 stays open.
- **Trusted setup.** The participant list and an independent transcript verification are `[UNVERIFIED]`
  (`RESEARCH.md:116`).
- **Viewing keys.** Anyone given a viewing key can read the wallet's history. Upstream docs describe viewing keys as
  shareable and irrevocable (`RESEARCH.md:182`).

What GhostPay adds or checks:

- **No cryptography of its own.** The adapter uses `poseidon-lite` 0.3.0 and `@scure/base` 1.2.6 only to recompute
  commitments and to decode 0zk addresses (`packages/settlement-railgun/README.md:164-176`).
- **Ciphertexts are not checked.** The adapter checks only how many ciphertexts there are (`rg:calldata.ts:197`).
  It cannot tell whether the recipient can decrypt a note, and it does not inspect `memo` or `annotationData`.
  W6-CRYPTO-01 [CONFIRMED, low]: **open (remediation pending)**.
- **Proving stays on the device.** In the browser, snarkjs 0.7.6 passes the full witness, private inputs included,
  to multi-exponentiation (`snarkjs src/groth16_prove.js:85-97`). Its `ffjavascript` 0.3.1 posts that work to Web
  Workers (`src/threadman.js:186`) unless single-thread mode is set. The browser run confirms the SDK creates
  `blob:` workers (`bev runs.ghostpayCspWasm.cspViolations`). The data never leaves the device, but this conflicts
  with the GhostPay rule against posting secrets to workers
  (`.claude/skills/ghostpay-security-invariants/SKILL.md:22-23`). Single-thread proving avoids worker hand-off but
  froze the page for about 2.5 s per proof (`bev summary.baseline.proofMainSingleThread`). This needs an owner ADR.

Not covered by cryptographic confidentiality:

- **Public by design:** shields, unshields and transaction metadata (section 2).
- **Off-chain data:** whatever leaves the device for services (sections 4 and 6).
- **Local storage:** whatever is stored on the device (section 3).

## 2. Public blockchain observability

Sources:
- Events: `fx contracts/logic/RailgunLogic.sol:65-82`.
- Transaction and bound-params layout: `fx Globals.sol:57-82`.
- Adapter declarations: `rg:provider.ts:105-153`.
- `msg.sender` is the signer of the outer transaction: the user's public wallet in C1, the broadcaster's EOA in C2.

| Item | Shield (deposit) | Private transfer | Unshield (withdrawal) |
|---|---|---|---|
| `msg.sender` | **Always the user's public wallet**: deposits are self-submit only (`rg:provider.ts:224`). An ERC-20 `approve` from the same address usually precedes it (`rg:provider.ts:309`) | C1: user's public wallet (`rg:provider.ts:107`). C2: broadcaster EOA | C1: user's public wallet. C2: broadcaster EOA |
| Token | Public (`Shield` event `commitments[].token`) | Not in clear (inside the commitment and ciphertext) | Public (`Unshield` event `token`) |
| Amount | Public: the net note `value` and `fees[]` in the `Shield` event, plus the ERC-20 transfer | Not in clear | Public: `Unshield` event `amount` and `fee` |
| Recipient | 0zk address not in clear. The note's `npk` is public in the event | 0zk address not in clear | **0x recipient public** (`Unshield.to`) |
| Fees | Protocol shield fee public (25 bps on Sepolia: `sepolia-verification.json` `deployment.proxy.viaProxy.shieldFee`). Gas public, paid by the public wallet | No protocol fee (`rg:provider.ts:112`). C1: gas public, paid by the public wallet. C2: gas paid by the broadcaster; the broadcaster fee is a private note (`wl services/transactions/tx-generator.js:100-105`) and `minGasPrice` is public in bound params | Protocol unshield fee public (25 bps on Sepolia: `...viaProxy.unshieldFee`). Gas as for a transfer |
| Timing | Block and time public | Block and time public | Block and time public |
| Other public data | Shield ciphertext (encrypted) | Circuit shape (number of nullifiers and commitments), merkle root, nullifiers, commitment hashes, ciphertexts, `chainID` (`Globals.sol:57-76`) | As for a transfer, plus the unshield preimage |

Consequences that need no cryptographic break (stated in `rg:provider.ts:107`, `:128`):

- **Self-submission links your public wallet.** In C1 the same public wallet appears as the shield depositor and as
  the sender of later transfers and unshields. Chain observers can link those operations to each other.
- **Amounts and timing can be matched.** Even in C2, a shield of X followed by an unshield of about X can be matched
  on amount and time. RAILGUN does not hide that.
- **The payee can learn the payer's public address in C1.** A payee's wallet finds the `Transact` event that
  carries its note, and that transaction's `msg.sender` is public. This is an inference from the event layout
  (`fx RailgunLogic.sol:65-70`); it was not tested.

Local 31337 (C3): the same data exists, but only on the local anvil. Nothing reaches a public chain
(`ev:local-e2e.json` `scope`).

## 3. Browser privacy

The SDK runs only in the isolated harness. `apps/web` does not import the dormant RAILGUN UI and adds no SDK
dependency (`apps/web/src/features/future/railgun-settlement/dormant.test.ts:27-56`). The facts below come from the
headless Chromium harness (`bev`).

- **Engine database.** In a browser this is IndexedDB through `level-js` 6.1.0
  (`tools/railgun-qualification/browser/README.md:36-37`).
  - Only the `wallet/<id>` record is AES-GCM encrypted (`eng database/database.js:132`, `putEncrypted`).
  - Decrypted received and sent notes are written as plain msgpack (`eng wallet/abstract-wallet.js:535-577`). They
    hold value, token hash, random, sender and recipient 0zk addresses, memo, block number, nullifier, blinded
    commitment and POI status.
  - Anyone with the browser profile, a disk image, or same-origin script on the static host can read the full
    private payment history without a key.
  - This conflicts with EP-VAULT-1 (`docs/remote/privacy-specs/external-pools.md:234`). The package has no browser
    engine adapter, and the harness uses `memdown` (`tools/railgun-qualification/src/engine.mjs:14,125`).
  - W6 RG-PRIV-02 [PLAUSIBLE, low as a reachable bug; an activation-blocking design requirement]:
    **open (remediation pending)**. Possible fixes: an encrypting LevelDOWN wrapper keyed from `@ghostpay/secret-box`,
    or in-memory storage with a rescan on unlock.
- **Circuit file cache.** The browser harness stores circuit files in IndexedDB
  (`tools/railgun-qualification/browser/README.md:38`): 9,132,186 bytes decompressed for 01x02 (W5 measurement;
  `bev runs.baseline.stats.artifactStoreBytes`).
  The cached shapes show which transaction sizes the device has proved.
- **CSP.**
  - Today's GhostPay CSP (`apps/web/index.html:13`, `apps/web/public/_headers:5`) stops the SDK: engine start fails
    because `script-src 'self'` has no `'wasm-unsafe-eval'` (`bev summary.ghostpayCsp.failures`).
  - With `'wasm-unsafe-eval'` added, proving hangs with no error until the 90 s timeout. `worker-src 'self'` blocks
    snarkjs `blob:` workers (`bev summary.ghostpayCspWasm.failures`, `runs.ghostpayCspWasm.cspViolations`).
  - Proving works only with `'wasm-unsafe-eval'` and `worker-src 'self' blob:` (`bev cspScenarios`,
    `summary.ghostpayCspWasmBlob`).
  - Both relaxations need owner approval.
  - `connect-src 'self' https: wss:` allows any HTTPS or WSS host, so the CSP does not limit RAILGUN egress to named
    hosts.
- **Runtime detection.** Under the blocking CSP, `sp:runtime.ts:30` (`WebAssembly.validate`) still reports
  WebAssembly as present. Found by W5; still in code at `96f099b3`.
- **WebAssembly is required.** With WebAssembly disabled (`--jitless`), engine start fails with "WebAssembly is not
  defined", and the SDK has no JavaScript fallback (`bev runs.wasmDisabled`). The provider's simulated
  `tor-browser-safer-like` profile fails closed with `RUNTIME_UNSUPPORTED` (`sp:runtime.ts:57,91-93`).
- **Not tested:** Firefox, WebKit/Safari, Tor Browser, physical mobile devices and headed Chromium (`bev notTested`).

## 4. Network-layer privacy

| Destination | Contacted in | What it learns about the user's network identity |
|---|---|---|
| EVM JSON-RPC (adapter `ChainReader`, engine provider, and the user's wallet RPC) | C1, C2; C3 uses loopback anvil (`ev:port-e2e.json` `egress.engineRpc`) | IP address and timing of every read. The reads include the transaction's merkle root and nullifiers **before submission, in both modes** (`rg:verify.ts:55-56`, called at `rg:provider.ts:487`). In C1 it also gets an `eth_call` simulation of the full calldata from the user's address (`rg:verify.ts:57`), plus nullifier and receipt lookups during reconcile (`rg:provider.ts:556-560`). So the RPC can tie the user's IP to specific RAILGUN transactions, in C2 too. |
| Private POI node | C1, C2 on POI chains; not on 31337 (`ev:local-e2e.json` `egress.poiSentinelRequests` is empty) | IP and timing, attached to the wallet's blinded commitments (section 6) |
| Quick-sync indexer (`rail-squid.squids.live`) | C1, C2 on supported networks; Hardhat has no source (`tools/railgun-qualification/src/engine.mjs:165`) | IP, chain, scan start block and timing |
| IPFS gateway `https://ipfs-lb.com` | Every configuration, on the first proof of each circuit shape. C3 cold cache: `ev:local-e2e-run1-clean-cache.json` `egress.artifactDownloads` (6 files, 10,082,188 B). Warm cache: 0 bytes (`ev:local-e2e.json` `egress.artifactBytesDownloaded`). The browser harness used a local mirror (`tools/railgun-qualification/browser/README.md:6-7`; `bev runs.baseline.egress` records the `ipfs-lb.com` URLs it served) | IP, the circuit shape in the URL path, and that a spend is about to happen |
| Waku service nodes (`relay-a`, `relay-b` and `client-edge.rootedinprivacy.com`) | C2 only (not enabled) | IP, content topic and timing (`wk dist/models/constants.js:31-33`; light-push at `waku/waku-broadcaster-waku-core-base.js:135`; W6 RG-DOC-01 [CONFIRMED]) |
| Broadcaster | C2 only (not enabled) | Upstream docs say the user's IP is not sent to the broadcaster `[UNVERIFIED]`. The Waku service nodes above do see it. |

**Tor.** Not tested. No Tor Browser run was made (`bev notTested.torBrowser`).
- Tor Browser at Safer or Safest turns WebAssembly off according to Tor Project sources. That would stop the SDK
  (`rg:ui-model-status.ts:317-330`); not tested in Tor Browser itself.
- Waku over Tor is `[UNVERIFIED]`.
- Tor, if it works, would keep the user's IP address from the services above; they would still see timing and
  request content. It does not change anything in section 2 (what is public on chain). It also does not stop a POI
  node from grouping a wallet's blinded commitments (section 6).

## 5. Wallet metadata

- **0zk address.** It encodes the master public key and the viewing public key (`rg:address.ts:40-45`). The address
  is public receive data. Anyone who has it can check it against a fingerprint (section 7).
- **Public 0x wallet.**
  - In C1 it is the on-chain sender of every operation.
  - In all configurations it is the shield depositor (section 2).
  - A shield also needs a signature from this wallet, requested by the RAILGUN engine (`rg:provider.ts:310`).
- **BIP39 password.** Supported in engine 9.9.1 and never persisted (`RESEARCH.md:178`;
  `packages/settlement-railgun/src/recovery/README.md:159-164`; engine source
  `eng wallet/railgun-wallet.js:302,317-318`).
- **Wrong password or index.** On a fresh database, a wrong password or index silently creates a different, empty
  wallet. The adapter checks a fingerprint before restore (`recovery/README.md:163-164`).
- **Creation block and scan heights.** They set where scans start. The RPC and the indexer see that start, which
  hints at the wallet's age (section 4).
- **Error messages with block numbers.** Some recovery errors include activity block numbers
  (`rg:recovery/safeguards.ts:118`: last scan block and last activity block; `rg:recovery/restore.ts:496`: scan
  checkpoint block; `rg:recovery/restore.ts:502` names only the chain id). W6 RG-PRIV-04 [CONFIRMED, info]:
  **open (remediation pending)**. GhostPay web forbids telemetry, so today the exposure is local logs only.
- **Sender visible to recipient.** The harness port passes `showSenderAddressToRecipient = false` and no memo
  (`tools/railgun-qualification/src/port.mjs:287`). `TransferRequest` has no memo field (`rg:port.ts:98-100`).
  Whether the recipient can still learn the sender's 0zk address with that flag off is `[UNVERIFIED]`.

## 6. External service metadata

What each service receives beyond its network view (section 4):

- **POI node.**
  - After balance scans, the engine sends batches of all the wallet's received blinded commitments, tagged Shield or
    Transact (`eng wallet/abstract-wallet.js:1904-1925` refresh; `wl services/poi/poi-node-request.js:131-140`).
  - For POI submission it also sends `blindedCommitmentsOut` and `railgunTxidIfHasUnshield`
    (`wl services/poi/wallet-poi-node-interface.js:131-140`).
  - A blinded commitment is `poseidon(commitmentHash, npk, globalTreePosition)`. A shield's `npk` and position are
    public, so the operator can tie shield notes to the depositor address.
  - A sender's `blindedCommitmentsOut` equals what the recipient later queries, so IP and timing can link payer and
    payee and deposits to withdrawals.
  - Source: W6 RG-PRIV-01 [CONFIRMED, medium], read from source. Its linkage power against a live POI node is
    `[UNVERIFIED]`.
  - In C2, the client also builds pre-transaction POIs (`wl tx-generator.js:112-113`), which needs POI merkle proofs
    from the node (`wl wallet-poi-node-interface.js:125`). The details are `[UNVERIFIED]`.
- **Quick-sync indexer.**
  - Hard-wired at engine init (`wl services/railgun/core/init.js:90`). Sepolia endpoints:
    `wl services/railgun/quick-sync/V2/graphql/index.js:148` and `railgun-txids/graphql/index.js:118`.
  - Queries carry block numbers only (`wl quick-sync/V2/quick-sync-events-graph-v2.js:44-61`); no viewing keys.
- **IPFS gateway.**
  - Hard-coded host and roots (`wl services/artifacts/artifact-util.js:9-11`).
  - Integrity: downloads are SHA-256 checked for zkey and wasm. `vkey.json` is not checked
    (`wl artifact-hash.js:39-40`), and cached files are not re-hashed (`wl artifact-downloader.js:41-42`).
- **Broadcaster (C2).** It decrypts:
  - `to` and the full calldata (proof, nullifiers, commitments, ciphertexts, and unshield recipient and amount);
  - `chainID`, `feesID`, `useRelayAdapt` and `preTransactionPOIsPerTxidLeafPerList`
    (`wk dist/transact/broadcaster-transaction.js:77-90`).

  It also receives the fee note in a token it chose.

How the adapter's disclosures compare (W6 RG-PRIV-01 [CONFIRMED, medium] and W6-02 [PLAUSIBLE, info], both
**open (remediation pending)**):

- `TXT.poi` says the POI node sees only IP and timing (`rg:provider.ts:108`). The eligibility-service entry in
  `guaranteeFor` lists only `ip-address` and `timing` (`rg:provider.ts:123`).
- No capability or guarantee names the `indexer` or the `artifact-host`. `artifact-host` appears only in
  `availability().dependsOn` (`rg:provider.ts:364`), although both values exist in `sp:provider.ts:15`.
- `balance-read` declares no external service (`rg:provider.ts:231`), yet a scan on a POI chain contacts the POI
  node and the indexer.
- For a relayed intent, `authorize` calls `broadcaster.quote` (`rg:provider.ts:416` via `:279-285`) before the
  consent check (`rg:provider.ts:418`). With the upstream client, that quote reads a local fee cache and sends
  nothing to a broadcaster (W6-02 verdict).
- Not a W6 finding (found in this verification): for a self-submitted private transfer, the recipient entry in
  `visibleTo` lists only `amount`, `asset` and `timing` (`rg:provider.ts:143,145`). Section 2 infers that a C1
  payee can read the payer's public address from the `Transact` transaction. If that holds, the declaration
  understates what the payee learns. The inference is `[UNVERIFIED]` (not tested).

## 7. Recovery data confidentiality

- **Inventory** (`packages/settlement-railgun/src/recovery/README.md:57-83`).
  - Contents:
    - a wallet fingerprint, the derivation index, and a flag for whether a BIP39 password is used;
    - a sequence number and journal coverage;
    - per chain: creation, scan and activity blocks;
    - per intent: digest, state, tx hash, nullifiers and inclusion block.
  - The tx hashes and nullifiers tie the user to specific on-chain transactions.
  - The `sha256:` line detects corruption only. It is neither encryption nor authentication (`README.md:70-71`).
  - Confidentiality depends on the caller's encrypted store, for example `Vault.putCache` (scrypt + AES-GCM through
    `SecretBox`) (`README.md:75-79`).
  - The inventory is not part of the shipped backup format until the owner approves it (`README.md:81-83`).
  - The encoder has no size cap while the decoder refuses anything over 1 MiB. W6 RG-INFO-01 [CONFIRMED, info]:
    **open (remediation pending)**.
- **Fingerprint and restore session key.**
  - The fingerprint is a tagged SHA-256 of the public 0zk address (`rg:recovery/inventory.ts:100-110`).
  - The session store key is `railgun-restore:<fingerprint>` (`rg:recovery/restore.ts:170-172`).
  - Someone with a device or backup image and a list of candidate 0zk addresses can confirm which wallet a record
    belongs to. If the session payload is unencrypted, they also learn activity blocks.
  - W6 RG-PRIV-03 [CONFIRMED, info]: **open (remediation pending)**. Suggested fix: derive the fingerprint from a
    secret, use a random session id, and always encrypt session payloads.
- **Intent journal.**
  - Record fields `intentDigest`, `version`, `state`, `everSubmitted` and `released` are stored as given
    (`sp:journal.ts:8-17`).
  - The payload holds the operation, tree, nullifiers, npk and tx digests (`rg:provider.ts:169-176`). It is sealed
    through caller-supplied `seal`/`open` (`rg:provider.ts:42-44`).
  - No production sealer exists. Tests use an identity seal (`packages/settlement-railgun/DEVIATIONS.md` W3-D13). The
    harness uses a "TEST-ONLY tagged reversible wrapper ... NOT encryption" (`ev:port-e2e.json` `journalSeal`).
  - `seal`/`open` take no associated data, so a sealed payload is not bound to its record. W6 RG-INFO-01
    [CONFIRMED, info]: **open (remediation pending)**.
  - Intent digests come from intents with a 128-bit random id (`sp:lifecycle.ts:40`, `:72-79`), so they cannot be
    dictionary-checked from payment details alone.
- **Secrets.**
  - Seed words, the BIP39 password and the index are never stored by the recovery module
    (`recovery/README.md:29`). Spending and viewing keys stay inside the port (`rg:port.ts:24-26`).
  - The engine encryption key protects only the wallet record (`rg:recovery/requirements.ts:42`).
- **Restore is visible to the network.** A restore rescans from the creation block or the contract start block
  through the RPC and the indexer, so those services see a scan (`recovery/README.md:207-208`).

## 8. Protocol eligibility and integrity

**Private POI (PPOI) model:**
- It applies when the network's POI launch block has passed (`wl services/poi/poi-required.js`). On Sepolia that block is 5944700
  (`sepolia-verification.json` `poi.sepoliaPoiLaunchBlock`). There is none on Hardhat (`ev:local-e2e.json`
  `engine.poiRequiredOnHardhat` = false).
- One required list, "Chainalysis OFAC Sanctions API" (`sm models/proof-of-innocence.js:37-44`).
- New shields wait 1 hour on mainnet and 1 minute on testnets (`sm proof-of-innocence.js:28-31`).
- The contract does not enforce POI. Upstream wallets enforce it by spending only the `Spendable` bucket when POI is
  required (W6-05 verdict: `eng poi/poi.js:245-251`, `transaction/transaction-batch.js:102-103`). Broadcasters check
  POI before relaying (`RESEARCH.md:149`, citing docs).
- Self-submission generates no pre-transaction POIs (`wl tx-generator.js:112-113`). Whether funds a payee receives
  that way become spendable is `[UNVERIFIED]` (`RESEARCH.md:149`).
- The SDK has no default POI node (`sepolia-verification.json` `poi.poiNodeUrlDefaultsInSdk`). The documented
  aggregator probe failed (`poi.documentedPublicAggregator.probe`).
- PPOI is screening against a third-party list. It is an eligibility rule, not a privacy property, and it costs the
  metadata described in section 6.

**What the adapter verifies itself** (`packages/settlement-railgun/README.md:61-77`, `:91-118`):
- Deployment pins before every operation and again after proving (`rg:provider.ts:436`, `:486`): chain id, proxy
  and implementation code hashes, pause flag, and fees no higher than the pin.
- Canonical calldata and upstream `validateTransaction` rules.
- Recomputed output commitments, and the recipient `npk` derived from the 0zk key.
- The vkey's canonical digest equals the pin and the on-chain `getVerificationKey` (`rg:verify.ts:34-37`).
- The injected verifier returns exactly `true` (`rg:verify.ts:38-44`).
- The root is in the contract's root history and the nullifiers are unspent (`rg:verify.ts:55-56`).
- In C1, a simulation from the submitter, never from the bypass origin (`rg:chain.ts:61-62`, `rg:verify.ts:57`).
- 16 on-chain negatives were rejected with state unchanged (`ev:local-e2e.json` `negatives`).

**What it cannot verify** (each item is open at `96f099b3`):
- **POI status.** `verified` comes from bucket balances the port reports (`rg:provider.ts:327-351`, W3-D11).
  W1c D1: a port that lies about POI is accepted. `authorize` returned a transaction and recorded `submitted`
  (`ev:port-e2e.json` `defects[0]` `f.v.poiLieNotDetectable`, `f.cases["v.poiLie"]`). Owner decision: accept "POI
  trusts the port" or require independent POI evidence.
- **Deployment re-validation.** The factory does not call `validateDeployment` (`rg:provider.ts:192-214`). The
  engine cross-check `s.poiRequired !== d.poiRequired` (`rg:provider.ts:405`) stops a tampered deployment unless the
  port lies as well. W6-05 [PLAUSIBLE, info]: **open (remediation pending)**.
- **Recipient decryptability, memo and annotationData** (section 1). W6-CRYPTO-01: open.
- **Which circuit files the prover actually loaded.** The adapter compares SHA-256 strings the port reports
  (`rg:verify.ts:33`). Soundness still rests on the pinned vkey and the on-chain key. W6S-06 [PLAUSIBLE, low]: open.
- **An honest verifier.** The verifier is injected and gets no known-answer test (`rg:verify.ts:40`). In C1 the
  simulation from the submitter still catches a bad proof. W6-CRYPTO-03 [CONFIRMED, info]: open.
- **Governance changes before inclusion.**
  - The RAILGUN owner can raise the unshield fee to 50% or change vkeys or the implementation after the quote.
  - The fee is disclosed as `exact` (`rg:provider.ts:293-295`), and reconcile does not compare the `Unshield` event
    amount (`rg:provider.ts:519-543`).
  - Sepolia owner: `sepolia-verification.json` `deployment.proxy.viaProxy.owner`.
  - W6-CRYPTO-04 [CONFIRMED, low]: open.
- **Sepolia provenance.** The implementation matches upstream `4beb117`/`665a08e` modulo links and metadata, not the
  `36bcf5ed` source the local tests used (`ev:provenance-sepolia.json`; W6S-01 [CONFIRMED, low]).

## 9. Who can observe what

Legend:
- **Yes**: the party receives or can read it.
- **Partial**: only in the case the footnote names.
- **No**: not from this configuration's data flows.
- **n/a**: the party is not involved.

Columns:
- (a) the user's IP address
- (b) the user's public 0x address
- (c) shield or unshield amount and token
- (d) private-transfer amount and token
- (e) the recipient (0zk for a transfer, 0x for an unshield)
- (f) links between the user's notes or transactions
- (g) timing
- (h) full private history (notes, balances, counterparties, memos)

### C1: self-submission through the user's public wallet (POI chain, for example the Sepolia candidate)

| Party | a | b | c | d | e | f | g | h |
|---|---|---|---|---|---|---|---|---|
| Chain observers | No [1] | Yes | Yes | No [2] | 0x: Yes; 0zk: No | Yes [3] | Yes | No |
| RPC provider(s) | Yes | Yes | Yes | No [4] | 0x: Yes [5]; 0zk: No | Yes [5] | Yes | No |
| POI node | Yes | Partial [6] | Partial [6] | No [4] | Partial [6] | Yes [6] | Yes | Partial [6] |
| Quick-sync indexer | Yes | No | No | No | No | Partial [7] | Yes | No |
| IPFS gateway | Yes | No | No | No | No | No | Yes [8] | No |
| Waku service nodes | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| Broadcaster | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| Payee | No | Yes [9] | Yes (own payment) | Yes (own payment) | itself | Partial [9] | Yes | No |
| Local device / browser profile | n/a | Yes | Yes | Yes | Yes | Yes | Yes | Yes [10] |
| GhostPay (static host only, no backend) | Partial [11] | No | No | No | No | No | Partial [11] | No |

### C2: external upstream Waku broadcaster (described, NOT enabled; `CAPABILITY_UNSUPPORTED` today)

| Party | a | b | c | d | e | f | g | h |
|---|---|---|---|---|---|---|---|---|
| Chain observers | No [1] | Shields only [12] | Yes | No [2] | 0x: Yes; 0zk: No | Partial [3] | Yes | No |
| RPC provider(s) | Yes | Shields only [12] | Yes | No [4] | 0x: `[UNVERIFIED]` [13]; 0zk: No | Yes [5] | Yes | No |
| POI node | Yes | Partial [6] | Partial [6] | No [4] | Partial [6] | Yes [6] | Yes | Partial [6] |
| Quick-sync indexer | Yes | No | No | No | No | Partial [7] | Yes | No |
| IPFS gateway | Yes | No | No | No | No | No | Yes [8] | No |
| Waku service nodes | Yes [14] | No | No | No | No | Partial [14] | Yes | No |
| Broadcaster | `[UNVERIFIED]` [14] | No | Unshield: Yes [15] | No; sees its own fee [15] | 0x: Yes; 0zk: No | Partial [15] | Yes | No |
| Payee | No | Shields only [12] | Yes (own payment) | Yes (own payment) | itself | Partial | Yes | No |
| Local device / browser profile | n/a | Yes | Yes | Yes | Yes | Yes | Yes | Yes [10] |
| GhostPay (static host only, no backend) | Partial [11] | No | No | No | No | No | Partial [11] | No |

### C3: local anvil 31337 qualification (synthetic keys and assets)

| Party | a | b | c | d | e | f | g | h |
|---|---|---|---|---|---|---|---|---|
| Chain observers (local anvil only) | No | Yes [16] | Yes [16] | No [2] | 0x: Yes [16] | Yes [16] | Yes [16] | No |
| RPC provider | n/a: loopback anvil [17] | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| POI node | n/a [18] | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| Quick-sync indexer | n/a [19] | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| IPFS gateway | Cold cache only [8] | No | No | No | No | No | Cold cache only | No |
| Waku service nodes | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| Broadcaster | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |
| Payee | synthetic wallet in the same process | | | | | | | |
| Local device / process | n/a | Yes | Yes | Yes | Yes | Yes | Yes | Yes [20] |
| GhostPay | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |

Notes:

1. Chain data carries no IP address. Peer-to-peer nodes that relay a transaction may see where it entered the
   network `[UNVERIFIED]`.
2. Hidden by commitments and ciphertexts (section 1), under the BN254 and trusted-setup assumptions that remain open.
3. In C1 the same public wallet shields and submits later operations (`rg:provider.ts:107`). In every configuration,
   amount and timing correlation stays possible (`rg:provider.ts:128`).
4. Not in clear in any call the adapter makes. What the engine's gas estimates for unproven transfers send is
   `[UNVERIFIED]`.
5. Before submission it reads the merkle root and nullifiers (`rg:verify.ts:55-56`). In C1 it also simulates the
   full calldata from the user's address, unshield recipient included (`rg:verify.ts:57`). Reconcile reads
   nullifiers and receipts (`rg:provider.ts:556-560`). The adapter's declared RPC view (`rg:provider.ts:121`) lists
   IP, timing, scan range and the public address, but not these transaction-specific reads. Found while writing
   this document; not a W6 finding.
6. W6 RG-PRIV-01 (section 6): the node gets the wallet's blinded commitments, which it can cluster and tie to public
   shields and to the counterparty's queries. Linkage power was read from source and never measured against a live
   node. Amounts inside transfer notes are not sent `[UNVERIFIED in detail]`.
7. The scan start block and request times (`wl quick-sync-events-graph-v2.js:44-61`).
8. Only on the first proof of each circuit shape per device. The request comes just before proving, so it shows
   that a spend is being prepared, and the URL path shows the shape. After that the cache serves it
   (`wl artifact-downloader.js:41-42`).
9. For an unshield, `msg.sender` is public. For a transfer, the payee can find the `Transact` that carries its note
   and read that transaction's `msg.sender` (an inference; not tested).
10. Plain msgpack notes in the engine database (W6 RG-PRIV-02, **open**). Also: journal records, restore session
    keys and cached circuit files (sections 3 and 7).
11. Today: nothing. RAILGUN is in no GhostPay build (`dormant.test.ts:27-56`). If it were ever shipped, the static
    host would see page and asset requests. Fetching a separate RAILGUN bundle would show that the user is about
    to use RAILGUN (an inference). The host also controls the code it serves, and same-origin script can read the
    engine database (section 3). GhostPay has no backend for RAILGUN. The existing `apps/relayer` is a sweep
    gas-sponsorship relay (`apps/relayer/README.md:1-5`) and has no part in any configuration here.
12. Shields are always self-submitted (`rg:provider.ts:224`). For spends, `msg.sender` is the broadcaster
    (`rg:provider.ts:143-144`, `:150`).
13. In C2 there is no simulation from the user (`rg:provider.ts:487`, `from` undefined). Whether the engine's gas
    estimate for an unproven unshield sends the recipient to the RPC is `[UNVERIFIED]`.
14. Light-push and filter subscriptions go through fixed service nodes (`wk constants.js:31-33`,
    `waku-broadcaster-waku-core-base.js:135`). They see IP, content topic (per chain, `broadcaster-transaction.js:61`)
    and timing; the payload is encrypted to the broadcaster. Whether broadcasters and service nodes share operators,
    and so whether the IP reaches the broadcaster, is `[UNVERIFIED]`.
15. It decrypts the full calldata and the pre-transaction POIs (`wk broadcaster-transaction.js:77-90`). It can match
    them with what later appears on chain.
16. Visible only to processes that can query the local anvil. No public chain is involved (`ev:local-e2e.json`
    `scope`).
17. `ev:port-e2e.json` `egress.engineRpc`: "loopback fault proxy -> anvil only".
18. The loopback POI sentinel received 0 requests (`ev:local-e2e.json` `egress.poiSentinelRequests`,
    `ev:port-e2e.json` `egress.poiSentinelRequests`, `bev poiSentinelRequests`).
19. Hardhat has no quick-sync source (`tools/railgun-qualification/src/engine.mjs:165`). The browser harness refuses
    and records every request outside its local mirror, and none were refused (`bev runs.baseline.egress.refusedRequests`).
20. Node harness: `memdown`, in memory (`tools/railgun-qualification/src/engine.mjs:14,125`). Browser harness:
    `level-js` over IndexedDB, plaintext as upstream (section 3).

## 10. W6 findings that affect this document

| Finding | Verdict | Status at `96f099b3` |
|---|---|---|
| RG-PRIV-01: disclosures understate the POI node, indexer, artifact host and broadcaster | CONFIRMED, medium | open (remediation pending) |
| RG-PRIV-02: engine stores decrypted notes unencrypted at rest | PLAUSIBLE, low (activation-blocking design requirement) | open (remediation pending). `RESEARCH.md` wording corrected in `96f099b3` |
| RG-PRIV-03: fingerprint and session key can be dictionary-checked | CONFIRMED, info | open (remediation pending) |
| RG-PRIV-04: block numbers in error messages | CONFIRMED, info | open (remediation pending) |
| RG-INFO-01: seal/open have no associated data; inventory size cap mismatch | CONFIRMED, info | open (remediation pending) |
| RG-DOC-01: overclaims in the RESEARCH.md privacy table | CONFIRMED, low | corrected in `RESEARCH.md` (`96f099b3`) |
| W6-02: relayed authorize calls the broadcaster quote before consent | PLAUSIBLE, info | open (remediation pending) |
| W6-05: factory trusts the deployment object | PLAUSIBLE, info | open (remediation pending) |
| W6-CRYPTO-01: ciphertext, memo and annotationData unchecked | CONFIRMED, low | open (remediation pending) |
| W6-CRYPTO-03: injected verifier unchecked | CONFIRMED, info | open (remediation pending) |
| W6-CRYPTO-04: governance window; fee disclosed as exact | CONFIRMED, low | open (remediation pending) |
| W6S-06: artifact hashes are reported by the port | PLAUSIBLE, low | open (remediation pending) |
| W1c D1: POI lie accepted | reproduced (`ev:port-e2e.json` `defects[0]`) | open; owner decision |

## 11. Limitations and claims we do not make

We do not claim:

- that RAILGUN, this adapter or GhostPay makes anyone anonymous;
- that RAILGUN, this adapter or GhostPay makes transactions untraceable or unlinkable;
- that they make payments immune to chain analysis;
- that any party listed in section 9 is honest or does not keep logs;
- that Tor, or any network tool, makes shields, unshields, amounts, timing or public-wallet links confidential. Tor
  was not tested, and Tor compatibility is not transaction confidentiality;
- that RAILGUN, the adapter or the upstream SDK is audited. No audit report was found (`RESEARCH.md` section 11), and
  W6 is a self-run, AI-assisted review;
- that BN254 meets a 128-bit target (D1 is open; `BN254.md`).

Limits of the evidence:

- Everything measured ran on local anvil 31337, in Node or headless Chromium, with synthetic keys. Nothing was
  broadcast to Sepolia or any public chain.
- POI node, quick-sync indexer, Waku and broadcaster behaviour comes from reading upstream source and docs, not from
  live runs.
- The matrices describe the code at `96f099b3` and the pinned upstream versions. Pending remediation, a different
  port, other RPC or POI operators, or new upstream releases can change them.
