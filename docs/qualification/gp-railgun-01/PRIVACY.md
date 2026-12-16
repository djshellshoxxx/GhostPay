# GP-RAILGUN-01 privacy and trust assessment (mission section 10)

Status: evidence document for the owner. RAILGUN stays dormant, disabled by default and unrouted. Nothing here
activates it, approves a network, token or service, or makes a privacy promise to users.
Date: 2026-12-16.

## How to read this document

- Code basis: integration head `6867d3e1` of branch `nodata/quirky-franklin-vz6apa`. It contains remediation round 1
  (R1), merged in `48938cc4`. The R1 worker commits are `83af3d8a` (A, settlement-provider), `55d08397` and `84e02a62`
  (B, adapter), `cdf1ddb9` and `8d714535` (C, recovery), `92b54bb8` and `9aeaccc9` (integration), `10ae1934` (F, UI) and
  `0d2ce3a2` (D, harness); `6867d3e1` corrects Sepolia provenance text. The previous version of this file described
  the pre-R1 head `96f099b3`.
- Status words for W6 findings:
  - **FIXED**: changed in code, with the commit and the test that names the finding.
  - **ACCEPTED-RESIDUAL**: a remaining gap that R1 recorded under an `R1-*` decision id. It waits for owner
    confirmation (`OWNER_DECISIONS.md`).
  - **open**: neither.
- Each status was taken from the R1 worker reports and then checked against the code at `6867d3e1`. Where a report and
  the code differ, this file follows the code and says so.
- Test counts are those of the named worker run, on that worker's commit (for example "r1-b.md, `55d08397`"). No R1
  worker report records a run on `6867d3e1`. The runs that cover it are CI on its merge ref `bc9244a`:
  settlement-provider 164/164, settlement-railgun 354/354 and the apps/web unit suite passed; 49 check runs, 45 success,
  3 skipped, 1 neutral, 0 failure (`EVIDENCE.md` section 3.6). The harness E2E was not run on `6867d3e1`, so harness
  results at `6867d3e1` are `[UNVERIFIED]`.
- Every statement has a source. `[UNVERIFIED]` means nobody checked it in this qualification.
- Path shorthands:
  - `sp:` = `packages/settlement-provider/src/`, `rg:` = `packages/settlement-railgun/src/`.
  - `ev:` = `tools/railgun-qualification/evidence/`, `bev` = `tools/railgun-qualification/browser/evidence/browser-perf.json`,
    `sev` = `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`.
  - `rep:` = `docs/qualification/gp-railgun-01/sources/reports/` (R1 worker reports: `r1-a.md`,
    `r1-b.md`, `r1-c.md`, `r1b-integ.md`, `r1b-f.md`, `r1b-d.md`).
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
    (`ev:provenance-sepolia.json` `verdict`, `matchingCommit`, `builds[].compare.verdict`; `rg:deployment.ts:134-141`).
    The Shield, Transact, Unshield and Nullified event topics from the `36bcf5ed` ABI each have non-zero counts in
    Sepolia logs (`sev` `liveness.counts`: 29, 22, 18, 25; `liveness.note`: a signature the deployment does not emit
    would count 0). The W6 verifier for W6S-01 [CONFIRMED, low] found all 14 ABI items the adapter uses in both builds,
    with only `event Action` extra in `36bcf5ed`. Signature equality does not show equal behaviour (OD-06).
- W6 = the independent review of 2026-12-16. Each finding is cited by its ID, with the verifier's verdict and severity
  in brackets. The review result is a session artifact and is not committed to the repo. A further independent review
  of the R1 code is not reflected in this file.

## Configurations covered

| ID | Configuration | Status in the adapter at `6867d3e1` |
|---|---|---|
| C1 | Self-submission: the user's public 0x wallet signs and pays gas | Supported. Deposits (shields) are self-submission only in every configuration (`rg:provider.ts:368`); spends offer self-submission (`rg:provider.ts:362`). Applies on a Private POI chain such as the Sepolia candidate. That candidate is not approved: its status is `testnet-candidate` (`rg:deployment.ts:156`), and off 31337 only status `owner-approved` activates (`sp:activation.ts:174`). No transaction was ever sent to Sepolia; only read-only Sepolia reads were made (`packages/settlement-railgun/README.md:312-315`; `INFRASTRUCTURE.md` section 6). |
| C2 | External upstream Waku broadcaster (relayed submission) | **Described, NOT enabled.** Relayed submission is offered only when the chain is not 31337 and a broadcaster port is injected (`rg:provider.ts:350`, `:362`, `:380`). Otherwise it is `unsupported` (`rg:provider.ts:381`), and a relayed intent fails with `CAPABILITY_UNSUPPORTED` (`rg:provider.ts:391`, `:425`). No broadcaster port exists in the repo or the harness: `tools/railgun-qualification/src/port.mjs:8`, `:74-77` (`RELAYED_SUBMISSION`, unsupported) and `:302` (refusal). Evidence: `ev:port-e2e.json` `g["relayed.noBroadcaster"].code` and `g["relayed.unavailableBroadcaster"].code` are both `CAPABILITY_UNSUPPORTED`, with no port calls and no journal record. The broadcaster port has only `quote()` (`rg:port.ts:199-201`). Neither the port output nor `AuthorizedSubmission` carries pre-transaction POI data (`rg:port.ts:116-120`, `rg:provider.ts:141-150`), so even with an injected quote port the hand-off to a broadcaster would be incomplete (inference from the interfaces; not tested). |
| C3 | Local anvil 31337 qualification | Supported for synthetic assets only. No Private POI requirement: a 31337 deployment must state `poiRequired: false` (`rg:deployment.ts:83`), and eligibility reports `not-required` (`rg:provider.ts:492`). |

## 1. Cryptographic confidentiality

What the upstream design keeps out of clear on chain (under the BN254 and trusted-setup assumptions below), and what
depends on it:

- **Notes.** A note commitment is `Poseidon(npk, tokenID, value)` (`fx contracts/logic/RailgunLogic.sol:201-211`).
  Here `npk = Poseidon(Poseidon(spending public key, nullifying key), random)` (`fx contracts/logic/Globals.sol:79`).
  For a private transfer, amount, token and both 0zk parties are therefore not in clear on chain. The adapter
  declares the same (`rg:disclosures.ts:73-79`).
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
  commitments and to decode 0zk addresses (`packages/settlement-railgun/README.md:267-282`).
