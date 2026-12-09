# P13 settlement verification: executable specification (GP-P13-CV)

Status: **M1 specification, 2026-12-09.** Dormant library design. P13 stays default off and
`P13_SETTLEMENT_DISABLED` is unchanged. Nothing here activates P13, changes a contract, circuit, dependency,
invoice format or ordinary fee, or authorizes a live network, real funds or a confidentiality claim. Not audited.
Owner decisions: [OWNER-DECISIONS.md on #866 snapshot `0223feb4`](OWNER-DECISIONS.md) (D1-D8, not reopened).
Mission ledger: [`docs/agent-results/p13-cv/`](../../../agent-results/p13-cv/PROGRESS.md).

Source pins used for every protocol fact below (installed packages, `package-lock.json`):
`@fhevm/solidity` 0.11.1, `@fhevm/host-contracts` 0.10.0, `@openzeppelin/confidential-contracts` 0.5.3,
`@zama-fhe/sdk` 3.7.1 (bundles `@fhevm/sdk` 0.13.2), `viem` 2.57.13, router
`packages/confidential-contracts/contracts/GhostPayConfidentialRouter.sol` at main `ed1f19d1`.
The contract tests run the fhEVM mock with the older `@zama-fhe/relayer-sdk` 0.4.1; its `inputProof` layout is the
same, but it is a different SDK generation from the browser client.

## 1. What the CT-1 protocol can and cannot prove

CT-1 is Zama fhEVM plus ERC-7984 with the immutable `GhostPayConfidentialRouter`. **It provides no proof that a
client can verify about amounts.** Every value relation rests on trust assumptions, stated per relation.

| # | Relation | Producer | Verifier / enforcement point | Trust assumption | Client check in this module |
|---|---|---|---|---|---|
| R1 | `encGross` is a well-formed `euint64` input bound to (payer, router, chain) | payer wasm (`build_with_proof_packed`), ZKPoK sent to relayer | coprocessors verify the ZKPoK off-chain; `InputVerifier.verifyInput` checks threshold coprocessor EIP-712 signatures on-chain | coprocessor threshold honesty; `InputVerifier` is upgradeable by the ACL owner | **V-IP**: bounded `inputProof` parse, handle metadata, optional re-verification of coprocessor signatures against a pinned signer set |
| R2 | `encGross` encrypts the authorized gross | payer | nobody else can check it | payer's own device | payer-only: the plaintext came from the locked statement |
| R3 | transferred `t == gross` | token `FHE.select(balance >= gross, gross, 0)` | not guaranteed: silent zero transfer by design | KMS decryption honesty | **V-DEC** payer side: KMS-attested `dec(t)` equals statement gross |
| R4 | `fee == floor(t / 400)`, `net == t - fee` | router FHE ops on `t` | symbolic op graph in the receipt (`FheDiv`, `FheSub` from the pinned executor with `caller == router`), immutable router constant | coprocessor honesty for values | **V-SYM** symbolic graph check; **V-DEC** payer side `dec(netSent) == t - floor(t·r/10^6)` |
| R5 | payment delivered to the stealth address with handle `h` | token `ConfidentialTransfer(router, stealth, h)`, router `ConfidentialPayment(token, h)`, announcer `Announcement` | receipt logs from pinned contracts | honest RPC / consensus; finality | **V-RCPT** (reuses `verifyPaymentProvenance`) plus receipt identity, announcement and calldata binding |
| R6 | recipient credit equals expected net | stealth-key user-decrypt of `h` | KMS threshold signatures verified in the SDK's tkms wasm | KMS threshold honesty, RPC signer set | **V-DEC** seller side: `dec(h) >= expectedNet` (existing rule) |
| R7 | payer debit = recipient credit + fee (conservation) | EVM atomicity of symbolic ops | no proof object exists; fee and net handles are decryptable by nobody | coprocessor honesty + immutable code | combination of V-SYM and V-DEC; labelled `trust-based`, never `proven` |
| R8 | intent replay prevention | none in the router | only the payer's EOA nonce and `deadline`; `inputProof` is reusable by the same payer | n/a | **local reservation only**, never described as protocol replay protection |
| R9 | randomized confidential fee rate 900..3199 ppm | none: divisor is the constant 400 | n/a | n/a | **BLOCKED** (section 7) |

The fee is enforced only for payments made through the router. A payer can always bypass it with a direct
`confidentialTransfer` to the stealth address (ADR-0013); such a transfer has no router event, so section 5 reports
`unverified-source` and never treats it as a settled fee-bearing payment. Nothing here promises otherwise.

Consequences: a successful SDK call, a handle, a decryption alone or a matching hash is never positive evidence.
A verdict produced here is `verified-trust-based` at best and names the assumptions above. A cryptographic
conservation proof, protocol replay protection and a randomized fee are not available on CT-1 (section 7).

## 2. Confidential fee terms (D5)

Representation: `ratePpm` integer, fee fraction `ratePpm / 1_000_000`. D5 range `900 <= ratePpm <= 3199`
(0.0900%-0.3199%, four decimal percentage places; `formatRatePercent(900) == "0.0900%"`). Exact bigint arithmetic.

| Rule | Value | Source |
|---|---|---|
| Basis | `t`, the gross the token actually moved | router `_move` (fee on transferred amount) |
| Formula | `fee(t) = floor(t · ratePpm / 10^6)`, `net(t) = t - fee(t)` | router: `floor(t/400)` equals rate 2500 exactly |
| Domain | `1 <= gross, net <= 2^64-1` (`EUINT64_DOMAIN`) | `euint64` |
| Recipient pays (`seller_pays`) | `gross = amount`, `expectedNet = net(amount)` | invoice `feePolicy` |
| Sender pays (`payer_pays`) | `gross = min{g : net(g) >= amount}`; then `net(gross) == amount` exactly | `net` steps by 0 or 1 per unit when `ratePpm < 10^6`, so every value is hit |
| Overflow | refuse `gross > 2^64-1`; intermediate `t·ratePpm` is bigint | `P13_AMOUNT_RANGE` |
| Zero fee (dust) | **refused** (`P13_FEE_UNSUPPORTED`) while the owner rule is open | D5: a confidential fee is required; no minimum is specified |
| Conservation identity | `gross == net + fee` for every accepted term | checked on every split |

Open owner decisions (not guessed): minimum fee or dust rule; rounding for rates other than the router's (floor is
proposed because it is what CT-1 executes); fee basis for a future protocol. Until decided, terms that depend on
them are refused rather than approximated.

