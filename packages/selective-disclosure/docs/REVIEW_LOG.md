# P12 review log

All reviews are **AI-assisted** reviews by workers that did not write the code they reviewed. None of them is an
independent professional or human cryptographic audit. Base: main `09af80e3`.

## R-A: pre-implementation construction review (design, before code)

Scope: DESIGN.md v1 draft, types.ts, encoding.ts. Verdict: proceed with fixes. Repaired in `c6fe5f71`.

| # | Sev | Finding | Resolution |
|---|---|---|---|
| 1 | high | Disclosing S reveals h; an exported q for the same payment reveals p_spend = q − h | Normative no-export rule added to DESIGN S1 (the future export UX is outside P12) |
| 2 | high | Verifier context not validated (`nowSec = NaN` fails open) | Step 0 context validation, BAD_CONTEXT before parsing |
| 3 | med | With no pinned payee, a Q owner can fabricate M′; the derivation/DLEQ claims mean nothing | Those claims are emitted only when the payee is pinned; new non-claims `meta-address-genuine` and `announcement-authenticity` |
| 4 | med | Prover-chosen `issuedAt` does not bound time | `challengeIssuedAtSec` required; ISSUED_BEFORE_CHALLENGE / TOO_OLD |
| 5 | med | Audience is not bound to the verifier's origin (relay phishing) | Documented; non-claim `verifier-origin-binding`; SIWE format is a future v2 |
| 6 | med | Issuer must not sign digests supplied by a caller | Normative rule; issuer computes digests, one per path |
| 7 | low | Path aliasing (`a.0` vs `a[0]`); strings not NFC; controls/bidi allowed | Path grammar tightened; NFC + control/bidi rejection |
| 8 | low | Replay key framing; front-running | Framing documented as unambiguous; front-running documented |
| 9 | low | s = 0 makes noble throw; retry loop | s ∈ [1, n−1]; bounded retry with fresh aux |
| 10 | low | recid, digest length, public-key length, tag terminator checks | Enforced in encoding.ts |
| 11–12 | note | EIP-191 instead of EIP-712; doc inconsistencies | Documented / fixed |

## R-B: post-implementation security review (code at `c6fe5f71`)

Repro scripts executed against the built `dist`. No input produced a wrongly `valid` result. Repaired in this commit.

| # | Sev | Finding | Resolution + regression |
|---|---|---|---|
| 1 | low | Context re-read after validation (getter/Proxy TOCTOU) | Frozen snapshot; any trap throw gives BAD_CONTEXT ("R1 context snapshot") |
| 2 | low | Reused salts from a broken RNG not detected | RNG_FAILURE on a repeated salt or a colliding decoy ("R2") |
| 3 | low | S2 attestation with a future issuedAt accepted | `notBeforeSec`, ATTESTATION_NOT_YET_VALID |
| 4 | low | Invoices whose memo contains a line break cannot be attested | Documented v1 limitation; test asserts BAD_INPUT |
| 5 | low | A replay store with a millisecond clock silently disables replay protection | Fails closed: `unavailable` gives indeterminate |
| n1 | note | Per-statement size cap applied after parsing | DESIGN corrected (global cap before parse) |
| n2 | note | Presenter signed a forged attestation; non-SDK error types | Issuer signature checked first; only SelectiveDisclosureError is thrown |
| n3 | note | Replay store without a timeout can hang verify | `replayTimeoutMs` (default 5 s) |
| n4 | note | S2 pin checked before the signature (order differs from DESIGN) | Order fixed (R10) |

## R-C: adversarial property/fuzz suite (`src/adversarial.fuzz.test.ts`)

P1–P8 (JSON mutation, byte corruption, cross-statement, context mismatch, concurrent replay, hostile evidence port,
arbitrary input, secret egress), fixed seed `0x5d12`, 50–300 runs each. One confirmed defect: whitespace-padded or
otherwise non-canonical envelope text was accepted (signatures were unaffected). Fixed: text must equal its canonical
serialization (NON_CANONICAL); the case is now a passing test.

## R-D pre-mount hardening (lead review of a9ec50e1: L1, L2, I4)

Findings and resolution (DESIGN.md section 7):

- **L1** issuer APIs took secrets as raw `Uint8Array`. Resolved: all five secret parameters are `SecretBox`, read only
  in `use()`, raw bytes rejected with `BAD_SECRET`, derived buffers tracked and wiped, outputs checked with
  `assertNoSecretBox`. Residual: `bigint` temporaries cannot be wiped.
- **L2** a stealth receipt discloses `S`; a later per-payment key export would share spend authority. Resolved in
  the package: required `acknowledgeSpendKeyExposureRisk: true`, `ReceiptIssuanceRegistry`, issuance recorded before
  the envelope is returned (`createStealthReceipt` is now async), an export check that fails closed (redesigned in R-D2).
  Open for the app: F05/export must call the guard and persist the registry.