- **Ciphertexts are bounded, not decrypted.** The adapter checks the ciphertext count, requires `memo` to be empty
  (`0x`) and requires `annotationData` to be exactly 62 bytes, the length the pinned engine writes
  (`rg:calldata.ts:121-140`). It still cannot tell whether the recipient can decrypt a note (`rg:calldata.ts:131-132`).
  W6-CRYPTO-01 [CONFIRMED, low]:
  - FIXED for the memo and annotation bound: `55d08397`, tests "W6-CRYPTO-01: a non-empty memo or an annotationData of
    another length is refused" and "W6-CRYPTO-01: the captured SDK output has empty memos and 62-byte annotationData"
    (`rg:remediation-r1.test.ts:519`, `:524`; `rep:r1-b.md` status table).
  - `confirmed` now means "included and reached the pinned confirmation depth", not delivered (`rg:disclosures.ts:24`;
    `rg:provider.ts:151-152`). The UI label is "Confirmed on chain" (`10ae1934`; `rep:r1b-f.md` status table).
  - ACCEPTED-RESIDUAL R1-W6-CRYPTO-01: recipient decryptability is not checked and no payee acknowledgement exists
    (`packages/settlement-railgun/DEVIATIONS.md:33`).
- **Proving stays on the device.** In the browser, snarkjs 0.7.6 passes the full witness, private inputs included,
  to multi-exponentiation (`snarkjs src/groth16_prove.js:85-97`). Its `ffjavascript` 0.3.1 posts that work to Web
  Workers (`src/threadman.js:186`) unless single-thread mode is set. The browser run confirms the SDK creates
  `blob:` workers (`bev runs.ghostpayCspWasm.cspViolations`). The data never leaves the device, but this conflicts
  with the GhostPay rule against posting secrets to workers
  (`.claude/skills/ghostpay-security-invariants/SKILL.md:22-23`). Single-thread proving avoids worker hand-off but
  blocked the page: the longest heartbeat gaps were 2,527, 2,389 and 2,609 ms in the three samples
  (`bev summary.baseline.proofMainSingleThread.maxHeartbeatGapMs`). This needs an owner ADR.
  R1 did not change this.

Not covered by cryptographic confidentiality:

- **Public by design:** shields, unshields and transaction metadata (section 2).
- **Off-chain data:** whatever leaves the device for services (sections 4 and 6).
- **Local storage:** whatever is stored on the device (section 3).

## 2. Public blockchain observability

Sources:
- Events: `fx contracts/logic/RailgunLogic.sol:65-82`.
- Transaction and bound-params layout: `fx Globals.sol:57-82`.
- Adapter declarations: `rg:disclosures.ts:8-86`.
- `msg.sender` is the signer of the outer transaction: the user's public wallet in C1, the broadcaster's EOA in C2.

| Item | Shield (deposit) | Private transfer | Unshield (withdrawal) |
|---|---|---|---|
| `msg.sender` | **Always the user's public wallet**: deposits are self-submit only (`rg:provider.ts:368`). An ERC-20 `approve` from the same address usually precedes it (`rg:provider.ts:466`) | C1: user's public wallet (`rg:disclosures.ts:11`). C2: broadcaster EOA | C1: user's public wallet. C2: broadcaster EOA |
| Token | Public (`Shield` event `commitments[].token`) | Not in clear (inside the commitment and ciphertext) | Public (`Unshield` event `token`) |
| Amount | Public: the net note `value` and `fees[]` in the `Shield` event, plus the ERC-20 transfer | Not in clear | Public: `Unshield` event `amount` and `fee` |
| Recipient | 0zk address not in clear. The note's `npk` is public in the event | 0zk address not in clear | **0x recipient public** (`Unshield.to`) |
| Fees | Protocol shield fee public (25 bps on Sepolia: `sev` `deployment.proxy.viaProxy.shieldFee`). Gas public, paid by the public wallet | No protocol fee (`rg:disclosures.ts:20`; `rg:provider.ts:454`). C1: gas public, paid by the public wallet. C2: gas paid by the broadcaster; the broadcaster fee is a private note (`wl services/transactions/tx-generator.js:100-105`) and `minGasPrice` is public in bound params | Protocol unshield fee public (25 bps on Sepolia: `...viaProxy.unshieldFee`). Gas as for a transfer |
| Timing | Block and time public | Block and time public | Block and time public |
| Other public data | Shield ciphertext (encrypted) | Circuit shape (number of nullifiers and commitments), merkle root, nullifiers, commitment hashes, ciphertexts (memo empty, `annotationData` 62 bytes: `rg:calldata.ts:134-140`), `chainID` (`Globals.sol:57-76`) | As for a transfer, plus the unshield preimage |

Consequences that need no cryptographic break (stated in `rg:disclosures.ts:11`, `:60`):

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
dependency (`apps/web/src/features/future/railgun-settlement/dormant.test.ts:138-170`). R1 added a guard that no
`apps/web` code, test or config outside that folder names a settlement package or the RAILGUN SDK
(`dormant.test.ts:80-136`). W6S-07 [CONFIRMED, info]: FIXED for that own-folder guard (`10ae1934`, three "W6S-07: ..." tests;
`rep:r1b-f.md`). The lean-build guard itself is unchanged and still does not name the settlement packages
(`apps/web/scripts/localBuildProfile.mjs:123`): open, owner decision OD-21. The facts below come from the headless
Chromium harness (`bev`), which R1 did not change.

