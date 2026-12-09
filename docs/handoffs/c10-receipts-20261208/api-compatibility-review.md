# C10 signed receipt API compatibility review

Review date: 2026-12-08 Pacific. Initial reviewer: `native_runtime`. Current-source compatibility refresh: `final_review`. Neither reviewer authored the receipt production changes.

**Disposition: no concrete compatibility regression found in the inspected existing production callers or ordinary, schema-shaped plain-data inputs.** This is a narrowly scoped source review, not a whole-feature security audit or C10 completion approval.

## Source pin and method

- Current comparison baseline: `ed1f19d13cb45c31cc42dff7f79a1c326bfa1cb3`.
- Initial candidate HEAD reviewed for this refresh: `a8189721170458d380d23c9b78b9904d1d574c90`; its signed production blob is `20c6f560fa3a3847867eed43555727b39976009e`.
- Reviewed production file: `packages/invoice-schema/src/receipts.ts`.
- Diagnostic follow-up production blob independently reviewed: `7e3a2d345662c9a7bb97654252e0f72cca1cc1b5`, published in `97e9bf6b9ffcb04b9d33307aa46729ba840dec2e`. It was reviewed and rerun as a working-tree blob after the red checkpoint `322512f4230b66138e9a5801992d6b719a7891f4`; the final published blob matches that reviewed source.
- Compared the complete file diff with the baseline, enumerated existing production call sites, read their payload/binding construction and result use, and compared exported declarations and constants mechanically.
- The initial functional review made no edits or test runs. The current reviewer separately added and ran two diagnostic regressions at the coordinator's request; those results and the independent correctness review are recorded in `final-review.md`. Neither reviewer edited production code, ran a new fuzz/browser campaign or wrote to GitHub. The coordinator's broader test results remain separate evidence.

## Compatibility observations

| Area | Observation | Result |
| --- | --- | --- |
| Public TypeScript API | All eight exported function declarations, the four public interfaces and the `SignedReceiptErrorCode` union are unchanged. | Compatible with inspected callers. |
| Signed wire format | Version, payload field names, native-asset marker, address/key formats, uint256 amount bound and 64 KiB file bound are unchanged. The domain remains `GhostPay/receipt/v1\n`; hashing, compact signature encoding and signing/verification options are unchanged. | No format migration needed. |
| Canonical vector | Existing `receipts.test.ts` retains the same expected canonical JSON and fixed signature. The changed code still canonicalizes the same validated scalar fields and serializes the verified receipt through the existing canonicalizer. | No source-level vector change found. Runtime vector results remain in the coordinator's test evidence. |
| Return shapes | Returned payloads and receipts now are frozen detached objects with the existing fields. `BoundReceipt` still contains `receipt` and the same `signerMatch` literals. | Matches the pre-existing readonly TypeScript contract. |
| Web localization | The exhaustive `RECEIPT_MESSAGES` map in `apps/web/src/lib/receipts.ts` covers the unchanged error union. Curve-point validation uses the existing `SIGNER_KEY` entry; record validation uses existing `OBJECT`, `PLAIN_OBJECT` and `SCHEMA` entries. | No missing message key introduced. |
| Seller generation | `ReceiptPanel.tsx` supplies precisely the seven signing-input fields as ordinary object data and consumes the returned receipt without mutating it. `receiptBindingForInvoice` supplies the required binding fields and optional transaction/recipient fields. | Compatible. |
| Payer import | `Pay.tsx` supplies all six required binding fields plus only the documented optional fields. It stores/displays the returned binding and does not depend on receipt object identity or a mutable receipt. | Compatible. |
| CLI | Receipt creation, inspection, verification and export use the shared schema functions with documented field sets. QR/reconciliation import consumes the parsed receipt without modifying it. CLI verification retains `paymentVerified: false`. | Compatible by source inspection; no new CLI runtime qualification claimed. |
| Vault | `validateArchivedReceipt` consumes validated scalar fields via spread into its own archive record. `archiveReceipt` copies the receipt; export uses `receiptJson`. Signature-based deduplication is unchanged. | Frozen returned objects do not prevent the inspected archive operations. |
| Ordinary JSON | Valid JSON receipt text still parses into the same supported values and canonical export. Both ordinary and null-prototype schema records remain accepted. | No ordinary data-path regression found. |
| Full plain signing payload | The candidate accepts own data `version` and `signerPublicKey` properties when a complete `ReceiptPayload` is passed to `signReceipt`; it derives the output version and signer itself. The new regression also covers supplied metadata that differs from the derived values. | Existing full-payload input behavior preserved. |

## Deliberate runtime differences

The implementation tightens some JavaScript behavior beyond the unchanged static type declarations. Returned receipt objects are frozen and no longer alias the object passed to binding. Signing and binding now require their explicit field sets and ordinary own data properties. A non-boolean truthy value no longer satisfies `invoiceSignatureValid`.

An object with additional properties can be assignable to a TypeScript interface through structural typing, so this should not be described as identical behavior for every JavaScript object previously accepted. The initial review correctly noted that the earlier stricter signing snapshot rejected a complete `ReceiptPayload`; commit `a8189721170458d380d23c9b78b9904d1d574c90` restores that accepted input form while overriding its signer/version metadata, and adds a regression. The earlier rejection is no longer a current limitation. Extra binding fields, input accessors and mutation of returned readonly receipts remain outside the new runtime contract. No inspected production caller relies on those behaviors.

## Reviewed caller anchors

- `apps/web/src/lib/receipts.ts`: localization wrappers and `receiptBindingForInvoice`.
- `apps/web/src/components/ReceiptPanel.tsx`: signing, binding, display/export and archive input.
- `apps/web/src/views/Pay.tsx`: receipt import and bound receipt presentation.
- `apps/web/src/lib/qrClassify.ts`: local signed receipt classification.
- `packages/cli/src/commands/{receipt,qr,reconcile}.ts`: shared codec consumers.
- `packages/ux-vault/src/reconciliation-portable.ts`: archived receipt validation, archive copying/deduplication and export.
- `packages/invoice-schema/src/receipts.test.ts`: unchanged established canonical/signature vector.

## Limits and remaining gates

This report addresses API compatibility. The separate independent correctness review records a diagnostic finding, its regression and disposition, plus the archive composition boundary. Neither report supplies a professional cryptographic audit, dependency-composition acceptance, live-chain evidence or release approval. Required exact-head CI, native browser/dependency qualification and integration authority remain separate gates. Earlier automated review attempts returned no verdict; this refresh does not convert them into successful reviews.