Rate sampling (`sampleFeeRatePpm(rng)`): rejection sampling over 16-bit words from a CSPRNG; accept `w < 64400`
(`64400 = 28 · 2300`) and return `900 + (w mod 2300)`; at most 64 draws, then `P13_INTERNAL`. Uniform over the 2300
values. Sampled once per intent; the result is stored in the locked terms; a retry, reload or resubmission reuses
the stored terms and never samples again.

Enforceability (`assertFeeEnforceable(terms, protocol)`): CT-1 enforces exactly `{ratePpm: 2500, basis:
'transferred', rounding: 'floor'}` with either responsibility. Any other rate returns `P13_FEE_UNSUPPORTED`.
Under D5 a randomized rate is mandatory, so D5-compliant confidential settlement on CT-1 is BLOCKED (section 7).
The CT-1 router fee is recorded as `rateSource: 'protocol-fixed'`, never as a sampled D5 fee.

Fee terms object (canonical, all fields required):
`{ schema: 'ghostpay.p13.fee-terms/v1', ratePpm, rateSource: 'sampled'|'protocol-fixed', basis: 'transferred',
rounding: 'floor', responsibility: 'sender'|'recipient', collection: 'confidential' }`.

## 3. Settlement statement (authorization binding)

`ConfidentialSettlementStatementV1` is the immutable record of what the payer authorized. It is built once, stored
in the encrypted record, and every later step (calldata check, evidence check, resubmission guard) compares against
it byte for byte. Its digest is `digestOf(statement)` (`sha256` of the invoice-schema canonical JSON).

