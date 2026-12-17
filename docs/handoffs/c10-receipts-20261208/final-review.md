# C10 independent source review

Date: 2026-12-08 Pacific. Reviewer: `final_review`, a fresh context independent of the production authors.

**Disposition:** the changed receipt APIs have no remaining concrete defect identified by this review after the diagnostic repair below. The review does not approve the whole C10 release or the unmerged dependency composition. The archive API snapshot boundary must be addressed or qualified by its owner, and the existing browser, dependency, CI and integration holds remain.

## Source and method

- Comparison main: `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`.
- Initial candidate: `a8189721170458d380d23c9b78b9904d1d574c90`.
- Final repaired candidate: `97e9bf6b9ffcb04b9d33307aa46729ba840dec2e`.
- Initial signed codec blob: `20c6f560fa3a3847867eed43555727b39976009e`.
- Final signed codec blob reviewed after the diagnostic fix: `7e3a2d345662c9a7bb97654252e0f72cca1cc1b5`.
- Unsigned verifier blob: `5fa563d7fa667d2e4fb69f037ca5255611db9b21`.
- Final boundary-test blob independently rerun: `dcea7dfcb55180b79e7cd1f124216fa88ec56b6b`.

The reviewer read the complete production diff against current main, the complete changed modules, the new focused regressions, the completion matrix, the original receipt integration review and the input-snapshot handoff. The reviewer traced the actual web wrapper, seller panel, payer import, CLI and archive consumers. Production code and owned dependency files were not edited. Two synthetic local diagnostic regressions were added at the coordinator's request, reproduced before repair and independently rerun after the coordinator repaired production. Broader package, fuzz, stress and browser results remain the coordinator's separate evidence; they are not presented as independent reruns here.

## Findings

### C10-R1 — Caller reflection could supply an unsanitized diagnostic — repaired

The initial `record()` catch rethrew any value satisfying `instanceof SignedReceiptError`. A caller-controlled reflection trap could raise an instance of that public class with a supplied `values.name` and modified message. The public payload-validation path then exposed those values instead of a locally constructed diagnostic. An arbitrary thrown Proxy could also make the catch's own `instanceof` reflection throw a second exception containing supplied text.

This is a local JavaScript API diagnostic defect. JSON receipt files cannot encode these object behaviors. The finding does not demonstrate a signature bypass, unauthorized chain confirmation or a remote funds-loss path.

Red checkpoint: `322512f4230b66138e9a5801992d6b719a7891f4`. The focused boundary suite produced **25 passed, 2 failed, 0 skipped** in 495 ms. Both failing assertions observed the synthetic marker in the thrown diagnostic.

The coordinator narrowed the catch to caller-controlled reflection only. The catch does not inspect or propagate the supplied exception, and locally constructed validation errors occur outside it. The reviewer inspected this change at signed codec blob `7e3a2d345662c9a7bb97654252e0f72cca1cc1b5` and independently reran:

```sh
npm exec -w packages/invoice-schema -- vitest run src/receipts.c10-boundary.test.ts --reporter=dot
```

Result: **27 passed, 0 failed, 0 skipped**, one test file, 739 ms. The Proxy in the final test uses an `Error` target to meet existing lint rules while retaining the same throwing `getPrototypeOf` path. This finding is closed on the final source blob above.

Evidence SHA-256:

- Red log `c10-diagnostic-red.log`: `c63a48d3977739f55741736951cf531ac1e95556a404084cf84e3dab0ecfa3c1`.
- Independent green log `c10-independent-review-green.log`: `e03b609a8c39416ab63a33882792dd563585649889cc923cdf3e5bcbc40cb69f`.

The independent green output is preserved in `independent-review-green.txt`. The tested production blob is published in final repair commit `97e9bf6b9ffcb04b9d33307aa46729ba840dec2e`.

### C10-R2 — Archive consumer retains an original-object boundary — dependency hold

At the inspected candidate, `packages/ux-vault/src/reconciliation-portable.ts` has two relevant source anchors:

- `archiveReceipt` first calls the boolean `verifyReceipt(receipt)`, then builds its entry with `{ ...receipt }` from the original caller object.
- `validateArchivedReceipt` validates the copied payload and signature shape, but does not cryptographically verify that copied combination. Its comment relies on verification at archive entry.

The new schema verifier obtains descriptor values. A caller Proxy can therefore present one set of valid descriptor values during verification and different values during the archive's later property reads. That makes the boolean result insufficient evidence for the later copy. A malformed copied receipt could make subsequent archive export fail its signature recheck. This is a source-level local API condition; it was not reproduced through the normal browser UI. The inspected actual `ReceiptPanel` caller supplies the frozen result of `signReceipt`, which does not have this behavior. Archived receipts are not used as payment or balance evidence.

