# P13 settlement verification: executable specification (GP-P13-CV)

Status: **specification revision 3, aligned with the code after M3 review rounds 1-4, 2026-12-09.** Reviews were
AI-assisted, by separate agents that did not write the code; there was no independent human or third-party review.
Dormant library design. P13 stays
default off and `P13_SETTLEMENT_DISABLED` is unchanged. Nothing here activates P13, changes a contract, circuit,
dependency, invoice format or ordinary fee, or authorizes a live network, real funds or a confidentiality claim.
Not audited. Owner decisions D1-D8 are in `OWNER-DECISIONS.md` on the #866 snapshot `0223feb4` (that file is not on
main; D5 is quoted in section 2). On main, `IMPLEMENTATION.md` section 8 and ADR-0030 gate 5 still list D1-D8,
including D5, as open: the D5 text used here comes from unmerged PR #866, and section 2 must be re-checked when that
record lands. Mission ledger: [`docs/agent-results/p13-cv/`](../../../agent-results/p13-cv/PROGRESS.md).

Source pins used for every protocol fact below (installed packages, `package-lock.json`):
`@fhevm/solidity` 0.11.1, `@fhevm/host-contracts` 0.10.0, `@openzeppelin/confidential-contracts` 0.5.3,
`@zama-fhe/sdk` 3.7.1 (depends on `@fhevm/sdk` 0.13.2), `viem` 2.57.13, router
`packages/confidential-contracts/contracts/GhostPayConfidentialRouter.sol` at main `ed1f19d1`.
The contract tests run the fhEVM mock with the older `@zama-fhe/relayer-sdk` 0.4.1 and `@fhevm/mock-utils` 0.4.2;
the `inputProof` layout is the same, but it is a different SDK generation from the browser client.

Code lives in `packages/confidential-amounts/src/future/p13/settlement/` and is not exported from the package index.

## 1. What the CT-1 protocol can and cannot prove

CT-1 is Zama fhEVM plus ERC-7984 with the immutable `GhostPayConfidentialRouter`. **It provides no proof that a
client can verify about amounts.** Every value relation rests on trust assumptions, stated per relation. The best
verdict this module returns is `state: 'verified'` with `trust: 'trust-based'`; it never says `proven`.

| # | Relation | Producer | Enforcement point | Trust assumption | Client check |
|---|---|---|---|---|---|
| R1 | `encGross` is a well-formed `euint64` input bound to (payer, router, chain) | payer wasm; the ZKPoK goes to the relayer only | `InputVerifier.verifyInput`: threshold coprocessor EIP-712 signatures | coprocessors verify the ZKPoK (assumption: not visible in any installed source); signer set, threshold and `InputVerifier` are mutable/upgradeable by the ACL owner | **V-IP** (payer only): bounded parse, handle metadata, optional signature re-verification against pins |
| R2 | `encGross` encrypts the authorized gross | payer | nobody else | payer device | payer only: the plaintext came from the locked statement |
| R3 | transferred `t == gross` | token `FHE.select(balance >= gross, gross, 0)` | not guaranteed: silent zero transfer by design | KMS decryption honesty | **V-DEC** payer: attested `dec(t) == gross` |
| R4 | `fee == floor(t/400)`, `n == t - fee` | router FHE ops on `t` | executor events, immutable router constant 400 | coprocessor honesty for values; `FHEVMExecutor` (event emitter) is UUPS-upgradeable by the ACL owner | **V-SYM** full symbolic chain (section 5.3) |
| R5 | delivered handle `h` reaches the stealth address | token `ConfidentialTransfer(router, stealth, h)`, router `ConfidentialPayment`, announcer `Announcement` | receipt logs at pinned addresses | RPC honesty and consensus; finality; token code (ERC-7984 instance) assumed as deployed | **V-RCPT** (section 5.2) |
| R6 | recipient credit equals expected net | stealth-key user-decrypt of `h` | KMS threshold signatures verified inside the SDK tkms wasm (`verify=true`; the JS check is commented out) | KMS threshold honesty; wasm check not independently verified here | **V-DEC** seller: attested `dec(h) >= expectedNet` |
| R7 | payer debit = recipient credit + fee | EVM atomicity of the op graph | no proof object; fee and `n` handles are decryptable by nobody | coprocessor honesty + immutable router + executor/ACL owner | V-SYM + V-DEC (payer view only); `trust-based` |
| R8 | intent replay prevention | none in the router | payer EOA nonce and `deadline`; `inputProof` reusable by the same payer | n/a | **local reservation only** (section 6) |
| R9 | randomized confidential fee 900..3199 ppm | none: divisor is the constant 400 | n/a | n/a | **BLOCKED** (section 8, B1) |

The fee binds only payments made through the router. A payer can always bypass it with a direct
`confidentialTransfer` to the stealth address (ADR-0013); such a transfer is not a call to the pinned router, so the
receipt identity check of section 5.2 fails and both views report `unknown`/`binding-mismatch`; it is never treated as
a settled fee-bearing payment (review R2-SC-1).

A successful SDK call, a handle, a decryption alone or a matching hash is never positive evidence.

## 2. Confidential fee terms (D5)