| Field | Type / rule |
|---|---|
| `schema` | `'ghostpay.p13.settlement-statement/v1'` |
| `protocolId`, `protocolVersion` | `'ct1-zama'`, `1` (CT-M fixture: `'ctm-cleartext'`) |
| `chainId` | safe integer, must be in `BACKEND_CHAINS[protocolId]` |
| `assetDigest`, `manifestDigest` | `assetDigest(asset)`; manifest digest pinned in `PINNED_MANIFEST_DIGESTS` |
| `router`, `token`, `announcer` | lowercase addresses from the reviewed manifest and asset, never from evidence |
| `executor`, `inputVerifier` | lowercase pinned host-contract addresses, or `null` when unpinned (then V-SYM / V-IP signature checks report `unpinned`). The executor (`CoprocessorAddress`) is fixed per chain in `@fhevm/solidity` 0.11.1 `config/ZamaConfig.sol` (31337: `0xe3a9105a3a932253a70f126eb1e3b589c643dd24`; 11155111: `0x92c920834ec8941d2c77d188936e1f7a6f49c127`); the input verifier address, gateway EIP-712 domain and signer sets are not pinned for Sepolia |
| `payer`, `stealth`, `feeRecipient` | lowercase, nonzero, pairwise distinct; `feeRecipient` from the router manifest |
| `invoiceDigest`, `recordId` | from the plan; `recordId` is the private reference |
| `amountHandle` | `bytes32` handle of `encGross` (lowercase hex) |
| `inputProofDigest` | `sha256` of the exact `inputProof` bytes |
| `commitments` | `{gross, net, fee}`: `sha256:` hex of `SHA-256("ghostpay.p13.amount-commitment/v1" ‖ 0x00 ‖ label ‖ 0x00 ‖ blinding₃₂ ‖ uint64be(value))`; one fresh 32-byte CSPRNG blinding per value, stored only in the encrypted record. No unkeyed amount hash is ever produced. |
| `feeTerms` | section 2 object (canonical) |
| `deadline`, `maxBufferWei` | router call parameters (decimal strings, `uint256`) |
| `ephemeralPubKey`, `viewTag` | 33-byte compressed key (`02`/`03` prefix), one byte |
| `intentNonce` | 32 random bytes, hex. **Local reservation key only.** |
| `expiresAt` | unix seconds, `<= deadline`, `<= invoice expiry` |
| `sessionEpoch`, `recordRevision` | binding to the session and the record revision that locked it |

Calldata binding (`checkCalldataBinding(statement, tx)`): the transaction the wallet is asked to sign or that the
receipt reports must satisfy `to == router`, `from == payer`, `chainId == statement.chainId`,
`value <= maxBufferWei`, and `input` must decode with the router ABI to `payConfidential(token, stealth,
amountHandle, inputProof, deadline, maxBufferWei, ephemeralPubKey, viewTag)` with every argument equal to the
statement and `sha256(inputProof) == inputProofDigest`. Any difference is `P13_MANIFEST_MISMATCH` (pins) or
`P13_RECORD_INVALID` (malformed). Unknown selectors and trailing calldata are refused.

Immutability: `lockStatement` returns a frozen statement and its digest; `assertSameStatement(a, b)` compares
digests; a record whose locked statement digest changes is refused (`P13_RECORD_CONFLICT`).

## 4. Input proof boundary (V-IP)

Format traced in `@fhevm/sdk` 0.13.2 `core/coprocessor/InputProof-p.js:117-134` and enforced on-chain by
`InputVerifier.sol:239-328` (host-contracts 0.10.0):
`inputProof = H:u8 ‖ S:u8 ‖ handle[H]:32 ‖ sig[S]:65 ‖ extraData`.
It carries **no ciphertext and no ZK proof**; #888's trailing-byte finding concerns the serialized
`ProvenCompactCiphertextList` that only the relayer receives. For `inputProof` the trailing bytes *are*
`extraData`, so canonicality is an exact rule on `extraData`, not a re-serialization rule.

`parseInputProof(bytes, expect)` copies the input into an owned buffer first, then requires:
`1 <= H <= 1` and `1 <= S <= 16` for CT-1; total length exactly `2 + 32H + 65S + 1`; `extraData == 0x00`;
`length <= 4096`; each handle: version byte (31) `== 0`, type byte (30) `== 5` (`euint64`), chain bytes 22..29
(big-endian) `== expect.chainId`, index byte (21) `< H`; `handle[index] == expect.amountHandle`; each signature
`v ∈ {27, 28}`, `0 < r < n`, `0 < s <= n/2` (OpenZeppelin `ECDSA.recover` rules); signatures distinct.
Returned arrays are fresh copies; mutating the caller's buffer afterwards cannot change the result.

