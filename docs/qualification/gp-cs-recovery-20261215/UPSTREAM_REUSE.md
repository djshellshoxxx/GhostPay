# Upstream code and security-tool assessment

Research date: 2026-12-15. Primary source inspection only. No transaction,
external penetration test or private provider access was performed.

## Faceless Payments

Pinned source: [aliveevie/faceless-payments
`b96ca931bd2355f348967783449467a64d7333b3`](https://github.com/aliveevie/faceless-payments/tree/b96ca931bd2355f348967783449467a64d7333b3).

**Decision: design reference only; no code copied.** The inspected application
uses Solana mainnet-beta, SOL/USD1, React wallet adapters and ShadowWire. That
does not fit this mission's Ethereum-compatible testnet scope. Key/message
signing occurs through wallet callbacks; source inspection cannot establish
the external pool's custody and independent recovery guarantees.

| Question | Evidence and implication |
| --- | --- |
| Privacy mechanism / ZK | App delegates proof generation to ShadowWire WASM; upstream describes Bulletproof range proofs. This is not an independent cryptographic qualification. |
| Precise privacy operation | `PaymentForm.tsx` requests `type: 'external'`. ShadowWire distinguishes internal amount hiding from external amount-visible transfers. Faceless's stronger UI/README claims are not established by that operation. |
| Network | `WalletContext.tsx` defaults to Solana mainnet-beta; no Ethereum testnet rail is implemented. |
| Provider metadata | ShadowWire requests include sender, recipient, amount, token, nonce, proof and commitment. Local proof generation does not by itself hide those fields from the provider. |
| Invoice metadata | `InvoiceContext.tsx` persists invoice metadata in localStorage; `InvoiceCard.tsx` shares amount/recipient/description in query parameters. These patterns should not be imported. |
| Logging / identity | Payment implementation enables debug output and retains payer addresses even where the display labels a payment anonymous. |
| Payment evidence | `src/lib/solana.ts` searches recipient balance changes; it does not establish authenticated invoice binding and the SPL branch does not enforce the requested mint. The UI also contains provider-success paths without a verified transaction signature. |
| Portability | Invoice/review/recovery separation is a useful independent design idea. React/Solana/provider-bound implementation is not a portable GhostPay core. |
| License | Repository metadata reports no detected license, no LICENSE exists in the inspected tree, and package.json supplies no project license. No permission to reuse the application code was established. |
| Maintenance / qualification | Latest returned commit is 2026-01-31; inspected release list is empty, tree has one placeholder test and no CI/audit material. This is a public evidence gap, not proof that private review never occurred. |

Sources at the pinned Faceless revision:
[README](https://github.com/aliveevie/faceless-payments/blob/b96ca931bd2355f348967783449467a64d7333b3/README.md),
[PaymentForm](https://github.com/aliveevie/faceless-payments/blob/b96ca931bd2355f348967783449467a64d7333b3/src/components/PaymentForm.tsx),
[wallet context](https://github.com/aliveevie/faceless-payments/blob/b96ca931bd2355f348967783449467a64d7333b3/src/contexts/WalletContext.tsx),
[invoice context](https://github.com/aliveevie/faceless-payments/blob/b96ca931bd2355f348967783449467a64d7333b3/src/contexts/InvoiceContext.tsx),
[invoice links](https://github.com/aliveevie/faceless-payments/blob/b96ca931bd2355f348967783449467a64d7333b3/src/components/InvoiceCard.tsx),
[verification](https://github.com/aliveevie/faceless-payments/blob/b96ca931bd2355f348967783449467a64d7333b3/src/lib/solana.ts),
[package metadata](https://github.com/aliveevie/faceless-payments/blob/b96ca931bd2355f348967783449467a64d7333b3/package.json).

ShadowWire pinned source:
[`86a3cf81b81457864e478b418a75df3158d74982`](https://github.com/Radrdotfun/ShadowWire/tree/86a3cf81b81457864e478b418a75df3158d74982),
package version 1.1.15.
[README transfer semantics](https://github.com/Radrdotfun/ShadowWire/blob/86a3cf81b81457864e478b418a75df3158d74982/README.md),
[client](https://github.com/Radrdotfun/ShadowWire/blob/86a3cf81b81457864e478b418a75df3158d74982/src/client.ts),
[constants](https://github.com/Radrdotfun/ShadowWire/blob/86a3cf81b81457864e478b418a75df3158d74982/src/constants.ts),
[proof wrappers](https://github.com/Radrdotfun/ShadowWire/blob/86a3cf81b81457864e478b418a75df3158d74982/src/zkProofs.ts).
Its MIT declaration does not license the separate Faceless application. The
inspected SDK supplies WASM and wrappers; underlying proof implementation and
matching audit evidence were not established in that tree.

### Reuse inventory

No upstream code, binary, proof artifact, SDK or contract was imported into the
GhostPay patch. Existing local `Vault`, `SecretBox`, strict parser and locked
cryptographic dependencies are reused. New source is independently written.
Ideas retained: clear invoice/review/recovery separation, truthful per-operation
privacy disclosure, evidence-backed state and independent capability boundaries.

## Trail of Bits

Official source pinned at
[`c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5`](https://github.com/trailofbits/skills/tree/c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5).
Selected security skills were imported separately from product code with
CC-BY-SA-4.0 attribution retained. Original skill text, source hashes and host
adaptation notes are retained in the plugin provenance. Native host collaboration
replaced unavailable named workflow machinery; no unavailable analyzer was
represented as executed. Account plugin creation and enablement are distinct.

Applied guidance: context building, differential review, property-based testing,
sharp interface edges and spec conformance. Caveman 2.7.0, EngineeringSuite and
Context7 were available. This use is not a professional Trail of Bits audit,
endorsement or security certification.

| Official tool evaluated | Observed release | Decision for this TypeScript-only patch |
| --- | --- | --- |
| [Slither](https://github.com/crytic/slither/releases/tag/0.11.6) | 0.11.6 | Solidity/Vyper analysis; not installed or claimed as TS validation |
| [crytic-compile](https://github.com/crytic/crytic-compile/releases/tag/0.4.2) | 0.4.2 | Contract compilation bridge; no changed contract compilation needed |
| [Echidna](https://github.com/crytic/echidna/releases/tag/v2.4.0) | 2.4.0 | EVM invariant testing; no new or modified contract in this lane |

The applicable automated work uses the repository's locked Vitest, fast-check,
TypeScript and ESLint, plus isolated browser tooling. Contract security tools
must be installed and source/version-verified in a future authorized contract
qualification lane; they are not interchangeable with TypeScript checks.
