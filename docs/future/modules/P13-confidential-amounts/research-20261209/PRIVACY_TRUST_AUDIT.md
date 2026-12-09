# P13 CT-1 privacy effectiveness and trust-model audit (Worker H)

Date 2026-12-09. Research only: no code, contract, copy or manifest was changed. AI-assisted reading of source by one
agent; not an independent review and not an audit. P13 stays dormant: not exported to the app, settlement refused
(`P13_SETTLEMENT_DISABLED`), test networks only (31337, 11155111). Nothing here authorizes activation, a live network,
real funds or a new confidentiality claim.

Machine-readable companion: `/home/user/research/privacy.json` (outside the repo).

## Scope, sources and evidence tags

Audited: the CT-1 flow as it is on main. The P13 source in this branch is identical to main `1366f40c` (the branch
adds only research docs and `native/tfhe-arith`). Since then `origin/main` advanced to `27b2acd0` (PR #901 merged); that
merge adds `src/future/p13/settlement/*`, `SETTLEMENT-VERIFICATION.md` and DEVIATIONS entries only (42 files per
`git diff --stat 1366f40c origin/main` over the P13 paths). Router, token, `copy.ts`, `future/p13/copy.ts`,
`payment.ts`, the backends and `PRIVACY_MODES.md` are unchanged by it. Sections 1, 2, 5.3 and 8 of
`SETTLEMENT-VERIFICATION.md` were read from `origin/main` with `git show`.

Pinned sources read (installed `node_modules`): `@fhevm/host-contracts` 0.10.0 (`ACL.sol`, `ACLEvents.sol`,
`FHEVMExecutor.sol`, `FHEEvents.sol`), `@fhevm/solidity` 0.11.1 (`lib/FHE.sol`), `@openzeppelin/confidential-contracts`
0.5.3 (`ERC7984.sol`, `ERC7984ERC20Wrapper.sol`), `@zama-fhe/sdk` 3.7.1 (`dist/esm/base-signer-ClrhHzbm.js`), `@fhevm/sdk`
0.13.2 (`_esm/core/kms/*`). Clones: `zama-ai/mpc-operator` `41c4dbbc` (2026-12-09), `zama-ai/relayer-sdk` `c09a5bf7`,
`zama-ai/fhevm-solidity` `becc4f5d` (2025-05-14, older than the pinned 0.11.1), `zama-ai/sdk` `19873b2e`.
A sparse clone of `zama-ai/fhevm` (gateway contracts) failed twice with a credential prompt, so the Gateway contract
source was not read.

Tags: **[S]** source read here (path:line); **[D]** repository document; **[C]** cloned repo; **[W]** docs.zama.org page
fetched 2026-12-09 through a summarising fetch tool (secondary, paraphrased); **[A]** arithmetic computed here;
**[U]** UNVERIFIED, with the reason. Nothing was run against Sepolia, a relayer, the Gateway or the KMS.

## 0. Bottom line

1. CT-1 hides the **value** of gross, fee and net from chain observers under Zama's threshold trust. It does not hide
   who paid which stealth address, when, with which token, or that the confidential router was used. Hiding the amount
   is not anonymity: the anonymity set is "CT-1 router users on Sepolia", which is enumerable from events.
2. Every computation step and every decryption grant of a payment is a public event in the pinned host contracts
   (`Allowed`, `VerifyInput`, `FheDiv` with the plaintext divisor 400, ...). This answers spec open question Q1 for
   `@fhevm/host-contracts` 0.10.0; the live Sepolia deployment was not checked [U: no RPC].
3. The amount can still become public in at least five ways the user copy does not spell out: (a) the fee recipient
   decrypts a single-payment epoch (R-4) and (b) unwraps it; (c) public wrap/unwrap arithmetic, including any unwrap
   from a stealth address; (d) either counterparty publishes it with a KMS proof (`requestDiscloseEncryptedAmount`,
   `ACL.allowForDecryption`) or grants it to a third party, whose address the grant event makes public; (e) the invoice
   link and seller receipts carry it in plaintext.
4. User decryption has a wider audience than "a hosted relayer": the app's RPC provider (an ACL `persistAllowed` call),
   the Zama relayer, the Gateway rollup where Zama says operations are "recorded as blockchain events" [W], and the
   KMS nodes. An attacker can plant a zero-value payment to a seller's stealth address for the cost of gas. Watching
   the decrypt requests then links the seller's network address and session to their other stealth addresses (PT-06).
5. Most copy lines are accurate. Three are overstated: `P13_MODE_FHE_PROTECTS_2` ("only addresses the token grants ... for
   fee totals"), the router NatSpec ("the recipient never gets decrypt rights on a single payment's fee") and
   the summary sentence of `DecryptScheduler`. Four are incomplete: `CT_HIDES_AMOUNT_ONLY`, `CT_NP_DECRYPTORS`,
   `CT_NP_DECRYPT_METADATA` and `CT_UNWRAP_PUBLIC`.
6. Owner fee policy D5 (randomized 900..3199 ppm): a plaintext rate reveals the rate, not the amount. If the rate
   travels in seller-signed terms with the invoice, the on-chain rate becomes an invoice-to-payment linkage tag of
   about 11.2 bits for link holders. An encrypted rate blurs the fee recipient's single-payment view only to a factor
   of 3.55 and costs two ciphertext-by-ciphertext multiplications. A naive `t*r` wraps silently above
   5,766,409,526,011,113 base units; the split form or a `euint128` path is exact. A "randomized" rate adds nothing
   against the public, which never sees per-payment fees.

## 1. What one CT-1 payment puts on-chain (pinned sources)

Transaction 1, `setOperator(router, until)` from the payer: `OperatorSet(holder=payer, operator=router, until)`
[S: `ERC7984.sol:228-230`]. The client caps `until` at now + 900 s [S: `calldata.ts` `assertOperatorWindow`]; the
contract does not (CT-04).

Transaction 2, `payConfidential` from the payer. Calldata: token, stealth, `encGross` handle, `inputProof` (handles and
coprocessor signatures; the ciphertext and ZKPoK go only to the relayer [D: SETTLEMENT-VERIFICATION §1 R1]), `deadline`,
`maxBufferWei`, `ephemeralPubKey`, `viewTag`; `msg.value` = the ETH gas buffer [S: `calldata.ts`
`encodePayConfidential`]. Logs and state, in order:

| Emitter | Event / effect | Public content | Source |
|---|---|---|---|
| FHEVMExecutor | `VerifyInput(caller=router, inputHandle, userAddress=payer, inputProof, type, result)` | payer address, full `inputProof` | [S] `FHEVMExecutor.sol:727`, `FHEEvents.sol:29-36` |
| Token (ERC-7984) | balance update `tryDecrease`, `select(success, gross, 0)`, `TrivialEncrypt(0)`, `FheAdd` ... | op graph, no values | [S] `ERC7984.sol:290-321`; [D] SETTLEMENT-VERIFICATION §5.3 |
| ACL | `Allowed(token, payer, t)`, `Allowed(token, router, t)`, `Allowed(token, payer, newPayerBalance)`, `Allowed(token, router, newRouterBalance)` ... | who may decrypt which handle | [S] `ACL.sol:191-201` (emit l.200), `ERC7984.sol:296-321` |
| Token | `ConfidentialTransfer(payer, router, t)` | edge payer to router, handle `t` | [S] `ERC7984.sol:322` |
| FHEVMExecutor | `FheDiv(router, t, bytes32(400), 0x01, fee)`, `FheSub(router, t, fee, 0x00, net)` | the fee formula with its plaintext scalar | [S] `FHEVMExecutor.sol:230-242`, router l.203-204 |
| Token / ACL | `ConfidentialTransfer(router, stealth, netSent)`, `Allowed(token, stealth, netSent)`, `Allowed(token, stealth, newStealthBalance)` | edge router to stealth | [S] `ERC7984.sol:313-322`, router l.208 |
| ACL | `Allowed(router, payer, netSent)` | the payer may decrypt what the seller got | [S] router l.210 |
| Router | internal `call` of `msg.value` to `stealth` | plaintext buffer, stealth funding edge | [S] router l.143-152 |
| Announcer | `Announcement(1, stealth, router, ephemeralPubKey, metadata)`; metadata = view tag, `0x5bebed7e`, token, net handle (57 bytes) | stealth, marker of a confidential payment | [S] router l.154-157, `metadata.ts` |
| Router | `ConfidentialPayment(token, netHandle)`; `epochStart[token]` set if first since the last flush | token, payment count, epoch start time | [S] router l.141, 158 |

`allowTransient` emits nothing [S: `ACL.sol:238-256`]. A silent zero transfer produces the same logs and the same
value-independent gas, so observers cannot tell success from failure [S: `ERC7984.sol:306`; DEVIATIONS CT gas figures].
No log or topic holds gross, fee or net; the T3 scan checks this under the mock [D: `audit-confidential-tokens.md` CT-14].

Fee flush (anyone, at least `FEE_EPOCH` = 7 days after `epochStart`): `ConfidentialTransfer(router, FEE_RECIPIENT, sum)`,
`Allowed(token, FEE_RECIPIENT, sum)`, `FeesFlushed(token, sum)`; `epochStart` reset to 0 [S: router l.166-177].

## 2. What each party learns, stage by stage

Parties: **P** payer (sender), **S** seller / stealth-key holder, **F** fee recipient, **O** chain and mempool
observers, **R** RPC provider (the payer's wallet RPC and the RPC configured in the app), **Z** Zama relayer,
**C** coprocessors, **G** Gateway chain (sequencer, nodes, readers), **K** KMS operators, **D** decryption service (the
relayer, Gateway and KMS pipeline taken as one service; matters under collusion), **W** wallet provider (the payer's
signing software), **N** network observers (ISP, Wi-Fi, Tor guard/exit, TLS-terminating proxy), **B** browser storage
(anyone who can read the origin's storage or history without the record key), **L** application logs. A party not
listed in a stage learns nothing new in it.

### 2.1 Invoice creation (seller device; nothing on-chain)

| Party | Learns | Evidence |
|---|---|---|
| S | everything: amount, token, chain, meta-address, fee policy | [S] `future/p13/invoice.ts` (invoice format unchanged; amount is `amountPolicy.tokenAmount`) |
| Anyone holding the invoice link | amount, token, chain, seller meta-address, and from the seller-signed terms the requested mode, protocol and manifest digest | [D] ADR-0005 (link fragment is a bearer secret); [S] `terms.ts:50-61` |
| B | the link, amount included, can stay in browser history | [D] `docs/user/privacy-limits.md` (invoice link limit), ADR-0005 |

P13 adds no amount protection against link holders: CT-1 hides the amount on-chain only.

### 2.2 Payment preparation (payer device)

| Party | Learns | Evidence |
|---|---|---|
| P | gross, fee, net (local `SecretAmount`s; plan digest excludes amounts) | [S] `record.ts`, `secret.ts`; [D] IMPLEMENTATION §3 |
| Z | payer address (`userAddress`), router (`contractAddress`), chain id, the ciphertext with its ZKPoK, IP, time, SDK name/version headers. The ciphertext determines the input handle that later appears in `VerifyInput`, so Z can link the payer's IP to the coming transaction | [S] `zama.ts:183` (`user: input.payer`); [D] `SDK_NETWORK_TRUST.md` E3 and section 3 |
| G, C | the input-verification request (payer, router, ciphertext and proof as forwarded); coprocessors verify and sign. Exact Gateway calldata and events [U: Gateway source not obtained] | [C] `relayer-sdk/docs/sdk-overview.md:8` ("the Relayer ... pays for it on the Gateway chain"); [W] gateway page (Arbitrum rollup, "verification events for coprocessors") |
| R (app RPC) | reads of protocol contracts (signer sets, versions) from the payer's IP | [D] `SDK_NETWORK_TRUST.md` E7 (an upper bound; per-call set not traced) |
| N | a ~50 MB key/CRS download (size fingerprint) if fetched; TLS to the relayer host | [D] `SDK_NETWORK_TRUST.md` sections 4 and 8; size [U] |
| B | a sealed record (AES-256-GCM). Key names show the namespace, record id and count; the header shows the revision; the envelope is not padded, so its length shows the plaintext length, including the digit counts of the amounts | [S] `store.ts:1-60, 196-216` |
| L | nothing: fixed error strings, SDK `debug: false`, `telemetry: false` | [S] `zama-sdk.ts:139, 446-447`; DEVIATIONS 18 |

On Sepolia today encryption is refused before any request (`ARTIFACT_UNPINNED`, key pins empty) [D: `SDK_NETWORK_TRUST.md` section 7].

### 2.3 Authorization (`setOperator`)

| Party | Learns | Evidence |
|---|---|---|
| W, R (wallet RPC), O | the payer address, the router as operator, `until`. `until - block.timestamp <= 900` identifies the GhostPay client; the two-transaction pattern follows | [S] `ERC7984.sol:230`, `calldata.ts` |
| P | cannot see or check the amount in the wallet: the operator approval covers any amount for up to 15 minutes, and the later calldata carries only a handle | [S] router l.115-116, `calldata.ts` |

### 2.4 Submission (`payConfidential` in the mempool)

| Party | Learns | Evidence |
|---|---|---|
| W, R, O (mempool) | payer, stealth, token, handle, `inputProof`, deadline (client fingerprint), buffer, ephemeral key, view tag. No amount | [S] `calldata.ts` `encodePayConfidential` |

### 2.5 Settlement (block inclusion)

| Party | Learns | Evidence |
|---|---|---|
| O | everything in the section 1 table: payer-to-router and router-to-stealth edges, token, time, buffer, the op graph with the scalar 400, the grant graph, the payment count per token and epoch | section 1 |
| C | all ciphertexts and the op graph; computes `t`, `fee`, `net`. No plaintext without the KMS | [D] SETTLEMENT-VERIFICATION §1 R4, R7 |
| P | may decrypt `t` (debited) and `netSent`, so also the fee | [S] `ERC7984.sol:319`, router l.210 |
| S | may decrypt `netSent` and the new stealth balance | [S] `ERC7984.sol:313-320` |
| F | nothing per payment: never allowed on a per-payment handle (CT-C-7, mock-tested) | [D] `audit-confidential-tokens.md` CT-14 |

### 2.6 Discovery (seller scan)

| Party | Learns | Evidence |
|---|---|---|
| R (seller's RPC) | the seller's IP fetches the announcement log range, then the receipt of each matched transaction (needed for provenance), which links that IP to specific payments | [S] `payment.ts` `verifyPaymentProvenance`, `lifecycle.ts:83-112`; [D] privacy-invariants digest (PRIVACY-E2E-01/02) |
| S | handle, token, stealth address; payment "unconfirmed" until decrypted | [S] `payment.ts` `classifyPayment` |

### 2.7 Decryption (seller per stealth address; payer optionally)

| Party | Learns | Evidence |
|---|---|---|
| R (app RPC) | an `eth_call` to `ACL.persistAllowed(handle, stealth)` and KMS-context reads, from the seller's IP | [S] `@fhevm/sdk/_esm/core/kms/fetchKmsSigncryptedSharesV1-p.js` (`checkPersistAllowed`) |
| Z | stealth address, handle, token (`contractAddresses`), permit window, transport public key, an EIP-712 signature by the stealth key (a transferable proof that the requester controls that key), IP, time | [S] same file (payload); [S] `kmsUserDecryptEip712V1Types.js` |
| G, K | the request is forwarded through the Gateway; Zama says operations are "broadcast through the Gateway and recorded as blockchain events" and that 13 MPC nodes run the KMS. Each node therefore sees who asked for which handle. Exact fields in Gateway events [U: Gateway source not obtained] | [W] docs.zama.org KMS and Gateway pages; [C] `mpc-operator/testnet/helm-values/kms-core.yaml` (13 peers, `kms-connector` reads the Gateway) |
| K below threshold | nothing about the value: shares are signcrypted to the transport key held in memory by the client | [W] KMS page; [S] `zama-sdk.ts:446` (`MemoryStorage`) |
| N | request cadence: serial jobs, uniform 30-300 s gaps, FIFO in scan order; one IP unless the process isolates transport | [S] `decrypt.ts:88-89`, `#drain`; DEVIATIONS 5 |
| B | nothing from the SDK: permits and transport keys are memory-only, and each session is closed after one request | [S] `zama-sdk.ts:446`, `zama.ts` `withSession` |

SDK defaults not overridden by GhostPay: `permitTTL` 30 days and `transportKeyPairTTL` 2,592,000 s
[S: `base-signer-ClrhHzbm.js`, `permitTTL:C(ke,n.permitTTL??30)`]. The in-memory transport key limits the effect;
see PT-10.

### 2.8 Recovery

Rescan (2.6) plus re-decryption of every stealth address (2.7 times N). The relayer, KMS and possibly Gateway readers see
a long run of stealth addresses from one IP over hours. Reading an amount needs a live KMS; moving funds with
`confidentialTransfer` needs only the stealth key and the coprocessors; unwrapping needs a public decryption, which makes
the amount public [S: `zama.ts` `finalizeUnwrap`; D: PRIVACY_MODES recovery lines]. Local records reopen only with the
record key; backup pages are sealed envelopes with visible record ids and revisions [S: `store.ts:484-500`].

### 2.9 Receipt export and proof of payment

| Party | Learns | Evidence |
|---|---|---|
| Receipt recipient | a seller-signed receipt holds `amountMinorUnits`, `txHash`, `stealthAddress` and `asset` in plaintext, so the holder learns the amount and the on-chain payment | [S] `packages/invoice-schema/src/receipts.ts:20-35` |
| O | a third-party-verifiable amount needs a public decryption, which publishes the amount (B4). A selective grant with `ACL.allow(handle, auditor)` emits `Allowed(..., auditor, handle)`, which publicly names the auditor next to the payment | [D] SETTLEMENT-VERIFICATION §8 B4; [S] `ACL.sol:191-200` |

### 2.10 Fee processing and flush

| Party | Learns | Evidence |
|---|---|---|
| O | flush time, `FEE_RECIPIENT` (immutable), the number N of payments in the epoch (count of `ConfidentialPayment` between `epochStart` and the flush) | [S] router l.141, 158, 166-177 |
| F | `sum = Σ floor(t_i / 400)`, so `Σ t_i ∈ [400·sum, 400·sum + 399·N]`. With N = 1 the payment's `t` is known to within 400 base units (R-4). F's own decrypt exposes F's address and the handle to the 2.7 audience | [A]; [D] spec R-4, CT-03 |
| O (after an unwrap by F) | `UnwrapFinalized(to, id, handle, cleartext)` publishes the sum; with N = 1 that is a single payment's amount within 400 units | [S] `ERC7984ERC20Wrapper.sol:134` |

## 3. Trust model per party (what a malicious or colluding party can do)

| Party | Breaks amount confidentiality? | Breaks integrity or liveness? | Linking power |
|---|---|---|---|
| P | yes for its own payment: verifiable disclosure (`requestDiscloseEncryptedAmount`, `ACL.allowForDecryption`) or a grant to anyone | can bypass the fee with a direct transfer (ADR-0013); can plant zero-value payments | knows its own edges |
| S | yes for received amounts, the same way | none | knows its stealth set |
| F | single-payment epochs (R-4); n-1 subtraction with payments of known amount; publishes sums if it unwraps | none | none beyond O |
| O | wrap/unwrap arithmetic, supply deltas, fee-recipient unwraps | none | full transaction, ACL and op graphs |
| R | no | can lie about receipts and logs (V-RCPT trusts RPC and consensus) | seller IP to scanned payments and decrypted stealth addresses |
| Z | no (sees only ciphertexts) | can censor or delay encrypt, decrypt and unwrap | payer IP to transaction; seller IP to stealth set |
| C (majority) | not alone. A substituted ciphertext later made public (unwrap) could disclose another value [U: reasoning only] | yes: wrong computation results; R4/R7 are trust-based | ciphertext and op graph |
| G | no | sequencer censorship or delay | records requests [U: fields] |
| K (at or above threshold) | yes, every amount ever encrypted under the global key, on every host chain, including past ciphertexts | can sign false decryptions | sees all decrypt requests |
| D (relayer plus KMS) | as K | as Z plus K | full |
| W | no (amount never in calldata) | can show or sign something else | payer IP |
| N | no | can block | traffic shape, timing, SDK headers if TLS is terminated |
| B | no for sealed records; yes for invoice links in history | can delete (no automatic deletion) | record count, revisions, envelope lengths |
| L | no in GhostPay code; hosted relayer log retention [U] | none | relayer-side unknown |

The KMS facts (13 MPC nodes; example threshold 9 of 13; robust against at most 1/3 malicious; nodes in AWS Nitro Enclaves
by default; key shares backed up as encrypted fragments that a custodian quorum can restore; one global key for all host
chains) come from [W] docs.zama.org KMS page. The 13-peer list and `nitroEnclave: enabled` also appear in the example
testnet values [C] `mpc-operator` `testnet/helm-values/kms-core.yaml`. The live Sepolia party set and threshold [U].

## 4. Findings

Severity is for activation readiness. Nothing is live, so none of these is an incident.

**PT-01 Medium. Fee-recipient residual (R-4) is missing from user copy, and the router NatSpec overstates it.**
`P13_MODE_FHE_PROTECTS_2` says the fee recipient decrypts "fee totals", and `CT_NP_DECRYPTORS` omits the fee recipient.
Router NatSpec l.26-28 says the recipient "never gets decrypt rights on a single payment's fee". When an epoch has
one payment, the total is that fee and fixes `t` within 400 base units (spec R-4, CT-03; IMPLEMENTATION §2 states it).
The count N is public, so a minimum-count flush rule needs no encrypted counter. Payments of known amount, including
silent-zero payments that cost only gas, still defeat any count rule (n-1). Recommendation: state R-4 in the consent copy.
Record that only a passive fee recipient is helped by aggregation.

**PT-02 Medium. A fee-recipient unwrap makes R-4 public.** `finalizeUnwrap` emits the cleartext [S:
`ERC7984ERC20Wrapper.sol:134`]. Unwrapping a flushed epoch sum publishes the epoch's fee total, and with N = 1 a
single payment's amount. Unwrapping the whole balance publishes cumulative volume. Recommendation: an operating rule for
the fee-recipient key (never unwrap a flushed handle directly; unwrap round amounts across many epochs), stated in the
fee-recipient runbook and disclosed.

**PT-03 Medium. Wrap and unwrap arithmetic reveals payment amounts; the copy states only that wrap and unwrap
amounts are public.** A stealth address normally receives one payment. Unwrapping it, or any part of it, publishes the
net or a lower bound on it. A payer who wraps W, pays and unwraps the remainder R reveals `W - R` when there is no other
activity. `CT_WRAP_EQUALS_GROSS` covers one case only; `CT_UNWRAP_PUBLIC` does not say an unwrap from a stealth address
shows that payment's amount. Recommendation: add that sentence; prefer `confidentialTransfer` sweeps (spec 6.6).

**PT-04 Medium. Any current decryptor can publish an amount verifiably or extend access, and a grant names the grantee
publicly.** The payer is persistently allowed on `t` and `netSent`; the seller on `netSent`. Either can call
`token.requestDiscloseEncryptedAmount` [S: `ERC7984.sol:196-206`] or `ACL.allowForDecryption` directly [S:
`ACL.sol:209-228`; `isAllowed` l.441-443 includes persisted pairs, no contract-caller check]. Either can then publish a
KMS-signed cleartext (`discloseEncryptedAmount`, l.214-225), or call `ACL.allow(handle, X)` (l.191-201), which emits
`Allowed(..., X, handle)`. So "Only addresses the token grants access" (`P13_MODE_FHE_PROTECTS_2`) is overstated. The
router also grants the payer (router l.210), and the decryptor set is open-ended. Not executed [U: no test was written].

**PT-05 Medium. The decrypt-request audience is wider than the copy says.** `CT_NP_DECRYPT_METADATA` names only "a
hosted relayer". The app RPC sees `persistAllowed(handle, stealth)` from the seller's IP. The relayer forwards to the
Gateway rollup, where Zama says operations are recorded as events read by the KMS nodes [W]. The exact Gateway
event fields were not read [U]. Treat (stealth address, handle, time) as visible to RPC, relayer, KMS operators and
possibly anyone reading the Gateway chain. Recommendation: widen the copy, and treat Gateway publicity as a gate to
verify before activation.

**PT-06 Medium (new). Tag-and-watch linkage through forced decryption.** Anyone who knows a seller's meta-address can
derive a stealth address, call `setOperator` and `payConfidential` with no balance (silent zero transfer) and announce
it. The result passes `verifyPaymentProvenance`: router event and token transfer are both present [S: `payment.ts`].
The seller cannot tell it from a real payment before decrypting (CT-PAY-6). So the seller decrypts, and the attacker,
colluding with the relayer, the RPC or a Gateway reader, sees the planted stealth address in the request stream. That
gives the seller's IP and session, and the requests next to it in the FIFO queue link the seller's other stealth
addresses. Cost: gas for two transactions. CT-05 covers the spam and denial-of-service side only. Mitigations to
evaluate (not implemented): per-job transport isolation (process-level, DEVIATIONS 5), shuffling the queue, decrypting
only after an off-chain payer notice tied to an open invoice, and rate-limiting decrypts of unsolicited payments.

**PT-07 Low (resolves spec Q1). ACL grants and the full op graph are public events in the pinned host contracts.**
`ACL.allow` emits `Allowed(caller, account, handle)` [S: `ACLEvents.sol`, `ACL.sol:200`]. The executor emits every
operation with its plaintext scalar operand (`FheDiv ... rhs=bytes32(400)`) and `VerifyInput` with `userAddress` and the
full `inputProof` [S: `FHEEvents.sol:7-36`, `FHEVMExecutor.sol:241, 727`]. Consequence for D5: a plaintext fee rate
used inside the contract is public even if it is not in calldata. `CT_NP_ACL_PUBLIC` ("should be assumed public") can
say "is public" once the live Sepolia executor and ACL are checked [U].

**PT-08 Low. Plaintext amount outside the chain: invoice links and receipts.** `CT_HIDES_AMOUNT_ONLY` says "Visible to
you, the seller and the encryption operator if it misbehaves". It omits invoice-link holders (amount in the invoice,
ADR-0005 bearer link) and receipt holders (`receipts.ts:20-35`: amount, txHash, stealth address). Recommendation: add
"and anyone who has the invoice link or a receipt".

**PT-09 Low. Long-term and hidden trust roots are not in the copy.** The FHE key is global and ciphertexts persist, so a
future threshold compromise, a custodian-quorum restore by bad actors or an enclave break exposes all past amounts
retroactively [W]. `PRIVACY_MODES.md` "Who else you rely on" omits the Gateway rollup operator, AWS Nitro (hardware root)
and the KMS backup custodians. A coprocessor-majority integrity failure can turn into a confidentiality failure when a
handle is later publicly decrypted [U: reasoning only, not shown in source].

**PT-10 Low. SDK permit defaults.** GhostPay does not pass `permitTTL` (default 30 days) or `transportKeyPairTTL`
(default 30 days) [S: `base-signer-ClrhHzbm.js`; `zama-sdk.ts` `createConfig` call]. Each permit names the token
contract and is sent to the relayer and (per PT-05) the Gateway. Because the transport private key stays in memory and
dies with the session, a replayed permit returns shares nobody can open. Defense in depth: set `permitTTL: 1`.

**PT-11 Low. Browser storage metadata.** Record envelopes are not padded: their length shows the plaintext length and so
the magnitude (digit count) of gross, fee and net to a storage reader without the key. Record ids, revisions and counts
are in the clear [S: `store.ts`]. Recommendation: pad the sealed plaintext to fixed buckets.

**PT-12 Info. Client fingerprints.** The deadline offset, the operator-window offset (at most 900 s), the buffer value,
the two-transaction pattern and the unconditional `zama-sdk-name`/`zama-sdk-version` headers [D: `SDK_NETWORK_TRUST.md`
section 3] mark the GhostPay CT-1 client. Router use is already public, so this narrows nothing beyond the CT-1 user set.

**PT-13 Info. Wallet is blind to the amount.** The wallet sees a handle and proof, not the gross. With an uncapped
15-minute operator approval, a compromised frontend can encrypt any amount up to the payer's balance. The review
screen cannot derive the amount from calldata; the payer trusts the app (spec R-3, CT-04).

**PT-14 Info. `DecryptScheduler` summary sentence.** It says the scheduler works "so a hosted relayer cannot correlate many
stealth addresses by timing bursts" [S: `decrypt.ts:62-68`]. Its own `@security` note correctly says IP linkage
remains. Recommendation: lead with the limit.

## 5. Claims check (PRIVACY_MODES.md, `src/copy.ts`, `future/p13/copy.ts`, router NatSpec)

| Claim (key or location) | Verdict | Evidence / suggested change |
|---|---|---|
| Modes table: amount "Encrypted for supported tokens; wrap and unwrap amounts are public" | accurate, incomplete | PT-02, PT-03 |
| Modes table: "Addresses and time: Public" | accurate | section 1 |
| Modes table: "Who else you rely on" | incomplete | PT-09: Gateway rollup, AWS Nitro, custodians; fee recipient as decryptor |
| `P13_MODE_FHE_SUMMARY` | accurate | |
| `P13_MODE_FHE_PROTECTS_1` "The public cannot read the amount ... Only a reference (handle) is on-chain" | accurate under the trust model, conditional | the `inputProof` holds handles and signatures only [D: SETTLEMENT-VERIFICATION R1]; PT-02, PT-03, PT-04 are exceptions |
| `P13_MODE_FHE_PROTECTS_2` "Only addresses the token grants access ... for fee totals, the fee recipient" | **overstated** | PT-01, PT-04; the KMS sentence is accurate |
| `P13_MODE_FHE_PUBLIC_1..3` | accurate | PT-07 strengthens PUBLIC_3 ("every computation step" could be added) |
| `P13_MODE_FHE_TECH_1..3` | accurate | TECH_3 matches SETTLEMENT-VERIFICATION R1 |
| `P13_MODE_FHE_PARTIES_1` (coprocessor honest majority) | accurate for integrity | |
| `P13_MODE_FHE_PARTIES_2` (KMS decrypts for you) | accurate, incomplete | KMS nodes see who decrypts which handle (PT-05) |
| `P13_MODE_FHE_PARTIES_3` (relayer data) | accurate, incomplete | omits signature, token, permit window, onward Gateway/KMS audience, payer-IP-to-transaction link |
| `P13_MODE_FHE_PARTIES_4..6` | accurate | `ACL.sol` owner functions (`blockAccount`, pause) |
| `P13_MODE_FHE_RECOVERY_1..4` | accurate | 2.8 |
| `P13_MODE_FHE_FEES_1` / `P13_NO_FEE_ADDON` "0.25% of the gross amount" | accurate for CT-1 | `floor(t/400)`, fee 0 below 400 units, basis is the transferred `t`; false under D5 (section 6) |
| `P13_MODE_FHE_DETAIL_2` (silent zero) | accurate | `ERC7984.sol:306` |
| `P13_MODE_FHE_DETAIL_5` (approval of at most 15 minutes) | accurate for the GhostPay client | client-enforced only (CT-04); the amount is uncapped |
| `CT_HIDES_AMOUNT_ONLY` | accurate, incomplete | PT-01, PT-08 |
| `CT_NP_EDGES_PUBLIC` "hides how much, not who or when" | accurate | |
| `CT_NP_DECRYPTORS` | incomplete | PT-01, PT-04 |
| `CT_NP_DECRYPT_METADATA` "a hosted relayer" | **understated audience** | PT-05 |
| `CT_NP_ACL_PUBLIC` | accurate | PT-07 |
| `CT_UNWRAP_PUBLIC` | accurate, incomplete | PT-03 |
| `CT_TRUST_ZAMA`, `CT_NP_OPERATOR_TRUST` | accurate | PT-09 retroactivity not stated |
| `CT_NP_ZERO_TRANSFER`, `CT_NP_GAS_FUNDING_LINK`, `CT_NP_SUPPLY_LEAK` | accurate | |
| Router NatSpec l.19-22 (what is and is not hidden) | accurate | |
| Router NatSpec l.26-28 "never gets decrypt rights on a single payment's fee" | **overstated** | PT-01 |
| `DecryptScheduler` class summary | **overstated in its first sentence**, corrected by its `@security` note | PT-14 |

No copy line uses a forbidden word (anonymous, unlinkable, private, audited, deployed, mainnet-ready, verified seller);
`findForbiddenWording` enforces this on every key [S: `copy.ts`]. The gaps above are omissions and overstated scope,
not banned words.

## 6. Owner fee policy D5: compatibility and leakage (analysis only)

D5 (quoted in SETTLEMENT-VERIFICATION §2 from the #866 snapshot): randomized fee from 0.0900% to 0.3199% with four
decimal places of percentage precision, borne by sender or recipient, disclosed and locked at authorization, and the
fee must itself be confidential. As integers: `r` in ppm, `900 <= r <= 3199` (2300 values), `fee = floor(t·r/10^6)`.
For `r = 2500` this equals today's `floor(t/400)` exactly. CT-1 cannot enforce D5: the divisor is the constant 400
(SETTLEMENT-VERIFICATION §8 B1).

### 6.1 Arithmetic limits in fhEVM

- Division and remainder take a **plaintext divisor only**: `fheDiv` reverts `IsNotScalar` for an encrypted right
  operand [S: `FHEVMExecutor.sol:230-231`; C: `fhevm-solidity/docs/references/functions.md:128,134`]. So the rate must
  be a numerator over the public denominator `10^6`, never a divisor such as `10^6/r`.
- Encrypted integer arithmetic wraps on overflow without reverting [C: `fhevm-solidity/docs/smart_contracts/types.md:12`,
  older docs revision; same wrapping in `tfhe::FheUint64`].
- Naive `FHE.mul(t, r)` on `euint64` wraps once `t > floor((2^64-1)/3199) = 5,766,409,526,011,113` base units
  (about 5.77e9 whole tokens at 6 decimals, below the `euint64` ceiling of about 1.84e13 tokens) [A]. The result
  is a silent undercharge, not a revert.
- Exact options [A; S: `native/tfhe-arith/src/feepolicy.rs`; D: SETTLEMENT-VERIFICATION B1]:
  split form `(t div D)·r + floor((t mod D)·r / D)` with `D = 10^6`, where `(t div D)·r <= 59,011,134,291,795,091 < 2^64`
  and `(t mod D)·r <= 3,198,996,801 < 2^32`: exact for every `u64` `t`, at the cost of 2 divisions, 1 remainder,
  2 multiplications and 1 addition instead of 1 division. Or a `euint128` path (`t·r < 2^76`), then a scalar division
  and a cast back. Its HCU cost is higher per operation [U: not measured]. CT-C-9 / CT-11 (HCU margin) stay open either way.
- Sender-pays needs `t + fee` with an overflow-checked add (`FHESafeMath.tryAdd`), or the debit silently becomes 0.
  SETTLEMENT-VERIFICATION §2.1 gives the largest sender-pays amount per rate.

### 6.2 Rate in plaintext (B1 as proposed: bounded `ratePpm` parameter, emitted in the payment event)

- Public learns the rate of every payment (calldata, router event and the executor's `FheMul`/`FheDiv` scalar operand,
  PT-07). The rate alone reveals nothing about `t` if it is drawn independently of the amount.
- **Linkage risk (new).** If the rate is fixed before payment in an object that travels with the invoice (B1 proposes
  fee terms inside the seller-signed confidential terms), anyone holding the invoice link can pick the on-chain
  payment(s) with that rate: about `log2(2300) = 11.17` bits, which together with timing is usually unique [A]. Today an
  invoice-link holder cannot pick out the paying transaction from chain data (no invoice id on-chain, amount hidden).
  Rule to keep that property: draw the rate on the payer device after the invoice is shared, as §2.2 does. Keep it out
  of any object that travels with the invoice link. Otherwise disclose the linkage.
- Enforcement: a payer-sampled plaintext rate is grindable (§2.2, B1). An on-chain plaintext random (`prevrandao`) is
  public, and the submitter or proposer can bias it. Neither changes amount privacy; both change fee economics.
- Fee recipient view with one payment per epoch: `t` within `10^6/r` base units, 313 (r = 3199) to 1111 (r = 900),
  against 400 today [A]. No material change to R-4.

### 6.3 Rate encrypted

- On-chain random (`FHE.randEuint64(upperBound)`): the bound must be a power of two [S: `FHE.sol:8755-8761`,
  `FHEVMExecutor.sol` `_generateRandBounded`], so 2300 values need a reduction (bias negligible from a 64-bit draw)
  or a range of 2048. The seed is public (`keccak256(counter, acl, chainid, blockhash(n-1), timestamp)`, emitted in
  `FheRandBounded`) [S: `FHEVMExecutor.sol:642-646, 867-873`]. Whether the value stays unknown to coprocessors depends
  on how they generate it [U: coprocessor source not read]. A rate generated inside the transaction cannot be disclosed
  and locked at authorization, so it conflicts with D5's wording.
- Payer-supplied encrypted rate (an input with a ZKPoK): it can be disclosed and locked (the payer knows it), but the
  on-chain bound can only be a silent clamp (`FHE.min`/`FHE.max`; no revert on encrypted data), and it is as grindable
  as the plaintext form.
- Leakage: public sees nothing new. The fee recipient's one-payment view widens to
  `t ∈ [sum·10^6/3199, (sum+1)·10^6/900)`, a factor of `3199/900 = 3.55` [A]. Order of magnitude stays visible; with
  several payments it learns a weighted sum with unknown weights. The payer knows `r`. A recipient-pays seller learns it
  from `amount - net`.
- Cost: two ciphertext-by-ciphertext multiplications in the split form (`q·r`, `m·r`) on top of the scalar division and
  remainder. On real TFHE a scalar division by 400 already takes about 10.5 s natively
  [D: `native/tfhe-arith/README.md`]. HCU against the Sepolia limit [U].

### 6.4 Rounding and dust

Floor rounding (CT-1, §2.1): the fee is 0 for `t <= floor((10^6-1)/r)`: 1111 (r = 900), 399 (2500), 312 (3199)
[D: OD-3]. A flushed sum of 0 tells the fee recipient that every payment in the epoch was dust or failed. Per-payment
rounding loss is under 1 base unit. Open owner decisions OD-1..OD-4 (basis, rounding, dust, replace or add) are
economic and do not change the leakage above.

### 6.5 Net assessment

D5 is compatible with amount confidentiality only through a new immutable router (B1). The randomized rate does not
protect the amount from the public: the public never sees per-payment fees on CT-1. A plaintext rate is the cheaper and
simpler option. Its privacy cost is a public per-payment rate, harmless if drawn on the payer device and kept out of
invoice-bound objects. An encrypted rate buys only a 3.55x blur of the fee recipient's single-payment view at a large
HCU cost, and it fits D5's "disclose and lock at authorization" only when the payer supplies it. R-4 is reduced more
by aggregation rules and a fee-recipient unwrap policy (PT-01, PT-02) than by randomizing the rate. Copy
`P13_NO_FEE_ADDON` and `P13_MODE_FHE_FEES_1` must change with any D5 router (already noted in §2.2).

## 7. Amount hiding is not anonymity

Under CT-1 the payer address, the stealth address, the token, block time, router use, the gas buffer, the
announcement, the ACL grants, the op graph, the payment count per fee epoch, and any later sweep from the stealth
address to a destination all stay public. CT-1 removes amount matching between wrap and unwrap only. Fresh stealth
addresses still reduce address reuse, as in a standard payment, and decryption adds new parties (relayer, Gateway, KMS)
that can link stealth addresses through request metadata (PT-05, PT-06). Any wording that implies more than "the amount
is hidden from the public under Zama's threshold trust" overstates the protection.

## 8. Not verified (and why)

- Live Sepolia host contracts (ACL, executor versions and events): no RPC or network access authorized.
- Gateway contract source and the exact fields of input-verification and decryption events on the Gateway chain:
  `zama-ai/fhevm` clone failed (credential prompt, twice); docs.zama.org pages do not list the fields.
- Live KMS party set and threshold: the 13 nodes and the 9-of-13 example are from Zama's docs and the example Helm
  values, not from the chain.
- Whether `FHE.rand*` values are unknown to coprocessors: coprocessor source not read.
- Which relayer endpoint version (`v2` legacy or `v3`) a 3.7.1 `decryptValues` call uses: permit code builds `version: 1`
  permits, but the call path was not traced end to end.
- PT-04 and PT-06 were established by reading source, not by running a test under the mock.
- HCU of the split-form and `euint128` fee paths; real key and CRS sizes and hosts.
- Hosted relayer log retention.

## 9. Files

- This report: `docs/future/modules/P13-confidential-amounts/research-20261209/PRIVACY_TRUST_AUDIT.md`
- Structured data: `/home/user/research/privacy.json`
