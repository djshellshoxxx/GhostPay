# @ghostpay/invoice-schema

GhostPay v1 invoice object, canonical serialization, signing and URL-fragment envelope
(ADR-0002 signing, ADR-0005 encryption, DEVELOPER_SPECIFICATION Module C). No UI, RPC or DOM dependencies;
runtime deps are `@noble/curves` and `@noble/hashes` only, and AES-256-GCM uses Web Crypto (`crypto.subtle`).

## Usage

```ts
import { createInvoice, signInvoice, encodeFragment, parseFragment, checkExpiry,
         isTrustedSeller } from '@ghostpay/invoice-schema';

const invoice = createInvoice({ chainId, metaAddress, fiat, token, amountPolicy, quote,
                                expiresAt, lineItems, tax, feePolicy, memo, signer });
const signed = signInvoice(invoice, invoiceSigningKey);          // dedicated key, never spend/view keys
const fragment = await encodeFragment(signed, { encrypt: true }); // '#gpi=v1.<base64url(envelope)>'

const parsed = await parseFragment(location.hash, { pinnedSigners: [merchantSignerKey] });
parsed.verification;            // { signatureValid, signerPinned }
checkExpiry(parsed.invoice, Math.floor(Date.now() / 1000));
if (isTrustedSeller(parsed)) { /* only now may the UI say the seller key is pinned */ }
```

### Requiring a known seller

A valid signature proves that the embedded key signed these invoice bytes. It does not identify the seller:
someone else can sign a different invoice naming their own payment address. Obtain a seller key through a
trusted channel before pinning it. A caller that requires an already known seller can opt into rejection:

```ts
const parsed = await parseFragment(location.hash, {
  pinnedSigners: [merchantSignerKey],
  requirePinnedSigner: true,
});
// Every returned invoice has trust === 'trusted-seller'. Still check expiry and payment policy.
```

This option applies to both `parseFragment` and `openFragment`, for plaintext, encrypted and passphrase
links. It throws `InvalidSignatureError` (`INVALID_SIGNATURE`) if the signature does not verify, before
checking the pins. A valid signature from a key outside the pin set throws `UntrustedSignerError`
(`UNTRUSTED_SIGNER`). Missing or empty pins trust nobody. Pins compare case-insensitively as compressed
66-character hex keys, without a `0x` prefix. Only an absent option or explicit `false` disables the guard;
other values from untyped callers enforce it. Earlier format, schema and decryption errors retain their types.

### Why a link was rejected

All of these reject the link. The class only says why:

- `MissingSignatureError` (`MISSING_SIGNATURE`, path `sig`, a `SchemaError` subclass): the envelope or decrypted body
  has every field but `sig`. A present but malformed `sig` stays `SchemaError`.
- `NewerVersionError` (`NEWER_VERSION`): a `#gpi=vN.` prefix above 1, or an invoice `v` above 2. Inside an encrypted
  link it is reported only after decryption authenticates.
- `VerificationUnavailableError` (`VERIFICATION_UNAVAILABLE`): Web Crypto is missing, the key import fails, the AES
  operation is aborted or unsupported, or scrypt cannot finish while opening. Nothing was judged, so it is neither a
  damaged link nor a wrong passphrase. Plaintext links need no Web Crypto.

Without a passphrase, `openFragment` can return `needsPassphrase` before the policy is checked. Its header
is unauthenticated; it is not a trusted invoice. Reuse the same required-pinning policy when opening the
decrypted invoice. The default parser still returns signature/trust information for review; callers must
block `invalid-signature` results. The current browser Pay flow uses that default, blocks invalid signatures,
and labels unpinned keys. Adding this shared option does not make Pay require pinned sellers.

### Passphrase-protected links (ADR-0020)

```ts
const fragment = await encodeFragment(signed, { passphrase });   // alg "A256GCM-PW", scrypt N=2^17
const r = await openFragment(location.hash);                       // no KDF work yet
if (r.status === 'needsPassphrase') {
  // r.header = { chainId, signer, kdf } is UNAUTHENTICATED: show as "claimed" only.
  const again = await openFragment(location.hash, { passphrase: typed }); // WrongPassphraseError on failure
}
```