D5 (owner text, #866 snapshot): "randomized fee from 0.0900% to 0.3199%, four-decimal-place percentage precision.
Sender or recipient may bear the fee. Disclose the fee and lock it at authorization. A confidential fee is required
for confidential settlement." Constraint: specify exact integer calculation, rounding, selection and authorization
binding; no transparent fee fallback; ordinary-payment fees and the existing fixed-rate prototype unchanged.

Representation: `ratePpm` integer, fee fraction `ratePpm / 10^6`; D5 range `900 <= ratePpm <= 3199` (2300 values;
`formatRatePercent(900) == "0.0900%"`, `formatRatePercent(3199) == "0.3199%"`). Rates are refused unless
`Number.isSafeInteger` and in range (`P13_FEE_UNSUPPORTED`); `2500` is valid only as `rateSource: 'protocol-fixed'`
or as a sampled value. All arithmetic is exact bigint; `D = 10^6`.

### 2.1 Executed rule (CT-1, `rateSource: 'protocol-fixed'`, rate 2500)

| Rule | Value | Source |
|---|---|---|
| Basis | `t`, the amount the token actually moved | router `_move`, fee on transferred amount |
| Formula | `fee(t) = floor(t·r/D)`, `net(t) = t - fee(t)`; for `r = 2500` this equals `floor(t/400)` exactly | router `FEE_DIVISOR = 400` |
| Domain | `1 <= gross <= 2^64-1` | `euint64` |
| Recipient pays (`seller_pays`) | `gross = amount`, `expectedNet = net(amount)` | invoice `feePolicy` |
| Sender pays (`payer_pays`) | `gross = floor((amount-1)·D/(D-r)) + 1` (closed form, exact minimum with `net(gross) >= amount`); then `net(gross) == amount` | `net` steps by 0 or 1 per unit |
| Overflow | `gross > 2^64-1` refused (`P13_AMOUNT_RANGE`). Largest sender-pays amount: r=900 `18430142004043213019`; r=2500 `18400627213525277736`; r=3199 `18387732939417754760` | oracle |
| Zero fee | allowed for `protocol-fixed` (router accepts `gross < 400`, fee 0; fixture `zero-fee-399`) | D5: fixed-rate prototype unchanged |
| Conservation | `gross == net + fee` for every split | checked on every split |

`responsibility` is derived from the invoice `feePolicy` (`seller_pays` -> `recipient`, `payer_pays` -> `sender`)
and checked against it; it is never chosen separately.

### 2.2 Sampled D5 terms (model only; enforceable nowhere on CT-1)

Sampling (`sampleFeeRatePpm(rng)`): draw 2 bytes from an injected CSPRNG, `w = b0·256 + b1` (big-endian); accept
`w < 64400` (`64400 = 28·2300`) and return `900 + (w mod 2300)`; each value has exactly 28 preimages, so the result
is exactly uniform. At most 64 draws (all-reject probability `2^-374`), then `P13_INTERNAL`. An `rng` result that
is not a 2-byte `Uint8Array` is refused. Sampled once per intent; retry, reload and resubmission must reuse the
value and never sample again. The sampler runs on the payer device: on CT-1 nothing enforces the rate, and a payer
client can grind it (B1). Sampled terms live only in the fee-terms model functions (`sampleFeeTerms`,
`grossForAmount`, `splitTransferred`, `expectedNetFor`): a CT-1 statement or seller expectation can never carry them
(section 2.3).

Open owner decisions, **not guessed**. The code accepts only the CT-1 values `basis: 'transferred'` and
`rounding: 'floor'`, labels every sampled split model-only, and needs a new schema version to change either:

| ID | Question | Why it matters (oracle values) |
|---|---|---|
| OD-1 | Fee basis for sender-pays: the transferred gross (as CT-1) or the invoice amount? | With basis = gross at r=3199 the payer pays 3209 ppm of the invoice amount (0.3209%), above the D5 ceiling |
| OD-2 | Rounding: floor (as CT-1) or ceiling? | Floor makes the effective rate fall below 900 ppm on small amounts (amount 2222 at r=900: fee 1, 450 ppm); ceiling guarantees `fee >= 1` |
| OD-3 | Minimum fee / dust: refuse, minimum 1, or allow zero? | `fee = 0` iff `amount <= floor((D-1)/r)`: 1111 (r=900), 399 (2500), 312 (3199). Interim fail-closed rule: refuse sampled terms with `amount <= 1111` **before** sampling, so a rate is never resampled and no intent can be stuck |
| OD-4 | Does the D5 fee replace the router fee or add to it? | This spec assumes **replace** (B1 router computes only the sampled rate); stated, not decided |

Disclosure (D5 "disclose the fee"): before authorization the payer sees the rate (four decimal places), the fee
amount, who bears it and the effective percentage of the invoice amount; the statement binds `disclosureDigest`.
The existing consent copy `P13_NO_FEE_ADDON` ("No extra fee ... The router keeps 0.25%") and the mode copy
`P13_MODE_FHE_FEES_1` ("The router keeps 0.25% of the gross amount. This mode adds no extra GhostPay fee.") stay
accurate for CT-1 only; sampled terms need new copy for both (owned by the P13 decision/copy owner, #866). The
statement's `disclosureDigest` binds the disclosure, which carries `P13_NO_FEE_ADDON`; the mode copy is bound by main's
`modeDisclosureDigest`, which the statement does not carry. A B1 on-chain rate would be a new
public field and must be added to the disclosure's public fields.

### 2.3 Fee terms object and enforceability

`{ schema: 'ghostpay.p13.fee-terms/v1', ratePpm, rateSource: 'sampled'|'protocol-fixed', basis: 'transferred',
rounding: 'floor', responsibility: 'sender'|'recipient', collection: 'confidential' }`, all fields required, exact keys.
`basis` and `rounding` record the rule that was evaluated; the only values the module accepts are the CT-1 ones until
OD-1/OD-2 are decided. `assertFeeEnforceable(terms, protocolId)`: CT-1 enforces exactly
`{ratePpm: 2500, rateSource: 'protocol-fixed', basis: 'transferred', rounding: 'floor'}` with either
responsibility; anything else is `P13_FEE_UNSUPPORTED`. `lockPayerStatement`, `decodePayerStatement`,
`buildSellerExpectation` and `decodeSellerExpectation` apply this gate for the statement's protocol (before any
randomness is drawn at lock), so `verifyCommitments`, `checkCalldataBinding` and both evidence verifiers refuse a
stored statement or expectation with unenforceable terms by throwing `P13_FEE_UNSUPPORTED` (review R1-SEC-08). Under D5
a randomized rate is mandatory, so D5-compliant confidential settlement on CT-1 is BLOCKED (section 8).

## 3. Authorization: payer statement and seller expectation

There are two inputs because the two parties hold different data. Neither is derived from the evidence it judges.

### 3.1 `PayerSettlementStatementV1` (payer device only)

Built once at authorization and frozen. The caller stores it sealed; the registry (section 6) holds only its digest.
Digest `digestOf(statement)` (sha256 of the invoice-schema canonical JSON; canonical JSON accepts only safe
non-negative integers, strings and null). Canonical encodings: addresses and hex lowercase with `0x`; digests
`sha256:` + 64 lowercase hex, except `invoiceDigest`; decimals match `^(0|[1-9][0-9]*)$`; `viewTag` `0x` + 2 hex.
Canonical JSON `<= 64 KiB`.

`invoiceDigest` is the P13 core invoice digest exactly as the stored plan and record carry it: `keccak256:` + 64
lowercase hex (`invoice.ts`, `record.ts`). A `sha256:` value is refused there, in the seller expectation and in the
registry, so one invoice has one key everywhere (final review FU-1/MM-03). The signed confidential terms
(`terms.ts`) carry the same 32 bytes as `0x` + 64 hex; only the prefix differs.

| Field | Rule |
|---|---|
| `schema`, `protocolId`, `protocolVersion` | `'ghostpay.p13.settlement-statement/v1'`, `'ct1-zama'`, `1` |
| `chainId` | safe integer in `BACKEND_CHAINS['ct1-zama']`; must equal `pins.chainId` |
| `assetDigest`, `planDigest`, `disclosureDigest`, `recordId` | from the reviewed asset and the stored plan/record |
| `invoiceDigest` | the stored plan/record `invoiceDigest` (`keccak256:` form, above) |
| `pinsDigest` | `digestOf(pins)` of the reviewed pin set (section 3.3) |
| `router`, `token`, `announcer`, `feeRecipient` | copied from the pins, never from evidence |
| `payer`, `stealth` | lowercase, nonzero, pairwise distinct from each other and from router, token, feeRecipient |
| `amountHandle` | `bytes32` of `encGross`; byte 21 (index) `0x00`, bytes 22..29 chainId big-endian, byte 30 `0x05`, byte 31 `0x00` |
| `inputProofDigest` | sha256 of the exact `inputProof` bytes (kept sealed: unkeyed digest of public calldata is a linkage tag) |
| `commitments` | `{gross, net, fee}` = `sha256:` hex of `SHA-256("ghostpay.p13.amount-commitment/v1" ‖ 0x00 ‖ label ‖ 0x00 ‖ blinding₃₂ ‖ uint64be(value))`, fresh 32-byte CSPRNG blinding each, openings stored sealed. Opening rule: `verifyPayerEvidence` receives the authorized `SecretAmount`s and openings and recomputes all three before any comparison (`P13_RECORD_CONFLICT` on mismatch). No unkeyed amount hash is produced. |
| `feeTerms` | section 2.3 object; `responsibility` must match the invoice `feePolicy` |
| `deadline` | decimal `uint256`; `deadline <= invoiceExpiresAt - 1` (router accepts while `block.timestamp <= deadline`; the invoice is expired at `now >= expiresAt`) |
| `maxBufferWei`, `value` | decimal; `value == maxBufferWei` (the existing encoder sends exactly the buffer) |
| `ephemeralPubKey`, `viewTag` | 33-byte compressed key with `02`/`03` prefix; one byte |
| `intentNonce` | 32 CSPRNG bytes; gives the digest entropy; not a reservation key (section 6 keys on `recordId` and `invoiceDigest`) |
| `sessionEpoch` | lock-time provenance only; never compared with the current epoch after submission |
| `lockedAt` | unix seconds at lock (replaces the ambiguous `recordRevision`) |

`lockPayerStatement(input)` validates every field and returns `{statement (frozen), digest, amounts}`. All caller
input is validated before any randomness is drawn (a malformed request consumes no `rng` output): field formats and
distinctness on a placeholder draft, the fee gate (section 2.3) and the section 4 `parseInputProof` layout rules
against the authorized `amountHandle` and the pinned chain (`P13_RECORD_INVALID`). The four draws (intent nonce, then
gross, net and fee blindings) must each be non-zero and pairwise distinct, else `P13_INTERNAL` with no output (review
R1-SEC-13). `assertSameStatement(a, b)` compares digests. A stored statement whose digest changes is
`P13_RECORD_CONFLICT`. Authorized amounts are read once (`decodeAuthorizedAmounts`: own data keys only, genuine
`SecretAmount` instances read through the class's own brand-checked `reveal`, openings copied as genuine 32-byte
`Uint8Array`s, else `P13_RECORD_INVALID`), and the payer judge uses exactly that snapshot (review R1-SEC-02, R2-SC-2).
`lockPayerStatement` and `sampleFeeTerms` read the authorized amount through the same intrinsic, so a Proxy, a fake or
a subclass that overrides `reveal` cannot supply the amounts that are committed (final review FU-4).

Caller rules at lock (not enforced by this module, which has no invoice or terms input): lock only after
`bindTermsToInvoice` returned the bound mode and `assertSettlementMode(bound, 'confidential-fhe', selectable)` accepted
it, so a payer never settles in a mode other than the bound one; and only when the terms' `asset.manifestDigest`
equals the pinned CT-1 manifest digest (`PINNED_MANIFEST_DIGESTS['ct1-zama']`).

Calldata binding (`checkCalldataBinding(statement, tx, proofBytes)`):
`tx.type ∈ {0, 1, 2}` (EIP-4844 blob type 3 and EIP-7702 type 4 refused); `tx.to == router`; `tx.from == payer`;
`tx.chainId == chainId`; `tx.value == value`; `sha256(proofBytes) == inputProofDigest`; and `tx.input` **byte-equal**
to `encodeFunctionData(ROUTER_ABI, 'payConfidential', [token, stealth, amountHandle, proofBytes, deadline,
maxBufferWei, ephemeralPubKey, viewTag])`. Byte equality refuses non-canonical ABI encodings, dirty padding,
unknown selectors and trailing data. Size: `input <= 8192` bytes. Result codes: pin fields (router, token, chain)
`P13_MANIFEST_MISMATCH`; any other argument difference or malformed input `P13_RECORD_INVALID`.
`from`, `input`, `value` and `chainId` come from the RPC transaction object, not from a recomputed signed envelope:
they are RPC-trusted (R5).

### 3.2 `SellerExpectationV1` (seller device)

`{ schema: 'ghostpay.p13.seller-expectation/v1', protocolId, chainId, pinsDigest, router, token, announcer,
invoiceDigest, stealth, ephemeralPubKey, viewTag, feeTerms }`, exact keys (`invoiceDigest` in the `keccak256:` form of
section 3.1). `expectedNet` is not a field: it is a `SecretAmount` passed as a separate argument of
`verifySellerEvidence` (section 5), and an expectation object that carries it is refused.
`stealth`, `ephemeralPubKey` and `viewTag` come from the seller's own stealth scan of the announcement it is judging
(the seller derives the stealth key from them; a mismatch means the payment is not for this seller). The payer is
taken from `receipt.from`. A seller verdict does **not** cover: payer identity, the authorized gross, the input
proof, `t`, or conservation (the seller has no ACL on `t`).
A seller verdict binds the evidence, not the invoice: `invoiceDigest` is carried for the caller's records and
`expectedNet` is caller policy outside `subjectDigest`; neither is on chain. The seller must accept each
`evidenceKeyDigest` at most once (one transaction never settles two invoices); the registry's unique
`(chainId, txHash)` supports that check (review R1-SEC-09).

### 3.3 Pins (`SettlementPinsV1`, reviewed input)

`CT1_MANIFEST` has no GhostPay router, announcer or fee recipient (`ghostpay.router: null`, `tokens: []`), and the
manifest is read-only for this mission, so pins are a separate reviewed input:
`{ schema: 'ghostpay.p13.settlement-pins/v1', chainId, router, token, announcer, feeRecipient, executor|null,
acl|null, inputVerification: {domain: {name: 'InputVerification', version: '1', chainId, verifyingContract},
signers, threshold, source: {kind: 'fhevm-mock-fixture'|'reviewed-chain-read', blockNumber}} | null,
provenance: 'fhevm-mock-fixture'|'reviewed' }`. `1 <= signers <= 32` (main's `MAX_INPUT_PROOF_SIGNERS`, DEVIATIONS
P13-33), distinct, lowercase; `1 <= threshold <= signers`.
`router`, `token`, `announcer`, `feeRecipient`, `executor`, `acl` (when present), the input-verification
`verifyingContract` and every signer are pairwise distinct; `provenance: 'fhevm-mock-fixture'` and
`source.kind: 'fhevm-mock-fixture'` are valid only with chainId 31337 (both `P13_MANIFEST_MISMATCH`, review R1-SEC-11).
Provenance is not repeated in the verdict: `pinsDigest` binds it, and mock pins cannot exist on another chain.
Executor pins: 31337 `0xe3a9105a3a932253a70f126eb1e3b589c643dd24`, 11155111 `0x92c920834ec8941d2c77d188936e1f7a6f49c127`
(`ZamaConfig.sol`). One authority for the values the manifest has: since P13-37/P13-38 (DEVIATIONS) `CT1_MANIFEST`
carries, for both chains, `gatewayChainId` 10901, `gateway.inputVerification` and `gateway.decryption` (copied from the
`@zama-fhe/sdk` 3.7.1 presets, not reviewed against a chain), `protocol.coprocessor` and `protocol.acl`.
`decodeSettlementPins` requires, case-insensitively, `inputVerification.domain.chainId == gatewayChainId`,
`domain.verifyingContract == gateway.inputVerification`, `executor == protocol.coprocessor` and
`acl == protocol.acl` when present, and, once the manifest pins a GhostPay router or tokens, `router` equal to it and
`token` one of them (no-ops with the shipped manifest), else `P13_MANIFEST_MISMATCH` (final review MM-04, closure
review FE-4). Still in no manifest: the router,
token, announcer and fee recipient (`ghostpay.router: null`, `tokens: []`), the coprocessor signer sets, the threshold
and code hashes (B5). Because both verifiers decode the pins on every call, a later change to one of those manifest
values strands statements locked under the old pins: verification throws `P13_MANIFEST_MISMATCH` instead of returning
a verdict, so such a payment needs manual review (fails closed).
`feeRecipient` is bound but cannot be checked per payment (fees stay in the router until the epoch flush); the
router enforces only `stealth != FEE_RECIPIENT`.

## 4. Input proof boundary (V-IP, payer only)

Layout (sdk `InputProof-p.js:117-134`, `InputVerifier.sol:239-328`):
`inputProof = H:u8 ‖ S:u8 ‖ handle[H]:32 ‖ sig[S]:65 ‖ extraData`. No ciphertext and no ZK proof (#888's
trailing-byte finding concerns the `ProvenCompactCiphertextList` sent to the relayer). The rules below are a
**client rule, stricter than `InputVerifier`**: a chain-valid proof can be refused (on-chain, duplicate signers are
tolerated, verification stops at the threshold, `H`/`S` go to 255, `extraData` is any bytes, and chain/type are
checked only for the input handle).

`parseInputProof(bytes, expect)` accepts only a genuine `Uint8Array` (intrinsic `%TypedArray%` tag, so any realm and
any prototype, including a subclass or a `Buffer`, but never a Proxy or another typed-array kind), reads its
length from the internal slot, bounds it, and copies it before inspecting any byte (the same rule applies to every
caller byte array: commitment openings, blindings and `rng` draws). It then requires: `length <= 4096`; `H == 1` (CT-1 encrypts
one value); `1 <= S <= 32` (the same bound as main's `ZamaBackend` check, DEVIATIONS P13-33; the live Sepolia signer
count was not read); length exactly `2 + 32H + 65S + 1`; `extraData == 0x00`, which is what the real (non-cleartext)
SDK runtime emits: the installed `@fhevm/sdk` 0.13.2 cleartext runtime puts the plaintext amount in `extraData`, which
would reach calldata, and is refused here as in DEVIATIONS P13-34; each handle: byte 31 `== 0`, byte 30 `== 5`,
bytes 22..29 `== expect.chainId` (big-endian), byte 21 `< H`; `handle[0] == expect.amountHandle`; each signature
`v ∈ {27, 28}`, `0 < r < n`, `0 < s <= n/2` with `n` the secp256k1 group order
`0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141` (the tests take it from `@noble/curves`; before
fix round 4 the module carried a wrong constant, final review MM-01); signatures pairwise distinct. Returned arrays are
fresh copies.

`verifyInputAttestation(parsed, ctx, pins)`: with `pins.inputVerification` present, recompute the EIP-712 digest of
`CiphertextVerification(bytes32[] ctHandles,address userAddress,address contractAddress,uint256 contractChainId,bytes extraData)`
under the pinned domain with `userAddress = payer`, `contractAddress = router`, `contractChainId = chainId`,
`extraData = 0x00`; every signature must meet the parse rules again (`v`, `r`, low `s`: a hand-built parsed value is
not trusted) and recover to a pinned signer, recovered signers must be distinct, and their
count must reach the threshold. Result `ok`; no pins: `unpinned`; pin source older than the caller's
`minPinBlock`: `pin-stale`. Mock positives (mock signer keys) qualify the code path only.

## 5. Evidence composition

`verifyPayerEvidence(statement, amounts, evidence, pins, opts?)`, with `amounts = {gross, net, fee, openings}` (the
authorized `SecretAmount`s and commitment openings) and `opts.minPinBlock`, and
`verifySellerEvidence(expectation, expectedNet, evidence, pins)`, with `expectedNet` a `SecretAmount`,
read untrusted snapshots once with own-data reads and return a verdict; hostile evidence never throws. They throw
only for the caller's own inputs, checked first: a malformed statement, expectation, amounts or options
(`P13_RECORD_INVALID`), unenforceable fee terms (`P13_FEE_UNSUPPORTED`), pins that disagree with the statement or
expectation (`P13_MANIFEST_MISMATCH`), authorized amounts that fail their commitments (`P13_RECORD_CONFLICT`), and a
`SecretAmount` disposed at entry or while the call awaits (`P13_SECRET_DISPOSED`, a local error, never a verdict:
a decryption value or the gross amount disposed in flight throws even when the verdict would not have read it, so
callers keep them alive until the returned promise settles).
Every `SecretAmount` read goes through the class's own brand-checked `reveal` and `disposed` (captured at module load,
so a fake, Proxy or subclass override cannot answer for it), and every byte input is read through the intrinsic
`%TypedArray%` tag and length and copied with `Uint8Array.prototype.set`, never an iterator (reviews R1-SEC-01/-05,
R2-SC-3).