- **Engine database.** In a browser this is IndexedDB through `level-js` 6.1.0
  (`tools/railgun-qualification/browser/README.md:36-37`).
  - Only the `wallet/<id>` record is AES-GCM encrypted (`eng database/database.js:132`, `putEncrypted`).
  - Decrypted received and sent notes are written as plain msgpack (`eng wallet/abstract-wallet.js:535-577`). They
    hold value, token hash, random, sender and recipient 0zk addresses, memo, block number, nullifier, blinded
    commitment and POI status.
  - Anyone with the browser profile, a disk image, or same-origin script on the static host can read the full
    private payment history without a key.
  - This conflicts with EP-VAULT-1 (`docs/remote/privacy-specs/external-pools.md:234`).
  - W6 RG-PRIV-02 [PLAUSIBLE, low as a reachable bug; an activation-blocking design requirement]:
    - Package: ACCEPTED-RESIDUAL R1-RG-PRIV-02 (`packages/settlement-railgun/DEVIATIONS.md:40`). The upstream storage
      behaviour is unchanged; R1 discloses it and makes it an integration duty.
    - Disclosure: every guarantee carries the plaintext-at-rest text (`rg:disclosures.ts:25`, `:61`). It also carries a
      structured `atRest` entry for the new `local-device` observer (`rg:disclosures.ts:29-44`; `sp:provider.ts:20-27`,
      `:87-93`). Commits `92b54bb8` and `9aeaccc9`; tests "RG-PRIV-02: every RAILGUN guarantee names local-device in
      atRest" (`rg:integration-r1.test.ts:312`) and `rg:remediation-r1.test.ts:470`.
    - Port contract: the engine port must hand the engine an encrypting or in-memory store (`rg:port.ts:168-170`).
      Nothing in the package can check that.
    - UI: `atRest` is rendered as its own "Kept on this device" section, and the device-storage acknowledgement is
      always required (R1-F-OBSERVER, R1-F-DEVICE-ACK, `rg:ui-model.ts:12-15`; `10ae1934`; `rep:r1b-f.md`).
    - Node harness: FIXED. `startPortEngine` refuses any store that is not `memdown`
      (`tools/railgun-qualification/src/port-engine.mjs:103`; `0d2ce3a2`; port.unit test "startPortEngine refuses an
      engine DB that is not in-memory", `rep:r1b-d.md`; `ev:port-e2e.json` `engineDb`).
    - The browser harness still uses `level-js` (`tools/railgun-qualification/browser/src/entry.mjs:8`, `:186`), with
      synthetic keys only.
    - No product storage adapter exists (owner decision OD-12). Whether the engine also stores the shield sender's
      public address is `[UNVERIFIED]`; `atRest` lists it to err on the side of disclosure (`rg:disclosures.ts:31-35`).
- **Circuit file cache.** The browser harness stores circuit files in IndexedDB
  (`tools/railgun-qualification/browser/README.md:38`): 9,132,186 bytes decompressed for 01x02 (W5 measurement;
  `bev runs.baseline.stats.artifactStoreBytes`).
  The cached shapes show which transaction sizes the device has proved.
- **CSP.** Unchanged by R1 (`apps/web/index.html` and `apps/web/public/_headers` have no diff between `96f099b3` and
  `6867d3e1`).
  - Today's GhostPay CSP (`apps/web/index.html:13`, `apps/web/public/_headers:5`) stops the SDK: engine start fails
    because `script-src 'self'` has no `'wasm-unsafe-eval'` (`bev summary.ghostpayCsp.failures`).
  - With `'wasm-unsafe-eval'` added, proving hangs with no error until the 90 s timeout. `worker-src 'self'` blocks
    snarkjs `blob:` workers (`bev summary.ghostpayCspWasm.failures`, `runs.ghostpayCspWasm.cspViolations`).
  - Proving works only with `'wasm-unsafe-eval'` and `worker-src 'self' blob:` (`bev cspScenarios`,
    `summary.ghostpayCspWasmBlob`).
  - Both relaxations need owner approval.
  - `connect-src 'self' https: wss:` allows any HTTPS or WSS host, so the CSP does not limit RAILGUN egress to named
    hosts.
  - A hung port call no longer waits forever. Every port call runs under a watchdog: call 30 s, sync 15 min, prove
    10 min and verify 2 min by default (`rg:provider.ts:82`). On timeout the call is refused with `PORT_TIMEOUT` and the
    journal goes to `failed`. FIXED, `55d08397` (W5 extra, "W5: a proving call that never returns times out",
    `rep:r1-b.md`).
  - The SDK call itself cannot be cancelled and keeps running in the background. This is ACCEPTED-RESIDUAL for the
    harness port (`tools/railgun-qualification/DEVIATIONS.md:41` P3; `packages/settlement-railgun/README.md:319-320`).
- **Runtime detection.**
  - The synchronous `detectRuntime` still reports WebAssembly as present under the blocking CSP (`sp:runtime.ts:35`).
    It is now documented as a hint only (`sp:runtime.ts:42-49`): ACCEPTED-RESIDUAL under R1-W5
    (`packages/settlement-provider/DEVIATIONS.md:42`).
  - `detectRuntimeAsync` instantiates an empty WebAssembly module and can optionally run a `blob:` worker
    (`sp:runtime.ts:191-206`). FIXED, `83af3d8a` ("W5: ..." tests, `rep:r1-a.md`).
  - The new `strict-csp-like` profile is a simulation, not a browser measurement (`sp:runtime.ts:231-250`); real browser
    CSP behaviour is `[UNVERIFIED]`.
  - The UI treats a synchronous report as a hint (R1-F-RUNTIME, `rg:ui-model.ts:19-20`).
- **WebAssembly is required.** With WebAssembly disabled (`--jitless`), engine start fails with "WebAssembly is not
  defined", and the SDK has no JavaScript fallback (`bev runs.wasmDisabled`). The provider's simulated
  `tor-browser-safer-like` profile fails closed with `RUNTIME_UNSUPPORTED` (`sp:runtime.ts:87-89`, `:237-239`).
- **Not tested:** Firefox, WebKit/Safari, Tor Browser, physical mobile devices and headed Chromium (`bev notTested`).

## 4. Network-layer privacy

| Destination | Contacted in | What it learns about the user's network identity |
|---|---|---|
| EVM JSON-RPC (adapter `ChainReader`, engine provider, and the user's wallet RPC) | C1, C2; C3 uses loopback anvil (`ev:port-e2e.json` `egress.engineRpc`) | IP address and timing of every read. The reads include the transaction's merkle root and nullifiers **before submission, in both modes** (`rg:verify.ts:62-65`, called at `rg:provider.ts:833`). In C1 it also gets, from the user's address, an `eth_estimateGas` of the full calldata (`rg:provider.ts:640-646`, `:826`; `rg:chain.ts:123-133`) and an `eth_call` simulation of it (`rg:verify.ts:66-68`). For deposits it gets the allowance read and gas estimates from the user's address (`rg:provider.ts:744-750`). Reconcile and abandon read receipts, the transaction by hash, `Shield` logs from the submission block, and nullifiers (`rg:provider.ts:859-902`, `:931`, `:959`, `:990-1003`). So the RPC can tie the user's IP to specific RAILGUN transactions, in C2 too. |
| Private POI node | C1, C2 on POI chains; not on 31337 (`ev:local-e2e.json` `egress.poiSentinelRequests` is empty) | IP and timing, attached to the wallet's blinded commitments (section 6). `availability()` and `checkEligibility` query the node status without consent (R1-W6-02, section 6) |
| Quick-sync indexer (`rail-squid.squids.live`) | C1, C2 on supported networks; Hardhat has no source (`tools/railgun-qualification/src/engine.mjs:165`) | IP, chain, scan start block and timing |
| IPFS gateway `https://ipfs-lb.com` | Every configuration, on the first proof of each circuit shape. C3 cold cache: `ev:local-e2e-run1-clean-cache.json` `egress.artifactDownloads` (6 files, 10,082,188 B). Warm cache: 0 bytes (`ev:local-e2e.json` `egress.artifactBytesDownloaded`, run label `r1-fix-d`). The browser harness used a local mirror (`tools/railgun-qualification/browser/README.md:6-7`; `bev runs.baseline.egress` records the `ipfs-lb.com` URLs it served) | IP, the circuit shape in the URL path, and that a spend is about to happen |
| Waku service nodes (`relay-a`, `relay-b` and `client-edge.rootedinprivacy.com`) | C2 only (not enabled) | IP, content topic and timing (`wk dist/models/constants.js:31-33`; light-push at `waku/waku-broadcaster-waku-core-base.js:135`; W6 RG-DOC-01 [CONFIRMED]) |
| Broadcaster | C2 only (not enabled) | Upstream docs say the user's IP is not sent to the broadcaster `[UNVERIFIED]`. The Waku service nodes above do see it. |

**Tor.** Not tested. No Tor Browser run was made (`bev notTested.torBrowser`).
- Tor Browser at Safer or Safest turns WebAssembly off according to Tor Project sources. That would stop the SDK
  (`rg:ui-model-status.ts:417-430`); not tested in Tor Browser itself.
- Waku over Tor is `[UNVERIFIED]`.
- Tor, if it works, would keep the user's IP address from the services above; they would still see timing and
  request content. It does not change anything in section 2 (what is public on chain). It also does not stop a POI
  node from grouping a wallet's blinded commitments (section 6). Tor compatibility is not transaction confidentiality.

## 5. Wallet metadata

- **0zk address.** It encodes the master public key and the viewing public key (`rg:address.ts:39-45`). The address
  is public receive data. Anyone who has it can check it against a fingerprint (section 7).
- **Public 0x wallet.**
  - In C1 it is the on-chain sender of every operation.
  - In all configurations it is the shield depositor (section 2).
  - A shield also needs a signature from this wallet, requested by the RAILGUN engine (`rg:provider.ts:467`).
  - Under self-submission the journal payload records it as `submitter`, so reconcile can bind a receipt to it
    (`rg:provider.ts:253-254`, `:863`). The payload is sealed (section 7).
- **BIP39 password.** Supported in engine 9.9.1 and never persisted (`RESEARCH.md:178`;
  `packages/settlement-railgun/src/recovery/README.md:233-238`; engine source
  `eng wallet/railgun-wallet.js:302,317-318`).
- **Wrong password or index.** On a fresh database, a wrong password or index silently creates a different, empty
  wallet.
  - Restore checks a fingerprint first (`recovery/README.md:237-238`).
  - R1 also pins the wallet an adapter instance may spend from (`expectedWallet`). The engine's wallet and the recovery
    inventory must match it, else `ENGINE_MISMATCH` before any journal write (`rg:provider.ts:97-101`, `:338-344`,
    `:604-620`, `:678`).
  - W6-CRYPTO-02 [CONFIRMED, low]: FIXED, `55d08397`, test "W6-CRYPTO-02: an engine reporting another wallet is refused before any
    journal write" (`rg:remediation-r1.test.ts:536`).
- **Creation block and scan heights.** They set where scans start. The RPC and the indexer see that start, which
  hints at the wallet's age (section 4).
- **Error messages.** Recovery error messages are now fixed text, with no block numbers, chain ids, counts or
  addresses (`rg:recovery/errors.ts:57-59`; `recovery/README.md:223-225`). W6 RG-PRIV-04 [CONFIRMED, info]: FIXED,
  `cdf1ddb9`, test "RG-PRIV-04: gate and restore messages are fixed text"
  (`rg:recovery/remediation-r1.test.ts:646`). The UI error views never show or copy the error message (R1-F-ERRORS,
  `rg:ui-model.ts:23`).
- **Sender visible to recipient.** The harness port passes `showSenderAddressToRecipient = false` and no memo
  (`tools/railgun-qualification/src/port.mjs:375`). `TransferRequest` has no memo field (`rg:port.ts:98-100`), and a
  non-empty memo is refused (`rg:calldata.ts:137`). Whether the recipient can still learn the sender's 0zk address
  with that flag off is `[UNVERIFIED]`.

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
    `[UNVERIFIED]`. R1 changed the disclosure, not this upstream behaviour.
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

How the adapter's disclosures compare at `6867d3e1`:

- W6 RG-PRIV-01 [CONFIRMED, medium]: FIXED in the package (`55d08397`, test "RG-PRIV-01: off 31337, capabilities,
  guarantees and availability name the POI node, indexer and artifact host", `rg:remediation-r1.test.ts:454`) and in
  the UI (`10ae1934`, `rep:r1b-f.md`).
  - `TXT.poi` now says the node receives the blinded commitments of the user's notes with IP and timing, and that this
    can link a deposit to its depositor and a sender to a recipient (`rg:disclosures.ts:12`).
  - The eligibility-service entry lists `ip-address`, `timing`, `sender-public-address`, `deposit-withdrawal-link` and
    `sender-recipient-link` (`rg:disclosures.ts:53`).
  - The `indexer` and the `artifact-host` are named in the texts (`rg:disclosures.ts:18-19`), in every off-31337
    guarantee (`rg:disclosures.ts:54-55`; no artifact host for deposits) and in the spend capabilities
    (`rg:disclosures.ts:47`; `rg:provider.ts:363-365`). Off 31337, `balance-read` declares `indexer` and
    `eligibility-service` (`rg:provider.ts:376`). `availability().dependsOn` lists them (`rg:provider.ts:535`).
  - The UI consent names the union of capability services and every external party in `visibleTo` (R1-F-CONSENT,
    `rg:ui-model.ts:16-17`).
- W6-02 [PLAUSIBLE, info]: FIXED for `authorize`, with an owner decision for the probes.
  - `authorize` makes no port, RPC or broadcaster call before activation, consent and the reviewed quote
    (`rg:provider.ts:709-724`). `55d08397`, tests "W6-02: ..." (`rg:remediation-r1.test.ts:327`, `:341`).
  - Owner decision R1-W6-02 (`packages/settlement-railgun/DEVIATIONS.md:38`): `prepare*`, `availability()` and
    `checkEligibility` still make read-only RPC, engine and POI-node-status calls without consent
    (`rg:provider.ts:532-553`).
  - A relayed quote must read only the client's local fee cache. This is a port contract, not enforced
    (`rg:provider.ts:435-436`).
- Not a W6 finding (found in the pre-R1 verification; still true at `6867d3e1`): for a private transfer, the recipient
  entry in `visibleTo` lists only `amount`, `asset` and `timing` (`rg:disclosures.ts:78`). Section 2 infers that a C1
  payee can read the payer's public address from the `Transact` transaction. If that holds, the declaration
  understates what the payee learns. The inference is `[UNVERIFIED]` (not tested).

## 7. Recovery data confidentiality

- **Inventory** (`packages/settlement-railgun/src/recovery/README.md:58-99`).
  - Contents:
    - a wallet fingerprint, the derivation index, and a flag for whether a BIP39 password is used;
    - a sequence number, journal coverage and (R1) the live journal record count;
    - per chain: creation, first activity (R1), scan and last activity blocks;
    - per intent: digest, state, `everSubmitted`, tx hash, nullifiers and inclusion block, and (R1) the calldata
      digests `txKeccak` and the deposit note key `npk` (`README.md:62-74`).
  - The tx hashes, calldata digests, nullifiers and `npk` tie the user to specific on-chain transactions.
  - The `sha256:` line detects corruption only. It is neither encryption nor authentication (`README.md:86-87`).
  - Confidentiality depends on the caller's encrypted store, for example `Vault.putCache` (scrypt + AES-GCM through
    `SecretBox`) (`README.md:89-95`).
  - The inventory is not part of the shipped backup format until the owner approves it (`README.md:97-99`).
  - The encoder now refuses output above the 1 MiB decoder cap (`rg:recovery/inventory.ts:12`, `:255`;
    `README.md:79-80`). W6 RG-INFO-01 [CONFIRMED, info], encoder part: FIXED, `cdf1ddb9`, test "RG-INFO-01: an
    inventory over the decoder cap is refused at encode time" (`rg:recovery/remediation-r1.test.ts:679`).
- **Fingerprint and restore session key.**
  - The fingerprint is a tagged SHA-256 of the public 0zk address (`rg:recovery/inventory.ts:125-135`).
  - The session store key is `railgun-restore:<fingerprint>` (`rg:recovery/restore.ts:257-261`).
  - Someone with a device or backup image and a list of candidate 0zk addresses can confirm which wallet a record
    belongs to. If the session payload is unencrypted, they also learn activity blocks.
  - W6 RG-PRIV-03 [CONFIRMED, info]: ACCEPTED-RESIDUAL R1-RG-PRIV-03 (`recovery/README.md:280-281`, `:294-295`; pinned
    by a test, `rep:r1-c.md`). A keyed fingerprint would need a vault-derived secret in the API; this is left to the
    owner. Keep the session store encrypted.
- **Intent journal.**
  - Record fields `intentDigest`, `version`, `state`, `everSubmitted` and `released` are stored as given
    (`sp:journal.ts:11-22`). R1 adds an optional `contentKey`, stored in clear: an HMAC-SHA-256 of the payment
    content under a 16..256-byte caller secret (`sp:journal.ts:20-21`, `:27-29`; `rg:provider.ts:102-103`,
    `:335-337`). W6-09 [CONFIRMED, low]: FIXED (opt-in, and the adapter uses it at `rg:provider.ts:737`, `:793`) +
    ACCEPTED-RESIDUAL R1-W6-09 (`packages/settlement-provider/DEVIATIONS.md:36`).
  - The payload (version 2) holds the operation, tree, nullifiers, `npk`, calldata digests, the submission block, the
    submitter's public address, the disclosed net amount, fee and unshield recipient, the fee check, and the bound tx
    hash and block (`rg:provider.ts:242-262`).
  - The payload is sealed through caller-supplied `seal`/`open`. Both now receive a `SealContext` (`intentDigest`,
    `version`, `state`) to bind as associated data, and the payload is re-sealed on every state change
    (`rg:provider.ts:41-48`, `:94-96`, `:563-585`). W6 RG-INFO-01 [CONFIRMED, info], seal part: FIXED, `55d08397`, test
    "RG-INFO-01: seal/open get digest, version and state; a payload moved to another record does not open"
    (`rg:remediation-r1.test.ts:486`).
  - No production sealer exists. The harness test sealer binds the context but is "NOT encryption"
    (`ev:port-e2e.json` `journalSeal`; `tools/railgun-qualification/DEVIATIONS.md:44` P6). Production needs real
    authenticated encryption, which is an owner decision (`rep:r1b-d.md` owner decisions).
  - Intent digests come from intents with a 128-bit random id (`sp:lifecycle.ts:72`, `:80-89`), so they cannot be
    dictionary-checked from payment details alone.
- **Secrets.**
  - Seed words, the BIP39 password and the index are never stored by the recovery module
    (`recovery/README.md:31`). Spending and viewing keys stay inside the port (`rg:port.ts:24-26`).
  - The engine encryption key protects only the wallet record (`rg:recovery/requirements.ts:41-42`).
- **Restore is visible to the network.** A restore rescans from the creation block or the contract start block
  through the RPC and the indexer, so those services see a scan (`rg:recovery/requirements.ts:39-40`;
  `recovery/README.md:306-307`).

## 8. Protocol eligibility and integrity

**Private POI (PPOI) model:**
- It applies when the network's POI launch block has passed (`wl services/poi/poi-required.js`). On Sepolia that block
  is 5944700 (`sev` `poi.sepoliaPoiLaunchBlock`). There is none on Hardhat (`ev:local-e2e.json`
  `engine.poiRequiredOnHardhat` = false).
- One required list, "Chainalysis OFAC Sanctions API" (`sm models/proof-of-innocence.js:37-44`). Its key is pinned for
  the Sepolia candidate (`rg:deployment.ts:154`, `:162`).
- New shields wait 1 hour on mainnet and 1 minute on testnets (`sm proof-of-innocence.js:28-31`).
- The contract does not enforce POI. Upstream wallets enforce it by spending only the `Spendable` bucket when POI is
  required (W6-05 verdict: `eng poi/poi.js:245-251`, `transaction/transaction-batch.js:102-103`). Broadcasters check
  POI before relaying (`RESEARCH.md:149`, citing docs).
- Self-submission generates no pre-transaction POIs (`wl tx-generator.js:112-113`). Whether funds a payee receives
  that way become spendable is `[UNVERIFIED]` (`RESEARCH.md:149`).
- The SDK has no default POI node (`sev` `poi.poiNodeUrlDefaultsInSdk`).
- The documented aggregator was never reached:
  - The current evidence did not probe it: `poi.documentedPublicAggregator.probe.run` is false, because the probe is
    opt-in (`--poi-probe`, `tools/railgun-qualification/sepolia/verify.mjs:9-11`, `:35`).
  - The pre-R1 probe and the accidental R1 run both got "CONNECT tunnel failed, response 502" from the session's egress
    proxy (`sev` at `96f099b3`; `rep:r1b-d.md` FINDINGS). Its liveness is `[UNVERIFIED]`.
- PPOI is screening against a third-party list. It is an eligibility rule, not a privacy property, and it costs the
  metadata described in section 6.

**What the adapter verifies itself** (`packages/settlement-railgun/README.md:105-174`):
- At construction:
  - the deployment is re-validated (`rg:provider.ts:320`). W6-05 [PLAUSIBLE, info] and W1c D1b: FIXED, `55d08397`,
    tests "W1c-D1b/W6-05: the factory re-validates the deployment" and "W6-05: poiListKeys are pinned exactly when POI
    is required" (`rg:remediation-r1.test.ts:270`, `:275`);
  - the injected verifier passes a known-answer test (`rg:provider.ts:346`; `rg:verifier-kat.ts:70-86`);
  - the wallet pin is parsed (`rg:provider.ts:338-344`).
- `authorize` checks activation, consent and the reviewed quote before any external call (`rg:provider.ts:709-717`).
  Activation is bound to the provider version (`0.2.0`, `rg:provider.ts:35`) and the deployment digest
  (`rg:provider.ts:347`, `:598-602`; `rg:deployment.ts:114-132`).
- Deployment pins are checked when quoting, again after proving or populating, and in reconcile and abandon
  (`rg:provider.ts:427`, `:752`, `:831`, `:922`, `:985`): chain id, proxy and implementation code hashes, pause flag,
  fees no higher than the pin, and token decimals (`rg:deployment.ts:184-212`).
- The fresh quote must be covered by the reviewed one, else `QUOTE_CHANGED` before any journal write
  (`rg:provider.ts:622-628`). W6-08 [CONFIRMED, low]: FIXED (`83af3d8a` contract side, `55d08397` adapter; `rep:r1-a.md`,
  `rep:r1-b.md`).
- The engine must serve the pinned chain, proxy and POI mode and hold the pinned wallet (`rg:provider.ts:604-620`).
- On POI chains the engine must report exactly the pinned POI list keys, refreshed within `poiMaxAgeSeconds` (default
  600 s) (`rg:provider.ts:328`, `:500-509`).
- Canonical calldata and upstream `validateTransaction` rules; memo empty and `annotationData` 62 bytes
  (`rg:calldata.ts:134-140`).
- Recomputed output commitments, and the recipient `npk` derived from the 0zk key.
- Gas: the populated gas must stay under the disclosed bound and must cover the chain's own estimate from the submitter
  (`rg:provider.ts:640-653`).
- The vkey's canonical digest equals the pin and the on-chain `getVerificationKey` (`rg:verify.ts:42-45`).
- The injected verifier returns exactly `true` (`rg:verify.ts:46-53`).
- The root is in the contract's root history and the nullifiers are unspent (`rg:verify.ts:64-65`).
- In C1, a simulation from the submitter, never from the bypass origin (`rg:chain.ts:135-144`, `rg:verify.ts:66-68`).
- Activation, intent expiry and fee-disclosure expiry are re-checked right before `submitted` is written
  (`rg:provider.ts:630-637`, `:755`, `:836`). W6-01 [CONFIRMED, low]: FIXED, `55d08397`, three "W6-01: ..." tests
  (`rg:remediation-r1.test.ts:229-241`).
- Reconcile:
  - A receipt counts only when its transaction is bound to the intent: sent to the proxy, `keccak256(input)` among the
    recorded calldata digests, and under self-submission sent by the recorded submitter (`rg:provider.ts:855-864`).
  - It must also carry the intent's nullifiers or note (`rg:provider.ts:866-881`), and it is final at the deployment's
    `minConfirmations` (`rg:provider.ts:938-939`): 12 for the Sepolia candidate, at least 12 off 31337
    (`rg:deployment.ts:96-101`, `:155`).
  - W6-03 [CONFIRMED, medium] and W6-10 [PLAUSIBLE, low]: FIXED, `55d08397`, tests "W6-03: ..." and "W6-10: ..."
    (`rg:remediation-r1.test.ts:75-112`). The restore side is in section 7 and `OWNER_DECISIONS.md` OD-18.
- 16 negative transactions on local anvil 31337 were rejected, with state unchanged in all 16 (`ev:local-e2e.json`
  `negatives[].stateUnchanged`; run label `r1-fix-d`, 55/55 checks, committed in `0d2ce3a2`). 14 were reverted by
  the contract (`rejectedByEthCall`, mined status 0). 2 were refused by the node before inclusion
  (`rejectedByNode`: `d3.eip155.wrongChainIdSignature` "invalid chain id for signer", `b1.replaySameSignedTx` "nonce
  too low").
- Port-level tampering was refused: recipient swap, proof byte, commitment, target, POI-mode mismatch and tampered
  cached artifact (`ev:port-e2e.json` `f.cases`; latest run `node-test-2026-12-16T11:04:30.706Z`, 73/73 checks,
  committed in `0d2ce3a2`).

**What it cannot verify at `6867d3e1`:**
- **POI status.**
  - `verified` still comes from bucket balances the port reports (`rg:provider.ts:510-520`, W3-D11). The adapter now
    also requires the pinned list keys and a recent refresh (above). Note statuses themselves stay engine-asserted
    (`rg:disclosures.ts:13`).
  - W1c D1: ACCEPTED-RESIDUAL R1-W1c-D1 (`packages/settlement-railgun/DEVIATIONS.md:29`). Tests: "W1c-D1: spends refuse
    when the engine enforces other, missing or stale POI lists" (`rg:remediation-r1.test.ts:283`).
  - `ev:port-e2e.json` `residuals[0]` (`R1-W1c-D1.engineAssertedPoi`, severity medium) records that a lying port is
    not detectable. That path cannot run on 31337: the factory refuses a POI-required local deployment, and the real
    port's `poiLists` refuses on Hardhat. So the POI-required path is `[UNVERIFIED]` end to end.
  - The pre-R1 keys `defects[0]` and `f.cases["v.poiLie"]` are gone from the current file. The older 57-check runs that
    reproduced them stay listed in `runs[]`.
  - A port whose status contradicts the pinned POI mode is refused (`f.cases["v.statusPoiMismatch"]`: `ENGINE_MISMATCH`).
  - Owner decision OD-07.
- **Recipient decryptability** (section 1). ACCEPTED-RESIDUAL R1-W6-CRYPTO-01.
- **Which circuit files the prover actually loaded.**
  - The adapter compares SHA-256 strings the port reports (`rg:verify.ts:19-21`, `:41`; port contract
    `rg:port.ts:134-148`). Soundness still rests on the pinned vkey, the on-chain key and the verifier.
  - W6S-06 [PLAUSIBLE, low] / W6-CRYPTO-06 [CONFIRMED, info]: ACCEPTED-RESIDUAL R1-W6S-06 in the package
    (`packages/settlement-railgun/DEVIATIONS.md:37`).
  - FIXED in the harness port (`0d2ce3a2`). It hashes the exact bytes the prover loads
    (`tools/railgun-qualification/DEVIATIONS.md:40` P2), and a tampered cached wasm is refused with `ARTIFACT_MISMATCH`
    (`ev:port-e2e.json` `f.cases["vi.tamperedCachedArtifact"]`).
- **An honest verifier.**
  - The factory known-answer test refuses a verifier that accepts a changed public signal or a swapped proof, or
    rejects the honest proof (`rg:verifier-kat.ts:70-86`).
  - A verifier that special-cases the test inputs is not detectable. In C1 the simulation from the submitter still
    catches a bad proof.
  - W6-CRYPTO-03 [CONFIRMED, info]: FIXED + ACCEPTED-RESIDUAL R1-W6-CRYPTO-03. `55d08397`, test "W6-CRYPTO-03: the
    factory refuses a verifier that fails the known-answer test" (`rg:remediation-r1.test.ts:547`).
- **Governance changes before inclusion.**
  - The RAILGUN owner can raise the fee to 50% or change vkeys or the implementation after the transaction is handed
    out. A signed RAILGUN transaction has no deadline (`rg:disclosures.ts:26`).
  - The protocol fee is still disclosed as `exact` from an on-chain read. The quote now carries `feeAsOfBlock` and a
    governance note (`rg:provider.ts:452`, `:477-479`).
  - Reconcile compares the `Shield` or `Unshield` fee and net amount with the disclosure and reports `fee-discrepancy`
    (`rg:provider.ts:883-894`, `:946-948`). The UI always shows the governance caveat (R1-F-FEE-BLOCK,
    `rg:ui-model.ts:22`).
  - W6-CRYPTO-04 [CONFIRMED, low]: FIXED (disclosure and detection; `55d08397`, tests
    `rg:remediation-r1.test.ts:564`, `:583`; UI `10ae1934`). ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 for prevention.
  - Flag from the code: `feeAsOfBlock` is the head block number read *after* the two fee reads in `verifyDeployment`
    (`rg:deployment.ts:205-209`). The reads are not pinned to that block, so on a moving chain the label can be newer
    than the read (code reading, not tested).
  - Sepolia owner: `sev` `deployment.proxy.viaProxy.owner`.
- **Sepolia provenance.**
  - The implementation matches upstream `4beb117`/`665a08e` modulo links and metadata, not the `36bcf5ed` source the
    local tests used (`ev:provenance-sepolia.json`; `rg:deployment.ts:134-141`, `:159`).
  - W6S-01 [CONFIRMED, low]: FIXED. The Sepolia script now requires the provenance verdict (`0d2ce3a2`, sepolia.unit
    test "W6S-01: ...", `rep:r1b-d.md`), and the doc text was corrected in `6867d3e1`.
  - Flag from the code: the provider descriptor's provenance still also lists `Railgun-Privacy/contract @36bcf5ed`
    (`rg:provider.ts:357`), next to the deployment's own `@4beb117f` entry.
  - Approval of the candidate is owner decision OD-06.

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

R1 changed declarations, checks and storage duties, not these data flows. The matrices are unchanged from `96f099b3`
except for the notes.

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
3. In C1 the same public wallet shields and submits later operations (`rg:disclosures.ts:11`). In every configuration,
   amount and timing correlation stays possible (`rg:disclosures.ts:60`).
4. Not in clear in any call the adapter makes. What the engine's gas estimates for unproven transfers send is
   `[UNVERIFIED]`.
5. RPC reads, as listed in section 4:
   - Before submission it reads the merkle root and nullifiers (`rg:verify.ts:64-65`).
   - In C1 it also estimates gas for and simulates the full calldata from the user's address, unshield recipient
     included (`rg:provider.ts:640-646`; `rg:verify.ts:66-68`).
   - Reconcile and abandon read receipts, transactions, `Shield` logs and nullifiers (`rg:provider.ts:859-902`,
     `:931`, `:959`, `:990-1003`).
   - The adapter's structured RPC view (`rg:disclosures.ts:51`) lists IP, timing, scan range and the public address.
     `TXT.rpc` adds "the transactions you read or send" (`rg:disclosures.ts:17`). Neither names the pre-submission
     reads. Found in the pre-R1 verification; not a W6 finding; unchanged at `6867d3e1`.
6. W6 RG-PRIV-01 (section 6): the node gets the wallet's blinded commitments, which it can cluster and tie to public
   shields and to the counterparty's queries. Linkage power was read from source and never measured against a live
   node. Amounts inside transfer notes are not sent `[UNVERIFIED in detail]`. Since R1 the adapter declares this
   (`rg:disclosures.ts:12`, `:53`).
7. The scan start block and request times (`wl quick-sync-events-graph-v2.js:44-61`).
8. Only on the first proof of each circuit shape per device. The request comes just before proving, so it shows
   that a spend is being prepared, and the URL path shows the shape. After that the cache serves it
   (`wl artifact-downloader.js:41-42`).
9. For an unshield, `msg.sender` is public. For a transfer, the payee can find the `Transact` that carries its note
   and read that transaction's `msg.sender` (an inference; not tested).
10. Plain msgpack notes in the engine database (W6 RG-PRIV-02, ACCEPTED-RESIDUAL R1-RG-PRIV-02; now declared as
    `atRest` for `local-device`, `rg:disclosures.ts:29-44`). Also: journal records with the `contentKey` tag, sealed
    journal payloads, restore session keys and cached circuit files (sections 3 and 7).
11. Today: nothing. RAILGUN is in no GhostPay build (`dormant.test.ts:80-170`). If it were ever shipped, the static
    host would see page and asset requests. Fetching a separate RAILGUN bundle would show that the user is about
    to use RAILGUN (an inference). The host also controls the code it serves, and same-origin script can read the
    engine database (section 3). GhostPay has no backend for RAILGUN. The existing `apps/relayer` is a sweep
    gas-sponsorship relay (`apps/relayer/README.md:1-5`) and has no part in any configuration here.
12. Shields are always self-submitted (`rg:provider.ts:368`). For relayed spends, the sender's public address is
    hidden on chain and the broadcaster is `msg.sender` (`rg:disclosures.ts:76-77`, `:83`).
13. In C2 there is no simulation and no chain gas estimate from the user: both run only with a submitting address
    (`rg:provider.ts:824-827`, `:833`). Whether the engine's gas estimate for an unproven unshield sends the recipient
    to the RPC is `[UNVERIFIED]`.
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
20. Node harness: `memdown` only, in memory; any other store is refused (`tools/railgun-qualification/src/engine.mjs:14`,
    `:125`; `src/port-engine.mjs:103`). Browser harness: `level-js` over IndexedDB, plaintext as upstream (section 3).

## 10. W6 findings that affect this document

| Finding | Verdict | Status at `6867d3e1` (R1) |
|---|---|---|
| RG-PRIV-01: disclosures understate the POI node, indexer, artifact host and broadcaster | CONFIRMED, medium | FIXED (`55d08397` package, `10ae1934` UI; `rg:remediation-r1.test.ts:454`). The upstream linkage itself remains (section 6) |
| RG-PRIV-02: engine stores decrypted notes unencrypted at rest | PLAUSIBLE, low (activation-blocking design requirement) | ACCEPTED-RESIDUAL R1-RG-PRIV-02: disclosed, `atRest`, port contract (`55d08397`, `92b54bb8`, `9aeaccc9`, `10ae1934`). Node harness memdown-only: FIXED (`0d2ce3a2`). No product storage adapter (OD-12). `RESEARCH.md` wording corrected in `96f099b3` |
| RG-PRIV-03: fingerprint and session key can be dictionary-checked | CONFIRMED, info | ACCEPTED-RESIDUAL R1-RG-PRIV-03 (`recovery/README.md:294-295`) |
| RG-PRIV-04: block numbers in error messages | CONFIRMED, info | FIXED (`cdf1ddb9`; `rg:recovery/remediation-r1.test.ts:646`) |
| RG-INFO-01: seal/open have no associated data; inventory size cap mismatch | CONFIRMED, info | FIXED: `SealContext` (`55d08397`, `rg:remediation-r1.test.ts:486`) and encoder cap (`cdf1ddb9`, `rg:recovery/remediation-r1.test.ts:679`). The real sealer is still the integration's |
| RG-DOC-01: overclaims in the RESEARCH.md privacy table | CONFIRMED, low | corrected in `RESEARCH.md` (`96f099b3`); unchanged since |
| W6-02: relayed authorize calls the broadcaster quote before consent | PLAUSIBLE, info | FIXED for `authorize` (`55d08397`, `rg:remediation-r1.test.ts:327`, `:341`); owner decision R1-W6-02 for the read-only probes |
| W6-05: factory trusts the deployment object | PLAUSIBLE, info | FIXED (`55d08397`, `rg:remediation-r1.test.ts:270`, `:275`) |
| W6-CRYPTO-01: ciphertext, memo and annotationData unchecked | CONFIRMED, low | FIXED for memo and annotationData bounds and the `confirmed` wording (`55d08397`, `10ae1934`); ACCEPTED-RESIDUAL R1-W6-CRYPTO-01 for decryptability |
| W6-CRYPTO-02: change-note owner from the untrusted port (wallet not pinned) | CONFIRMED, low | FIXED (`55d08397`, `rg:remediation-r1.test.ts:536`) |
| W6-CRYPTO-03: injected verifier unchecked | CONFIRMED, info | FIXED (known-answer test) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-03 |
| W6-CRYPTO-04: governance window; fee disclosed as exact | CONFIRMED, low | FIXED (fee as-of block, governance text, reconcile `fee-discrepancy`) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 (prevention) |
| W6S-01: Sepolia provenance text | CONFIRMED, low | FIXED (`0d2ce3a2`, `6867d3e1`); descriptor still also lists `@36bcf5ed` (`rg:provider.ts:357`) |
| W6S-06: artifact hashes are reported by the port | PLAUSIBLE, low | ACCEPTED-RESIDUAL R1-W6S-06 in the package; FIXED in the harness port (`0d2ce3a2`, `ev:port-e2e.json` `f.cases["vi.tamperedCachedArtifact"]`) |
| W6S-07: lean-build guard does not name the settlement packages | CONFIRMED, info | FIXED for the own-folder guard (`10ae1934`); `localBuildProfile.mjs` unchanged, open (OD-21) |
| W1c D1: POI lie accepted | reproduced pre-R1 (`ev:port-e2e.json` older `runs[]`) | ACCEPTED-RESIDUAL R1-W1c-D1 (`ev:port-e2e.json` `residuals[0]`); narrowed by the POI list-key and refresh pin; owner decision OD-07 |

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
- that BN254 meets a 128-bit target (D1 is open; `BN254.md`);
- that R1 makes anything private. R1 makes disclosures accurate and checks stricter; it does not change what RAILGUN
  exposes.

Limits of the evidence:

- Every measured privacy-relevant run used local anvil 31337, Node or headless Chromium, and synthetic keys. No
  transaction was ever sent to Sepolia or any public chain.
- Read-only Sepolia reads (RPC and IPFS) were made for the pins and liveness. The current file `sev` (pinned block
  12349130) comes from R1 worker D's second run. Its first run, at block 12349112, had incomplete liveness
  (`rep:r1b-d.md` EVIDENCE).
- One more read-only Sepolia run happened by accident. A red test imported the old `verify.mjs`, which ran on import.
  - It made read-only RPC calls and IPFS downloads.
  - Its single `ppoi_health` POST to the POI aggregator was refused by the session egress proxy, so nothing reached
    the aggregator. No transaction was sent.
  - Its evidence was set aside to session scratch (`fixd-sepolia-accidental-oldcode.json`, pinned block 12348980) and
    the committed file restored.
  - Fix: `verify.mjs` now runs only when executed directly (`tools/railgun-qualification/sepolia/verify.mjs:321`), and
    the probe is opt-in (`:9-11`, `:35`, `:132`). Source: `rep:r1b-d.md` FINDINGS.
- Test runs behind the statuses above, each at its worker commit:
  - settlement-provider 164/164 (15 files) and settlement-railgun 311/311 (16 files, `REQUIRE_SNARKJS=1`), both in the
    integration worktree with commits `92b54bb8` and `9aeaccc9` (`rep:r1b-integ.md`);
  - settlement-railgun 354/354 (17 files) and web folder 36/36 at `10ae1934` (`rep:r1b-f.md`);
  - harness port.e2e 75 tests, 74 pass and 1 todo, twice; recovery.e2e 61/61, twice; local e2e evidence 55/55; all
    at `0d2ce3a2` (`rep:r1b-d.md`).
  - The full `apps/web` test suite was not run by an R1 worker (`rep:r1b-f.md`).
- Runs after the R1 merge:
  - local M1 runs, attributed to `48938cc4`: settlement-provider 164/164 (15 files), settlement-railgun 354/354
    (17 files), apps/web dormant UI and invariants 121/121 (10 files) (`EVIDENCE.md` section 3.1);
  - CI on `6867d3e1` (merge ref `bc9244a`): settlement-provider 164/164, settlement-railgun 354/354 with the
    real-snarkjs test passing, and the apps/web unit suite (5,064 passed, 1 skipped, including the RAILGUN folder's 36
    tests); 49 check runs, 45 success, 3 skipped (including "Release gates"), 1 neutral, 0 failure (`EVIDENCE.md`
    section 3.6);
  - the harness E2E (port, recovery, local) was not re-run on `48938cc4` or `6867d3e1`, and CI does not run it.
- POI node, quick-sync indexer, Waku and broadcaster behaviour comes from reading upstream source and docs, not from
  live runs.
- The matrices describe the code at `6867d3e1` and the pinned upstream versions. Owner decisions on the R1 residuals,
  a different port, other RPC or POI operators, or new upstream releases can change them.