`parseFragment(hash, { passphrase })` works too; without a passphrase it throws `PassphraseRequiredError`.
Supplying a passphrase for a link that is not passphrase-protected throws `PassphraseUnexpectedError` (a swapped link
must not look "unlocked"). Passphrase: NFKC, at least 10 code points, at most 1024 UTF-8 bytes, no lone surrogates
(`PassphrasePolicyError`). Creating a link also needs 10 code points as typed, before NFKC. Wrong passphrase and any tampering of header, KDF parameters, salt, nonce or ciphertext all
give the single `WrongPassphraseError`.

## Format

### Local payment request files

`serializePaymentRequestFile(fragment)` wraps an existing invoice fragment without changing it.
Use the generic filename `PAYMENT_REQUEST_FILE_NAME` (`ghostpay-request.gpr.json`) and
`application/json`. The file contains exactly:

```json
{"format":"ghostpay-payment-request","version":1,"fragment":"#gpi=v1.<unchanged-envelope>"}
```

`parsePaymentRequestFile(text)` returns those three fields after checking the closed schema,
strict JSON, canonical base64url, the 24 KiB UTF-8 file cap, and the existing 16 KiB decoded-envelope
cap. Outer JSON whitespace is permitted. The fragment is never trimmed, normalized, re-signed,
decrypted or rewritten. The synchronous helpers use no network, storage or DOM APIs.
Callers must decode file bytes with a fatal UTF-8 decoder before parsing.

Parsing the transport **does not authenticate the invoice or seller**. Feed the returned fragment
through the ordinary explicit import review and `openFragment` checks, including signature status,
signer pins, passphrase requirements, expiry and payment approval. Invalid invoice content can pass
the transport wrapper and must still fail at that existing boundary. Request files do not prove
payment or enforce global single-use, and other wallets need not support this GhostPay format.

`PaymentRequestFileError` extends `InvoiceError` with a fixed message and `reason: 'format' | 'size'`;
its codes are `FRAGMENT_FORMAT` and `FRAGMENT_TOO_LARGE`, respectively. A file that holds a `#gpi=vN.` link with N
above 1 has reason `'format'` and code `NEWER_VERSION`. It retains no source input.
The wrapper adds no encryption: anyone holding a bearer-key fragment can read its invoice.
Keep passphrases separate. Download history, file synchronization and forwarded copies can persist
the request. The file intentionally contains no source origin, trusted-seller claim or extra labels.

### Invoice envelopes

- Canonical JSON: sorted keys, no whitespace, NFC strings, safe non-negative integers only (large values are
  decimal strings), UTF-8. The parser rejects duplicate keys, `__proto__`/`constructor`/`prototype`, floats, huge
  numbers, NaN, deep nesting, and any input that is not byte-for-byte the canonical form.
- Signature: ECDSA secp256k1 (low-s, 64-byte compact) over `keccak256("GhostPay.Invoice.v1\0" || canonicalBytes)`,
  verified against the embedded `signer` key. It covers the complete plaintext invoice, including private fields.
- Envelope: `{alg:"none",inv,sig}` or `{alg:"A256GCM",pub,enc:{k,n,c},sig}` encoded as unpadded canonical base64url.
  Encrypted: random 256-bit key and 96-bit nonce per encryption, `AAD = "GPI1" || chainId (u64 BE) || signerPubKey (33 bytes)`.
- Passphrase envelope: `{alg:"A256GCM-PW",chainId,signer,kdf:{N,r,p,s},enc:{n,c}}` (s, n, c are strict base64url).
  Plaintext is canonical `{inv,sig}`: the whole invoice (amount, meta-address, token, line items) and the signature are
  encrypted; only chainId, signer and KDF parameters are in clear. Key = scrypt(NFKC(passphrase), 16-byte random salt,
  N in {2^15, 2^16, 2^17}, r=8, p=1, 32 bytes). AAD = `"GPI1-PW\0" || chainId (u64 BE) || signer (33) || N || r || p
  (u32 BE each) || salt`. The parser rejects any other N/r/p before deriving, so a link costs at most one 2^17 scrypt.