### 5.1 Inputs and bounds

`evidence = { tx: TxView, receipt: ReceiptView, chain: {headNumber, canonicalHashAtReceiptHeight, minConfirmations},
decryptions: DecryptionEvidence[], proofBytes? (payer) }`, all from one RPC snapshot. `proofBytes` is accepted only
as a genuine `Uint8Array` of 1..4096 bytes (intrinsic tag and length, copied through the typed-array path); any other
carrier (re-prototyped `BigInt64Array`/`Float64Array`/`Uint16Array`, Proxy, prototype-only fake, plain array) is
`binding-mismatch` on the payer view, never a throw. The seller view does not read `proofBytes`. Logs `<= 1024`; topics per log
`<= 4`; log data `<= 4096` bytes; `decryptions <= 2`.
`DecryptionEvidence = {handle, contractAddress, value: SecretAmount, source: 'user-decrypt'}`.

#### Reading evidence through an approved RPC provider (LC-12b)

The dormant `settlement/rpc-evidence.ts` entry point is `verifySettlementFromRpc(options, subject)`. Show
`settlementReadDisclosure({endpoint, chainId, transactionHash, minConfirmations})` locally and pass its
`digestOf(...)` as `approvedDigest` only after approval. The digest binds the exact normalized destination, chain,
transaction, confirmation depth and disclosure text. The provider can link the hash and block lookups with the
requester's network address and timing. The caller supplies an HTTP transport and an abort signal tied to the
session and its approval. Local chain 31337 requires a loopback destination.

