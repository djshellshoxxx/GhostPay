# GP-CS-ENGINEERING-01 • dormant review ledger

**NO-GO.** Source baseline `2dc73377bb61f8286cd8b8de7eed9911cf85dfb4`. Authority is [GP-CS-001 rev 3](https://github.com/djshellshoxxx/GhostPay/blob/0799da94a6fb0d4af85570ee7b616238bf2e48d3/docs/ai/GP-CS-001-OWNER-DECISIONS-REV3.md) with the ZK-first directive and retirement boundaries at that same #990 head. The future paths document is a roadmap. Conflicting priorities in proposed ADR-0030 and #866 are superseded. Their owners retain editorial control.

| Rev 3 | Baseline and evidence | Remaining work and dependency | Owner / gate |
| --- | --- | --- | --- |
| D1 | #875 RAILGUN exit adapter, #896 ZK01–20 and QA2 merged. Neither proves confidential internal settlement. | Verify curve, deployment, artifact, ceremony and audit scope. | A / [evaluated](PROTOCOL.md), blocked |
| D2 | Testnet guard and unverified manifests. No approved asset. | Isolate local fixtures. Ethereum first, Sepolia conditional. | B / 31337 fixture tested, owner pins pending |
| D3 | Legacy sidecars removable. #963 proposes signed envelope. | Check verified facts against explicit consent. Require envelope owner integration. | B / signed fixture tested, production integration blocked |
| D4 | External pool planner and providers for exits. | Keep screening, provider disclosure and independent verification. | A/B / blocked for live use |
| D5 | Existing exit bps and ordinary fees are distinct. | Check ppm, liability and exact conservation. Basis, rounding, dust and enforcement unselected. | C / model tested, policy open |
| D6 | Encrypted note vault and seed recovery. | Reimport, interruption and reconciliation evidence. Independent journal and Tor remain gates. | D / tested on fixtures, CS-02 open |
| D7 | Locked dependencies, no new SDK selected. | Record exact licences and gaps. | A / owner review |
| D8 | Historical QA2 in docs/agent-results/zk-p14. #945 is a separate draft. | Real proofs, browser, regression, independent review and CI. | E/F / [reviewed](AUDIT.md), NO-GO |

[Qualification and handoff](EVIDENCE.md) · [Independent audit](AUDIT.md) · [CI and final source](https://github.com/djshellshoxxx/GhostPay/pull/1003/checks)

## Portable review interface

`reviewShieldedPayment(request, verify, consent, nowSeconds)` in `@ghostpay/external-pools` compares a **local fixture** with an independent payer snapshot. No provider, transaction or persistent approval is created. This module has no app imports. See [protocol and dependency review](PROTOCOL.md).

- Supply a trusted synchronous verifier which authenticates the intended seller, both signatures, the base invoice and the committed terms. It must return detached verified facts matching `VerifiedShieldedRequest`. The candidate [#963 verifier](https://github.com/djshellshoxxx/GhostPay/blob/ab7a125f13b4b852d9190b11925ee3634c22c50a/packages/confidential-amounts/src/future/p13/terms.ts) still requires independent seller identity checking. A parser, caller-supplied flag or legacy sidecar resolver is insufficient. No verifier is selected by default.
- `ShieldedConsent` contains only own data properties. Supply independently reviewed invoice and terms digests, protocol, manifest, chain, token, explicit shielded acknowledgement and the locked allocation. The invoice digest binds the recipient. The allocation is denominated in one token's base units. Present the privacy limitations before consent. Never construct consent automatically from a received request.
- The only review profile is `mock-pool` on local 31337. Require the committed v1 envelope, fixed-token pricing, no accepted gas buffer, a nonzero canonical token address and trusted Unix seconds strictly before invoice expiry. No supported live token. Reject unsupported modes, incomplete input and any binding mismatch.
- Keep the input amounts and rates private. Returns only a frozen summary with `fixtureOnly: true`, `status: 'review-only'`, `canSettle: false` and `canRetry: false`. Errors use `ExternalPoolError` codes `ACK_REQUIRED`, `INVALID_INPUT` or `ACCOUNTING_MISMATCH`. Stop on any failure. Never retry or route to ordinary payment. Consent is fixed within one call. Durable one-intent locking, reconciliation, eligibility checks and cryptographic output verification are still required before a real spend.

### D5 • fee policy remains open

The offline **invoice-basis model** checks exact base units for one asset. For a locked integer rate from 100 to 20,000 ppm (0.0100% to 2.0000%), require `fee × 1,000,000 = invoice × ppm`. Sender liability delivers the invoice amount. Recipient liability deducts the fee from that amount. In both cases `input = recipient + fee + change`. Reject zero invoices, fractional fees, out-of-range uint256 amounts and imbalances. This checks arithmetic only. Neither atomic confidential outputs nor unbiased fee selection are proven.

| Candidate | Bias and aborts | Privacy, cost and availability |
| --- | --- | --- |
| Local CSPRNG with range checks | Rejection sampling avoids modulo bias in an honest client. A modified client can redraw before authorization. Locking the rate prevents later changes only when enforced. | No extra round trip, provider or public randomness record. Lowest overhead, works offline with secure platform entropy. |
| Protocol-verifiable randomness after binding the intent | Reduces preselection only if the source is unpredictable and resistant to manipulation. Repeated commitments, withholding and selective aborts still need rules. | Requires supported proofs, extra latency and availability guarantees. Public commitments or timing may link attempts. Review metadata and failure costs. |

Keep both as evaluation candidates. Require one locked rate per intent through interruptions, verified confidential fee destination and atomic settlement. Owner must decide basis, rounding, dust, randomness, abort handling and enforcement. Ordinary fees and pool exit charges are unchanged.
