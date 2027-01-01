# GP-RAILGUN-01 privacy and trust assessment (mission section 10)

Status: evidence document for the owner. RAILGUN is disabled by default and limited to the local chain 31337. Nothing
here activates it, approves a network, token or service, or makes a privacy promise to users. Date: 2026-12-31. First
version: 2026-12-16.

## How to read this document

- Code basis: commit `c86102383`. It contains the six fix rounds, the isolated runtime (`tools/railgun-runtime`), the
  encrypted app storage and the app view that uses them (`apps/web/src/features/railgun`, only with a build flag). Read
  a cited line with `git show c86102383:<path>`. Earlier versions of this file described `96f099b3`, `6867d3e1`,
  `0d8d5d3ba` and `62c0025e1`.
- Commits of the first fix round (R1, merged in `48938cc4`): `83af3d8a` (A, settlement-provider), `55d08397` and
  `84e02a62` (B, adapter), `cdf1ddb9` and `8d714535` (C, recovery), `92b54bb8` and `9aeaccc9` (integration), `10ae1934`
  (F, UI) and `0d2ce3a2` (D, harness); `6867d3e1` corrects Sepolia provenance text. Commits of the later rounds are in
  `AUDIT.md` sections 5, 6 and 8 to 10.
- Status words for W6 findings:
  - **FIXED**: changed in code, with the commit and the test that names the finding.
  - **ACCEPTED-RESIDUAL**: a remaining gap that a worker recorded under a decision id. It waits for owner
    confirmation (`OWNER_DECISIONS.md`).
  - **OPEN**: waits for an owner decision.
- Each status was taken from the worker reports and then checked against the code. The line numbers are those of
  `c86102383`. Where a report and the code differ, this file follows the code and says so.
- Test counts are those of the named run on its commit. Local package runs are in `EVIDENCE.md` section 10.1.
  The committed harness evidence is from `ba52f807b`. The harness also passed in each finished run of the RAILGUN
  workflow (`EVIDENCE.md` sections 10.2 and 10.4).
- Every statement has a source. `[UNVERIFIED]` means nobody checked it in this qualification.
- Path shorthands:
  - `sp:` = `packages/settlement-provider/src/`, `rg:` = `packages/settlement-railgun/src/`, `rt:` =
    `tools/railgun-runtime/`, `rec-readme` = `packages/settlement-railgun/src/recovery/README.md`.
  - `ev:` = `tools/railgun-qualification/evidence/`, `bev` =
    `tools/railgun-qualification/browser/evidence/browser-perf.json`, `sev` =
    `tools/railgun-qualification/sepolia/evidence/sepolia-verification.json`.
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
- W6 = the first review by another agent, of 2026-12-16. Each finding is cited by its ID, with the verifier's verdict
  and severity in brackets. The result is committed in `docs/qualification/gp-railgun-01/sources/w6/w6-result.json`.
  Five more review rounds followed. Their findings (`REG-*`, `FV-*`, `DOC-*`, `AB2-*`, `C2V2-*`, `V3-*`, `W4-*`, `W5-*`
  and others) are in `AUDIT.md` sections 5, 6 and 8 to 10. All reviews were made by AI agents of this project; none is
  an audit.

## Configurations covered

| ID | Configuration | Status in the adapter at `c86102383` |
|---|---|---|
| C1 | Self-submission: the user's public 0x wallet signs and pays gas | Supported. Deposits (shields) are self-submission only in every configuration (`rg:provider.ts:530`); spends offer self-submission (`rg:provider.ts:524`). Applies on a Private POI chain such as the Sepolia candidate. That candidate is not approved: its status is `testnet-candidate` (`rg:deployment.ts:156`), and off 31337 only status `owner-approved` activates (`sp:activation.ts:174`). No transaction was ever sent to Sepolia; only read-only Sepolia reads were made (`packages/settlement-railgun/README.md:546-549`; `INFRASTRUCTURE.md` section 6). |
| C2 | External upstream Waku broadcaster (relayed submission) | **Described, NOT enabled.** Relayed submission is offered only when the chain is not 31337 and a broadcaster port is injected (`rg:provider.ts:510`, `:524`, `:542`). Otherwise it is `unsupported` (`rg:provider.ts:543`), and a relayed intent fails with `CAPABILITY_UNSUPPORTED` (`rg:provider.ts:553`, `:591`). No broadcaster port exists in the repo or the harness: `tools/railgun-qualification/src/port.mjs:8`, `:84-87` (`RELAYED_SUBMISSION`, unsupported) and `:312` (refusal). Evidence: `ev:port-e2e.json` `g["relayed.noBroadcaster"].code` and `g["relayed.unavailableBroadcaster"].code` are both `CAPABILITY_UNSUPPORTED`, with no port calls and no journal record. The broadcaster port has only `quote()` (`rg:port.ts:202-204`). Neither the port output nor `AuthorizedSubmission` carries pre-transaction POI data (`rg:port.ts:119-123`, `rg:provider.ts:163-172`), so even with an injected quote port the hand-off to a broadcaster would be incomplete (inference from the interfaces; not tested). |
| C3 | Local anvil 31337 qualification, with the harness or with the isolated runtime and the app view | Supported for synthetic assets only. No Private POI requirement: a 31337 deployment must state `poiRequired: false` (`rg:deployment.ts:83`), and eligibility reports `not-required` (`rg:provider.ts:661`). The runtime works on this chain only and contacts only its own origin (`rt:src/csp.mjs:3`). |

## 1. Cryptographic confidentiality

What the upstream design keeps out of clear on chain (under the BN254 and trusted-setup assumptions below), and what
depends on it:

- **Notes.** A note commitment is `Poseidon(npk, tokenID, value)` (`fx contracts/logic/RailgunLogic.sol:201-211`).
  Here `npk = Poseidon(Poseidon(spending public key, nullifying key), random)` (`fx contracts/logic/Globals.sol:79`).
  For a private transfer, amount, token and both 0zk parties are therefore not in clear on chain. The adapter
  declares the same (`rg:disclosures.ts:79-87`).
- **Note ciphertexts.** Each output carries `CommitmentCiphertext` (`fx Globals.sol:38-44`). Its fields:
  - `ciphertext[4]`: IV and tag, encoded master public key, random and amount, and token;
  - `blindedSenderViewingKey` and `blindedReceiverViewingKey`;
  - `annotationData` and `memo`.

  Holders of the matching viewing key can read it. The honest engine also encrypts `memo` and `annotationData`
  (`eng note/transact-note.js:153-176`, cited in W6-CRYPTO-01 [CONFIRMED, low]).
- **Proofs.** Groth16 over BN254 (alt_bn128). Every official vkey declares `groth16`/`bn128`
  (`docs/qualification/gp-railgun-01/BN254.md` section 2). The circuit takes merkle membership and note values as
  private inputs. Its public inputs are the merkle root, nullifiers, output commitments and the bound-params hash
  (`RESEARCH.md` section 5, citing GP-CS-01 PROTOCOL.md / circuits-v2 @0aa2d13).
- **Security level.** BN254 is estimated at about 100 bits (CFRG draft @8187083d, quoted in `BN254.md` section 3).
  How that estimate maps to the cost of breaking privacy or forging proofs is `[UNVERIFIED]` (`BN254.md` section 3).
  Owner decision D1 stays open.
- **Trusted setup.** The participant list and an independent transcript verification are `[UNVERIFIED]`
  (`RESEARCH.md` section 5).
- **Viewing keys.** Anyone given a viewing key can read the wallet's history. Upstream docs describe viewing keys as
  shareable and irrevocable (`RESEARCH.md` section 10).

What GhostPay adds or checks:

- **No cryptography of its own.** The adapter uses `poseidon-lite` 0.3.0 and `@scure/base` 1.2.6 only to recompute
  commitments and to decode 0zk addresses (`packages/settlement-railgun/README.md:492-507`).