The reader checks the provider's chain before disclosing the hash and again before returning the snapshot. It obtains
the transaction and logs by the requested hash, binds their block and transaction index to the receipt, and checks
the transaction's position in the canonical block. It follows parent hashes through the requested confirmation depth
and re-reads the canonical block at that depth. Finality here means the requested confirmation depth. These checks also gate a reverted verdict. The provider remains
trusted to report canonical headers and transaction contents honestly. New reorgs can occur after the read.

The subject supplies the locked payer statement and amounts, or the seller expectation and expected net, along with
local user-decryption evidence (an empty array is valid). The payer path reads the input proof from the bounded
calldata and delegates authorization and proof checks to `verifyPayerEvidence`. The seller path delegates to
`verifySellerEvidence`. The result retains the verifier's trust and mock-fixture limitations.

A missing receipt yields `unknown/no-receipt`. Insufficient confirmations, an orphaned receipt, conflicting branches
or a changed anchor raise retryable `P13_STALE`. Cancellation raises `P13_CANCELLED`. Malformed data and transport
failures produce fixed-text errors. An operation has a 30-second deadline, a 2 MiB limit per response, a 32 MiB total response budget and at most
`minConfirmations + 6` sequential reads. The reader uses the installed viem HTTP RPC helper with a required injected
transport, omitted credentials, redirects refused, and no cache or request retries. JSON decoding follows viem and the platform JSON parser, which retains the last duplicate object member. Verification checks the resulting values.