The file belongs to the #873 archive/recovery worker. No edit or competing archive test is made here. The combined dependency review must require archive admission to validate the same detached snapshot that it stores, or demonstrate an equally effective caller boundary for every public entry point. Verify the actual #873 head before deciding whether that work already resolves this condition. This review makes no claim about uninspected #873 source.

## Source conclusions

| Boundary | Independent source conclusion |
| --- | --- |
| Canonical signed format | The domain, field set, low-S signature options and established canonical/signature vector remain unchanged. The full plain signing-payload input form is preserved; signer/version metadata is derived locally. |
| Signature/binding/export | Binding and export consume a detached, verified snapshot. Receipt fields are primitive and the returned receipt is frozen. A boolean verification result alone still does not freeze the caller's original object. |
| Signer trust | An explicitly supplied key remains a requirement, with no fallback to the invoice key. Without a pin, the invoice-signature flag must be literal `true`, and the signer must match the invoice key. The codec does not establish real-world seller identity. |
| Payment facts | Binding compares invoice digest, chain, asset and exact amount. Expected hash and recipient are compared when the caller has those facts. It does not fetch chain evidence or turn a signature into payment settlement. |
| Production web wiring | `apps/web/src/lib/receipts.ts` invokes the shared codec and preserves the error-code mapping. `ReceiptPanel` uses real signing and export after its current eligibility/consent checks. The Pay handler parses and binds receipt files into a notice; it does not call payment verification, credit balances or mark invoices paid. |
| Async isolation | Pay checks receipt and flow revisions, current invoice/context, consent and trusted key around its asynchronous file read. The panel uses session guards and identity revisions. Final account/session/expiry composition remains dependent on #885/#886 and cannot be certified from this branch alone. |
| Imported history and settlement | Archive records are distinct from observation-based invoice matching. Reorg/finality, partial and late-payment semantics remain in existing observation/reconciliation code. This change does not promote imported receipt data into fresh chain evidence. |
| Unsigned utility | Time/skew options and the original lookup method/receiver are captured before hashing yields. Malformed lookup acquisition becomes unavailable evidence. The fixed query shape remains chain plus transaction hash. The utility remains unmounted and unsigned; `chain_confirmed` only means the injected adapter corroborated disclosed facts, not seller authenticity, exact-contract settlement or invoice credit. |
| Privacy and URLs | Signed receipt parsing has no URL/network operation. Invoice-envelope handling uses local URL/fragment parsing. Unsigned verification does not perform network access itself. The diagnostic follow-up prevents reflection exceptions from supplying receipt diagnostics. |
| Protocol separation | Ordinary seller signatures, unsigned digest consistency and dormant P12 proofs remain separate formats and guarantees. No stopped product, hosted service or extra chain is activated. |

## Reviewed production anchors

- `packages/invoice-schema/src/receipts.ts`: payload validation, signing, verification snapshot, binding, parse and export.
- `packages/ux-receipts/src/verify.ts`: option capture, provider acquisition and chain-result classification.
- `apps/web/src/lib/receipts.ts`: shared codec wrappers, local invoice URL handling and invoice/scan binding.
- `apps/web/src/components/ReceiptPanel.tsx`: eligibility, session/identity checks, signing, export and archive caller.
- `apps/web/src/views/Pay.tsx`: receipt import, stale-result checks and bound-receipt notice.
- `packages/cli/src/commands/receipt.ts`: same-codec create/inspect/verify/export consumers and explicit `paymentVerified: false` verification output.
- `packages/ux-vault/src/reconciliation-portable.ts`: archive admission/validation/export and separation from observation matching.

## Remaining acceptance limits

The checklist's exact amount/recipient, late/expiry, durable duplicate/archive and combined account/session groups remain dependent on #796/#873/#885/#886. The user guide's observation-time wording remains inconsistent with the newer canonical-block-time policy and belongs to another active owner. Those conditions are not resolved by either production repair in this PR.

This completed independent review is bounded to the changed APIs and the traced callers. It is not an external cryptographic audit, an independent rerun of all engineering tests, a review of the unmerged dependency composition, native assistive-technology acceptance or an integration authorization. No pass is inferred for Chromium, WebKit's outstanding broader CSP gate, hosted CI or external integration authority. Earlier review attempts that stopped with service errors still have no verdict; this report records its own completed work only.
