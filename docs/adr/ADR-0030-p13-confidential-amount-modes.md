# ADR-0030 P13 confidential amount modes

Status: **Proposed (2026-12-03; updated 2026-12-09 for the port onto main).** Needs the owner's acceptance. Until it is accepted, P13 stays dormant, nothing here
enables a mode, and the owner decisions D1-D8 in
[`IMPLEMENTATION.md`](../future/modules/P13-confidential-amounts/IMPLEMENTATION.md) section 8 remain open.

## Context

P13 (confidential amounts) is a dormant module in `packages/confidential-amounts`. Three ways of paying are on the
table:

- **standard**: the existing stealth-address payment; the amount is public on-chain.
- **confidential-fhe** (CT-1): Zama fhEVM with ERC-7984 confidential tokens on Sepolia; the amount is encrypted,
  addresses and timing stay public.
- **shielded-zk**: the GhostPay Groth16 test pool (`packages/pool-*`); hides the link between a deposit and a withdrawal
  among a small test crowd; amounts at deposit and withdrawal are public. Dormant, insecure development ceremony.

The question was whether to (a) complete CT-1 with its native ZK input proofs, (b) add verifiable FHE (proofs of correct
FHE computation), or (c) add a fourth hybrid FHE + ZK mode. The research, with source-pinned evidence, is in
[`HYBRID_FHE_ZK_RESEARCH_20261203.md`](../future/modules/P13-confidential-amounts/HYBRID_FHE_ZK_RESEARCH_20261203.md).
The facts that drive this decision:

- In fhEVM the ZKPoK on an encrypted input is checked off-chain by the coprocessors. On-chain, `FHE.fromExternal` checks
  an EIP-712 threshold signature attestation by those coprocessors (`InputVerifier.verifyInput`, `@fhevm/host-contracts`
  0.10.0 `InputVerifier.sol:239-328`). The ZKPoK itself never reaches the chain or GhostPay.
- Decryption results are KMS threshold-signed and checked as signatures (`KMSVerifier.sol:190-232`).
- Computation correctness is not proven. It rests on an honest majority of coprocessors.
- No verifiable-FHE scheme proves fhEVM's TFHE parameters, none has an independent audit, and none can run in a static
  browser client: the prover would have to be the coprocessors.
- No established, reviewed construction combines FHE with ZK shielded settlement on an EVM chain. Joining CT-1 to the
  pool needs a public decryption (reveals the amount), new cryptography, or a new contract.

Scope limits: the owner's stop-work of 2026-11-25 ([`docs/ai/STOP_WORK_20261125.md`](../ai/STOP_WORK_20261125.md)),
[`docs/product/PRIVACY_PAYMENT_BETA.md`](../product/PRIVACY_PAYMENT_BETA.md) (advanced privacy does not authorize
automatic activation), and the P13 claim (no contract, circuit or new cryptography).

## Decision (proposed)

1. **FHE first.** Complete CT-1 with its native ZK input proofs. The input proof is part of CT-1, not an extra
   guarantee: it is not marketed as a separate or stronger mode. Copy says what it is: a ZKPoK that the coprocessors
   check, seen on-chain as a threshold signature attestation (`P13_MODE_FHE_TECH_3`).
2. **Verifiable FHE: no-go for this phase.** No candidate proves fhEVM's parameters, has maintained code with an
   independent audit, or fits a static browser client without a Zama protocol change.
3. **Distinct hybrid FHE + ZK mode: no-go.** Keep exactly three modes: `standard`, `confidential-fhe`, `shielded-zk`.
   Revisit only on a trigger below.
4. **Mode binding.** Seller-signed confidential terms (`ghostpay.confidential-terms/v1`, domain
   `GhostPay/confidential-terms/v1\n`, bound by `invoiceDigest`, chain and signer key; `src/future/p13/terms.ts`) bind
   the mode to the invoice. The invoice format is unchanged. Present terms cannot be altered or moved to another
   invoice, chain or signer; present terms that fail are refused, never read as standard; a payer never settles in a
   mode other than the bound one (`assertSettlementMode`, which also re-checks availability itself). **Limit:** the
   signed invoice does not commit to the terms existing, so terms removed in transit make the invoice standard, and if
   a seller signs two sets of terms for one invoice, whoever forwards it chooses. Closing this needs an invoice field
   the seller's signature covers (owner decision D3); it is activation gate 11. Until then the property is "no
   downgrade of terms that are present", not "the mode is bound to the signed invoice". Unavailable modes are not
   shown in the shipped beta (`selectableModes` returns `standard` only; no gate value can widen it).