The committed regression suite is `src/future/p13/settlement/rpc-evidence.test.ts` in `@ghostpay/confidential-amounts`.
A separate local run on 2026-12-10 generated seven fresh Hardhat fhEVM mock payments with the existing CT-1 fixture
generator. A temporary loopback HTTP bridge forwarded the five read methods to that same Hardhat provider. All 14
payer and seller verdicts matched the fixture verifier over 126 actual JSON-RPC reads at depth three. The bridge and
the freshly generated fixture were temporary qualification inputs.

### 5.2 Receipt identity and log extraction (V-RCPT)

1. `receipt.status == 1`, `receipt.transactionHash == tx.hash`, `receipt.from == tx.from`, `receipt.to == router`.
2. Every log: `removed != true`; `transactionHash`, `blockHash`, `blockNumber` equal the receipt's; `logIndex`
   unique; address compared lowercase.
3. Every log whose address is a pinned contract (token, router, announcer, executor) and whose topic0 is one of the
   event selectors below must decode strictly; a malformed pinned log is refused (`ambiguous-logs`), not ignored.
4. Extraction, each with an **exactly-one** count (zero or more than one -> `ambiguous-logs`, or `unverified-source`
   when no router event exists at all):
   - `h` := `netHandle` of router `ConfidentialPayment(token == pins.token, netHandle)`;
   - token `ConfidentialTransfer(router, stealth, h)` with the same `h`;
   - announcer `Announcement(1, stealth, router, ephemeralPubKey, metadata)`, `metadata == viewTag ‖ 0x5bebed7e ‖
     token ‖ h` (57 bytes), `ephemeralPubKey` and `viewTag` equal to the statement/expectation;
   - `t` := topic3 of the unique token `ConfidentialTransfer(payer, router, t)` (`payer = statement.payer`, or
     `receipt.from` for the seller).
5. Structural handle checks on `t` and `h`: byte 21 `0xff` (computed), bytes 22..29 chainId, byte 30 `0x05`, byte 31
   `0x00`. `t != h`.
Payer only: `checkCalldataBinding` holds for `tx` and `proofBytes`. It runs before the `status == 0` branch, so
`reverted` only ever means the authorized call reverted; any other status-0 payer-to-router transaction (other
calldata, other proof, no proof) is `binding-mismatch` (review R2-SC-1).

### 5.3 Symbolic op graph (V-SYM, executor pinned)

With `pins.executor`, among executor logs (each count exactly one unless noted):
- `VerifyInput(caller=router, inputHandle=a, userAddress=payer, inputProof, inputType=5, result=a)`; payer view:
  `a == statement.amountHandle` and `sha256(inputProof) == inputProofDigest`;
- `FheIfThenElse(caller=token, control=c1, ifTrue=a, ifFalse=z, result=t)`;
- `FheDiv(caller=router, lhs=t, rhs=bytes32(400), scalarByte=0x01, result=f)`;
- `FheSub(caller=router, lhs=t, rhs=f, scalarByte=0x00, result=n)`;
- `FheIfThenElse(caller=token, control=c2, ifTrue=n, ifFalse=z', result=h)`;
- `z` and `z'` are each the result of at least one `TrivialEncrypt(caller=token, pt=0, toType=5)` (repeats share a
  handle);
- `f`, `n` pass the structural handle check; `f`, `n`, `t`, `h` pairwise distinct.
The counts for `FheDiv`/`FheSub` are over `caller == router` (the token emits its own `FheSub`s). Unpinned executor:
`symbolic: 'unpinned'`, which caps the verdict at `unknown` (`unverified-source`, not retryable). The cap (also
 applied for a `pin-stale` input attestation) replaces only `delivered` and the retryable reasons; a definitive
failure (`binding-mismatch`, `ambiguous-logs`, `zero-delivery`, `underpaid`, `conservation-mismatch`) is reported as is.
The seller view also binds `tx.chainId`. The graph proves which operations
the executor logged, not their values (R4).

### 5.4 Decryption binding (V-DEC)

Each decryption must have `contractAddress == token` and a `handle` equal to a log-derived handle; payer view needs
exactly `{t, h}`, seller view exactly `{h}`; anything else -> `binding-mismatch`. The check result is
`caller-attested` (the KMS signature check ran inside the SDK wasm, outside this module). No decryption ->
`not-decrypted` (retryable).
- payer: `t == 0` -> `zero-delivery`; `t != gross` -> `conservation-mismatch`; `h != net(t)` under the locked terms
  -> `conservation-mismatch`; else `delivered`.
- seller: `h == 0` -> `zero-delivery`; `h < expectedNet` -> `underpaid`; else `delivered`.
The value judgement may only return the reasons listed for its view; any other result is `binding-mismatch` with
`decryption = failed` (review R1-SEC-03).

### 5.5 Finality and verdict