- **I4** callers could inject `rng` (S2) and `aux` (S1 nonce), and `proveDleq` was exported. Resolved: removed from
  the public API and `index.ts`; internal test seams remain unexported; an `rng`/`aux` key is `BAD_INPUT`.

Tests: `src/hardening.test.ts`, `src/exportGuard.test.ts`. Still not a professional audit.

### R-D2: independent review of the hardening commit (`6d44d268`)

Verdict: L1 and I4 resolved; L2 partial. Repaired in the following commit.

| # | Sev | Finding | Resolution + regression |
|---|---|---|---|
| 1 | med | Guard keyed by `(address, chainId)`: `q` controls the same address on every EVM chain, so exporting "for another chain" bypassed it; a test asserted the bypass as correct | Keyed on the address only; the test now asserts `EXPORT_BLOCKED` with a different chain id |
| 2 | low | Check-then-record race: an export check between envelope build and `recordIssued` passed | Atomic two-way marks (`markIssued`/`markExported`); concurrent race test in both orders |
| 3 | low | Reverse order (export first, then receipt) was not blocked | `markIssued` answers `already-exported`, giving `RECEIPT_BLOCKED` and no envelope |
| 4 | note | Checksummed addresses were rejected | Mixed case accepted and normalized to lowercase |

API change: `recordIssued`/`hasIssued`/`assertStealthKeyExportAllowed` replaced by
`markIssued`/`markExported`/`reserveStealthKeyExport`; new error code `RECEIPT_BLOCKED`.

Re-review of the repair (`2240dd30`): all four resolved, no new fail-open path. Follow-ups: the issuer now passes
the address through `normalizeStealthAddress` explicitly (was lowercase only by construction); per-device marks, the
missing backfill of existing `apps/web` per-payment exports, and permanent reservations are documented as app-side
residuals in DESIGN section 7 (open, block mounting).

### R-D3: GP-P12-FINAL finding P12F-004 (S2 unsalted invoice digest)

| # | Sev | Finding | Resolution + regression |
|---|---|---|---|
| P12F-004 | low | The S2 payload signed the raw `invoice-schema` digest, an unsalted hash of the whole invoice. A verifier shown every field but one low-entropy leaf (e.g. `tax.rateBps`) could enumerate it against the digest; anyone holding the invoice could link every presentation to it | Payload carries a salted `invoiceCommitment` instead; the holder keeps `invoiceOpening` and can check it with `checkInvoiceCommitment`. Tests: `invoiceFields.test.ts` "invoice commitment (P12F-004)" (digest absent with all-but-one disclosed, two issuances unlinkable, malformed openings rejected) |

Reported by another review session as a reproducible finding; the fix is this package's. Not an audit.

### R-D4: GP-P12-FINAL independent review R1 (head `ee6db9dd`)

Verdict from that session: dormancy pass, not qualified for mounting, no critical/high/medium; P12F-004 fix confirmed.

| # | Sev | Finding | Resolution |
|---|---|---|---|
| P12F-020 | info | A replay store answering after `replayTimeoutMs` may have consumed the key, so a retry sees REPLAYED | DESIGN step 7: new challenge after `indeterminate`; REPLAYED after it is not attack evidence |
| R1-01 | info | DLEQ transcript binds facts, not context | Documented in S1; context digest deferred to v2 |
| R1-03 | info | `checkInvoiceCommitment` threw on a throwing getter or Proxy | try/catch returns false; regression test |
| R1-04 | info | S2 did not list invoice correspondence as not established | Added `invoice-correspondence` to S2 `notEstablished` and DESIGN |
| R1-05, R1-08 | info | Revealing `invoiceOpening` restores enumeration; opening plus attestation is transferable | Holder warning in DESIGN S2 |
| R1-06 | info | S2 v1 payload changed without a version bump | Recorded as a pre-release format change in DESIGN S2 |
| R1-07 | nit | `ReplayStore` contract omitted durability and refusal at the retention bound | Contract comment in `types.ts`; `DurableReplayStore` (DESIGN R1-07) implements it as dormant library code; app adapter still required |
| R1-09 | info (suspected) | Re-announcement of another payer's R to the same Q | Optional `countAnnouncements` port method: more than one announcement is `invalid` (`EVIDENCE_REANNOUNCED`), exactly one adds `announcement-unique-for-address` (DESIGN S1); ports without it keep the documented residual |

## Not done

- Human or professional cryptographic audit.
- A formal proof of the DLEQ instantiation: it follows the standard Chaum-Pedersen construction, but the exact RFC
  section citation is unverified.
- Browser-level network egress audit, and any mobile device measurement.