- Limit: 16384 decoded bytes (16385 is rejected). Errors are typed subclasses of `InvoiceError` with fixed messages.

## Security notes

- **The fragment is a bearer secret** in `none`/`A256GCM` mode. The AES key is inside it, so anyone holding the link can
  read the invoice. Encryption only keeps line items away from casual observers of partial data; it is not access control.
- **Passphrase mode is only as strong as the passphrase.** Anyone with the link can run an offline guessing attack at
  scrypt cost (2^17 by default). Use a long random passphrase and send it on a different channel from the link.
  It hides the invoice from people who see only the link; it does not authenticate the seller (pin the signer for that),
  does not hide chainId/signer, and leaks the approximate invoice size. JS strings cannot be zeroized: the library zeroes
  its own passphrase bytes, derived key and plaintext buffers best effort only.
- **A valid signature is not a trusted seller.** It proves the embedded key signed these bytes. Only
  `signerPinned` (key matches a pin you obtained out of band) supports trust; `isTrustedSeller` encodes that in the type.
  Bare links offer an integrity self-check only. UI wording must not say "verified seller".
- **JavaScript cannot guarantee zeroization** of keys or plaintext; the invoice-signing key is a plain `Uint8Array` you own.
- Decoded strings are inert data: render as text, never as HTML. Never log the fragment or parsed private fields.
- Expiry is client-side policy only (ADR-0003); `checkExpiry` takes an injected clock and expiry is exclusive.
- Coverage thresholds and fuzzing give regression confidence, not a security proof. No external audit.

## Scripts

`npm run build | typecheck | test | lint` (from this directory).

Status: used by `apps/web` and `chain-adapters`; no external audit. Deviations: [`DEVIATIONS.md`](./DEVIATIONS.md).

## Text hygiene (S3-12)

Strict parsing (`validateInvoice`, `validatePrivatePart`, `parseFragment`) rejects, in every free-text field (line-item
`description` and `memo`), with a `ForbiddenCharacterError` (a `SchemaError` subclass, `code: 'FORBIDDEN_CHARACTER'`, `path` = the field):

- bidirectional controls U+202A-202E, U+2066-2069, U+200E, U+200F, U+061C;
- zero-width and invisible characters U+200B-200D, U+2060, U+FEFF, U+00AD (also U+180E, U+2028, U+2029);
- Unicode tag characters U+E0000-E007F;
- all other C0/C1 control characters (U+0000-001F, U+007F-009F), except that a line feed `\n` is allowed in `memo` only.

Lone surrogates and non-NFC text still raise plain `SCHEMA`. The error message never echoes the offending character.
Consumers should still render text as text; `apps/web` keeps its display sanitiser as defence in depth for already-stored data.

Issuing is stricter. `createInvoice`, `signInvoice` and `signMerchantProfile` (the profile `name`) also refuse format
controls (`Cf`), private-use characters, noncharacters, U+2800 (blank Braille), and non-variation default-ignorables
(U+034F, U+115F-1160, U+2065, U+3164, U+FFA0, U+FFF0-FFF8, U+E0080-E00FF and U+E01F0-E0FFF). The prepended marks
U+0600-U+0605, U+06DD, U+070F, U+0890, U+0891, U+08E2, U+110BD and U+110CD stay allowed: they are visible and used in
ordinary Arabic, Syriac and Kaithi text. The invoice functions throw `ForbiddenCharacterError`, `signMerchantProfile`
throws `SigningError`. Reading (parsing, signature checks, digests, `verifyMerchantProfile`) does not apply this rule,
so a link or profile signed earlier still opens. So text that reaches a reader can still hold these characters. The
issue rule leaves variation selectors (U+180B-180D, U+180F, U+FE00-FE0F, U+E0100-E01EF) and Khmer inherent vowels
(U+17B4-17B5) allowed until context-aware rules exist.