- **Ciphertexts are bounded, not decrypted.** The adapter checks the ciphertext count, requires `memo` to be empty
  (`0x`) and requires `annotationData` to be exactly 62 bytes, the length the pinned engine writes
  (`rg:calldata.ts:121-140`). It still cannot tell whether the recipient can decrypt a note (`rg:calldata.ts:131-132`).
  W6-CRYPTO-01 [CONFIRMED, low]:
  - FIXED for the memo and annotation bound: `55d08397`, tests "W6-CRYPTO-01: a non-empty memo or an annotationData of
    another length is refused" and "W6-CRYPTO-01: the captured SDK output has empty memos and 62-byte annotationData"
    (`rg:remediation-r1.test.ts:519`, `:524`; `rep:r1-b.md` status table).
  - `confirmed` now means "included and reached the pinned confirmation depth", not delivered (`rg:disclosures.ts:25`;
    `rg:provider.ts:173-174`). The UI label is "Confirmed on chain" (`10ae1934`; `rep:r1b-f.md` status table).
  - ACCEPTED-RESIDUAL R1-W6-CRYPTO-01: recipient decryptability is not checked and no payee acknowledgement exists
    (`packages/settlement-railgun/DEVIATIONS.md:33`).
- **Proving stays on the device.** In the browser, snarkjs 0.7.6 passes the full witness, private inputs included, to
  multi-exponentiation (`snarkjs src/groth16_prove.js:85-97`). Its `ffjavascript` 0.3.1 posts that work to Web Workers
  (`src/threadman.js:186`) unless single-thread mode is set. The browser run of the harness confirms the SDK creates
  `blob:` workers (`bev runs.ghostpayCspWasm.cspViolations`). The data never leaves the device, but this conflicts with
  the GhostPay rule against posting secrets to workers (`.claude/skills/ghostpay-security-invariants/SKILL.md:22-23`).
  - On the page itself, single-thread proving avoided the hand-off but blocked the page: the longest heartbeat gaps were
    2,527, 2,389 and 2,609 ms in the three samples (`bev summary.baseline.proofMainSingleThread.maxHeartbeatGapMs`).
  - The runtime runs the whole SDK in one worker and proves there with a single thread (`rt:src/prover.mjs:4`), and the
    guards refuse any further worker (RT-W01). The witness is made and used in that one worker. The recovery words and
    the store key are sent to it once. This is a new hand-off of secrets to a worker. ADR-0032 describes it and is
    Proposed; the owner decides it in OD-11.

Not covered by cryptographic confidentiality:

- **Public by design:** shields, unshields and transaction metadata (section 2).
- **Off-chain data:** whatever leaves the device for services (sections 4 and 6).
- **Local storage:** whatever is stored on the device (section 3).

## 2. Public blockchain observability

Sources:
- Events: `fx contracts/logic/RailgunLogic.sol:65-82`.
- Transaction and bound-params layout: `fx Globals.sol:57-82`.
- Adapter declarations: `rg:disclosures.ts:8-94`.
- `msg.sender` is the signer of the outer transaction: the user's public wallet in C1, the broadcaster's EOA in C2.

| Item | Shield (deposit) | Private transfer | Unshield (withdrawal) |
|---|---|---|---|
| `msg.sender` | **Always the user's public wallet**: deposits are self-submit only (`rg:provider.ts:530`). An ERC-20 `approve` from the same address usually precedes it (`rg:provider.ts:634`) | C1: user's public wallet (`rg:disclosures.ts:11`). C2: broadcaster EOA | C1: user's public wallet. C2: broadcaster EOA |
| Token | Public (`Shield` event `commitments[].token`) | Not in clear (inside the commitment and ciphertext) | Public (`Unshield` event `token`) |
| Amount | Public: the net note `value` and `fees[]` in the `Shield` event, plus the ERC-20 transfer | Not in clear | Public: `Unshield` event `amount` and `fee` |
| Recipient | 0zk address not in clear. The note's `npk` is public in the event | 0zk address not in clear | **0x recipient public** (`Unshield.to`) |
| Fees | Protocol shield fee public (25 bps on Sepolia: `sev` `deployment.proxy.viaProxy.shieldFee`). Gas public, paid by the public wallet | No protocol fee (`rg:disclosures.ts:21`; `rg:provider.ts:622`). C1: gas public, paid by the public wallet. C2: gas paid by the broadcaster; the broadcaster fee is a private note (`wl services/transactions/tx-generator.js:100-105`) and `minGasPrice` is public in bound params | Protocol unshield fee public (25 bps on Sepolia: `...viaProxy.unshieldFee`). Gas as for a transfer |
| Timing | Block and time public | Block and time public | Block and time public |
| Other public data | Shield ciphertext (encrypted) | Circuit shape (number of nullifiers and commitments), merkle root, nullifiers, commitment hashes, ciphertexts (memo empty, `annotationData` 62 bytes: `rg:calldata.ts:134-140`), `chainID` (`Globals.sol:57-76`) | As for a transfer, plus the unshield preimage |

Consequences that need no cryptographic break (stated in `rg:disclosures.ts:11`, `:66`):

- **Self-submission links your public wallet.** In C1 the same public wallet appears as the shield depositor and as
  the sender of later transfers and unshields. Chain observers can link those operations to each other.
- **Amounts and timing can be matched.** Even in C2, a shield of X followed by an unshield of about X can be matched
  on amount and time. RAILGUN does not hide that.
- **The payee can learn the payer's public address in C1.** A payee's wallet finds the `Transact` event that
  carries its note, and that transaction's `msg.sender` is public. This is an inference from the event layout
  (`fx RailgunLogic.sol:65-70`); it was not tested. The adapter now says so in the disclosure and in the review text
  (`rg:disclosures.ts:84-86`, `TXT.payeeSees`; DOC-4, `01d6a70c`).

Local 31337 (C3): the same data exists, but only on the local anvil. Nothing reaches a public chain
(`ev:local-e2e.json` `scope`).

## 3. Browser privacy

The SDK runs only in the harness and in the isolated runtime, a separate page with its own policy on a loopback address.
`apps/web` does not depend on the RAILGUN SDK. It declares the two settlement packages, and only `features/railgun` may
name them (`apps/web/src/features/railgun/ui/boundary.test.ts`). W6S-07 [CONFIRMED, info]: FIXED. The lean build and the
release checks now refuse the settlement packages, the feature folder and the runtime
(`apps/web/scripts/localBuildProfile.mjs:121`, `:125-127`; `00f921a1c`, `8823b530a`; OD-21). Measurements of the
unchanged SDK come from the headless Chromium harness (`bev`) of 2026-12-16.

- **Data that the app keeps.** `apps/web/src/features/railgun/storage` is an encrypted store in IndexedDB. The payment
  and recovery flow of the view uses it (`apps/web/src/features/railgun/flow`).
  - It holds the wallet profile with the 0zk address, the payment journal with its sealed payloads, restore sessions,
    the recovery inventory, the backup confirmation, sent transactions and links to invoices
    (`DocKey` in `apps/web/src/features/railgun/storage/documents.ts`). It does not hold the recovery words.
  - Records are AES-GCM. The key is wrapped with a key from the passphrase (PBKDF2-SHA256, 600,000 iterations; 10 to
    1024 code points; `apps/web/src/features/railgun/storage/keys.ts:29-30`, `:61-66`). Someone who copies the database
    or a backup file can guess a weak passphrase offline.
  - A raw dump shows no address, digest, amount, key name or state word (test RT-S01 in
    `apps/web/src/features/railgun/storage/vault.test.ts:137`). Counts, sizes and write times stay visible.
  - An older copy is noticed with a counter in localStorage, but not when the whole browser profile was copied
    (`apps/web/DEVIATIONS.md`, "RAILGUN app storage").
  - The backup file does not hold the recovery words. It holds the key of the payment tags: whoever opens the file can
    link tags to payment contents.
