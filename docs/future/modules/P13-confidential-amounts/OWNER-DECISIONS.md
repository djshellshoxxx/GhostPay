# P13: owner decisions (D1-D8)

Status: **owner accepted every recommendation below, 2026-12-06** (stated in the working session; no signed record).
P13 stays default off, experimental, unaudited and testnet-only. Nothing here activates P13, adds a dependency or
changes a user-facing claim. Sources: `IMPLEMENTATION.md` sections 5 and 8, `P13-07-QUALIFICATION.md`,
`OPENFHE-EVALUATION.md`, `docs/remote/privacy-specs/confidential-tokens.md`. The options for D2, D4, D5 and D6 were
the author's reading of those files.

## Recorded decisions

| ID | Decision |
|---|---|
| D1 | CT-1 (Zama fhEVM plus ERC-7984, Sepolia) is the research lane. "None" stays the default state. |
| D2 | One testnet wrapped asset. Public wrap step with the `CT_WRAP_PUBLIC` warning. No silent wrapping. |
| D3 | Deferred. No `amountVisibility` field until after D1 work needs it. |
| D4 | Direct Zama relayer behind explicit consent, disclosed as a third party. Needs a P02-approved transport. |
| D5 | Fee stays in the clear. Fees are not hidden by default. |
| D6 | Record key derived under the profile key; P13 envelopes included in the vault backup. |
| D7 | Research and testnet only. No commercial patent licence sought. |
| D8 | One independent review: CT-1 router and wrapper, record store, disclosure copy. Router fix `cd544529` (no-copy ETH forward, audit A-3) is already an ancestor of `origin/main` as of 2026-12-06, so nothing is left to land; `IMPLEMENTATION.md` calling it unmerged is stale. |

Acceptance is not activation. Qualification (P13-07-A01), the manifest pins from a reviewed source, the independent
review and a separate testnet authorization are still required. Next engineering steps: protocol ADR for D1, then
IndexedDB `KvPort` and monotonic counter for D6, both dormant behind the existing gate.

## Original proposal

### Why this order

D1 gates most remaining engineering. D6 gates vault and storage work. The rest can follow in any order.

| Blocked work (`IMPLEMENTATION.md` section 5) | Needs |
|---|---|
| Protocol ADR, manifest hash pins, CT-M local-chain contract tests, `verifyEvidence` adapter, real-SDK qualification (P13-07-A01) | D1, then D4 |
| Vault integration, production IndexedDB port, cross-session monotonic counter | D6 |
| Represented assets and wrapper rules | D2 |
| Invoice amount-visibility field | D3 |
| Fee path for confidential payments | D5 |
| Any use of Zama code or SDK beyond research | D7 |
| Independent review gate before testnet | D8 |

### Options and reasoning

| ID | Question | Options | Recommendation | Cost of waiting |
|---|---|---|---|---|
| D1 | Settlement protocol | (a) CT-1: Zama fhEVM plus ERC-7984 on Sepolia. (b) CT-2 Fhenix or CT-3 Inco, after a spike. (c) Shielded pool. (d) None. | (a) as research lane only. It is the one option with a draft ERC, a maintained client SDK and a no-key testnet on a GhostPay chain (`confidential-tokens.md`). Keep (d) as the default state. | All items in the first table row stay blocked. |
| D2 | Represented assets and wrapper policy | One testnet wrapper asset, or several. Who may wrap. | One asset, public wrap step with `CT_WRAP_PUBLIC` warning. No silent wrapping. | Asset UI copy and fixtures cannot be pinned. |
| D3 | `invoice-schema` `amountVisibility` field | Add a field, or keep amount visibility outside the invoice. | Defer. Adding it changes a shared format and persisted-data rules. Decide only after D1. | None. P13 does not need it while dormant. |
| D4 | Decrypt relayer exposure and transport | Direct Zama relayer, GhostPay-hosted relayer, or Tor-only route. | Direct relayer behind explicit consent, disclosed as a third party that sees request timing. Needs a P02-approved transport. | A01 stays blocked: no approved network route. |
| D5 | Fee design for confidential payments (FEE01) | Fee in clear, fee encrypted, or no fee on the confidential path. | Fee in clear until the fee model has an owner. Do not hide fees by default. | Payment flow copy and receipts. |
| D6 | Record-key custody, backup inclusion, monotonic counter (P05) | Derive and wrap under the profile key inside the vault backup, or keep a separate P13 key. | Derive under the profile key and include P13 envelopes in the vault backup. This keeps the sole-copy protection and recovery rules in `docs/ai/STOP_WORK_20261125.md`. | No production storage. Losing the record key loses records, not funds (`IMPLEMENTATION.md` section 7). |
| D7 | Zama licensing | Research and testnet only, or seek a commercial patent licence. | Research and testnet only. tfhe-rs and relayer-sdk are BSD-3-Clause-Clear with no patent grant (`OPENFHE-EVALUATION.md`). | Mainnet use is out of reach either way. |
| D8 | Independent audit scope, unmerged router fix `cd544529` | Cryptography, contracts and privacy review together, or split. | One scope covering CT-1 router and wrapper, record store and the disclosure copy. Decide whether to land `cd544529` first. | Review gate before any testnet execution stays unmet. |

## Not requested

- No activation, no `apps/web` import, no new runtime dependency, no change to the lean artifact.
- No real funds and no mainnet.
- Refused reuse stays refused: OpenFHE C++/WASM runtime, tfhe-rs code, `@zama-fhe/relayer-sdk` (maintenance ended
  2026-11-06).

## After the owner answers

D1 chosen: write the protocol ADR in `docs/adr/ADR-LOG.md`, then pin manifest hashes from a reviewed source.
D6 chosen: build the IndexedDB `KvPort` and counter in `packages/confidential-amounts` behind the existing gate.
Both stay dormant until D8 review.
