# P12 requirement matrix (source-pinned)

Branch `future/p12-selective-disclosure-isolated`, base main `09af80e3412f94eda138c331cc270cfe7b6de1aa`.
Implementation: [`packages/selective-disclosure`](../../../../packages/selective-disclosure) (dormant, unmounted, unaudited, testnet-only).
Normative design: [DESIGN.md](../../../../packages/selective-disclosure/docs/DESIGN.md). Spec: [SPEC.md](SPEC.md)
(imported verbatim from `future/p12-selective-disclosure-proofs` `6131e3c2`).

Legend: **Implemented** = code + passing local tests. **Reviewed (AI-assisted)** = additionally reviewed by an independent worker
with findings repaired and re-tested. Neither means audited, released or production-grade. **Blocked** = documented
technical blocker. **Future** = proposal only.

| Source | Requirement | Status | Evidence |
|---|---|---|---|
| #284 P12 | Benchmark simpler signatures/commitments before ZK | Implemented | DESIGN §1 option table; `bench/RESULTS.md` |
| #284 P12 | Invoice validity (selective) | Reviewed (AI-assisted) (S2) as signed salted commitments, not ZK | `src/statements/invoiceFields.ts` |
| #284 P12 | Payment receipt | Reviewed (AI-assisted) (S1) DLEQ NIZK + control signature | `src/dleq.ts`, `src/statements/stealthReceipt.ts` |
| #284 P12 | Ownership | Reviewed (AI-assisted) (S3) key possession signature; identity not claimed | `src/statements/keyPossession.ts` |
| #284 P12 | Minimum balance proof | Blocked | DESIGN §6 (no reviewed SNARK/state-proof stack; non-hiding form is meaningless) |
| #283 B | Minimum amount without exposing tx data | Blocked | DESIGN §6 (transparent amounts are public; needs P13/P14) |
| #283 B | Proof soundness tests | Implemented | negative/property tests per statement |
| #283 B | Benchmark proving time, browser compatibility | Implemented (container Node + headless Chromium only) | `bench/RESULTS.md`; no mobile device measured |
| #283 B | Independent cryptography review | AI-assisted review only | [REVIEW_LOG.md](../../../../packages/selective-disclosure/docs/REVIEW_LOG.md); **no human/professional audit** |
| SPEC A01 | Simple statement uses signature path + trust limit | Implemented | S3, S2; `notEstablished` lists |
| SPEC A02 | False statement rejected without private-data logging | Implemented | fixed reason codes; no logging in package |
| SPEC A03 | Public-signal reorder/substitution rejected | Implemented | strict exact-key schemas, sorted lists, transplant tests |
| SPEC A04 | Unapproved verification key | Implemented for pinned issuer/payee/address keys; no circuit VKs exist | `PIN_MISMATCH`, `BAD_CONTEXT` |
| SPEC A05 | Wrong request/audience/challenge; atomic single-use consume after checks | Implemented | `verify.ts`, concurrent replay test |
| SPEC A06 | Missing/reorged chain evidence -> indeterminate | Implemented for missing/non-final; reorg after verification not detected | evidence mapping tests |
| SPEC A07 | Cancellation/lock terminates worker | Not applicable (no worker; ms-scale sync crypto); evidence lookup aborts on timeout | `verify.ts` AbortController |
| SPEC A08 | Witness egress audit | Partial: package has no I/O; secrets never serialized (tests); browser-level egress audit not run | — |
| SPEC A09 | Mobile resource failure | Future (no mobile measurement) | — |
| SPEC A10 | Independent vectors per method | Implemented | differential tests vs core-crypto and viem |
| SPEC A11 | Historical minimum balance | Blocked | DESIGN §6 |
| SPEC | Statement provider interface (`prepare/prove/verify`) | Partial: issuer functions + `createVerifier`; no async provider/F05 integration | F05 owns UX; out of scope |
| SPEC | Envelope ≤ 256 KiB, ≤ 32 signals | Implemented stricter (≤ 64 KiB; S1/S3 ≤ 8 KiB) | `envelope.ts` |
| SPEC | Fees | Not implemented by design (no pricing approved) | — |
| AGENTS | Dormant, no app route, no activation | Implemented | no import outside the package (`grep` check in handoff) |
