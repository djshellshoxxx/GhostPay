# P13: FHE + ZK research notes and protocol comparison

> **Owner scope 2026-12-15:** FHE and hybrid FHE development are canceled. This code, its tests and its evidence are preserved and stay dormant (default off, testnet and fixtures only). Do not extend or activate it, and do not describe it as working confidential settlement. See the [owner scope](../../../ai/OWNER_SCOPE_20261215_PPV2_HOLD.md) and the [reconciliation](../../../ai/SCOPE_RECONCILIATION_20261216.md). Content below is preserved as history and may predate this decision.

Date: 2026-12-03. Status: research only. No activation, contract change, circuit, new cryptography or new privacy claim
is authorized. Decision record: [ADR-0030](../../../adr/ADR-0030-p13-confidential-amount-modes.md) (proposed, needs owner
acceptance). Companion documents: [PRIVACY_MODES.md](PRIVACY_MODES.md), [QUALIFICATION_20261209.md](QUALIFICATION_20261209.md).

Repository state: written on branch `nodata/friendly-hamilton-of2le4` at Phase C commit `402eff33` (then stacked on
PR #844). On 2026-12-09 the note was ported onto main (`9e225cbd9`): item numbers, file names and error codes in
sections 4 and 7 now refer to the ported tree and to `packages/confidential-amounts/DEVIATIONS.md` P13-33 onward. The
earlier branch is kept at ref `backup/p13-phaseF-20261203`. The research itself (sections 1 to 3, 5, 6) is unchanged. No Zama relayer, RPC, key host or testnet was
contacted. Everything below comes from pinned local sources or public documents. Nothing was run against a live network.

Source tags:

- **[P]** primary source read directly: installed package source at the exact pinned version (file:line), a vendor page
  fetched on 2026-12-03, or a paper's full text (revision noted when unknown).
- **[S]** secondary: abstract or landing page only, a search snippet, a fetch-tool summary, press, or a third party
  describing the source.
- **[U]** not fetched or not readable; the claim is unverified.

## 1. Decision summary

1. Complete CT-1 (Zama fhEVM + ERC-7984) first, with its native, mandatory ZK input proofs. Do not market that as a
   separate or stronger mode: the input proof is part of how CT-1 works.
2. Verifiable FHE (proofs of correct FHE computation): no-go for this phase (section 5).
3. A distinct hybrid FHE + ZK mode: no-go. Keep three modes: `standard`, `confidential-fhe`, `shielded-zk` (section 6).
4. The mode is bound to the invoice by seller-signed confidential terms. Present terms are never downgraded or
   substituted. The invoice does not commit to the terms existing, so removing them makes the invoice standard;
   closing that needs an invoice field (owner decision D3, ADR-0030 gate 11).
5. No contract, circuit or new cryptography. P13 stays dormant.

## 2. What is proven, what is attested, what is not provided

Key facts for CT-1, all from pinned sources (section 3.2):

- The ZK proof of knowledge (ZKPoK) on an encrypted input is built by the client SDK and checked **off-chain by the
  coprocessors**. The chain never sees it. On-chain, `FHE.fromExternal` checks only an **EIP-712 threshold signature
  attestation** by the coprocessors (`FHEVMExecutor.verifyInput` -> `InputVerifier.verifyInput`).
- Decryption results are **KMS threshold-signed**. On-chain they are checked as signatures (`KMSVerifier`), not as a
  proof that the decryption is correct.
- Computation on ciphertexts (fee division, subtraction, ERC-7984 transfer logic) is **not proven**. It is trusted to an
  honest majority of coprocessors.

Classes used below: **Proven** = a cryptographic proof checked by the named verifier. **Attested** = threshold signatures
by an operator set, valid while the stated honest share holds. **Public** = plain on-chain data that anyone can check by
reading or re-executing the chain (trusting their RPC or own node). **Not provided**. **n/a** = the mode has nothing of
this kind.

| Assurance | Standard | Confidential amount (CT-1, `confidential-fhe`) | Shielded pool (`shielded-zk`) |
|---|---|---|---|
| 1. Proof of valid encryption | n/a: nothing is encrypted | **Proven to the coprocessors, attested on-chain.** TFHE-rs compact public-key encryption with a ZKPoK (`build_with_proof_packed`, `ZkComputeLoad.Verify`), bound to contract, user, ACL and chain (92-byte metadata). Checked by: coprocessors (the ZKPoK); `InputVerifier` on-chain (coprocessor signatures, threshold); browser SDK (re-derives handles, checks coprocessor signatures against the on-chain signer set and threshold); GhostPay (structure only, DEVIATIONS P13-33) | n/a: notes are Poseidon commitments, not ciphertexts |
| 2. Proof of plaintext knowledge | n/a | **Proven to the coprocessors, attested on-chain.** Same ZKPoK (Libert-derived, simulation-extractable per the paper's abstract [S]); stops reuse of someone else's ciphertext as an input. Same verifiers as row 1 | **Proven by design, forgeable today.** The Groth16 `Withdraw(32)` proof shows knowledge of the note opening (value, label, nullifier, secret). Checked by the pool verifier contract. The development ceremony is public, so proofs can be forged |
| 3. Computation correctness | **Public.** Router arithmetic (0.25% fee) runs in the EVM; every node re-executes it | **Not provided.** `FHE.div`, `FHE.sub` and the ERC-7984 transfer logic run on coprocessors; trust is "more than 50% of coprocessors are honest" plus staking and slashing [P docs]. No validity proof is produced or checked by anyone. The Gateway aggregates coprocessor results by majority | **Public** for contract logic (EVM). Note arithmetic (change value = existing value - withdrawn value) is part of the Groth16 relation: **proven by design, forgeable today** |
| 4. Decryption correctness | n/a: amounts are plain | **Attested.** KMS threshold MPC (13 nodes, robust while at most 1/3 act maliciously, each in an AWS Nitro Enclave [P docs]). Public decryption: KMS EIP-712 signatures checked on-chain by `KMSVerifier` (`FHE.checkSignatures` in `ERC7984ERC20Wrapper.finalizeUnwrap`) and by the SDK. User decryption: signcrypted shares checked inside the SDK's tkms WASM (`verify: true`; internals [U]). GhostPay: structure and euint64 range only | n/a: values are public at deposit and withdrawal |
| 5. Actual settlement (the payee received the stated amount) | **Public.** Transfer amounts are in receipt logs; GhostPay's scanner reads them over RPC | **Attested, via decryption only.** A receipt proves the call ran, not the amount: a short balance transfers 0 silently (ERC-7984). Only decrypting the received handle confirms payment. GhostPay requires on-chain provenance from the pinned router and token (`verifyPaymentProvenance`) and keeps the state unknown until decryption | **Public.** Deposit value and withdrawn value are public on-chain values |
| 6. Shielded state-transition validity | n/a | **Not provided.** There is no shielded state: encrypted values are account balances; addresses, handles and ACL grants are public | **Proven by design, forgeable today.** Groth16 `Withdraw(32)`: the spent note is in a known state root, the nullifier is unused, the change commitment is well formed; checked on-chain (`GhostPayShieldedPool.sol:175`). Void until a real multi-party ceremony replaces the development setup |

What GhostPay itself sees on the CT-1 path (A1 trace, section 3.2). None of these is a proof of plaintext knowledge,
computation correctness, decryption correctness, actual settlement or shielded state-transition validity in the
cryptographic sense:

| Artifact | Where | What it is |
|---|---|---|
| `ciphertextWithZkProof` (proven compact ciphertext list) | SDK -> relayer only; GhostPay never holds it | The ZKPoK; checked off-chain by coprocessors |
| handle (`externalEuint64`) | `payConfidential` calldata | Identifier: hash of blob, index, ACL and chain, plus type and version bytes. Not a proof |
| `inputProof` | `payConfidential` calldata | Coprocessor threshold signatures attesting that the ZKPoK was checked. Not a ZK proof checked on-chain |
| `netSent` handle, `ConfidentialPayment` event, ERC-5564 metadata | on-chain | Shows the call executed, not the amount |
| `decryptionProof` | `finalizeUnwrap` calldata | KMS threshold signatures over the cleartext |
| user-decrypt result | client | KMS signcrypted shares, checked in tkms WASM |
| cleartext-runtime "proof" (31337 only) | local mock | Signed with publicly known test keys; carries the plaintext amount in extraData (refused for payments, P13-34) |

## 3. Sources

### 3.1 Sources from the first version (`ca420b12`), re-checked

| # | Source | Tag | Supports | Note |
|---|---|---|---|---|
| O1 | Zama fhEVM whitepaper "v3.1 (2025-06-30)", `https://raw.githubusercontent.com/zama-ai/fhevm/main/fhevm-whitepaper.pdf` | [U] | nothing | Raw URL returned HTTP 404 on 2026-12-03. The `zama-ai/fhevm` repository was not reachable from this session (403; adding it was refused). The "v3.1" label was not found anywhere reachable. Replaced by O1a and D1, D2 |
| O1a | fhEVM whitepaper v2, `https://raw.githubusercontent.com/zama-ai/fhevm-solidity/main/fhevm-whitepaper-v2.pdf` (sha256 `8d86419d3b15837ef98f5e93348374c5461d4808ed4ba4ac95f4a77f2333dcbf`, PDF date 2024-11-13) | [P], old | The ZKPoK "ensures that the ciphertext is well-formed and that the user knows the underlying plaintext"; it stops reuse of existing on-chain ciphertexts as inputs; the CRS is generated by the KMS | Predates the current Gateway and relayer design. Do not use as evidence of the current architecture. Commit not retrievable |
| O2 | `https://docs.zama.org/protocol/solidity-guides/smart-contract/inputs` | [P] | Each encrypted input carries a ZKPoK; `FHE.fromExternal` "ensures that the input is a valid ciphertext with a corresponding ZKPoK" | The page states no size, limit or binding semantics. The binding was read from source (section 3.2) |
| O3 | `https://docs.zama.org/tfhe-rs/fhe-computation/advanced-features/zk-pok` | [P] | Proves correct compact public-key encryption with the plaintext in a known range; "derived from Libert's work (eprint.iacr.org/2023/800)"; ZKV2 is the default; the CRS is generated in advance and shared; metadata "allows to tie the proof to arbitrary data" | Does not say who generates the CRS or how to check it |
| O4 | `https://docs.zama.org/protocol/protocol/overview` and its `coprocessor`, `gateway`, `kms` pages | [P] | Coprocessors verify the ZKPoK and sign handles; "as long as more than 50% of coprocessors are honest, results are valid"; Gateway aggregates coprocessor signatures; KMS: 13 MPC nodes, robust with at most 1/3 malicious, Nitro Enclaves, generates the CRS, signs decryption outputs | No proof of FHE execution is described. The coprocessor page is internally inconsistent about whether result digests are optional. Coprocessor count not stated (litepaper: 5 at launch, vendor claim) |
| O5 | `https://eips.ethereum.org/EIPS/eip-7984` | [P] | Draft, created 2025-07-03. `ConfidentialTransfer(from, to, amount)` has public indexed `from` and `to`; transfer functions return the amount actually transferred | An interface, not a security proof |
| O6 | `https://docs.openzeppelin.com/confidential-contracts/token` | [P] | `inputProof` and operator semantics ("Setting an operator for any amount of time allows the operator to take all of your tokens") | The docs say the code has no formal audit or bug-bounty coverage; audit reports exist for tagged releases (D4) |
| O7 | Knabenhans, Viand, Merino-Gallardo, Hithnawi, "vFHE", WAHC 2024, DOI 10.1145/3689945.3694806 | [P] (Wayback copy of the author PDF) | circomlib-FHE: one TFHE bootstrapping is about 1.52 x 10^9 R1CS constraints, "larger than what typical proof systems can handle" | ACM PDF returned 403; the author URL now returns 404 |
| O8 | Atapoor, Baghery, Pereira, Spiessens, ePrint 2024/032 (CIC 2024) | [P] (Wayback copy, revision unknown) | BGV only; designated verifier; CRS 11.6 GB; proof about 187 kB | Not TFHE |
| O9 | Tremblay Thibault and Walter, CCS 2025, DOI 10.1145/3719027.3765097 (ePrint 2024/451) | [P] (Wayback copy of the ePrint, revision unknown) | One TFHE bootstrapping on a prime-modulus parameter set: prover 18 min on AWS Hpc7a.96xlarge (40 min on an 8-core laptop), verifier 4-8 ms, proof a little under 200 kB | ACM PDF returned 403. Consistent with the first version's figures. Not an end-to-end payment benchmark |
| O10 | Bernabe-Rodriguez et al., systematic review, ACM Computing Surveys 58(11), 2026, DOI 10.1145/3797902 | [S] (abstract only) | "significant gaps persist in both the theoretical foundations and the practical deployment of verifiable FHE" | Body not obtained (403) |
| O11 | `https://docs.aztec.network/developers/docs/foundational-topics/state_management` | [S] | Example of an encrypted-note architecture with public state | Different chain; not a GhostPay adapter |

### 3.2 Pinned package sources (installed versions, read in source)

The GhostPay adapter path is `@zama-fhe/sdk` 3.7.1 -> `@fhevm/sdk` 0.13.2 (bundled TFHE WASM 1.5.3 and 1.6.2, tkms
0.13.x). The contract tests use a different stack: `@fhevm/hardhat-plugin` 0.4.2 -> `@fhevm/mock-utils` 0.4.2 ->
`@zama-fhe/relayer-sdk` 0.4.1 -> `tfhe` 1.4.0-alpha.3. Paths are under `node_modules/`; `@fhevm/sdk` paths are under
`_cjs/`; `@zama-fhe/sdk` line numbers refer to the TypeScript recovered from its source maps.

| Package | File:line | Fact | Tag |
|---|---|---|---|
| `@fhevm/sdk` 0.13.2 | `core/coprocessor/encrypt.js:6-17` | extraData is hard-coded `0x00`; builds the ZKPoK, then fetches a verified input proof | [P] |
| `@fhevm/sdk` 0.13.2 | `core/coprocessor/ZkProofBuilder-p.js:28-29, 128-138` | CRS capacity 2048 bits, 256 values; ZK metadata = contract(20) \| user(20) \| ACL(20) \| chainId(32) | [P] |
| `@fhevm/sdk` 0.13.2 | `core/modules/encrypt/module/api-p.js:148-219` (195) | `build_with_proof_packed(crs, metaData, ZkComputeLoad.Verify)` | [P] |
| `@fhevm/sdk` 0.13.2 | `core/coprocessor/fetchVerifiedInputProof.js:9-40`; `ZkProof-p.js:195-243` | Handles re-derived locally and compared with the relayer's; relayer extraData ignored | [P] |
| `@fhevm/sdk` 0.13.2 | `verifyHandlesCoprocessorSignatures.js:73-97`; `CoprocessorSignersContext-p.js:81-106`; `getCoprocessorContextSignersAndThreshold-p.js:32-85` | Coprocessor EIP-712 signatures checked against signer set and threshold read on-chain over the user's RPC (cached 15 min); duplicate and unknown signers refused | [P] |
| `@fhevm/sdk` 0.13.2 | `core/coprocessor/InputProof-p.js:93-130` | Input proof layout: numHandles(1) \| numSigners(1) \| handles(32 each) \| signatures(65 each) \| extraData | [P] |
| `@fhevm/sdk` 0.13.2 | `core/handle/FhevmHandle.js:46-51`; `core/handle/FheType.js:39` | Handle layout: hash21 \| index \| chainId u64 BE \| type \| version; euint64 = 5; version 0 | [P] |
| `@fhevm/sdk` 0.13.2 | `core/modules/relayer/module/fetchFheEncryptionKeySource.js:13-84`; `core/key/fetchFheEncryptionKeyBytesWithSource.js:73-96`; `core/key/FheEncryptionKeyCache-p.js:90-134`; `core/runtime/CoreFhevm-p.js:262-265` | Key and CRS URLs come from the relayer (`/v2/keyurl`), any host, no hash check; process-global cache keyed by relayer URL; a supplied `fheEncryptionKey` is installed into that cache | [P] |
| `@fhevm/sdk` 0.13.2 | `core/kms/publicDecrypt.js:10-47`; `verifyKmsPublicDecryptEip712-p.js:9-31`; `PublicDecryptionProof-p.js:58-71`; `kmsExtraData-p.js:32-34` | Public decryption: ACL and chain pre-checks, KMS signature threshold check, proof = numSigners \| signatures \| extraData (v0/v1/v2) | [P] |
| `@fhevm/sdk` 0.13.2 | `core/modules/encrypt/mock.js:92-115`; `core/modules/relayer/cleartext/signers.js:6-37` | Cleartext runtime: no ZKPoK, plaintext appended to extraData, signatures from publicly known test keys | [P] |
| `@fhevm/sdk` 0.13.2 | `core/runtime/ProtocolVersionResolver-p.js` (~23-50); `wasm/tfhe/loadTfheLib.js:37-38` | Sepolia key/CRS format pinned to `pubKeyCrsVersion '1.4.0-alpha.3'`; WASM 1.5.3 or 1.6.2 chosen by protocol version | [P] |
| `@zama-fhe/sdk` 3.7.1 | `relayer/fhevm-relayer.ts:106-116`; `telemetry.ts:3,59-62`; `chains/configs.ts:38-49` | Forwards `fheEncryptionKey`; `telemetry: false` removes only `x-zama-sdk-*` headers; Sepolia and hardhat presets | [P] |
| `@fhevm/host-contracts` 0.10.0 | `FHEVMExecutor.sol:713-728` | `verifyInput`: context {user: caller, contract: msg.sender}; type check; calls `InputVerifier` | [P] |
| `@fhevm/host-contracts` 0.10.0 | `InputVerifier.sol:239-328, 440-475`; `105-111` (v0.2.0); `169-209` | Proof cache; chain id of handle == `block.chainid`; version byte; EIP-712 `CiphertextVerification` digest; threshold of unique known signers; signer set and threshold settable by the ACL owner (UUPS) | [P] |
| `@fhevm/host-contracts` 0.10.0 | `KMSVerifier.sol:190-232`; `80-86` (v0.1.0) | Decryption proof = numSigners \| signatures \| extraData (hashed, not interpreted); threshold check | [P] |
| `@fhevm/host-contracts` 0.10.0 | `shared/Constants.sol:4`; `shared/FheType.sol:4-10` | `HANDLE_VERSION = 0`; `Uint64 = 5` | [P] |
| `@fhevm/solidity` 0.11.1 | `lib/FHE.sol:8598-8609`; `9495-9505`; `lib/Impl.sol:670-674` | `fromExternal`: non-empty proof -> `verifyInput`; empty proof -> handle accepted only if `msg.sender` is ACL-allowed; `checkSignatures` -> `KMSVerifier` | [P] |
| `@openzeppelin/confidential-contracts` 0.5.3 | `token/ERC7984/ERC7984.sol:319-321`; `token/ERC7984/extensions/ERC7984ERC20Wrapper.sol:130` | ACL granted to `from` and `to` on every transferred handle; `finalizeUnwrap` calls `FHE.checkSignatures` | [P] |
| GhostPay | `packages/confidential-contracts/contracts/GhostPayConfidentialRouter.sol:197, 210` | `FHE.fromExternal(encGross, inputProof)`; `FHE.allow(netSent, msg.sender)` | [P] |

Earlier research notes cited `@zama-fhe/relayer-sdk` 0.4.1 (`node.d.ts`, `node.js`) for the client-side coprocessor and
KMS threshold checks. That package is only on the Hardhat test path. The rows above cite the equivalent code in
`@fhevm/sdk` 0.13.2, which is what the adapter runs.

### 3.3 Additional documents

| # | Source | Tag | Supports |
|---|---|---|---|
| D1 | Zama litepaper, `https://docs.zama.org/protocol/zama-protocol-litepaper` | [P] (vendor claims) | "ZK ensures the encrypted inputs provided by users were actually encrypted correctly"; ZK-FHE "impractical" today; the Gateway currently uses an optimistic rollup; the ZKPoK is not post-quantum; free for non-commercial use, commercial use needs a Zama licence |
| D2 | `https://docs.zama.org/protocol/sdk/api-references/sdk/relayerweb.md` | [P] | `fheEncryptionKey` skips "the ~50 MB fetch"; a Web Worker needs CSP `worker-src 'self' blob:`; COOP and COEP enable multi-threaded WASM |
| D3 | `fhevm-solidity` README | [P] | BSD-3-Clause-Clear, free for development, research, prototyping and experimentation; commercial use needs Zama's commercial patent licence |
| D4 | OpenZeppelin news pages: Zama confidential fungible token audit (published 2026-03-18) and v0.5 diff audit (2026-06-16) | [S] (fetch summary) | "There is no validity proof submitted by these coprocessors"; the v0.5 diff audit covers `release-v0.5`; no separate audit of 0.5.1 to 0.5.3 was found [U]. The pages carry internal date and severity inconsistencies |
| D5 | OSV API, queried 2026-12-03 | [P] | Two advisories for `@openzeppelin/confidential-contracts`, both fixed before 0.5.3; none for 0.5.3, `@fhevm/solidity`, `@zama-fhe/sdk`, `@zama-fhe/relayer-sdk` or `tfhe`. Absence of advisories is not a review |
| D6 | Libert, "Vector Commitments With Proofs of Smallness", ePrint 2023/800 (PKC 2024 revision) | [S] (abstract) | Basis of the TFHE-rs ZKPoK; simulation-extractable in the algebraic group model and random oracle model. Mapping of the TFHE-rs `zk-pok` crate to the paper not re-checked [U] |
| D7 | Zama NIST slides "ZHEnith", 2026-02-09 | [S] | Preview of an input-side proof; not a proof of computation |
| D8 | Trail of Bits library entry "Zama security review", 2025-10; Zama blog on protocol audits | [U] | Contents not read |

### 3.4 Fetch gaps

- Whitepaper: the raw URL returned 404 and the `zama-ai/fhevm` repository was not reachable, so the current whitepaper
  and its commit are [U]. Used instead: the v2 whitepaper (O1a, old), the litepaper (D1) and the docs pages (O2-O4).
- ACM Digital Library: DOIs 10.1145/3719027.3765097, 10.1145/3689945.3694806 and 10.1145/3797902 returned 403. Used
  Wayback copies of the ePrint or author PDFs for O7-O9; their revisions are not verified. O10 is abstract only.
- ePrint PDFs returned 403; Wayback copies used for 2024/451, 2024/032 and 2025/261. Not obtained: full text of
  2026/1127, the Libert PDF, the HasteBoots artifact, Trail of Bits and Zenith report contents.
- The TFHE-rs ZK benchmark page shows charts only; no number for a 64-bit input was extractable. No browser timing was
  measured here.
- Who generates the CRS, and whether a public ceremony transcript exists: only "KMS generates CRS" (O4) [U].

## 4. Repository findings and their status

| ID | Finding | Status |
|---|---|---|
| K-1 | CT-1 confidentiality depends on unpinned key delivery. The relayer names the key and CRS URLs; the SDK checks no hash. Whoever controls that response can substitute a public key whose secret it holds; the browser then encrypts the amount under it and sends it to the relayer. The coprocessors would reject the ZKPoK, but the amount has already left the device | **Verified-key path done, no reviewed pin values yet.** Main's `loadVerifiedFheKey` (`src/backends/zama-artifacts.ts`) downloads the key and CRS against sha256 pins and `ZamaRelayerPins` injects them as `fheEncryptionKey`. The port adds: off the local chain `encrypt` refuses with `ARTIFACT_UNPINNED` when no verified key is present (`zama-sdk.ts`), key metadata for another chain or relayer is `ARTIFACT_MISMATCH` (DEVIATIONS P13-36), and the SDK chain preset is compared with the manifest at open (P13-37). `CT1_FHE_KEY_PINS` for Sepolia still has `publicKey: null` and `crs: null`: the real key bytes have not been downloaded or reviewed, so no pin value exists. Residual: the SDK cache is process-global and keyed by relayer URL; an entry cached earlier by other code would win. The port reads back the key and CRS the SDK reports in use before the first encrypt of a session and refuses a mismatch (P13-39; exercised with fakes only). The read-back covers only that first encrypt and relies on the process-global cache |
| K-2 | Key-download hosts are chosen at runtime by the relayer, and `@fhevm/sdk` always sends `zama-sdk-version` and `zama-sdk-name` headers; `telemetry: false` removes only `x-zama-sdk-*` | **Disclosure only.** With pins, the caller's loader decides where key bytes come from. The relayer still sees the SDK headers and the network address, plus the payer address, router address and amount ciphertext when paying and the stealth address and handle when revealing or unwrapping (copy updated in phase E; DEVIATIONS P13-43). Copy `P13_MODE_FHE_PARTIES_3` and `_4` disclose relayer and key-host exposure. Whether the SDK still calls `/v2/keyurl` when a key is supplied was not observed live [U] |
| V-1 | Two Zama stacks: the adapter (`@fhevm/sdk` 0.13.2) and the contract tests (`relayer-sdk` 0.4.1 via the Hardhat plugin) never meet in a test | Handle and proof formats agree on local known-answer vectors from `@fhevm/sdk` 0.13.2 (`src/backends/fixtures/ct1-kat.json`, used by `src/backends/zama-evidence.test.ts`). The port did not carry over the differential test against the SDK parsers, because `@fhevm/sdk` is not a declared dependency of the package (DEVIATIONS P13-49). The contract tests still never consume adapter bytes. Coverage gap, not a known incompatibility |
| R-1 | Possible amount oracle: a `payConfidential` with an empty `inputProof` reuses any handle the caller is ACL-allowed on | **Unverified.** GhostPay's encoder refuses empty proofs (P13-35). Re-reading `FHE.sol:8598-8609`: `fromExternal` is an internal library call, so `msg.sender` is the router's caller, and a replay of someone else's handle should revert with `SenderNotAllowedToUseHandle`. Not executed: the Hardhat suite needs solc 0.8.28, which was not run here |
| P-1 | Cleartext runtime appends the plaintext amount to the input proof's extraData, which would put it in calldata | **Fixed for payments** (P13-34): the input-proof check requires `extraData` to be exactly `0x00`, so evidence from the cleartext runtime is refused with `RESPONSE_INVALID` and cannot reach `payConfidential` calldata |
| P-2 | `inputProof` and `decryptionProof` had no shape or size check; empty, odd-length and 1 MiB proofs were encoded; raw viem errors escaped | **Fixed** (P13-33, P13-35): structural CT-1 checks in `ZamaBackend` and the backend-neutral `assertProofBytes` guard |

## 5. Verifiable FHE candidates

Gate for adoption: (a) proves the exact TFHE parameters and operations fhEVM uses; (b) implemented, maintained, with an
independent audit and a compatible licence; (c) usable by a static browser client with no new infrastructure and no
protocol change; with known browser cost, proof size and gas.

Parameter baseline. On the contract-test stack, `relayer-sdk` 0.4.1 uses `PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128`,
which at tfhe-rs tag `tfhe-rs-1.4.0-alpha.3` (commit `2602c9e1b3768065910fa6284d738265b159dccc`) is q = 2^64 native,
n = 918, N = 2048, 2 message bits + 2 carry bits per block [P]. A euint64 is therefore 32 radix blocks. The adapter's
`@fhevm/sdk` 0.13.2 pins Sepolia's key format to `1.4.0-alpha.3`; its exact parameter set was not re-read [U]. No
prover below targets either.

| Candidate | Fit with fhEVM TFHE | Maturity | Independent audit | Licence | Browser cost | Proof size | EVM verifier / gas |
|---|---|---|---|---|---|---|---|
| C1 Tremblay Thibault and Walter, plonky2, CCS 2025 [P] | Partial: prime q = 2^64 - 2^32 + 1, n 728, N 1024, small plaintext space | Prototype `zama-ai/verifiable-fhe-paper` (HEAD `9a194595`, 2024-07-18), "not meant for production" | None found | BSD-3-Clause-Clear | Not measured; 18-40 min per single bootstrapping on 8 to 192 cores (paper, Table 3) | Under 200 kB | None exists; gas unknown |
| C2 Deo and Thibault, lattice folding, ePrint 2026/1127 [S] | Partial [U] | Preprint; no public code found | None | [U] | [U]; prover and verifier times "increase sharply" | "Smaller proofs" [S] | None |
| C3 HasteBoots, USENIX Security 2026 (ePrint 2025/261) [P] | Partial: prime Q, research parameters ("production-level re-tuning ... outside the scope") | Zenodo artifact, not fetched | None found | [U] | Not measured; 12.4 s per bootstrapping on a 14-core Apple M4 (Dory) | 0.22 MB (Dory) to 181.55 MB (Brakedown) | None |
| C4 Wei et al., ePrint 2025/719 (Asiacrypt 2026) [S] | Partial [U] | No code found | None | [U] | 2.2 s per bootstrapping, hardware [U] | [U] | None |
| C5, C6 Viand et al. (arXiv 2301.07041); Knabenhans et al. (WAHC 2024): circomlib-FHE, zkOpenFHE, ringSNARK [P] | BGV: incompatible. TFHE on OpenFHE-style parameters: partial | Research code, last commits 2023-2025 | None found | Apache-2.0/MIT (circomlib-FHE), BSD-2-Clause (zkOpenFHE), no licence file (ringSNARK) | Infeasible: about 1.52 x 10^9 constraints per bootstrapping | Groth16-size if it could be proven | Groth16 is EVM-verifiable in principle; no circuit fits |
| C7 Atapoor et al., CIC 2024 [P] | Incompatible (BGV) | `KULeuven-COSIC/vFHE`, 2024-03-29 | None found | MIT | No | About 187 kB; CRS 11.6 GB | Designated verifier: no public on-chain check |
| C8-C11 Rinocchio; Fiore-Gennaro-Pastro; Fiore-Nitulescu-Pointcheval; Bois et al. [P/S] | Incompatible (ring arithmetic, low degree, no bootstrapping) | Papers; no maintained code | None | n/a | n/a | n/a | Designated verifier or none |
| C12, C13 HELIOPOLIS; Phalanx [S] | Incompatible | HELIOPOLIS research code | None | Apache-2.0 (HELIOPOLIS) | No | Phalanx 61.4 MB | None |
| C14 Huang et al., ePrint 2024/1764 [S] | Partial (FHEW theory) | No implementation | None | n/a | n/a | n/a | None |
| C15 zkVM ports (`l2iterative/vfhe0`, RISC Zero) [P] | Partial (toy FHE library, not tfhe-rs) | Prototype, 2026-09-06 | None | Apache-2.0 | At least two orders of magnitude slower than C1 (per C1) | [U] | None for this |
| Native baseline: TFHE-rs ZKPoK + coprocessor and KMS signatures | Exact (it is fhEVM) | Zama testnet | Vendor claims reviews by Trail of Bits, Zenith and others [S] | BSD-3-Clause-Clear + patent licence | Input proof only; about 50 MB key download; proving time not measured [U] | [U] | Signature checks only; gas not measured [U] |

Why every candidate fails the gate today:

1. **Prover location.** A computation-integrity proof must come from whoever runs the FHE operations: the Zama
   coprocessors. GhostPay only encrypts, decrypts and submits. It cannot prove a computation it does not run, and the
   static client has no server.
2. **No protocol hook.** Coprocessors emit no such proofs and the host contracts have no verifier for them. Adding one
   needs a Zama protocol change, outside GhostPay's control and outside the stop-work scope.
3. **Parameter mismatch.** Every implemented TFHE prover replaces the 2^64 power-of-two modulus with a prime field and
   uses smaller, toy-size parameters. A proof about that scheme says nothing about ciphertexts under the real key.
4. **Scale.** A CT-1 payment runs several euint64 operations (division, subtraction, ERC-7984 transfer logic), each over
   32 blocks with many bootstrappings (count not measured [U]). Published numbers are per single bootstrapping on
   servers. Browser timing was not measured and must not be extrapolated.
5. **Availability and recovery.** If proofs were mandatory, a missing proof would block finalization and unwrap. Funds
   would depend on prover liveness on top of KMS liveness, with no recovery path GhostPay controls.
6. **No independent audit and no maintained code** for any candidate.

Watch list: Zama's "ZK-FHE" roadmap item (D1), C2, C3 and C4 follow-ups, ZHEnith (D7).

## 6. Combined FHE + shielded settlement options

| System | Combines | Hides amount | Hides sender/receiver link | Computation / decryption | Audit found | Licence | EVM / Sepolia | Fit for GhostPay |
|---|---|---|---|---|---|---|---|---|
| Zama fhEVM + ERC-7984 (CT-1 itself) | FHE + ZKPoK on inputs only | Yes | No | Honest-majority coprocessors, no validity proof; KMS threshold-signed | Vendor claims [S]; OZ library audits up to v0.5 [S] | BSD-3-Clause-Clear + patent | Sepolia | This is CT-1, not a hybrid |
| eERC (Ava Labs) | ElGamal (partial HE, BabyJubJub) + Groth16 | Yes | No (sender, receiver, time public) | On-chain Groth16; an auditor key decrypts all amounts | Hexens, Feb and Apr 2025 [P] | Ava Ecosystem License 1.1: Avalanche or non-commercial testing only [P] | Licence restricts other chains | No: licence, no link hiding, new custody model, new token |
| Zether and its extension by Diamond (ePrint 2019/191, 2020/293) | ElGamal + sigma/Bulletproof-style proofs | Yes | Yes, within a set | Proof checks; no FHE | None found | Apache-2.0 | 2020 Truffle tooling; repository archived 2026-09-25 [S] | No: archived, no audit, no ERC-7984 or pool link |
| smartFHE (ePrint 2021/133); PESCA (ePrint 2022/1119) | FHE + ZK / threshold FHE + zk-SNARK | Yes | Not claimed / off-chain | Proposed | None | Paper only (PESCA CC BY-NC) | None | No: research designs; adopting one is new cryptography |
| ZeeStar / zkay; Zapper | Additive HE + NIZK; ZK processor (no FHE) | Yes | No; Zapper yes | NIZK | None ("not ... any security review") | MIT | Research prototypes | No |
| Fhenix CoFHE | FHE coprocessor + ZKPoK verifier in a TEE; decryption in a TEE | Yes | No | No validity proof; TEE trust | Reported by press [U] | [U] | Sepolia, Arbitrum Sepolia, Base Sepolia [S] | No: an alternative to Zama in the same class, not a hybrid |
| Inco Lightning | TEE | Yes | No | TEE attestation | None found | [U] | Base Sepolia beta [S] | No: TEE only |
| Aztec | ZK (encrypted notes, public state), own VM | Yes | Yes | User-side ZK | Ongoing; two critical issues disclosed in 2026 [S] | [U] | Own L2, not EVM | No: different chain |
| Railgun | Groth16 pools | Inside the pool | Yes | ZK | Zokyo, Hacken 2021-2023 [S] | [U] | Sepolia contract listed [S] | ZK only; already an external adapter package |
| Privacy Pools (0xbow) | Groth16 + association sets | No (amounts public) | Yes | ZK | Oxorio, Auditware [S] | Apache-2.0 SDK; GPL verifiers | No public Sepolia contract found | ZK only; GhostPay's pool circuits are a fork |
| Solana Token-2022 confidential transfers | Twisted ElGamal + sigma + Bulletproofs | Yes | No | Proof program; an auditor key can decode any amount | zkSecurity 2025, Least Authority 2025 [P/S] | [U] | Solana only | No: out of EVM scope |
| Penumbra; Namada MASP | ZK shielded pools | Yes | Yes | ZK | Third-party reports [S] | [U] | Cosmos | No: out of chain scope |

What joining CT-1 and the GhostPay pool would actually need:

1. **A cross-domain amount link.** Pool deposits and withdrawals carry public values (`deposit(value, ...)`, public
   signal `withdrawnValue`). A CT-1 amount is an fhEVM handle. Moving value between them needs either a public
   decryption (the amount becomes public, which defeats the point) or a proof that a commitment equals the plaintext of
   a TFHE ciphertext. No such proof exists: Zama's ZKPoK is pairing-based and input-side only. Building one is new
   cryptography.
2. **Custody.** The pool would need to hold ERC-7984 balances or a new wrapper. The pool contract has no admin and is
   immutable, so this is a new contract.
3. **A union of trust.** A hybrid inherits both the Zama coprocessor and KMS trust and the Groth16 ceremony (today an
   insecure development setup). It is never stronger than the weaker part for the property each protects.
4. **A union of browser cost.** About 50 MB of FHE key, TFHE WASM, the ZKPoK and a relayer round trip, plus snarkjs
   proving, plus CSP changes (`worker-src 'self' blob:`; GhostPay serves `worker-src 'self'`, and GitHub Pages cannot
   set COEP).
5. **Licensing.** Zama's commercial patent licence; GPL verifier code; eERC's Avalanche-only licence.

Conclusion: no maintained, EVM-ready construction with an independent audit combines FHE with ZK shielded settlement. The capability a
hybrid would add (hidden amounts inside a set of deposits) is already shown by ZK-only systems; FHE is not the enabling
part. Both GhostPay halves are themselves testnet-only and have no independent review (CT-1 has never run on Sepolia;
the pool uses an insecure development ceremony). There is nothing mature to compose. Decision: no hybrid mode
(ADR-0030).

## 7. What the port onto main contains (`9e225cbd9`)

All dormant, testnet-only, no contract or circuit change (details in `packages/confidential-amounts/DEVIATIONS.md`,
P13-33 onward). The phase C names are replaced by those on main:

- **P13-33** `src/backends/zama-artifacts.ts`: `assertSdkHandle` (kinds `input`, `computed`, `any`), `assertInputEvidence`,
  `assertDecryptionProof`, `assertUint64`, mirroring the pinned verifiers without cryptography. `ZamaBackend`
  (`encryptAmount`, `userDecrypt`, `finalizeUnwrap`) and the qualification port use them, so they run on every port.
- **P13-34** The cleartext runtime's proof (plaintext in `extraData`) is refused, so it cannot reach calldata.
- **P13-35** `assertProofBytes` / `MAX_PROOF_BYTES` (65,536) in `src/calldata.ts`: empty, odd-length, non-hex,
  non-string and oversize proofs are refused with `INVALID_INPUT`.
- **P13-36 to P13-42** K-1 and session hardening on main's verified-key design: unpinned encrypt refused, key metadata
  checked, SDK chain preset and gateway verifying contracts compared with the manifest, key read-back, decrypt sessions
  without the key, encrypt result count, structural SDK types.
- **P13-43 to P13-46** `src/future/p13/modes.ts` (exactly three modes; only `standard` selectable) and
  `src/future/p13/terms.ts` (seller-signed `ghostpay.confidential-terms/v1`, bound by `invoiceDigest`, chain and
  signer; no downgrade of present terms; absent terms are not authenticated), the one-transaction-one-record rule and
  salted claim keys in `store.ts`.
- Known-answer tests use vectors generated from `@fhevm/sdk` 0.13.2 (public test-mnemonic keys); the SDK itself is not
  a dependency of the package.

## 8. What remains unverified

- Signature recovery, signer-set and threshold checks are not done by GhostPay (the SDK does them; GhostPay checks
  structure only). A proof that passes GhostPay's checks can still revert on-chain.
- Live Sepolia: signer counts, thresholds, ACL and `KMSVerifier` versions, key host, relayer behaviour [U]. If Sepolia
  returns more than 32 signatures, every pay and finalize fails closed (P13-33).
- Real FHE key and CRS bytes, their pins, their provenance and the ~50 MB download in a browser.
- ZKPoK proving time and memory in a browser; proof and ciphertext sizes on Sepolia.
- CRS generation (KMS-generated per the docs; no public transcript found).
- TFHE WASM and tkms internals (`verify: true` semantics).
- The Hardhat suite, the R-1 replay test and the on-chain differential corpus (DEVIATIONS P13-49; solc 0.8.28 not run).
- OZ Confidential Contracts 0.5.1 to 0.5.3: no separate audit found.
- The current fhEVM whitepaper and its commit (section 3.4).

## 9. Engineering handoff

Read `SPEC.md`, `IMPLEMENTATION.md`, current main `AGENTS.md`, `docs/ai/STOP_WORK_20261125.md` and active ownership
before continuing. Keep the FHE-first order and the existing P13 acceptance IDs. Before any activation, the gates in
ADR-0030 apply: independent professional cryptographic and contract review, a separately authorized live Sepolia
qualification with pinned code hashes and FHE key pins, and the owner decisions D1-D8. Revisit verifiable FHE or a
hybrid mode only on a trigger listed in ADR-0030, with a source-pinned ADR, threat model, acceptance matrix and an
explicit owner approval request. No live funds, no mainnet.
