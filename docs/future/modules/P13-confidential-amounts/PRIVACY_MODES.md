# Privacy modes for payment amounts (P13)

**In this build only Standard can be selected.** Confidential amount and Shielded pool are described here for review.
They are not offered. An advanced hybrid FHE + ZK mode is not offered either (see
[ADR-0030](../../../adr/ADR-0030-p13-confidential-amount-modes.md), proposed).

> Test networks and test tokens only. This code has had no independent security review.

The wording below is quoted from
[`packages/confidential-amounts/src/future/p13/copy.ts`](../../../../packages/confidential-amounts/src/future/p13/copy.ts)
(`P13_MODE_*` keys), which is the source of truth, and arranged as
[`modes.ts`](../../../../packages/confidential-amounts/src/future/p13/modes.ts) shows it, verbatim.
If this page and `copy.ts` ever differ, `copy.ts` wins.

Status of the code: the catalogue and its copy are on main as dormant, internal code (`src/future/p13/`, DEVIATIONS
P13-43), not exported from the package entry. The package wording guard refuses the earlier draft's phrase for the amount,
so the copy says "amount ciphertext"; this page follows the copy.

## At a glance

| | Standard payment | Confidential amount (Sepolia test network) | Shielded pool (test pool, not wired into the app) |
|---|---|---|---|
| Amount on-chain | Public | Encrypted for supported tokens; wrap and unwrap amounts are public | Deposit and withdrawn values are public |
| Addresses and time | Public | Public | Depositor, recipient and time are public |
| Who else you rely on | Your RPC provider; a relayer if you use one | Zama coprocessors, the Zama key service (KMS), the Zama relayer, key file hosts, your RPC provider, the owner and pause accounts of the Zama encryption contracts | Relayer (optional), RPC provider, association-set publisher, proving-file host |
| Selectable in this build | **Yes** | No | No |

## How the mode of an invoice is decided

- An invoice with no confidential terms is a standard payment.
- A seller can sign separate confidential terms that name the mode an invoice must be paid in. The terms are tied to
  that one invoice, its chain and the seller's invoice key. The invoice itself is unchanged.
- If terms are present but broken, signed by another key, or made for another invoice or chain, the invoice is refused.
  It is never treated as a standard payment.
- The app pays only in the mode the terms name. It never switches to another mode on its own, in either direction.
- If the named mode cannot run here, the invoice cannot be paid here.

---

## Standard payment

Pays a one-time stealth address, and the amount is public on-chain like any normal payment.

<details>
<summary>Details</summary>

**What is protected**

- Each payment goes to a fresh stealth address, not to one published seller address.
- A signed invoice shows if its details changed after signing. It does not prove who the seller is.

**What stays public**

- The exact amount and the token.
- The payer address, the stealth address, the time and the contracts used.

**Technology**

- Stealth addresses derived from secp256k1 keys, announced on-chain with an ERC-5564 style note.
- Invoices signed with ECDSA on secp256k1.

**External parties**

- Your RPC provider sees the addresses you query and your network address.
- A relayer, if you use one, sees the payment details it submits.

**Recovery depends on**

- Your stealth keys and a rescan of chain data.

**Fees and performance**

- The router keeps 0.25% of the gross amount. Network gas applies.
- No large download is needed.

**If this mode cannot run**

If this mode cannot run, nothing is sent. The app does not switch to another mode on its own.

**Technical details**

- The amount, payer address, stealth address, token and time can be read from any block explorer.
- Finding a payment again needs your stealth keys and a scan of the announcements on-chain.
- Test networks and test tokens only. This code has had no independent security review.

**Availability:** Always on. This is the default for every invoice.

</details>

---

## Confidential amount (Sepolia test network)

Encrypts the amount of supported tokens with Zama fhEVM and ERC-7984 confidential tokens, while addresses and timing
stay public.

**Not offered in this build.** Confidential amount preparation is turned off in this build. The Zama route has no pinned
contract manifest and has only been run against test doubles.

<details>
<summary>Details</summary>

**What is protected**

- The public cannot read the amount of a supported-token payment. Only a reference (handle) is on-chain; the amount
  ciphertext is held by Zama coprocessors.
- Only addresses the token grants access can ask to decrypt it: the payer, the stealth key holder and, for fee totals,
  the fee recipient. The Zama key service could decrypt any amount if enough of its nodes worked together.

**What stays public**

- The payer address, the stealth address, the token, the time and the use of the router.
- Wrap and unwrap amounts, which are normal on-chain values.
- Ciphertext handles, who is allowed to decrypt which value, and the wrapped total supply.

**Technology**

- Zama fhEVM with ERC-7984 confidential tokens, on the Sepolia test network only.
- Fully homomorphic encryption (TFHE). Amounts are encrypted 64-bit values.
- A zero-knowledge proof of knowledge validates the encrypted input before use. On-chain it is checked as a threshold
  signature attestation by Zama coprocessors, not as a proof the contract verifies.

**External parties**

