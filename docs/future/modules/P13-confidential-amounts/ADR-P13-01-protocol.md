# ADR-P13-01 Settlement protocol for confidential amounts (D1)

Status: Accepted as a **research lane only**, owner decision D1, 2026-12-06 (stated in the working session). P13
remains default off, experimental, unaudited and testnet-only. This ADR activates nothing and authorizes no
dependency, deployment, real funds or user-facing claim. It stays in the module folder so it cannot collide with
edits to the shared `docs/adr/ADR-LOG.md`; the owner may add an index entry there.

## Context

P13 needs one settlement protocol before manifests can be pinned and the real-SDK adapter qualified
(`IMPLEMENTATION.md` section 5, `P13-07-QUALIFICATION.md` A01). Candidates and evidence are in
`docs/remote/privacy-specs/confidential-tokens.md` (research dated 2026-10-21; versions there were not re-checked
for this ADR).

| Option | Position |
|---|---|
| CT-1: Zama fhEVM plus ERC-7984 on Ethereum Sepolia | Only option where a draft ERC, an audited-claim library, a maintained client SDK and a no-key testnet coincide on a GhostPay chain. |
| CT-2 Fhenix CoFHE, CT-3 Inco Lightning | Real coprocessors on Base Sepolia, but no verified ERC-7984 implementation. Need a spike. Inco's contracts are BUSL-1.1. |
| CT-4 Aztec | Own L2, "Alpha" network. Watch only. |
| Shielded pool | Already a separate track (pool packages). Hides notes, not amounts inside a transparent token. Not a P13 backend. |
| None | Current default. |

## Decision

1. **CT-1 is the P13 research lane.** CT-M (cleartext mock) is the local and CI double. It gives no privacy and is
   never shown as a production option.
2. **"None" remains the default state.** CT-1 stays behind the existing gate. No `apps/web` import.
3. Related accepted decisions: one testnet wrapped asset (D2), direct Zama relayer behind explicit consent (D4),
   fees in the clear (D5), record key under the profile key and in the vault backup (D6), research and testnet use
   only (D7). See `OWNER-DECISIONS.md`.
4. CT-2 and CT-3 are not selected. A spike would need its own owner decision.

## What this does and does not protect

Hides *how much*, not *who* or *when*. Normative limits from the research, to appear in any future user copy:
- Payer, stealth address, token, router use, block time and the announcement stay public.
- Wrap and unwrap amounts are public. Wrapping exactly an invoice amount right before paying leaks it.
- Confidentiality rests on Zama's KMS and coprocessor set. Collusion above its threshold decrypts everything
  (threshold parameters not verified in the research).
- The decrypt relayer sees the stealth address, handle, IP and timing. One request covering several stealth addresses
  links them.
- ACL allow-lists are on-chain. A transfer can silently move zero; only the seller's decryption proves receipt.

## Consequences

- Unblocks, in order: manifest code-hash pins from a reviewed source, CT-M local-chain contract tests
  (CT-08/CT-09/CT-10), the `verifyEvidence` adapter, then real-SDK qualification on Sepolia.
- Licensing: Zama code is BSD-3-Clause-Clear with no patent grant. Use is research and testnet only (D7). Refused
  reuse stays refused: OpenFHE C++/WASM runtime, tfhe-rs code, `@zama-fhe/relayer-sdk` (maintenance ended
  2026-11-06). The client path is the successor SDK named in the research, subject to the exact-pin and
  `THIRD_PARTY.md` rules.
- Still required before any testnet run: qualification A01, reviewed pins, the independent review (D8), and a
  separate testnet authorization.
- Reversible: dropping CT-1 leaves the package dormant with no user data affected.