`verified` additionally needs `chain.headNumber >= receipt.blockNumber`,
`chain.canonicalHashAtReceiptHeight == receipt.blockHash` (same snapshot) and
`headNumber - blockNumber + 1 >= minConfirmations` (`1 <= minConfirmations <= 1024`).

| Reason | State | Retry |
|---|---|---|
| `delivered` (all checks pass, finality met) | `verified` | no |
| `no-receipt`, `confirmations`, `not-decrypted` | `unknown` | yes |
| `reorged` (canonical hash differs) | `unknown`; caller drives lifecycle `-> submitted` | yes |
| `reverted` (`status == 0`) | `reverted` | no |
| `binding-mismatch`, `ambiguous-logs`, `unverified-source`, `zero-delivery`, `underpaid`, `conservation-mismatch` | `unknown` (manual review); never `verified` | no |

Verdict (private, never serialized to public output):
`{ state, reason, view: 'payer'|'seller', subjectDigest, evidenceKeyDigest, retryable, trust:
'trust-based', checks: { receipt, calldata, announcement, symbolic, inputProof, decryption, finality } }` with
`CheckResult = 'ok'|'failed'|'unpinned'|'pin-stale'|'caller-attested'|'not-run'|'not-applicable'`.
`evidenceKeyDigest = digestOf({chainId, txHash})` contains no handle, but it is computed from public data and is
therefore equivalent to the transaction hash for anyone who enumerates router transactions: it is private data
(sealed storage only, never logged or exported). The sealed registry's length reveals the entry count and phase steps
to a local storage observer; size padding is a recorded follow-up (review R1-SEC-14). `verified` requires `receipt`, `announcement`,
`symbolic`, `finality` = `ok`, `decryption` = `caller-attested`, and for the payer `calldata` = `ok` and `inputProof`
∈ {`ok`, `unpinned`}; UI must show every non-`ok` check.

## 6. Local reservation and evidence registry

`createSettlementRegistry({kv, sealer, namespace})` keeps one sealed document under the single key
`p13-settle:<namespace>/registry` (KvPort compare-and-set gives atomic multi-entry updates; sealing with AAD = key
keeps record ids, tx hashes and digests out of plaintext storage). `invoiceDigest` must be the `keccak256:` core form
(section 3.1) and `statementDigest` and `evidenceKeyDigest` the `sha256:` form, at `reserve` and at decode, so one
invoice cannot be reserved under two spellings. Key classes: in a KvPort shared with main's P13 record store the
registry key is a fourth class beside the record keys, the `tx-<digest>` settlement-claim keys and the sealed
`claim-salt` (P13-45, P13-46). Main's browser qualification asserts exactly those three classes in its store (P13-52), so
wiring the registry into the same store must add the registry class to that check, or give the registry its own
KvPort; DEVIATIONS P13-53 records this. Document:
`{ schema: 'ghostpay.p13.settlement-registry/v1', generation, entries: [{recordId, invoiceDigest, statementDigest,
phase, chainId, txHash|null, evidenceKeyDigest|null, attempt|null}] }`, `entries <= 2048`, sealed size `<= 1 MiB`,
`generation` strictly increasing per write (every write also has a fresh nonce, so no ABA on CAS bytes). Phases:
`locked`, `signing`, `submitted`, `bound`, `released`, `manual-review`. Document invariants: entries sorted by unique
`recordId`; unique non-null `(chainId, txHash)`; at most one entry per `invoiceDigest` outside `released` and
`manual-review` (`manual-review` entries are exempt from that decode check because a re-included released entry may
legitimately sit beside a new reservation, but they still block new reservations); `attempt` is non-null exactly for a
`signing` entry and for a `released` entry without a tx that was cancelled while signing (a tombstone), and every write
that leaves those states clears it; canonical JSON. Stored bytes are measured by the intrinsic `Uint8Array` length
before any copy (non-bytes `P13_RECORD_INVALID`, oversize `P13_RECORD_LIMIT`). Unknown `recordId` in an operation ->
`P13_TRANSITION`; malformed arguments -> `P13_RECORD_INVALID`.

What the registry promises about a broadcast hash: the first hash reported for an entry is kept (an entry holds one
tx, and a hash another entry already holds on the same chain is not stored twice), and a hash is recorded as
`submitted` only for an entry that recorded the signing attempt. It cannot prove that a reported hash is the one the
wallet broadcast. A hash is stored nowhere when the record id is unknown (`P13_TRANSITION`), when another entry
already holds it, or when the entry already holds another tx (both `P13_RECORD_CONFLICT`).

| Operation | Rule |
|---|---|
| `reserve(recordId, invoiceDigest, statementDigest, chainId)` | new entry `locked`; identical data again returns the entry as it is (no write, phase not reset: callers read its phase); same `recordId` with other data, or `invoiceDigest` held by any non-`released` entry -> `P13_RECORD_CONFLICT`; a full document -> `P13_RECORD_LIMIT` |
| `abandon(recordId)` | `locked -> released` (nothing was signed); idempotent without a write once released without a tx; `signing` -> `P13_TRANSITION` |
| `markSigning(recordId, attempt)` | `locked -> signing` before the wallet is asked to sign; `attempt` is a caller-chosen 32-char lowercase hex nonce stored in the entry; idempotent for the same attempt; another attempt -> `P13_RECORD_CONFLICT`; any other phase (including a tombstone) -> `P13_TRANSITION` |
| `cancelSigning(recordId, attempt)` | `signing -> released` with the matching attempt, for a wallet that refused definitively; the attempt is kept (tombstone), so `prune` never removes it and a late hash lands in its own review entry; the same attempt again on the tombstone returns it without a write; another attempt on a signing entry or a tombstone -> `P13_RECORD_CONFLICT`; any other entry (abandoned, holding a tx, any other phase) -> `P13_TRANSITION` |
| `markSubmitted(recordId, txHash)` | `signing -> submitted` (clears the attempt), unless another entry holds `(chainId, txHash)`: `P13_RECORD_CONFLICT`, no write, no move. `locked` (`markSigning` never called, or another reservation reusing a pruned record id) and `released` without a tx (abandoned or tombstone): moved to `manual-review` storing the hash (keeping `chainId`) unless another entry holds it, then `P13_RECORD_CONFLICT`. `submitted`, `bound` or `released` holding another tx: moved to `manual-review` keeping its own tx, then `P13_RECORD_CONFLICT`. `manual-review`: always `P13_RECORD_CONFLICT`; it stores the hash only when it holds none and no other entry holds it, otherwise no write (so a retry after a lost acknowledgment gets the same code). The same hash on `submitted`/`bound` is idempotent; on `released` (reverted) `P13_TRANSITION`; unknown record id `P13_TRANSITION` |
| `bindEvidence(recordId, chainId, txHash, evidenceKeyDigest)` | `locked`, `signing` -> `P13_TRANSITION`; then another tx or chain, an entry without a tx, or `evidenceKeyDigest != evidenceKeyDigest(chainId, txHash)` -> `P13_RECORD_CONFLICT`; then `manual-review` holding that tx -> `P13_RECORD_CONFLICT` without a write (the code of the call that moved it to review). `submitted -> bound`; idempotent for `bound`; `released -> bound` when a reverted tx is re-included and the invoice is not held elsewhere, else `released -> manual-review` then `P13_RECORD_CONFLICT` |
| `release(recordId, 'reorged'|'reverted', chainId, txHash)` | for an entry that holds a tx, `(chainId, txHash)` must equal the recorded ones (else `P13_RECORD_CONFLICT`, entry unchanged). reorged: `bound -> submitted` (clears `evidenceKeyDigest`); reverted: `submitted|bound -> released`; repeats idempotent without a write. **RPC-trusted**: driven by the caller's chain view |
| `prune(recordIds)` | removes `released` entries that never held a tx or a signing attempt (abandoned before signing) and returns them (one write); unknown ids are ignored (already pruned), so a repeat after a lost acknowledgment writes nothing and returns nothing; any known entry that is not abandoned, including a tombstone -> `P13_TRANSITION` and nothing is removed |
| `get(recordId)`, `list()` | read and open; a document that fails to open (`P13_RECORD_AUTH`), decode or validate (`P13_RECORD_INVALID`), exceeds a bound (`P13_RECORD_LIMIT`) or does not descend from the last one this object saw (`P13_RECORD_ROLLBACK`) is refused, never repaired silently |