- **What the deletion leaves.** "Delete all RAILGUN data" removes the app database, the engine database and the counter
  (`apps/web/DEVIATIONS.md`, "RAILGUN app storage"; spec "a deletion leaves nothing of RAILGUN in the browser"). The
  records of wallet requests, which the app keeps for all payment types, stay after it.
- **Data that the runtime keeps.** The engine sees an in-memory database. IndexedDB holds only AES-GCM records under
  HMAC ids and one sealed manifest (`rt:src/store.mjs:1-12`, `:34-41`). The wallet record with the recovery words is
  among them. The key comes from the app after unlock. Sizes, counts and write times are visible (D3), and the words and
  decrypted notes are plain in the worker's memory while it runs (D4, `rt:DEVIATIONS.md:28-29`). When a wallet is made,
  imported, restored or checked, the words also pass through the app page, where a script could read them
  (`rt:README.md:4-6`). The runtime page shares its origin with the app. Guards let its worker use only the engine
  database and the engine lock (W4-RUNTIME-01, `rt:DEVIATIONS.md:49-52`). They run next to the SDK code, so they are a
  second layer and not a hard boundary (OD-10).
- **Engine database of the unchanged SDK.** In a browser this is IndexedDB through `level-js` 6.1.0
  (`tools/railgun-qualification/browser/README.md:49-50`). The runtime does not use it.
  - Only the `wallet/<id>` record is AES-GCM encrypted (`eng database/database.js:132`, `putEncrypted`).
  - Decrypted received and sent notes are written as plain msgpack (`eng wallet/abstract-wallet.js:535-577`). They
    hold value, token hash, random, sender and recipient 0zk addresses, memo, block number, nullifier, blinded
    commitment and POI status.
  - Anyone with the browser profile, a disk image, or same-origin script on the static host could read the full
    private payment history without a key.
  - This conflicts with EP-VAULT-1 (`docs/remote/privacy-specs/external-pools.md:234`).
  - W6 RG-PRIV-02 [PLAUSIBLE, low as a reachable bug; an activation-blocking design requirement]:
    - Package: ACCEPTED-RESIDUAL R1-RG-PRIV-02 (`packages/settlement-railgun/DEVIATIONS.md:40`). The upstream storage
      behaviour is unchanged; R1 discloses it and makes it an integration duty.
    - Disclosure: every guarantee carries the plaintext-at-rest text (`rg:disclosures.ts:26`, `:67`). It also carries a
      structured `atRest` entry for the new `local-device` observer (`rg:disclosures.ts:30-45`; `sp:provider.ts:20-27`,
      `:87-93`). Commits `92b54bb8` and `9aeaccc9`; tests "RG-PRIV-02: every RAILGUN guarantee names local-device in
      atRest" (`rg:integration-r1.test.ts:312`) and `rg:remediation-r1.test.ts:470`.
    - Port contract: the engine port must hand the engine an encrypting or in-memory store (`rg:port.ts:171-173`).
      Nothing in the package can check that.
    - UI: `atRest` is rendered as its own "Kept on this device" section, and the device-storage acknowledgement is
      always required (R1-F-OBSERVER, R1-F-DEVICE-ACK, `rg:ui-model.ts:13-16`; `10ae1934`; `rep:r1b-f.md`).
    - Node harness: FIXED. `startPortEngine` refuses any store that is not `memdown`
      (`tools/railgun-qualification/src/port-engine.mjs:103`; `0d2ce3a2`; port.unit test "startPortEngine refuses an
      engine DB that is not in-memory", `rep:r1b-d.md`; `ev:port-e2e.json` `engineDb`).
    - The browser harness still uses `level-js` (`tools/railgun-qualification/browser/src/entry.mjs:8`, `:186`), with
      synthetic keys only.
    - An encrypting engine store now exists: the runtime store above (`5dc1076e8`, tests RT-W05). Whether it and the app
      storage satisfy EP-VAULT-1 is owner decision OD-12. Whether the engine also stores the shield sender's
      public address is `[UNVERIFIED]`; `atRest` lists it to err on the side of disclosure (`rg:disclosures.ts:32-36`).
- **Circuit file cache.** The browser harness stores circuit files in IndexedDB
  (`tools/railgun-qualification/browser/README.md:51`): 9,132,186 bytes decompressed for 01x02 (W5 measurement; `bev
  runs.baseline.stats.artifactStoreBytes`). The cached shapes show which transaction sizes the device has proved. The
  runtime keeps no such cache. It reads the files from its own folder, so the server of that folder sees which shape is
  asked for.
- **CSP.** The app policy is unchanged (`git diff 6867d3e1 c86102383 -- apps/web/public/_headers apps/web/index.html` is
  empty). Since then `main` has taken `wss:` out of `connect-src` (`03cd70e26`, merged in `043a00f38`). RAILGUN does not use
  it. The runtime page has a stricter policy of its own: `default-src 'none'`, `script-src 'self' 'wasm-unsafe-eval'`,
  `worker-src blob:`, `connect-src 'self'` (`rt:src/csp.mjs:3`). The runtime compares the policy that the browser
  enforces with this text before it opens anything (RT-W02).
  - Today's GhostPay CSP (`apps/web/index.html:13`, `apps/web/public/_headers:5`) stops the SDK: engine start fails
    because `script-src 'self'` has no `'wasm-unsafe-eval'` (`bev summary.ghostpayCsp.failures`).
  - With `'wasm-unsafe-eval'` added, proving hangs with no error until the 90 s timeout. `worker-src 'self'` blocks
    snarkjs `blob:` workers (`bev summary.ghostpayCspWasm.failures`, `runs.ghostpayCspWasm.cspViolations`).
  - Proving works only with `'wasm-unsafe-eval'` and `worker-src 'self' blob:` (`bev cspScenarios`,
    `summary.ghostpayCspWasmBlob`).
  - Both relaxations need owner approval. The runtime has them only in its own page, on a loopback address; hosted use
    needs OD-10.
  - `connect-src 'self' https:` of the app allows any HTTPS host, so the app policy would not limit RAILGUN
    egress to named hosts. The runtime page allows only its own origin.
  - A hung port call no longer waits forever. Every port call runs under a watchdog: call 30 s, sync 15 min, prove
    10 min and verify 2 min by default (`rg:provider.ts:88`). On timeout the call is refused with `PORT_TIMEOUT` and the
    journal goes to `failed`. FIXED, `55d08397` (W5 extra, "W5: a proving call that never returns times out",
    `rep:r1-b.md`).
  - The SDK call itself cannot be cancelled and keeps running in the background. This is ACCEPTED-RESIDUAL for the
    harness port (`tools/railgun-qualification/DEVIATIONS.md:41` P3; `packages/settlement-railgun/README.md:553-554`).
- **Runtime detection.**
  - The synchronous `detectRuntime` still reports WebAssembly as present under the blocking CSP (`sp:runtime.ts:35`).
    It is now documented as a hint only (`sp:runtime.ts:42-49`): ACCEPTED-RESIDUAL under R1-W5
    (`packages/settlement-provider/DEVIATIONS.md:42`).
  - `detectRuntimeAsync` instantiates an empty WebAssembly module and can optionally run a `blob:` worker
    (`sp:runtime.ts:197-206`). FIXED, `83af3d8a` ("W5: ..." tests, `rep:r1-a.md`).
  - The new `strict-csp-like` profile is a simulation, not a browser measurement (`sp:runtime.ts:231-250`); real browser
    CSP behaviour is `[UNVERIFIED]`.
  - The UI treats a synchronous report as a hint (R1-F-RUNTIME, `rg:ui-model.ts:20-21`).
- **WebAssembly is required.** With WebAssembly disabled (`--jitless`), engine start fails with "WebAssembly is not
  defined", and the SDK has no JavaScript fallback (`bev runs.wasmDisabled`). The provider's simulated
  `tor-browser-safer-like` profile fails closed with `RUNTIME_UNSUPPORTED` (`sp:runtime.ts:87-89`, `:237-239`).
- **Not tested:** Safari, Tor Browser, physical mobile devices and headed Chromium (`bev notTested`). The app view ran
  in Chromium only. Of the runtime, eleven tests ran in the WebKit and Firefox builds of Playwright. All of them passed
  on `be2e9a639` and `c86102383`, among them RT-W01, RT-W09 and W4-RUNTIME-01 for the guards inside the worker
  (`EVIDENCE.md` section 10.2).

## 4. Network-layer privacy

| Destination | Contacted in | What it learns about the user's network identity |
|---|---|---|
| EVM JSON-RPC (adapter `ChainReader`, engine provider, and the user's wallet RPC) | C1, C2; C3 uses loopback anvil (`ev:port-e2e.json` `egress.engineRpc`) | IP address and timing of every read. The reads include the transaction's merkle root and nullifiers **before submission, in both modes** (`rg:verify.ts:62-65`, called at `rg:provider.ts:1095`). In C1 it also gets, from the user's address, an `eth_estimateGas` of the full calldata (`rg:provider.ts:872-881`, `:1088`; `rg:chain.ts:137-147`) and an `eth_call` simulation of it (`rg:verify.ts:66-68`). For deposits it gets a token balance read of the user's address (`balanceOf`, W4-FUNDS-3), the allowance read and gas estimates from that address (`authorizeDeposit` in `rg:provider.ts`). Each quote of a deposit also asks whether the contract blocks the token (`tokenBlocklist`, W5-LEADS-2, `rg:provider.ts:595`); this read names the token and not the user. After the approval of a deposit the app reads the allowance of the address again, and once more at each "Ask the wallet again" (V5-FIX-1, W6-APPROVAL-1, `approvalState` in `apps/web/src/features/railgun/flow/submit.ts`). Reconcile and abandon read receipts, the transaction by hash, `Shield` logs from the submission block, and nullifiers (`rg:provider.ts:1328-1466`, `:1471-1540`). A restore also asks for `Shield` logs over older ranges (`rec-readme:225-250`). So the RPC can tie the user's IP to specific RAILGUN transactions, in C2 too. |
| Private POI node | C1, C2 on POI chains; not on 31337 (`ev:local-e2e.json` `egress.poiSentinelRequests` is empty) | IP and timing, attached to the wallet's blinded commitments (section 6). `availability()` and `checkEligibility` query the node status without consent (R1-W6-02, section 6) |
| Quick-sync indexer (`rail-squid.squids.live`) | C1, C2 on supported networks; Hardhat has no source (`tools/railgun-qualification/src/engine.mjs:165`) | IP, chain, scan start block and timing |
| IPFS gateway `https://ipfs-lb.com` | Every configuration, on the first proof of each circuit shape. C3 cold cache: `ev:local-e2e-run1-clean-cache.json` `egress.artifactDownloads` (6 files, 10,082,188 B). Warm cache: 0 bytes (`ev:local-e2e.json` `egress.artifactBytesDownloaded`). The browser harness used a local mirror (`tools/railgun-qualification/browser/README.md:6-7`; `bev runs.baseline.egress` records the `ipfs-lb.com` URLs it served) | IP, the circuit shape in the URL path, and that a spend is about to happen |
| Waku service nodes (`relay-a`, `relay-b` and `client-edge.rootedinprivacy.com`) | C2 only (not enabled) | IP, content topic and timing (`wk dist/models/constants.js:31-33`; light-push at `waku/waku-broadcaster-waku-core-base.js:135`; W6 RG-DOC-01 [CONFIRMED]) |
| Broadcaster | C2 only (not enabled) | Upstream docs say the user's IP is not sent to the broadcaster `[UNVERIFIED]`. The Waku service nodes above do see it. |

**Tor.** Not tested. No Tor Browser run was made (`bev notTested.torBrowser`).
- Tor Browser at Safer or Safest turns WebAssembly off according to Tor Project sources. That would stop the SDK
  (`rg:ui-model-status.ts:459-472`); not tested in Tor Browser itself.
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
  - A shield also needs a signature from this wallet, requested by the RAILGUN engine (`rg:provider.ts:635`).
  - Under self-submission the journal payload records it as `submitter`, so reconcile can bind a receipt to it
    (`rg:provider.ts:355-356`, `:1129-1134`). The payload is sealed (section 7).
- **BIP39 password.** Supported in engine 9.9.1 and never persisted (`RESEARCH.md` section 10;
  `rec-readme:398-403`; engine source
  `eng wallet/railgun-wallet.js:302,317-318`).
- **Wrong password or index.** On a fresh database, a wrong password or index silently creates a different, empty
  wallet.
  - Restore checks a fingerprint first (`rec-readme:402-403`).
  - R1 also pins the wallet an adapter instance may spend from (`expectedWallet`). The engine's wallet and the recovery
    inventory must match it, else `ENGINE_MISMATCH` before any journal write (`rg:provider.ts:114-118`, `:498-504`,
    `:837-853`, `:911`).
  - W6-CRYPTO-02 [CONFIRMED, low]: FIXED, `55d08397`, test "W6-CRYPTO-02: an engine reporting another wallet is refused
    before any journal write" (`rg:remediation-r1.test.ts:536`).
- **Creation block and scan heights.** They set where scans start. The RPC and the indexer see that start, which
  hints at the wallet's age (section 4).
- **Error messages.** Recovery error messages are now fixed text, with no block numbers, chain ids, counts or
  addresses (`rg:recovery/errors.ts:79-81`; `rec-readme:388-391`). W6 RG-PRIV-04 [CONFIRMED, info]: FIXED,
  `cdf1ddb9`, test "RG-PRIV-04: gate and restore messages are fixed text"
  (`rg:recovery/remediation-r1.test.ts:649`). The UI error views never show or copy the error message (R1-F-ERRORS,
  `rg:ui-model.ts:24`).
- **Sender visible to recipient.** The harness port and the runtime pass `showSenderAddressToRecipient = false` and no
  memo (`tools/railgun-qualification/src/port.mjs:385`; `rt:src/engine-port.mjs:125-126`). `TransferRequest` has no memo
  field (`rg:port.ts:101-103`), and a non-empty memo is refused (`rg:calldata.ts:137`). Whether the recipient can still
  learn the sender's 0zk address with that flag off is `[UNVERIFIED]`.

## 6. External service metadata

The isolated runtime uses none of the services in this section. They apply to the unchanged SDK and to any later public
chain configuration. What each service receives beyond its network view (section 4):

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

How the adapter's disclosures compare at `c86102383`:

- W6 RG-PRIV-01 [CONFIRMED, medium]: FIXED in the package (`55d08397`, test "RG-PRIV-01: off 31337, capabilities,
  guarantees and availability name the POI node, indexer and artifact host", `rg:remediation-r1.test.ts:454`) and in
  the UI (`10ae1934`, `rep:r1b-f.md`).
  - `TXT.poi` now says the node receives the blinded commitments of the user's notes with IP and timing, and that this
    can link a deposit to its depositor and a sender to a recipient (`rg:disclosures.ts:12`).
  - The eligibility-service entry lists `ip-address`, `timing`, `sender-public-address`, `deposit-withdrawal-link` and
    `sender-recipient-link` (`rg:disclosures.ts:59`).
  - The `indexer` and the `artifact-host` are named in the texts (`rg:disclosures.ts:19-20`), in every off-31337
    guarantee (`rg:disclosures.ts:60-61`; no artifact host for deposits) and in the spend capabilities
    (`rg:disclosures.ts:48`; `rg:provider.ts:525-527`). Off 31337, `balance-read` declares `indexer` and
    `eligibility-service` (`rg:provider.ts:538`). `availability().dependsOn` lists them (`rg:provider.ts:705`).
  - The UI consent names the union of capability services and every external party in `visibleTo` (R1-F-CONSENT,
    `rg:ui-model.ts:17-18`).
- W6-02 [PLAUSIBLE, info]: FIXED for `authorize`, with an owner decision for the probes.
  - `authorize` makes no port, RPC or broadcaster call before activation, consent and the reviewed quote
    (`rg:provider.ts:968-975`). `55d08397`, tests "W6-02: ..." (`rg:remediation-r1.test.ts:327`, `:341`).
  - Owner decision R1-W6-02 (`packages/settlement-railgun/DEVIATIONS.md:38`): `prepare*`, `availability()` and
    `checkEligibility` still make read-only RPC, engine and POI-node-status calls without consent
    (`rg:provider.ts:702-723`).
  - A relayed quote must read only the client's local fee cache. This is a port contract, not enforced
    (`rg:provider.ts:603-604`).
- DOC-4 (found in the pre-R1 check of these documents): the recipient entry of a self-submitted private transfer did not
  name the payer's public address. FIXED, `01d6a70c`: the entry now lists `sender-public-address`, and the review shows
  a sentence about it (`rg:disclosures.ts:84-86`; UI text in `debee127d`). That a payee can really read it is an
  inference from the event layout, not a test (section 2).
- DOC-3: the RPC entry did not name what the reads before submission show. FIXED, `01d6a70c`
  (`rg:disclosures.ts:52-57`): it lists the token, the public address and the fee under self-submission, and amount or
  recipient where the operation itself is public. The text names "the token you ask a quote for" too (`:17`).

## 7. Recovery data confidentiality

- **Inventory** (`rec-readme:59-151`).
  - Contents:
    - a wallet fingerprint, the derivation index, and a flag for whether a BIP39 password is used;
    - a sequence number, journal coverage and (R1) the live journal record count;
    - per chain: creation, first activity (R1), scan and last activity blocks;
    - per intent: digest, state, `everSubmitted`, tx hash, nullifiers and inclusion block, and (R1) the calldata
      digests `txKeccak` and the deposit note key `npk` (`rec-readme:67-79`).
  - The tx hashes, calldata digests, nullifiers and `npk` tie the user to specific on-chain transactions.
  - The `sha256:` line detects corruption only. It is neither encryption nor authentication (`rec-readme:98-99`).
  - Confidentiality depends on the caller's encrypted store (`rec-readme:141-147`). The app storage of this lane keeps the
    inventory as a sealed record (section 3).
  - The inventory is not part of the shipped backup format until the owner approves it (`rec-readme:149-151`). The new
    RAILGUN backup file of the app is a separate file with its own format (RT-S11).
  - The encoder refuses output above the 1 MiB decoder cap (`rg:recovery/inventory.ts:12`, `:307`;
    `rec-readme:86-87`). W6 RG-INFO-01 [CONFIRMED, info], encoder part: FIXED, `cdf1ddb9`, test "RG-INFO-01: an
    inventory over the decoder cap is refused at encode time" (`rg:recovery/remediation-r1.test.ts:682`).
- **Fingerprint and restore session key.**
  - The fingerprint is a tagged SHA-256 of the public 0zk address (`rg:recovery/inventory.ts:154-164`).
  - The session store key is `railgun-restore:<fingerprint>` (`rg:recovery/restore.ts:330-334`).
  - Someone with a device or backup image and a list of candidate 0zk addresses can confirm which wallet a record
    belongs to. If the session payload is unencrypted, they also learn activity blocks.
  - W6 RG-PRIV-03 [CONFIRMED, info]: ACCEPTED-RESIDUAL R1-RG-PRIV-03 (`rec-readme:454-455`, `:468-469`; pinned by a
    test, `rep:r1-c.md`). The app storage keeps sessions sealed under HMAC ids, so a copy of the database does not show
    the key. A keyed fingerprint would need a vault-derived secret in the API; this is left to the owner. Keep the
    session store encrypted.
- **Intent journal.**
  - Record fields `intentDigest`, `version`, `state`, `everSubmitted` and `released` are stored as given by the journal
    port (`sp:journal.ts:17-34`). The optional `contentKey` is stored in clear there: an HMAC-SHA-256 of the payment
    content under a 16..256-byte caller secret (`sp:journal.ts:26-27`, `:43-50`; `rg:provider.ts:119-120`, `:454`).
    W6-09 [CONFIRMED, low]: FIXED (the adapter uses it for every payment, `rg:provider.ts:986-987`) + ACCEPTED-RESIDUAL
    R1-W6-09 (`packages/settlement-provider/DEVIATIONS.md:36`). The app storage encrypts the whole record, these fields
    included (RT-S01).
  - The payload (version 2) holds the operation, tree, nullifiers, `npk`, calldata digests, the submission block, the
    submitter's public address, the disclosed net amount, fee and unshield recipient, the fee check, the bound tx
    hash and block, and since pass 2 the output commitments, the deposit token and fields for a rebuilt payload
    (`rg:provider.ts:345-377`).
  - The payload is sealed through caller-supplied `seal`/`open`. Both now receive a `SealContext` (`intentDigest`,
    `version`, `state`) to bind as associated data, and the adapter seals the payload again at its own state changes
    (`rg:provider.ts:47-54`, `:112-113`, `:816-818`). When a move keeps the payload bytes, the record says for which
    context they were sealed (`sealedFor`, `sp:journal.ts:28-40`; R2-REG-04b). W6 RG-INFO-01 [CONFIRMED, info], seal
    part: FIXED, `55d08397`, test "RG-INFO-01: seal/open get digest, version and state; a payload moved to another
    record does not open" (`rg:remediation-r1.test.ts:486`).
  - The harness test sealer binds the context but is "NOT encryption" (`ev:port-e2e.json` `journalSeal`;
    `tools/railgun-qualification/DEVIATIONS.md:44` P6). The app storage now has a real one: AES-GCM with the context as
    associated data, under a key derived from the vault (`apps/web/src/features/railgun/storage/keys.ts` `seal`; tests
    RT-S10). The owner still has to accept it (OD-12).
  - Intent digests come from intents with a 128-bit random id (`sp:lifecycle.ts:72`, `:80-89`), so they cannot be
    dictionary-checked from payment details alone.
- **Secrets.**
  - Seed words, the BIP39 password and the index are never stored by the recovery module
    (`rec-readme:32`). Spending and viewing keys stay inside the port (`rg:port.ts:24-26`).
  - The engine encryption key protects only the wallet record (`rg:recovery/requirements.ts:41-42`).
- **Restore is visible to the network.** A restore rescans from the creation block or the contract start block
  through the RPC and the indexer, so those services see a scan (`rg:recovery/requirements.ts:39-40`;
  `rec-readme:37-41`, `:501-502`).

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
  POI before relaying (`RESEARCH.md` section 8, citing docs).
- Self-submission generates no pre-transaction POIs (`wl tx-generator.js:112-113`). Whether funds a payee receives
  that way become spendable is `[UNVERIFIED]` (`RESEARCH.md` section 8).
- The SDK has no default POI node (`sev` `poi.poiNodeUrlDefaultsInSdk`).
- The aggregator that the developer guide names as an example (`ppoi-agg.horsewithsixlegs.xyz`) was never reached:
  - The committed evidence did not probe it: `poi.documentedPublicAggregator.probe.run` is false, because the probe is
    opt-in (`--poi-probe`, `tools/railgun-qualification/sepolia/verify.mjs:9-11`, `:38`).
  - The pre-R1 probe and the accidental R1 run both got "CONNECT tunnel failed, response 502" from the session's egress
    proxy (`sev` at `96f099b3`; `rep:r1b-d.md` FINDINGS). A read on 2026-12-30 gave HTTP 502 again.
- Another node, `https://ppoi.fdi.network`, answered a status call for Sepolia on 2026-12-30 (`RESEARCH.md` section 8). No
  wallet data was sent to it. Who runs it and on which terms is `[UNVERIFIED]`.
- PPOI is screening against a third-party list. It is an eligibility rule, not a privacy property, and it costs the
  metadata described in section 6.

**What the adapter verifies itself** (`packages/settlement-railgun/README.md:193-237`, `:351-381`):
- At construction:
  - the deployment is re-validated (`rg:provider.ts:484`). W6-05 [PLAUSIBLE, info] and W1c D1b: FIXED, `55d08397`,
    tests "W1c-D1b/W6-05: the factory re-validates the deployment" and "W6-05: poiListKeys are pinned exactly when POI
    is required" (`rg:remediation-r1.test.ts:270`, `:275`);
  - the injected verifier passes a known-answer test (`rg:provider.ts:506`; `rg:verifier-kat.ts:72-88`);
  - the wallet pin is parsed (`rg:provider.ts:498-504`).
- `authorize` checks activation, consent and the reviewed quote before any external call (`rg:provider.ts:968-975`).
  Activation is bound to the provider version (`0.3.0`, `rg:provider.ts:36`) and the deployment digest
  (`rg:provider.ts:507`, `:831-835`; `rg:deployment.ts:114-132`).
- Deployment pins are checked when quoting, again after proving or populating, and in reconcile and abandon
  (`rg:provider.ts:593`, `:1014`, `:1093`, `:1347`, `:1491`): chain id, proxy and implementation code hashes, pause
  flag, fees no higher than the pin, and token decimals (`rg:deployment.ts:187-215`).
- The fresh quote must be covered by the reviewed one, else `QUOTE_CHANGED` before any journal write
  (`rg:provider.ts:855-861`). W6-08 [CONFIRMED, low]: FIXED (`83af3d8a` contract side, `55d08397` adapter;
  `rep:r1-a.md`, `rep:r1-b.md`).
- The engine must serve the pinned chain, proxy and POI mode and hold the pinned wallet (`rg:provider.ts:837-853`).
- On POI chains the engine must report exactly the pinned POI list keys, refreshed within `poiMaxAgeSeconds` (default
  600 s) (`rg:provider.ts:492`, `:669-678`).
- Canonical calldata and upstream `validateTransaction` rules; memo empty and `annotationData` 62 bytes
  (`rg:calldata.ts:134-140`).
- Recomputed output commitments, and the recipient `npk` derived from the 0zk key.
- Gas: the populated gas must stay under the disclosed bound and must cover the chain's own estimate from the submitter
  (`rg:provider.ts:872-881`).
- The vkey's canonical digest equals the pin and the on-chain `getVerificationKey` (`rg:verify.ts:42-45`).
- The injected verifier returns exactly `true` (`rg:verify.ts:46-53`).
- The root is in the contract's root history and the nullifiers are unspent (`rg:verify.ts:64-65`).
- In C1, a simulation from the submitter, never from the bypass origin (`rg:chain.ts:149-158`, `rg:verify.ts:66-68`).
- Activation, intent expiry and fee-disclosure expiry are re-checked right before `submitted` is written
  (`rg:provider.ts:863-870`, `:1017`, `:1098`). W6-01 [CONFIRMED, low]: FIXED, `55d08397`, three "W6-01: ..." tests
  (`rg:remediation-r1.test.ts:229-241`).
- Reconcile:
  - A receipt counts only when its transaction is bound to the intent: sent to the proxy, `keccak256(input)` among the
    recorded calldata digests, and under self-submission sent by the recorded submitter (`rg:provider.ts:1123-1134`).
    When the RPC does not return the transaction, the answer is "unknown" and never "another payment" (AB2-NEW-01).
  - It must also carry the intent's nullifiers or note (`rg:provider.ts:1136-1149`), and it is final at the deployment's
    `minConfirmations`: 12 for the Sepolia candidate, at least 12 off 31337 (`rg:deployment.ts:96-101`, `:155`).
  - W6-03 [CONFIRMED, medium] and W6-10 [PLAUSIBLE, low]: FIXED, `55d08397`, tests "W6-03: ..." and "W6-10: ..."
    (`rg:remediation-r1.test.ts:75-112`). The restore side is in section 7 and `OWNER_DECISIONS.md` OD-18.
- 16 negative transactions on local anvil 31337 were rejected, with state unchanged in all 16 (`ev:local-e2e.json`
  `negatives[].stateUnchanged`; run on `ba52f807b`, 55/55 checks). 14 were reverted by
  the contract (`rejectedByEthCall`, mined status 0). 2 were refused by the node before inclusion
  (`rejectedByNode`: `d3.eip155.wrongChainIdSignature` "invalid chain id for signer", `b1.replaySameSignedTx` "nonce
  too low").
- Port-level tampering was refused: recipient swap, proof byte, commitment, target, POI-mode mismatch and tampered
  cached artifact (`ev:port-e2e.json` `f.cases`; run of 2026-12-31 on `ba52f807b`, 80/80 checks).

**What it cannot verify at `c86102383`:**
- **POI status.**
  - `verified` still comes from bucket balances the port reports (`rg:provider.ts:679-689`, W3-D11). The adapter now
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
    `rg:port.ts:137-151`). Soundness still rests on the pinned vkey, the on-chain key and the verifier.
  - W6S-06 [PLAUSIBLE, low] / W6-CRYPTO-06 [CONFIRMED, info]: ACCEPTED-RESIDUAL R1-W6S-06 in the package
    (`packages/settlement-railgun/DEVIATIONS.md:37`).
  - FIXED in the harness port (`0d2ce3a2`). It hashes the exact bytes the prover loads
    (`tools/railgun-qualification/DEVIATIONS.md:40` P2), and a tampered cached wasm is refused with `ARTIFACT_MISMATCH`
    (`ev:port-e2e.json` `f.cases["vi.tamperedCachedArtifact"]`). The runtime hashes each file at every use and names the
    files only after a proof has loaded them (S4, `rt:DEVIATIONS.md:12`; RT-B02).
- **An honest verifier.**
  - The factory known-answer test refuses a verifier that accepts a changed public signal or a swapped proof, or
    rejects the honest proof (`rg:verifier-kat.ts:72-88`).
  - A verifier that special-cases the test inputs is not detectable. In C1 the simulation from the submitter still
    catches a bad proof. The verifier of the runtime runs next to the prover in the same worker (WP1-VERIFIER,
    `packages/settlement-railgun/DEVIATIONS.md:176`).
  - W6-CRYPTO-03 [CONFIRMED, info]: FIXED + ACCEPTED-RESIDUAL R1-W6-CRYPTO-03. `55d08397`, test "W6-CRYPTO-03: the
    factory refuses a verifier that fails the known-answer test" (`rg:remediation-r1.test.ts:547`).
- **Governance changes before inclusion.**
  - The RAILGUN owner can raise the fee to 50% or change vkeys or the implementation after the transaction is handed
    out. A signed RAILGUN transaction has no deadline (`rg:disclosures.ts:27`).
  - The protocol fee is still disclosed as `exact` from an on-chain read. The quote now carries `feeAsOfBlock` and a
    governance note (`rg:provider.ts:620`, `:645-647`).
  - Reconcile compares the `Shield` or `Unshield` fee and net amount with the disclosure and reports `fee-discrepancy`
    (`rg:provider.ts:1151-1162`, `:1341`, `:1364-1365`). The UI always shows the governance caveat (R1-F-FEE-BLOCK,
    `rg:ui-model.ts:23`).
  - W6-CRYPTO-04 [CONFIRMED, low]: FIXED (disclosure and detection; `55d08397`, tests
    `rg:remediation-r1.test.ts:564`, `:583`; UI `10ae1934`). ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 for prevention.
  - `feeAsOfBlock` is now the head block number read *before* the two fee reads (`rg:deployment.ts:208-211`; DOC-2,
    `01d6a70c`). The reads are not pinned to that block, so on a moving chain the shown fee can be newer than the label,
    never older.
  - Sepolia owner: `sev` `deployment.proxy.viaProxy.owner`.
- **Sepolia provenance.**
  - The implementation matches upstream `4beb117`/`665a08e` modulo links and metadata, not the `36bcf5ed` source the
    local tests used (`ev:provenance-sepolia.json`; `rg:deployment.ts:134-141`, `:159`).
  - W6S-01 [CONFIRMED, low]: FIXED. The Sepolia script now requires the provenance verdict (`0d2ce3a2`, sepolia.unit
    test "W6S-01: ...", `rep:r1b-d.md`), and the doc text was corrected in `6867d3e1`.
  - The provider descriptor's provenance now says that `@36bcf5ed` is the source of the ABI and the local contracts, and
    that a pinned deployment names its own source (`rg:provider.ts:517-519`; DOC-1, `01d6a70c`).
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

The fix rounds changed declarations, checks and storage, not these data flows. The matrices are unchanged from `96f099b3`
except for the notes and the row for the device.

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

### C3: local anvil 31337 qualification (synthetic keys and assets), harness and isolated runtime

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
   amount and timing correlation stays possible (`rg:disclosures.ts:66`).
4. Not in clear in any call the adapter makes. What the engine's gas estimates for unproven transfers send is
   `[UNVERIFIED]`.
5. RPC reads, as listed in section 4:
   - Before submission it reads the merkle root and nullifiers (`rg:verify.ts:64-65`).
   - In C1 it also estimates gas for and simulates the full calldata from the user's address, unshield recipient
     included (`rg:provider.ts:872-881`; `rg:verify.ts:66-68`).
   - Reconcile and abandon read receipts, transactions, `Shield` logs and nullifiers (`rg:provider.ts:1328-1466`,
     `:1471-1540`).
   - The adapter's structured RPC view and its text name these reads (`rg:disclosures.ts:17`, `:52-57`; DOC-3 FIXED,
     `01d6a70c`).
6. W6 RG-PRIV-01 (section 6): the node gets the wallet's blinded commitments, which it can cluster and tie to public
   shields and to the counterparty's queries. Linkage power was read from source and never measured against a live
   node. Amounts inside transfer notes are not sent `[UNVERIFIED in detail]`. Since R1 the adapter declares this
   (`rg:disclosures.ts:12`, `:59`).
7. The scan start block and request times (`wl quick-sync-events-graph-v2.js:44-61`).
8. Only on the first proof of each circuit shape per device. The request comes just before proving, so it shows
   that a spend is being prepared, and the URL path shows the shape. After that the cache serves it
   (`wl artifact-downloader.js:41-42`).
9. For an unshield, `msg.sender` is public. For a transfer, the payee can find the `Transact` that carries its note
   and read that transaction's `msg.sender` (an inference; not tested).
10. With the unchanged SDK store: plain msgpack notes in the engine database (W6 RG-PRIV-02, ACCEPTED-RESIDUAL
    R1-RG-PRIV-02; declared as `atRest` for `local-device`, `rg:disclosures.ts:30-45`). With the runtime and the app
    storage: everything is readable for someone who has the passphrase or can guess it, or who controls the unlocked
    page. Without the passphrase, a copy shows only counts, sizes and write times (section 3).
11. Today: nothing. No published GhostPay build holds RAILGUN code (tests RT-G01, OD-21). If it were ever shipped, the
    static host would see page and asset requests. Fetching a separate RAILGUN bundle would show that the user is about
    to use RAILGUN (an inference). The host also controls the code it serves. Changed code can read what the user types
    and what an unlocked page shows (section 3). GhostPay has no backend for RAILGUN. The existing `apps/relayer` is a
    sweep gas-sponsorship relay (`apps/relayer/README.md:1-5`) and has no part in any configuration here.
12. Shields are always self-submitted (`rg:provider.ts:530`). For relayed spends, the sender's public address is
    hidden on chain and the broadcaster is `msg.sender` (`rg:disclosures.ts:82-83`, `:91`).
13. In C2 there is no simulation and no chain gas estimate from the user: both run only with a submitting address
    (`rg:provider.ts:1086-1089`, `:1095`). Whether the engine's gas estimate for an unproven unshield sends the
    recipient to the RPC is `[UNVERIFIED]`.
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
19. Hardhat has no quick-sync source (`tools/railgun-qualification/src/engine.mjs:165`). The browser harness refuses and
    records every request outside its local mirror, and none were refused (`bev runs.baseline.egress.refusedRequests`).
20. Node harness: `memdown` only, in memory; any other store is refused
    (`tools/railgun-qualification/src/engine.mjs:14`, `:125`; `tools/railgun-qualification/src/port-engine.mjs:103`).
    Browser harness: `level-js` over IndexedDB, plaintext as upstream. Runtime: encrypted IndexedDB (section 3).

## 10. W6 findings that affect this document

| Finding | Verdict | Status at `c86102383` |
|---|---|---|
| RG-PRIV-01: disclosures understate the POI node, indexer, artifact host and broadcaster | CONFIRMED, medium | FIXED (`55d08397` package, `10ae1934` UI; `rg:remediation-r1.test.ts:454`). The upstream linkage itself remains (section 6) |
| RG-PRIV-02: engine stores decrypted notes unencrypted at rest | PLAUSIBLE, low (activation-blocking design requirement) | ACCEPTED-RESIDUAL R1-RG-PRIV-02: disclosed, `atRest`, port contract (`55d08397`, `92b54bb8`, `9aeaccc9`, `10ae1934`). Node harness memdown-only: FIXED (`0d2ce3a2`). An encrypting engine store and an encrypted app store now exist (`5dc1076e8`, `2a9cfaf39`; RT-W05, RT-S01 to RT-S12). Acceptance is open (OD-12) |
| RG-PRIV-03: fingerprint and session key can be dictionary-checked | CONFIRMED, info | ACCEPTED-RESIDUAL R1-RG-PRIV-03 (`rec-readme:468-469`) |
| RG-PRIV-04: block numbers in error messages | CONFIRMED, info | FIXED (`cdf1ddb9`; `rg:recovery/remediation-r1.test.ts:649`) |
| RG-INFO-01: seal/open have no associated data; inventory size cap mismatch | CONFIRMED, info | FIXED: `SealContext` (`55d08397`, `rg:remediation-r1.test.ts:486`) and encoder cap (`cdf1ddb9`, `rg:recovery/remediation-r1.test.ts:682`). Gap in the first fix (payload kept while version and state move) FIXED in pass 2 (`sealedFor`, `8cc40e25`, `01d6a70c`). A real sealer exists in the app storage (RT-S10) |
| RG-DOC-01: overclaims in the RESEARCH.md privacy table | CONFIRMED, low | corrected in `RESEARCH.md` (`96f099b3`); unchanged since |
| W6-02: relayed authorize calls the broadcaster quote before consent | PLAUSIBLE, info | FIXED for `authorize` (`55d08397`, `rg:remediation-r1.test.ts:327`, `:341`); owner decision R1-W6-02 for the read-only probes |
| W6-05: factory trusts the deployment object | PLAUSIBLE, info | FIXED (`55d08397`, `rg:remediation-r1.test.ts:270`, `:275`) |
| W6-CRYPTO-01: ciphertext, memo and annotationData unchecked | CONFIRMED, low | FIXED for memo and annotationData bounds and the `confirmed` wording (`55d08397`, `10ae1934`); ACCEPTED-RESIDUAL R1-W6-CRYPTO-01 for decryptability |
| W6-CRYPTO-02: change-note owner from the untrusted port (wallet not pinned) | CONFIRMED, low | FIXED (`55d08397`, `rg:remediation-r1.test.ts:536`) |
| W6-CRYPTO-03: injected verifier unchecked | CONFIRMED, info | FIXED (known-answer test) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-03 |
| W6-CRYPTO-04: governance window; fee disclosed as exact | CONFIRMED, low | FIXED (fee as-of block, governance text, reconcile `fee-discrepancy`) + ACCEPTED-RESIDUAL R1-W6-CRYPTO-04 (prevention) |
| W6S-01: Sepolia provenance text | CONFIRMED, low | FIXED (`0d2ce3a2`, `6867d3e1`, `01d6a70c`; `rg:provider.ts:517-519`) |
| W6S-06: artifact hashes are reported by the port | PLAUSIBLE, low | ACCEPTED-RESIDUAL R1-W6S-06 in the package; FIXED in the harness port (`0d2ce3a2`, `ev:port-e2e.json` `f.cases["vi.tamperedCachedArtifact"]`) |
| W6S-07: lean-build guard does not name the settlement packages | CONFIRMED, info | FIXED (`10ae1934`, `00f921a1c`, `8823b530a`; OD-21) |
| W1c D1: POI lie accepted | reproduced pre-R1 (`ev:port-e2e.json` older `runs[]`) | ACCEPTED-RESIDUAL R1-W1c-D1 (`ev:port-e2e.json` `residuals[0]`); narrowed by the POI list-key and refresh pin; owner decision OD-07 |

Later findings that touch this document:

| Finding | Status at `c86102383` |
|---|---|
| DOC-2: `feeAsOfBlock` was read after the fees | FIXED (`01d6a70c`; section 8) |
| DOC-3: RPC disclosure did not name the reads before submission | FIXED (`01d6a70c`; section 6) |
| DOC-4: the payee entry did not name the payer's public address | FIXED (`01d6a70c`; section 6) |
| WP2-V05: README of the runtime said that recovery words never reach the app page | FIXED as text (`3586e2d51`); the words do pass through it |
| WP3-V2: the backup file holds the key of the payment tags | documented (`apps/web/DEVIATIONS.md`, "RAILGUN app storage"); owner decision in OD-12 |
| WP4-V1, WP4-V2: a payment request is readable text | texts and a disclosure added (`652f29da7`; `packages/settlement-railgun/DEVIATIONS.md:187`, `:189`). Whoever sees the request sees address, token, amount and memo |
| W4-RUNTIME-01: the runtime worker could read, change or delete all stored data of the origin | guards in the worker (`16b151ee3`; section 3). Not a hard boundary; owner decision in OD-10 |
| W4-FUNDS-3: a deposit asked for an approval although the tokens were not there | FIXED (`rg:provider.ts`, `authorizeDeposit`). The RPC now also sees a balance read of the public wallet (section 4) |
| W4-PEOPLE-03: a stopped deposit leaves its approval on the chain | the view says so. Everyone can see the approval on a public chain; owner decision in OD-27 |
| W5-LEADS-2: a deposit of a blocked token was refused only after the approval | FIXED (`909776dda`). The RPC now also sees one read of the block list for each deposit quote (section 4) |
| W5-LEADS-3: an imported backup could open as complete after a stop of the whole browser | FIXED for an import (`7c6eee642`). An older copy of the database of an existing wallet can still be missed in this case; owner decision in OD-12 |
| V5-FIX-1, W6-APPROVAL-1: an approval that the wallet replaced or lowered | FIXED (`46ccd0aa2`, `c86102383`). The RPC now also sees a read of the allowance after each approval (section 4) |

## 11. Limitations and claims we do not make

We do not claim:

- that RAILGUN, this adapter or GhostPay makes anyone anonymous;
- that RAILGUN, this adapter or GhostPay makes transactions untraceable or unlinkable;
- that they make payments immune to chain analysis;
- that any party listed in section 9 is honest or does not keep logs;
- that Tor, or any network tool, makes shields, unshields, amounts, timing or public-wallet links confidential. Tor
  was not tested, and Tor compatibility is not transaction confidentiality;
- that the version of RAILGUN described here, the adapter, the runtime or the upstream SDK is audited. Ten upstream
  reports on older contract and circuit versions exist. None names the deployed or the pinned version, the SDK or the
  POI circuits (`RESEARCH.md` section 11). The reviews in this repository are self-run and AI-assisted;
- that BN254 meets a 128-bit target (D1 is open; `BN254.md`);
- that the fix rounds make anything private. They make disclosures accurate and checks stricter; they do not change what
  RAILGUN exposes.

Limits of the evidence:

- Every measured privacy-relevant run used local anvil 31337, Node or headless Chromium, and synthetic keys. No
  transaction was ever sent to Sepolia or any public chain.
- Read-only Sepolia reads (RPC and IPFS) were made for the pins and liveness. The current file `sev` (pinned block
  12349130) comes from R1 worker D's second run. Its first run, at block 12349112, had incomplete liveness
  (`rep:r1b-d.md` EVIDENCE). The pins were read again on 2026-12-30 (`EVIDENCE.md` section 10.3).
- The app view has an optional check that reads the Sepolia contract through the RPC address of the settings. It starts
  only on a click, and the RPC provider sees the request (text `railgun.sepolia.button`).
- One more read-only Sepolia run happened by accident. A red test imported the old `verify.mjs`, which ran on import.
  - It made read-only RPC calls and IPFS downloads.
  - Its single `ppoi_health` POST to the POI aggregator was refused by the session egress proxy, so nothing reached
    the aggregator. No transaction was sent.
  - Its output (`fixd-sepolia-accidental-oldcode.json`, pinned block 12348980) was a session file and is gone. The
    committed file was restored.
  - Fix: `verify.mjs` now runs only when executed directly (`tools/railgun-qualification/sepolia/verify.mjs:324`), and
    the probe is opt-in (`:9-11`, `:38`, `:135`). Source: `rep:r1b-d.md` FINDINGS.
- Test runs behind the statuses above, each at its worker commit:
  - settlement-provider 164/164 (15 files) and settlement-railgun 311/311 (16 files, `REQUIRE_SNARKJS=1`), both in the
    integration worktree with commits `92b54bb8` and `9aeaccc9` (`rep:r1b-integ.md`);
  - settlement-railgun 354/354 (17 files) and web folder 36/36 at `10ae1934` (`rep:r1b-f.md`);
  - harness port.e2e 75 tests, 74 pass and 1 todo, twice; recovery.e2e 61/61, twice; local e2e evidence 55/55; all
    at `0d2ce3a2` (`rep:r1b-d.md`).
  - The full `apps/web` test suite was not run by an R1 worker (`rep:r1b-f.md`).
- Runs after the R1 merge:
  - local M1 runs, attributed to `48938cc4`: settlement-provider 164/164 (15 files), settlement-railgun 354/354
    (17 files), apps/web RAILGUN UI and invariants 121/121 (10 files) (`EVIDENCE.md` section 3.1);
  - CI on `6867d3e1` (merge ref `bc9244a`): settlement-provider 164/164, settlement-railgun 354/354 with the
    real-snarkjs test passing, and the apps/web unit suite (5,064 passed, 1 skipped, including the RAILGUN folder's 36
    tests); 49 check runs, 45 success, 3 skipped (including "Release gates"), 1 neutral, 0 failure (`EVIDENCE.md`
    section 3.6);
  - the harness E2E (port, recovery, local) was run on `0497a5010` and again on `ba52f807b` (80/80, 60/60 and 55/55
    checks both times). It also passed on GitHub (`EVIDENCE.md` sections 10.2 and 10.4);
  - the browser specs of the app are recorded on `ba52f807b`, 43 of 43 (`EVIDENCE.md` section 10.7), and run on GitHub. RT-E09
    failed on `62c0025e1` (colour contrast). All 38 results passed on `dcc58121f` and `be2e9a639`, and all 42 on
    `c86102383`.
- Local package runs and the final qualification are in `EVIDENCE.md` section 10.
- POI node, quick-sync indexer, Waku and broadcaster behaviour comes from reading upstream source and docs and from two
  status reads, not from live runs with a wallet.
- The matrices describe the code at `c86102383` and the pinned upstream versions. Owner decisions on the residuals,
  a different port, other RPC or POI operators, or new upstream releases can change them.
