# Deviations and design decisions (invoice-schema)

1. **Signature scope.** DEVELOPER_SPECIFICATION says the signature covers "canonical public fields plus ciphertext hash".
   This package signs `keccak256("GhostPay.Invoice.v1\0" || canonical(full plaintext invoice))` (task/ADR-0002 text) and
   binds the ciphertext through the GCM tag plus `AAD = "GPI1" || chainId || signer`. Because the AES key travels in the
   same fragment, anyone can re-encrypt, but nobody can alter the plaintext without invalidating the signature. A
   ciphertext-hash binding would make a signature specific to one envelope; if the owner wants that, it needs an ADR.
2. **Invalid signatures do not throw by default** in `parseFragment`; they return `signatureValid: false` /
   `trust: 'invalid-signature'` (task text). Callers must treat that as a hard stop. The opt-in policy in item 15
   instead throws for an invalid signature or a valid but unpinned signer. Every structural problem does throw.
3. **Field choices the spec left open** (no ADR yet): `amountPolicy = {mode:'fiat_quote'} | {mode:'fixed_token', tokenAmount}`,
   `feePolicy = 'payer_pays' | 'seller_pays'`, `tax = {rateBps, minorUnits}`, line item = `{description, quantity, unitMinorUnits}`,
   times are unix seconds, token addresses and all hex are lowercase (no EIP-55 in the invoice, so one encoding per value).
   Totals are not cross-checked (sum of items + tax vs `fiat.minorUnits`); the UI must do that.
4. **Envelope field names** (`alg`, `inv`, `pub`, `enc.{k,n,c}`, `sig`) and hex-in-JSON ciphertext are this package's choice.
5. **Meta-address** is validated locally (canonical lowercase, two distinct on-curve keys) without depending on core-crypto.
6. **@noble/ciphers** is a dev dependency only: it is used by tests as an independent AES-GCM implementation.
7. TypeScript 5.9.3 (typescript-eslint does not yet support 7.x).
8. **Passphrase links (ADR-0020)** keep the `#gpi=v1.` prefix and select the mode by `alg: "A256GCM-PW"`; older parsers
   fail closed with `UnsupportedError`. Unlike `A256GCM`, the whole invoice and the signature are inside the ciphertext and
   `s`/`n`/`c` are base64url (not hex) to keep links and QR codes small. Header/plaintext mismatch of chainId or signer is
   a `SchemaError` (reachable only by someone who knows the passphrase).
9. **Passphrase minimum** is the keystore's value (10) but counted in Unicode code points after NFKC, where the keystore
   counts UTF-16 units of the raw string; so NFKC-equivalent inputs always get the same verdict on decode. Upper cap 1024 UTF-8 bytes.
   On **encode** the minimum also applies to the characters as typed: `encodeFragment` refuses a passphrase whose raw or
   NFKC form has fewer than 10 code points (PR #906). NFKC can expand one typed character, for example U+FDFA into 18
   code points, which would otherwise count as a long passphrase. Decoding keeps the NFKC-only rule, so links made before
   this change still open.
10. **Errors after authentication are specific.** Only the GCM failure is collapsed into `WrongPassphraseError`; UTF-8,
    JSON, canonical and schema errors after a successful decrypt keep their own types because reaching them already
    requires the passphrase, so they are not an oracle for guessing it.
11. **`ParsedInvoice` gained `passphraseProtected: boolean`** (additive). New error codes: `PASSPHRASE_REQUIRED`,
    `PASSPHRASE_UNEXPECTED`, `PASSPHRASE_POLICY`, `PASSPHRASE`. The web application now provides dedicated messages and create/open passphrase prompts; browser regressions cover wrong and correct passphrases.
12. **Runtime dependency unchanged**: scrypt is `@noble/hashes@2.4.0` `scryptAsync`, the version `apps/web` keystore uses.

13. **Text hygiene (S3-12) is enforced at parse time** with `ForbiddenCharacterError` (`FORBIDDEN_CHARACTER`, subclass of `SchemaError`). U+180E, U+2028 and U+2029 are rejected in
   addition to the listed set (the web display sanitiser already treated them as invisible). `memo` may contain `\n`; no other field may. This is a behaviour change: memos with a line feed
   used to be rejected, and invoices containing the listed characters that older builds accepted are now rejected.
   A later tightening applies at issue time only, so nothing already signed stops opening: `createInvoice`, `signInvoice`
   and `signMerchantProfile` also refuse `Cf`, private-use characters, noncharacters, U+2800, and non-variation
   default-ignorables (U+034F, U+115F-1160, U+2065, U+3164, U+FFA0, U+FFF0-FFF8, U+E0080-E00FF, U+E01F0-E0FFF), except
   the visible prepended marks U+0600-U+0605, U+06DD, U+070F, U+0890, U+0891, U+08E2, U+110BD and U+110CD. Variation
   selectors and Khmer inherent vowels (U+17B4-17B5) remain allowed at issue time. Parsing, signature checks, digests
   and `verifyMerchantProfile` keep the set above. An older invoice with such a character still opens but cannot be
   signed again or rebuilt.
14. **Invoice v2 (`bufferPolicy`, spec 13, ADR-0024).** `Invoice.v` is now `1 | 2`; v2 adds the required public field
    `bufferPolicy {accepted, maxWei, minWei, refund: 'none'}` and v1 must not carry it. `createInvoice` emits v2 only when a
    policy is given, so v1 links, signatures and vectors are unchanged. The signature domain string stays
    `GhostPay.Invoice.v1\0` (it names the signing scheme, and `v` is inside the signed canonical invoice); the envelope stays
    `#gpi=v1.`. Older parsers reject v2 at `v` (fail closed). The policy is enforced by the payer app only, not on-chain.
15. **Opt-in signer policy restored from PR #218** (`b1327d4d0e263fdfc7d4fb0b5546b18de2d7434e`).
    `ParseOptions.requirePinnedSigner` returns only `trusted-seller` invoices when set. Invalid signatures throw
    `InvalidSignatureError` (`INVALID_SIGNATURE`) before a valid but unpinned key throws `UntrustedSignerError`
    (`UNTRUSTED_SIGNER`). An empty or missing pin set rejects every parsed invoice. `openFragment` can still
    request a passphrase before an invoice exists to authenticate. Earlier validation errors retain their types.
    Both codes have static guidance in `packages/ux-core`. This is an additive shared API restoration: no current
    browser caller opts in, no signature/encryption format changes, and default invoice review is unchanged.
16. **Three rejections have their own class** (no input is newly accepted). A recognized signed container that lacks
    only `sig` is `MissingSignatureError` (was `SchemaError`, still a subclass of it). A `#gpi=vN.` prefix above 1
    (was `FragmentFormatError`) or an invoice `v` above 2 (was `SchemaError`) is `NewerVersionError`; in `A256GCM` the
    version is read after GCM authentication and before the private part is validated. Missing Web Crypto (was
    `UnsupportedError`), a failed key import or a failed scrypt derivation while opening (each was the raw provider
    error), and an `AbortError` or `NotSupportedError` from AES-GCM (was `DecryptionError`, or `WrongPassphraseError`
    under a passphrase) are `VerificationUnavailableError`. The last does not give a passphrase oracle: a wrong
    passphrase or tampering fails the GCM tag as `OperationError`, which keeps its old class. All three have static
    guidance in `packages/ux-core`.
    The web app, CLI and SDK intake still accept only `#gpi=v1.` and name a newer prefix as a newer version. So do the
    web QR import, request file (code `NEWER_VERSION`) and receipt invoice input.