Descent (rollback) rule, per registry object: the generation must not go backwards, and a newer document must follow
from the last one seen. An entry last seen `locked` or `released` with neither a tx nor an attempt (never signed: it
may have been abandoned, pruned and its record id reserved again by another writer) requires nothing. Every other
entry (it held a tx or an attempt, or is `signing`, `submitted`, `bound` or `manual-review`; this includes a
tombstone) must not vanish; its `chainId`, `invoiceDigest` and `statementDigest` never change; a recorded tx never
changes or disappears; phases only move along the write steps (`locked -> signing|released|manual-review`,
`signing -> submitted|released`, `submitted -> bound|released|manual-review`, `bound -> submitted|released|manual-review`,
`released -> bound|manual-review`, transitively); an attempt only stays the same (`signing`, or kept by the tombstone)
or is cleared by a write that records a tx (which other writers may then bind or release) or moves the entry to
review; a tombstone is followed only by itself or by `manual-review`; a `manual-review` entry without a tx may gain
one. A fresh object has seen nothing and cannot check. Storage rollback by someone with device access is therefore
detected only within one registry object's lifetime; across restarts it is out of scope, as for the record store.

Caller rules (not enforced by the registry): call `markSigning` before the wallet is asked to sign; record ids are
random 128-bit values and are never reused for another invoice. A late hash for a record id reused after the prune of
an abandoned entry ends in `P13_RECORD_CONFLICT` in every state of the new reservation except `signing`; `markSigning`
does not check which reservation it reaches, so a caller that signed and called `markSigning` on a reused id (another
tab abandoned and pruned its entry and reserved the id again in between) has its hash recorded as `submitted` under
the other invoice. The `attempt` nonce is readable, so it guards against mistakes, not against another tab: a caller
that finds an entry in `signing` after a reload reads the attempt with `get` and calls `cancelSigning` only after it
has established that nothing was broadcast.

Writes retry CAS a bounded number of times (8) with a re-read; a lost acknowledgment resolves by re-reading.
Crash order with the P13 record store: registry first, record second. `compareWithRecord(entry, recordState)` returns
`consistent`, `record-behind` (the record write is still pending) or `manual-review` (any other pair, e.g. `bound`
vs `cancelled`, `released` holding a tx vs `cancelled` or `reviewed`, or a `released` entry without a tx against a
record that names a broadcast: since P13-45 the store refuses an update to `reverted` without a tx hash, and a record
imported from an older backup that lacks one also compares as `manual-review`). The function first decodes the entry
like a stored one and checks the record state, so a malformed entry or a value that is not a P13 state throws
`P13_RECORD_INVALID`. A registry write that detects a conflict (another tx hash, a hash on a `locked` entry or a
tx-less `released` one, a re-included tx whose invoice another record holds) moves the entry to the `manual-review`
phase on purpose. Apart from those, no single registry write from a consistent pair is classified `manual-review`: the
record is at most one write behind. Two registry writes with no record catch-up can be, deliberately: `(bound, authorized)` (`markSubmitted` then `bindEvidence` before
the record writes `submitted`) and `(submitted, reverted)` (`released -> bound -> release(reorged)`); longer lags such
as `(submitted, reviewed)` are `manual-review` too. Nothing is repaired automatically:

| Registry phase | `consistent` record states | `record-behind` record states |
|---|---|---|
| `locked`, `signing` | `authorized` | `reviewed` |
| `submitted` | `submitted`, `unknown` | `authorized`, `verified` (a reorg: `verified -> submitted` is a lifecycle edge) |
| `bound` | `verified` | `submitted`, `unknown`, `reverted` (a re-included tx: `released -> bound` is written first, then the record moves `reverted -> submitted -> verified`) |
| `released` holding a tx | `reverted` | `submitted`, `unknown`, `authorized`, `verified` (`release(..., 'reverted')` moves a `bound` entry straight to `released`; the record then moves `verified -> submitted -> reverted`) |
| `released` without a tx (abandoned or tombstone) | `cancelled` | `authorized`, `reviewed` |
| `manual-review` | none | none |

This is local integrity, not protocol replay protection (R8). The P13 record v1 schema (`EvidenceReason`) is not
changed: settlement verdicts live in this registry namespace. Main's P13 record store separately claims each tx hash
per record namespace (one hash settles at most one record); the registry's `(chainId, txHash)` uniqueness is its own
and complements it. The registry schema string stays `.../v1` although the entry shape gained `attempt` before any
release: a stored document without `attempt` reads as `P13_RECORD_INVALID`, one with 2049..4096 entries as
`P13_RECORD_LIMIT` (dormant code, no stored data exists). Open owner decisions: OD-5, the P13 lifecycle deliberately
has no `authorized -> cancelled` edge (`lifecycle.ts`: an authorization may already have produced a signature, audit
A5), so after `cancelSigning` the record stays `authorized` and the pair compares as `record-behind` indefinitely;
whether a definitive wallet refusal may end an authorization locally is a P13 core decision, and this mission does
not change `lifecycle.ts`. OD-6, tombstones and entries that held a tx are never pruned, so every definitive wallet
refusal and every broadcast consumes one of the 2048 lifetime entry slots per namespace; after that `reserve` ends in
`P13_RECORD_LIMIT`, and resolving `manual-review` entries has no API. An archive or resolution path is a product
decision.

## 7. Resource bounds and failure behavior

