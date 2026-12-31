# @ghostpay/ux-receipts

Pure logic for payment receipts / proof of payment. No DOM, no network, no timers.

- `createReceipt(record, policy)` builds a shareable receipt (selective disclosure; `PRESETS.minimal|standard|full`).
- `canonicalJson`, `sha256Hex` (WebCrypto) give a reproducible integrity digest.
- `parseReceipt` / `verifyReceipt` strictly validate an untrusted receipt; an injected `ChainVerifier` is the only way to corroborate on-chain.
- `renderText` / `renderJson` for sharing; `analyzeDisclosure` for pre-share privacy warnings.

Honest limit: the digest is a checksum, not a signature. A self-consistent receipt proves nothing about a payment.
Key material (spending/viewing/stealth keys, seeds) cannot enter: unknown/key-like fields are rejected and secret-like memos refused.

Memo characters: control, bidi and invisible characters are refused, apart from the variation selectors U+FE0E/U+FE0F
after a visible character and the three recommended flag tag sequences. Display (`sanitizeForDisplay`, `renderText`)
is stricter and shows a selector as U+FFFD unless it follows a pictograph or sits inside a keycap. `createReceipt`
leaves those selectors out of the receipt it makes. `parseReceipt` and `verifyReceipt` still accept them, so that
receipts already made stay readable. This narrows what a memo can carry unseen but does not close it: a receipt built
by hand or by an older version can hold such selectors, after a pictograph the choice between U+FE0E, U+FE0F and none
still carries data, and so do other choices a reader is unlikely to notice, such as which kind of space was used.

Docs: docs/remote/usability/specs/ux-receipts.md, wiring/ux-receipts.md.