- Zama coprocessors compute on the encrypted values. Results are valid only while an honest majority of them behaves.
- The Zama threshold key-management service (KMS) decrypts values for you.
- The Zama relayer, run by Zama, receives your payer address, the router address and the amount ciphertext when you pay.
  It receives your stealth address and the handle when you reveal an amount, and the handle when you unwrap. It also
  sees your network address. *(`P13_MODE_FHE_PARTIES_3`.)*
- The hosts that serve the encryption key can see that your device downloaded it.
- Your RPC provider sees the addresses you query and your network address.
- The owner and pause accounts of the Zama encryption contracts can pause them, block an address, upgrade them and
  change the decryption signers. While they are paused, confidential payments and unwraps fail.

**Recovery depends on**

- Your stealth keys and a rescan of chain data find the payments again.
- Reading an amount again needs a live Zama decryption service.
- Unwrapping back to the normal token needs a proof from a live Zama decryption service. If it stops, your funds stay
  in the confidential token.
- Saved records open only with your local record key.

**Fees and performance**

- The router keeps 0.25% of the gross amount. This mode adds no extra GhostPay fee.
- The first use downloads encryption key files of about 50 MB.
- Network gas applies.

**If this mode cannot run**

This mode is off in this build. An invoice that asks for it cannot be paid here, and the app does not switch to a
standard payment, because that would make the amount public.

**Technical details**

- The gross amount must fit in 64 bits and in the exact wrapper rate of the token.
- A payment can silently transfer 0 if the payer balance was too low. Only decrypting the received amount confirms
  payment.
- The owner of the input verifier contract can change its signer set.
- Wrapping into the confidential token and unwrapping out of it are normal transactions with public amounts.
- Paying approves the router to move your confidential balance for a short, capped time of at most 15 minutes. The
  approval then ends on its own.
- Test networks and test tokens only. This code has had no independent security review.

**What is proven and what is not** (from the
[research notes](HYBRID_FHE_ZK_RESEARCH_20261203.md#2-what-is-proven-what-is-attested-what-is-not-provided)):
the input proof is checked by Zama's coprocessors, and the chain sees only their signatures. Decryption results are
signed by the Zama key service, not proven. Calculations on amount ciphertexts are not proven; they rely on an honest
majority of coprocessors. The input proof is part of how this mode works. It is not a separate, stronger mode.

</details>

---

## Shielded pool (test pool, not wired into the app)

Deposits into a shielded test pool and withdraws with a zero-knowledge proof, so a withdrawal is hidden among the
deposits of a small test crowd, and timing and matching amounts can narrow it.

**Not offered in this build.** The shielded pool is dormant: no app screen uses it and no live contract is pinned in
this build.

<details>
<summary>Details</summary>

**What is protected**

- The link between a deposit and a later withdrawal is hidden among the deposits of a small test crowd.

**What stays public**

- Deposit value and depositor address.
- Withdrawn value, recipient, relayer and relayer fee.
- Timing and the gas payer. Matching deposit and withdrawal values can narrow the crowd further.

**Technology**

- Groth16 proofs over BN254, with circuits written in circom 2.2.3 and proofs made by snarkjs 0.7.6.
- Circuits forked from 0xbow privacy-pools-core, with extra checks.
- The proofs establish the validity of shielded settlement state transitions: a withdrawal spends a note that is in the
  pool state.

**External parties**

- An optional relayer submits withdrawals and sees the recipient, value, fee and your network address.
- Your RPC provider sees the addresses you query and your network address.
- The association-set publisher is trusted to separate deposits and can exclude deposits or fall behind.
- The host that serves the proving files sees the requests for them.

**Recovery depends on**

- Your seed and your note backup. Notes are rebuilt from the seed and chain events.
- Without the seed, notes cannot be rebuilt and funds in the pool cannot be withdrawn.

**Fees and performance**

- A relayer fee applies if you use a relayer. Network gas applies.
- Proofs are made on your device. Browser time and memory on real devices have not been measured.

**If this mode cannot run**

This mode is dormant. An invoice that asks for it cannot be paid here, and the app does not switch to a standard
payment, because that would make the amount public.

**Technical details**

- The setup is an insecure development ceremony. Its secret values are public, so proofs can be forged. Do not use it
  for value.
- Notes have no fixed denomination. A withdrawal can be partial and returns a change note.
- Mainnets are refused. It runs on a local chain, Sepolia or Base Sepolia only.
- No app screen uses this mode and no live contract for it is pinned.
- Test networks and test tokens only. This code has had no independent security review.

</details>

---

## Advanced hybrid FHE + ZK

**Not offered.** No established, reviewed construction combines amount ciphertexts (FHE) with zero-knowledge shielded
settlement in a way that adds a checked guarantee beyond the two modes above. Joining them would need a public
decryption (which reveals the amount), new cryptography or a new contract. See
[ADR-0030](../../../adr/ADR-0030-p13-confidential-amount-modes.md) for the decision and what would change it.
