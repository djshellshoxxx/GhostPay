# Seller-signed confidential invoices

The dormant P13 resolver accepts a versioned confidential invoice for the two experimental modes, `confidential-fhe` and `shielded-zk`. Both modes still refuse settlement. This format is a local candidate for ADR-0030 gate 11 and owner decision D3.

## Wire format

The confidential envelope has exactly four fields.

| Field | Wire value |
| --- | --- |
| `schema` | `ghostpay.confidential-invoice/v1` |
| `invoice` | Validated, unsigned GhostPay v1 or v2 invoice, including its nonce, chain and signer |
| `termsDigest` | `sha256:` followed by the lowercase hexadecimal SHA-256 of the UTF-8 canonical JSON of the entire signed confidential-terms/v1 sidecar, including its signature |
| `signature` | Lowercase hexadecimal encoding of the 64-byte compact low-s secp256k1 ECDSA signature made with the embedded invoice signer's private key |

The seller signs the Keccak-256 digest of the UTF-8 domain `GhostPay/confidential-invoice/v1\n` (one trailing line feed), followed by the UTF-8 canonical JSON of the three fields `schema`, `invoice` and `termsDigest`. Canonical JSON and base invoice validation come from `@ghostpay/invoice-schema`. The signing call uses `prehash: false` and deterministic low-s signatures. The sidecar retains its existing domain and commits to the ordinary *digest* of the unsigned base invoice, the chain, mode, asset and signer key.

`signConfidentialInvoice` takes the unsigned invoice, selected confidential mode, asset and seller signing key, and returns the envelope as `signedInvoice` alongside `terms`. The only invoice signature it produces covers the confidential envelope. Reading the base fields as an ordinary request cannot produce an independently verified ordinary invoice. The issuing and receiving paths allow the P13 local development chain (31337) and Ethereum Sepolia (11155111).

## Encrypted standalone file

The internal `createConfidentialRequestFileCodec(transportKey)` takes a dedicated non-extractable WebCrypto AES-256-GCM key established separately by both endpoints. Its `seal(request)` validates the envelope and sidecar before encrypting the canonical UTF-8 JSON of the object with exactly the keys `signedInvoice` and `terms`. Its `open(fileBytes)` authenticates the encrypted bytes, strictly decodes UTF-8 and JSON, and verifies the complete signed request before returning it. Senders and receivers must already possess the same key. The codec provides no key-exchange or passphrase protocol.

| Bytes in order | Encoding |
| --- | --- |
| Public version header | UTF-8 `GhostPay/confidential-request/v1\n` ending in one line feed |
| IV | Fresh 12-byte nonce from the existing P13 WebCrypto AES-GCM sealer |
| Encrypted body | Ciphertext of the complete canonical JSON request |
| Authentication tag | 16-byte GCM tag. The exact public header bytes are associated data |

The entire file, including the header, IV and tag, is limited to 16,384 bytes. Key material travels separately. Callers handling untrusted streams should apply this limit while reading. Export emits only encrypted request files. Ordinary request-file and QR encoders require an ordinary invoice signature and cannot encode this format. The encrypted exchange lives entirely in dormant P13 code.

## Mode resolution

Pass the authenticated envelope and sidecar returned by the file codec separately to `resolveInvoicePrivacyMode(signedInvoice, terms)`. `bindTermsToInvoice` returns the verified mode, signer and asset when the sidecar is present.

| Signed request | Received sidecar | Resolver result |
| --- | --- | --- |
| Confidential envelope | Exact seller-signed sidecar matching the invoice, chain, signer and commitment | Signed FHE or shielded mode |
| Confidential envelope | Missing, malformed, changed, or a different valid seller-signed sidecar | Refused |
| Confidential envelope with either or both binding fields removed | Any | Refused |
| Ordinary signed v1/v2 invoice | Valid legacy sidecar for that invoice | Mode in the sidecar |
| Ordinary signed v1/v2 invoice | Absent | Standard |
| Either format with an invalid invoice signature | Any | Refused |

An ordinary v1/v2 invoice with a removable sidecar retains its legacy downgrade risk. Existing signatures cannot gain a commitment retroactively. The seller must issue a confidential envelope to obtain the new property. The commitment identifies one set of terms per signed envelope. A seller can still issue a different signed request or independently authorize an ordinary payment. Recognizing the intended seller also requires the payer to authenticate the seller's invoice-signing key.

Implementation and regression tests are in `packages/confidential-amounts/src/future/p13/{terms.ts,confidentialInvoice.test.ts}`. The signed request authenticates intent. The existing availability, asset, expiry and settlement checks still govern any future payment.
