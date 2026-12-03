# Decision note: per-invoice and per-chain key derivation (`derive.ts`)

Status: implemented for the testnet proof of concept. **Not reviewed by a cryptographer.** This item is for the owner and a cryptographer to decide before any wiring (lead review M3, 2026-12-03).

## Context

MH-ID-1 (per-invoice keys) and MH-ID-2 (per-chain keys) need deterministic stealth key sets and invoice signers derived from one seed. ADR-0004 allows no crypto library beyond noble and viem. ADR-0001 says a scheme-1 derivation change needs a new scheme id and test vectors.

## Decision

`deriveInvoiceKeys(seed, index, {chainId, signerMode})` does not touch any curve code itself:

1. It builds a byte stream from HKDF-SHA256. Block `j` is `HKDF(seed, salt = none, info = label || 0x00 || role || 0x00 || chainPart || indexPart || u32be(j), 32 bytes)`.
   - `label` is `ghostpay/mh/id/v1`, or `ghostpay/mh/chain/v1` when a chain is given.
   - `role` is `stealth` or `signer`.
   - `chainPart` and `indexPart` each carry a flag byte, 0 when absent, or 1 followed by a u32be value.
2. It passes that stream to `@ghostpay/core-crypto` `generateKeySet` through its `RandomSource` hook. core-crypto's own rejection sampler takes 32 bytes per scalar and rejects values outside [1, n).

## Consequence and risk

- The derived keys depend on how core-crypto consumes its `RandomSource`. The core-crypto README presents that hook for tests.
  - If core-crypto changes its sampling (bytes per draw, endianness, rejection rule, the order of the spend and view draws), every derived key changes silently, and funds sent to earlier meta-addresses can no longer be found.
  - Mitigation: `src/derive.kat.test.ts` pins known-answer vectors. They cover four stealth key sets (chains none, 11155111 and 84532; indices 0, 7 and 2^32-1) and the signer in all three modes.
  - The vectors come from an **independent reference implementation** in that test file (raw `@noble/hashes` HKDF plus `@noble/curves` secp256k1, without core-crypto). A property test checks 60 random seeds, chains and indices against the same reference.
  - Any sampling change fails CI.
- Before wiring, a cryptographer should review:
  - the domain separation;
  - the absence of a salt;
  - the seed-length floor of 32 bytes;
  - whether to derive the scalars directly rather than through the test hook.
  
  Moving to direct scalar derivation would be a new derivation version with new vectors.
- Linkability is the same as in the catalogue. `long-lived` signers link every invoice. `per-invoice` signers break buyers' pinned-signer trust.
