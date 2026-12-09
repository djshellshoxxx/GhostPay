# GP-ZK-FINAL deliverable 5: financial invariant report

> **Draft.** Some evidence files cited here (`settlement.json`, `stress.json`, final `fuzz-sdk-*.json`) are still being produced. This banner is removed once every citation has been checked against its file.

## Value model (contract, as deployed in the settlement campaign)

- Deposit: the pool holds `value` and adds `commitment = Poseidon3(value, label, precommitment)`.
- Withdraw (relayed or self-submitted): the proof shows a note of `value` and spends `withdrawnValue ≤ value`. It adds
  a change note of `value − withdrawnValue` and pays the recipient `withdrawnValue − relayerFee` and the relayer
  `relayerFee`. The fee must be `≤ withdrawnValue · maxFeeBps / 10000` (with `maxFeeBps ≤ 1000`).
- Ragequit: the original depositor takes the whole note value back publicly.
- Replay protection: one spent-nullifier set; `context = keccak(abi.encode(Withdrawal, SCOPE)) mod p` binds
  recipient, relayer, fee, deadline and pool into the proof. Root history window: 64.

## Invariants and the evidence for each

| Invariant | Evidence |
|---|---|
| Conservation: pool balance = Σ live note values. Each withdraw moves exactly `withdrawnValue`, split recipient/relayer as above. | `settlement.json`: every step compares every balance with the independent oracle (`lib/oracle.mjs`, which imports nothing from `packages/*`). Stress S2: withdrawn + change = value in 2,000 SDK preparations. `fuzz-sdk-state` state machine: 100,000 operations against the oracle. |
| No double spend; no spend after ragequit; no ragequit after spend | `settlement.json` adversarial steps; forge unit and invariant suites; `fuzz-sdk-state` |
| Fee cap enforced identically by SDK, relayer and contract | SDK `FEE_TOO_HIGH`; settlement "fee above cap"; the forge fuzz property; mutation `sdk-fee-cap-off-by-one` and `sol-fee-cap-plus-one` (see `CAMPAIGNS.md`) |
| A valid proof cannot be redirected (recipient, fee, relayer, deadline, pool, asset) | `settlement.json` substitution steps; `real-proof.json` (43,998 adversarial public-signal and proof variants rejected) |
| Amount range: `value < 2^128`; `withdrawnValue ≤ value`; change ≥ 0 | `witness-tamper.json`; the real-proof boundary cases (max value, value 1, full and partial withdrawal) |
| Relayer-fee liability is explicit | `planPaymentAmounts` (GPZK-14) and its tests. SP-PAY announcements must state the net amount (`INVALID_INPUT` otherwise). |
| Shared-nullifier fund lock is not reachable through the SDK | GPZK-03 (`NOTE_SHADOWED`), GPZK-04, GPZK-15. The contract still accepts duplicate precommitments (owner decision D-1). |

## P13 fee policy (0.0900%–0.3199%, locked at authorization)

Not implemented for ZK mode. That is an owner decision (D-2), not a defect:
- The pool contract pays only the recipient and the relayer. It has no protocol-fee recipient, and a separate fee
  transfer would publicly link the payer.
- P13 itself refuses `shielded-zk` settlement (`P13_MODE_UNAVAILABLE`) and refuses module fees
  (`P13_FEE_UNSUPPORTED`). The audit verifiers confirmed both (finance-5, refuted as a defect).
- What exists: the relayer fee is quoted before signing and bound into the proof through `context`, so it is fixed at
  authorization. `planPaymentAmounts` assigns it to the sender or the recipient explicitly.
- No FHE / P13 code was modified.