`verifyInputAttestation(parsed, pins)` (optional, when `pins` exist): recompute the EIP-712 digest of
`CiphertextVerification(bytes32[] ctHandles,address userAddress,address contractAddress,uint256 contractChainId,bytes extraData)`
under the pinned domain `{name: 'InputVerification', version: '1', chainId: gatewayChainId, verifyingContract}`,
with `userAddress = payer`, `contractAddress = router`, `contractChainId = chainId`; every signature must recover to
a distinct pinned signer and the count must reach the pinned threshold. Without pins the result is `unpinned`
(never `verified`). Real positives come from the fhEVM mock (mock signer keys); they qualify the code path, not
Sepolia trust.

## 5. Settlement evidence composition (V-RCPT, V-SYM, V-DEC)

`verifySettlementEvidence(statement, evidence, pins)` is pure and returns a verdict; it never throws on hostile
input (`P13_RECORD_INVALID` result instead). Inputs are untrusted snapshots, read once with own-data reads.

Receipt identity: `receipt.transactionHash`, `blockHash`, `blockNumber`, `status`, `to`, `from` and the
transaction's `chainId`/`input`/`value` must be consistent; `to == router`; `from == payer`; calldata binding
(section 3) holds; at most `MAX_RECEIPT_LOGS` logs; every log's `transactionHash`/`blockHash` equals the receipt's.

Required logs, all in the same receipt (pinned addresses only, never addresses taken from the logs):
1. token `ConfidentialTransfer(payer, router, t)`;
2. token `ConfidentialTransfer(router, stealth, h)`;
3. router `ConfidentialPayment(token, h)` (existing `verifyPaymentProvenance`);
4. announcer `Announcement(1, stealth, router, ephemeralPubKey, metadata)` with
   `metadata == viewTag ‖ 0x5bebed7e ‖ token ‖ h` (57 bytes) and `ephemeralPubKey`/`viewTag` equal to the statement;
5. V-SYM, when `executor` is pinned: executor `FheDiv(router, t, bytes32(400), 0x01, f)` and
   `FheSub(router, t, f, 0x00, n)` exist with these exact handles. Unpinned executor: `symbolic: 'unpinned'`.
Exactly one transfer of each kind is accepted; duplicates are refused as ambiguous.

Decryption evidence (supplied by the caller from the SDK, KMS-verified inside its wasm; treated as untrusted
`SecretAmount`s): payer view `{t, h}` or seller view `{h}`.
- payer: `t == 0` → `zero-delivery`; `t != gross` → `conservation-mismatch`; `h != net(t)` under the locked terms →
  `conservation-mismatch`; else `delivered`.
- seller: `h == 0` → `zero-delivery`; `h < expectedNet` → `underpaid`; else `delivered`.

Finality: `confirmations = head - blockNumber + 1` from the caller's chain view; `< minConfirmations` → `unknown`.
`reconcileFinality(bound, canonicalHashAtHeight)`: a different canonical hash at the bound height means reorged →
state rolls back to `submitted` (existing lifecycle transition) and the binding is released for re-observation.

Verdict: `{ state: 'verified'|'unknown'|'reverted', reason, statementDigest, evidenceKey, trust: 'trust-based',
checks: {receipt, calldata, announcement, symbolic: 'ok'|'unpinned', inputProof: 'ok'|'unpinned', decryption} }`.
`verified` requires every applicable check `ok` (unpinned checks are reported, and the verdict carries them).

Local replay/reservation registry (`SettlementBindingRegistry`, over the existing `KvPort` with compare-and-swap):
an evidence key `(chainId, txHash, h)` binds to at most one statement digest, and a statement digest to at most one
evidence key; conflicting binds return `P13_RECORD_CONFLICT`. A statement with a bound or unresolved submission is
never re-submitted automatically (`resubmission: 'manual-review'`). Concurrent attempts race on CAS; a lost
acknowledgment is resolved by re-reading. This is local integrity, not protocol replay protection (R8).