`inputProof <= 4096` bytes; calldata `<= 8192`; logs `<= 1024`; log data `<= 4096`; statement JSON `<= 64 KiB`;
signers `<= 32`; registry entries `<= 2048`, a lifetime bound per namespace for entries that held a tx or a signing
attempt (worst-case sealed document, with the `keccak256:` invoice digest and `sha256:` statement and evidence
digests the registry requires: 2048 `bound` entries of 462 canonical bytes at generation 2^53 - 1 seal to 948,342
bytes, 100,234 under the 1 MiB cap; `bound` is the largest phase, a tombstone is 362 bytes; measured with the real
AES-GCM sealer in the stress and registry tests).
Byte inputs are measured by the intrinsic `%TypedArray%` length (a subclass `length` getter, a re-prototyped
non-`Uint8Array` view or a Proxy cannot pass) before any copy. Fail-closed: missing, extra, malformed or ambiguous evidence is never
upgraded. Callers check cancellation and session epoch before and after every await (`guarded`). No message
contains an amount, key, handle, address or input echo; amounts exist only inside `SecretAmount.reveal` callbacks.
Verdicts and registry contents are private device data.

## 8. BLOCKED requirements and approval request

| ID | Requirement | Why CT-1 cannot meet it | Required change (owner approval, design review, contract audit) |
|---|---|---|---|
| B1 | D5 randomized fee, immutable at authorization | constant divisor 400; no rate parameter; a client-sampled rate is unenforced | new immutable router taking plaintext `ratePpm` bounded on-chain to `[900, 3199]`, emitted in its payment event, authenticated by fee terms in a new schema version of main's seller-signed `ghostpay.confidential-terms` object (one terms object per invoice, ADR-0030 gate 11), not a second signed object; exact fee without widening: `floor(t·r/D) = (t div D)·r + floor((t mod D)·r/D)` with scalar div/rem/mul in `euint64` (`(t div D)·r <= 5.9·10^16`, `(t mod D)·r < 3.2·10^9`) |
| B2 | protocol intent replay prevention | no nonce/nullifier; `inputProof` reusable by the same payer | router nullifier mapping keyed by `intentNonce`, emitted |
| B3 | cryptographic value-conservation proof | fhEVM exposes no proof of correct evaluation | not on CT-1; a ZK protocol (P14 lane) would need its own relation |
| B4 | third-party-verifiable evidence | fee/net handles have no persistent ACL; user-decrypt is bound to the requester | only public decryption, which reveals amounts (refused) |
| B5 | Sepolia trust pins (coprocessor and KMS signer sets, threshold, code hashes, router deployment; the gateway contracts are in the manifest since P13-38 but copied from SDK presets, not reviewed against a chain) | not in the reviewed manifest; live qualification not authorized | external qualification with reviewed pins |
| B6 | OD-1..OD-4 economic rules; OD-5 lifecycle end of a refused authorization; OD-6 registry archive/resolution path (section 6) | owner decisions open | owner decision record |

Approval request (exact): *"Approve design of CT-2 router: plaintext bounded `ratePpm` and `intentNonce`
parameters, nullifier storage, events carrying both, fee terms in a new version of the seller-signed confidential terms, fee replaces the CT-1 0.25% (OD-4);
decide OD-1 basis, OD-2 rounding, OD-3 dust; contracts remain immutable, testnet only, no admin; requires contract
audit before deployment."* Compatibility: new router address and pin set; existing CT-1 records stay verifiable
under section 5 with `rateSource: 'protocol-fixed'`.

## 9. Acceptance matrix

| ID | Check | Evidence class |
|---|---|---|
| CV-01 | Fee arithmetic: exhaustive small range (all 2300 rates, `g <= 5000`), closed-form sender-pays equals brute force and implementation, high-range random vectors | model + differential |
| CV-02 | Overflow boundary per rate (`amax` accepted, `amax + 1` refused); rate bounds (899, 3200, 0, -1, 10^6, 2500.5, NaN, '2500', 2^53) refused | negative |
| CV-03 | Sampler: exact enumeration of all 65536 words (28 per value); 64 rejects -> `P13_INTERNAL`; bad rng output refused; one draw per call | exact |
| CV-04 | Dust: `floor((D-1)/r)` refused / `+1` accepted for sampled terms (interim OD-3 rule, decided before sampling); `protocol-fixed` zero fee accepted | model |
| CV-05 | Differential: rate 2500 vs `confidentialRouterSplit`/`confidentialGrossForNet` and the 7 fixture decryptions | differential + real (mock) |
| CV-06 | Statement: canonical digest stable; every field mutated changes the digest or is refused; non-canonical hex/decimal refused; a `sha256:` invoice digest refused (core `keccak256:` form only); oversize refused; commitment openings checked | property + negative |
| CV-07 | Calldata: every argument, `value`, `type` 3/4, non-canonical ABI, trailing byte, selector refused; real mock tx accepted | real (mock) + negative |
| CV-08 | `inputProof`: real mock proofs accepted; each structural mutation, oversize (4097), TOCTOU buffer mutation refused; `r`/`s` at the real secp256k1 order (`r = n`, `n - 1`; `s = floor(n/2)`, `+1`; the band a wrong constant accepted) with `n` taken from `@noble/curves` | real (mock) + negative |
| CV-09 | Attestation: real mock signatures recover pinned signers; wrong domain/user/contract/chain/extraData, high-s, duplicate signer, below threshold refused; `unpinned`, `pin-stale` | real (mock) + negative |
| CV-10 | V-RCPT/V-SYM: all 7 fixture receipts classify as expected; removed, duplicated, substituted, reordered-index, malformed-pinned logs; wrong router/token/stealth/announcer; `n -> h` and `a -> t` link substitution; other-deployment logs; cross-chain handle bytes refused | real (mock) + negative |
| CV-11 | Decryption binding: wrong handle, wrong contract, missing, extra, payer `t` from another tx; zero delivery, underpaid, conservation mismatch never `verified`; KMS unavailable -> `not-decrypted` | model + negative |
| CV-12 | Finality: head below block, orphaned block hash, confirmations boundary, reorg -> `reorged` | model |
| CV-13 | Registry: reservation conflicts, replacement tx -> manual review, duplicate binds, concurrent CAS races, lost ack, corrupt/rolled-back/foreign-key documents, crash points vs record (every phase and tx-holding variant against every record state), digest spellings, bounds | model-fuzz + stress |
| CV-14 | No amount, key, handle or address in any error message; verdict carries no raw handle; boundary test bans ambient I/O and randomness | negative |
| CV-15 | Intrinsic reads: fake, Proxy and subclass-override `SecretAmount`s and byte views (liar `length`, re-prototyped `BigInt64Array`/`Float64Array`, Proxy, `DataView`, detached buffer) refused or read through the intrinsic; validation precedes every `rng` draw; every bound field mutated end to end (mutation matrix) | negative + mutation |

A mock positive qualifies plumbing only. Sepolia qualification, professional audit and activation remain separate
gates.