5. **No contract, circuit or new cryptography.** P13 stays dormant: not exported to any app, settlement refused in
   every configuration, testnet only.

## Revisit triggers (decisions 2 and 3)

Each needs independent, source-pinned evidence and a new ADR with a threat model, acceptance matrix and an explicit
owner approval request:

- An open-licence verifiable-FHE or ZK-over-TFHE construction, with a published independent audit, that proves the
  fhEVM ciphertext format and parameters and works with the Zama KMS.
- Zama ships and documents proofs of correct FHE execution (or a public ZKPoK/CRS ceremony transcript) with a checkable
  verifier, as a supported protocol feature.
- Practical browser cost, measured on real devices (time, memory, download size), within GhostPay's CSP and egress
  rules.
- Compatible asset accounting and recovery: no public decryption to move value, no new custody contract, recovery that
  does not depend on a new prover's liveness.
- A licence compatible with GhostPay's use, decided by the owner (D7).

## Alternatives considered

| Option | Outcome | Reason |
|---|---|---|
| Complete CT-1 with its native input proofs | **Chosen** | Uses the protocol as designed; no new cryptography; honest about what is attested |
| Market CT-1 plus its ZKPoK as a separate "FHE + ZK" mode | Rejected | The ZKPoK is mandatory in CT-1 and adds no guarantee beyond it; a separate mode would overstate protection |
| Adopt a verifiable-FHE scheme for computation integrity | Rejected (no-go) | Parameter mismatch, prototypes only, no independent audit, prover must be the coprocessors, no protocol hook |
| Build a ZK bridge between CT-1 ciphertexts and pool commitments | Rejected | New cryptography and a new contract; both forbidden in this phase |
| Move CT-1 value into the pool by public unwrap | Rejected | Reveals the amount; adds no guarantee |
| Use eERC (ElGamal + Groth16) as the hybrid | Rejected | Avalanche-only licence, sender and receiver public, an auditor key decrypts all amounts, new token |
| Switch to another FHE stack (Fhenix CoFHE, Inco) | Out of scope | Same class as CT-1 (no validity proof) or TEE trust; not a hybrid |
| Put the mode in a new invoice field | Rejected | Invoice v1 and v2 refuse unknown keys; a new field changes `invoiceDigest` and breaks verifiers |
| Fall back to standard when the bound mode is unavailable | Rejected | Would make public an amount the seller asked to keep confidential |
| Show unavailable modes, greyed out, in the shipped beta | Rejected | Invites confusion and implies a capability that is not there |

## Consequences

- Users see one selectable mode (standard) in this build. The other two are documented for review in
  [`PRIVACY_MODES.md`](../future/modules/P13-confidential-amounts/PRIVACY_MODES.md), not offered.
- An invoice whose signed terms require `confidential-fhe` or `shielded-zk` cannot be paid in this build. That is
  intended: refusing is safer than making the amount public.
- CT-1 confidentiality keeps depending on the Zama KMS (threshold), the coprocessors (honest majority), the relayer
  (receives the payer address, router address and amount ciphertext when paying, and the stealth address and handle
  when revealing or unwrapping, each with the network address) and the FHE key delivery (K-1: the verified-key path,
  `loadVerifiedFheKey` and `ZamaRelayerPins`, is on main; `CT1_FHE_KEY_PINS` holds no reviewed pin values for Sepolia
  yet).
- CT-1 availability and control depend on Zama: unwrapping to the normal token needs a live KMS decryption proof, and
  the host contracts can be paused, can block addresses and can be upgraded. While they are paused, confidential
  payments and unwraps fail.
- Computation correctness and decryption correctness stay attested, not proven. Copy and docs must not say otherwise.
- The research is preserved; revisiting needs a trigger and a new ADR, not a code switch.

## Gates before activation

None of these is met. Activation of any non-standard mode needs all of them (gate 12 only for `shielded-zk`) and a
separate owner decision.