## 6. Resource bounds and failure behavior

`inputProof <= 4096` bytes; logs `<= 1024`; calldata `<= 8192` bytes; statement canonical JSON `<= 64 KiB`;
signer pins `<= 16`. Every check is fail-closed: missing, extra, malformed or ambiguous evidence is never upgraded.
Cancellation and session changes are checked before and after every await (`guarded`). No message contains an
amount, key, handle or input echo. Amount plaintexts exist only inside `SecretAmount.reveal` callbacks.

## 7. BLOCKED requirements and approval request

| ID | Requirement | Why CT-1 cannot meet it | Required change (needs owner approval, design review and audit) |
|---|---|---|---|
| B1 | D5 randomized fee 0.0900%-0.3199%, immutable at authorization | router divisor is the constant 400 (2500 ppm); no rate parameter; a client-sampled rate is not enforceable against a dishonest payer client | new immutable router version taking a plaintext `ratePpm` bounded on-chain to `[900, 3199]`, emitted in `ConfidentialPayment`, with the rate authenticated by the recipient's signed invoice terms or a commit-reveal; fee computed as `FHE.div(FHE.mul(t, ratePpm), 10^6)` needs an overflow-safe width (`t·3199` exceeds `euint64`) |
| B2 | protocol intent replay prevention | no nonce/nullifier; `inputProof` reusable by the same payer | router-level nullifier mapping keyed by `intentNonce`, emitted in the event |
| B3 | cryptographic value-conservation proof | fhEVM exposes no proof of correct homomorphic evaluation | not available on CT-1; a ZK protocol (P14 lane) would need its own relation |
| B4 | third-party-verifiable settlement evidence | fee/net handles have no persistent ACL; user-decrypt shares are bound to the requester | only public decryption, which reveals amounts (refused) |
| B5 | Sepolia trust pins (executor, input verifier, gateway domain, coprocessor and KMS signer sets) | not in the reviewed manifest; live network qualification not authorized | external qualification with reviewed pins |

Approval request (exact): *"Approve design of CT-2 router: plaintext bounded `ratePpm` and `intentNonce`
parameters, nullifier storage, events carrying both, recipient-signed fee terms; contracts remain immutable, testnet
only, no admin; requires contract audit before deployment."* Compatibility: a new router address and manifest
entry; existing CT-1 records stay readable and verifiable under section 5 with `rateSource: 'protocol-fixed'`.

## 8. Acceptance matrix

| ID | Check | Evidence class |
|---|---|---|
| CV-01 | Fee arithmetic vectors and exhaustive small-range oracle (all 2300 rates, `g <= 5000`) | model |
| CV-02 | Sender-pays exactness: `net(gross(amount)) == amount`, minimality | model + property |
| CV-03 | Rate sampler uniformity (chi-square, seeded) and rejection bound | statistical |
| CV-04 | Statement canonical digest stable; mutation of every field changes the digest | property |
| CV-05 | Calldata binding: every argument mutated → refused | negative |
| CV-06 | `inputProof` parse: real mock proofs accepted; each structural mutation refused; trailing/padded bytes refused | real positive (mock) + negative |
| CV-07 | Coprocessor signature re-verification: real mock signatures recover pinned signers; wrong domain/user/contract/chain/high-s refused | real positive (mock) + negative |
| CV-08 | Evidence: real mock receipts verify; removed/duplicated/substituted logs, wrong router/token/stealth/announcer/handle refused | real positive (mock) + negative |
| CV-09 | Symbolic fee graph: real `FheDiv`/`FheSub` events accepted; divisor/handle/caller substitution refused | real positive (mock) + negative |
| CV-10 | Decryption checks: zero delivery, underpayment, conservation mismatch classified, never `verified` | model |
| CV-11 | Finality and reorg rollback; lost acknowledgment; restart re-reads | model + stress |
| CV-12 | Registry: duplicate binds, concurrent CAS races, failed writes, corrupt state | model-fuzz + stress |
| CV-13 | Cancellation and session change around awaits; late results dropped | model |
| CV-14 | No amount, key or handle in any error message or serialized public output | negative |

A mock positive qualifies plumbing only. Sepolia qualification, professional audit and activation remain separate
gates.