| Gate | State | Evidence or owner action |
|---|---|---|
| 1. Independent professional cryptographic review (CT-1 evidence handling, signed terms, key pinning) | Open | Owner: reviewer and scope (D8) |
| 2. Independent contract audit: `GhostPayConfidentialRouter` and OpenZeppelin Confidential Contracts 0.5.3 | Open | OZ's v0.5 diff audit covers `release-v0.5`; no separate audit of 0.5.1 to 0.5.3 was found |
| 3. Live qualification on Sepolia with pinned code hashes and FHE key/CRS pins; live signer counts, thresholds and `KMSVerifier` version | Open | Needs a separately authorized testnet phase; manifest `codeHashes` are `null` today |
| 4. Hardhat suite on solc 0.8.28, the R-1 empty-proof replay test, and the on-chain differential corpus | Blocked | Not run (solc 0.8.28 was not available); `DEVIATIONS.md` P13-49 |
| 5. Owner decisions D1-D8 | Open | `IMPLEMENTATION.md` section 8 |
| 6. Licensing: Zama BSD-3-Clause-Clear plus commercial patent licence | Open | D7 |
| 7. Browser constraints: CSP `worker-src 'self' blob:` for the SDK worker, no COEP on GitHub Pages, about 50 MB key download, the "no new egress" acceptance line | Open | Owner and web maintainers |
| 8. Key roles (P06) and vault/backup integration (P05, D6) | Open | P06 is a dormant package; P05 is a spec |
| 9. Browser matrix: Firefox, WebKit, mobile | Open | Only Chromium evidence exists |
| 10. No mainnet | Standing | Mainnet chain ids are refused in code |
| 11. The signed invoice commits to the mode or the terms digest, so removing terms in transit is detected; one set of terms per invoice | Open | Owner decision D3 (invoice-schema field); phase E finding E2-protocol-1 |
| 12. `shielded-zk` only: a multi-party trusted setup with a public transcript replacing the insecure development ceremony; an independent audit of the pool contracts, circuits and association-set publisher; its own ADR | Open | `P13_MODE_ZK_DETAIL_1`; `packages/pool-contracts` |

## Status in code (port onto main, `9e225cbd9`)

This ADR was first written on the earlier branch (`nodata/friendly-hamilton-of2le4`, kept at ref
`backup/p13-phaseF-20261203`, last commit `5cba3062`). After main moved on, the fixes were ported onto main's own
design (verified FHE key, fence and relayer pins). The names below are those on the ported tree; the earlier
`zama-proof.ts` no longer exists.

- `src/future/p13/modes.ts`: three modes, `selectableModes` (returns `standard` only for any input).
- `src/future/p13/terms.ts`: signed terms, binding, `assertSettlementMode`. Both modules are internal; `src/index.ts`
  does not export them (main's P13-1 boundary test).
- `src/backends/zama-artifacts.ts`: structural CT-1 evidence checks (`assertSdkHandle`, `assertInputEvidence`,
  `assertDecryptionProof`, `assertUint64`), applied in `src/backends/zama.ts` (`ZamaBackend`) and in the
  qualification port (`src/qualification/composition.ts`). Mismatches are `RESPONSE_INVALID`, or `INVALID_INPUT` for a
  caller-supplied handle.
- `assertProofBytes` in `src/calldata.ts`: non-empty whole-byte hex, at most 64 KiB, for `payConfidential` and
  `finalizeUnwrap`.
- `src/backends/zama-sdk.ts`: encrypt fails closed (`ARTIFACT_UNPINNED`) off the local chain without a verified key;
  key metadata must match chain and relayer; the SDK chain preset is compared with the manifest at open
  (`MANIFEST_MISMATCH`); the key in use is read back before the first encrypt; decrypt sessions carry no key.
- `src/future/p13/store.ts`: one transaction hash settles at most one record, with salted claim keys.

Recorded in `packages/confidential-amounts/DEVIATIONS.md` items P13-33 onward (P13-32 belongs to open PR #888).
Qualification record for the port:
[`QUALIFICATION_20261209.md`](../future/modules/P13-confidential-amounts/QUALIFICATION_20261209.md). Earlier record
(measured on the earlier branch, not on main): `QUALIFICATION_20261203.md` is not carried over; the ref above keeps it.
