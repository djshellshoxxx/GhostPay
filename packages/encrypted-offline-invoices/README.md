# @ghostpay/encrypted-offline-invoices

P04 provider facade for encrypted, authenticated offline invoices.

## Status

- Dormant and default off. No app or package imports it.
- Evidence level is `fixture-only` (see `capability()`). Tests use synthetic keys and in-memory fixtures.
- Not audited. No independent review has been done.
- Testnets only. Nothing is deployed and there is no release.
- It depends on P06 and P11, which are spec-only on their branches. Local stand-ins are used (see
  [DEVIATIONS.md](DEVIATIONS.md)).

## What it is

A facade over `@ghostpay/invoice-schema`. It selects, binds, bounds and gates the formats that package already
defines:

- `A256GCM`: the AES key travels inside the link (ADR-0005).
- `A256GCM-PW`: scrypt passphrase mode (ADR-0020).
- Signed canonical invoices (ADR-0002), and `#gpi=v1.` links and `.gpr.json` payment-request files.

It adds no new cryptography. It never changes signed bytes. It has no network, storage, logging or DOM access.
All side effects go through sinks that the composition root registers.

What it adds on top:

- Strict, closed, bounded draft validation.
- A metadata policy that removes optional private text before signing.
- Scoped, in-memory, non-serializable handles for keys, passphrases, artifacts and private fields.
- Preview, then explicit grant, then one approved sink export.
- Session, cancel and deadline checks after every await.
- A payment eligibility check that never trusts offline success alone.

Offline success means structure and signature only. It does not check the chain, a deployment manifest or a
price.

## Usage

```ts
import {
  assessPaymentEligibility,
  createOfflineInvoiceProvider,
  type InvoiceArtifactSink,
} from '@ghostpay/encrypted-offline-invoices';

// The composition root owns the sinks. Each one is a closed, reviewed adapter.
const sink: InvoiceArtifactSink = {
  sinkId: 'clipboard.copy',
  media: ['url'],
  deliver: async (payload, signal) => {
    // signal is provider-owned: it aborts on lock(), an observed session change, revokeArtifact or cancelling the
    // exporting, previewing or authorizing operation (real AbortSignal). Check it after every await and write
    // nothing once it is aborted.
    /* consumer code: write payload.text, then forget it */
  },
};

const provider = createOfflineInvoiceProvider({
  clock: () => Date.now(),
  currentSessionEpoch: () => session.epoch, // safe integer; strictly increases on lock, unlock or seller change
  linkBaseUrl: 'https://example.org/app/', // https, or http on loopback; no query or fragment
  sinks: [sink], // id, media and deliver are snapshotted here; later edits to the object change nothing
});

// One operationId per user action. Preview, authorization and export of one export share it; nothing else does.
const ctx = (operationId: string) => ({
  operationId,
  sessionEpoch: session.epoch,
  signal: abort.signal,
  deadlineMs: Date.now() + 30_000,
});

// 1. Import a 32-byte invoice-authentication key. Only this role may sign.
const signer = unwrap(provider.importSigningKey(keyBytes, 'invoice-authentication'));

// 2. Prepare. All fields are strings. Signed terms are never defaulted.
const prepared = unwrap(
  await provider.prepare(
    {
      version: 1,
      chainId: '84532',
      assetId: 'native', // or a lowercase 0x token address
      amountAtomic: '1250000',
      expiresAt: '1800003600000', // UTC epoch ms, second-aligned, in the future
      recipientMetaAddress: metaAddress, // st:eth:0x<spendPub><viewPub>
      metadataPolicyId: 'p04.private-notes.v1',
      feePolicy: 'seller_pays',
      referenceCurrency: 'USD',
      protection: 'bearer-key', // 'none' | 'bearer-key' | 'separate-secret'
      privateFields: { memo: 'Order 42' },
    },
    signer,
    ctx('prepare-1'),
    // 4th argument: passphrase handle, required only for 'separate-secret'
  ),
);
prepared.summary; // digests, size, protection, disclosureCodes. No envelope, no private text.

// 3. Export: preview, explicit approval, then one grant delivers to one sink.
const preview = unwrap(provider.previewExport(prepared.artifact, 'url', sink, ctx('export-1')));
// Show preview.disclosureCodes and preview.payloadDigest to the user. Wait for an explicit gesture.
const grant = unwrap(provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx('export-1')));
await provider.export(prepared.artifact, grant, sink, ctx('export-1')); // grant is consumed
// A lock, session change, cancellation or revocation during delivery returns that failure, not `published`.

// 4. Import untrusted text (link, QR text, or .gpr.json text). It stays unverified until open().
const artifact = unwrap(provider.importArtifact(pastedText, 'url'));
const passphrase = unwrap(provider.createPassphrase(typed)); // only for separate-secret links
const opened = unwrap(
  await provider.open(artifact, passphrase, ctx('open-1'), {
    pinnedSigners: [knownSellerKey],
    requirePinnedSigner: true,
  }),
);
opened.amount; // authenticated payment terms
opened.signerPinned; // a key match, not a real-world identity

// 5. Private text only on an explicit call.
if (opened.privateFields) {
  const fields = unwrap(provider.revealPrivateFields(opened.privateFields, ctx('reveal-1')));
  fields.memo; // plain text: never render as markup
}

// 6. Before paying, the consumer supplies fresh checks.
const eligibility = assessPaymentEligibility(opened, {
  nowMs: Date.now(), // epoch milliseconds; seconds or 0 give 'invalid-checks'
  selectedChainId: '84532',
  selectedAssetId: 'native',
  manifestVerified: true,
  expectedRecipientMetaAddress: metaAddress,
  expectedAmountAtomic: '1250000',
  reviewedCanonicalDigest: opened.canonicalDigest,
});
eligibility.eligible; // false if any blocker is listed in eligibility.blockers
// Only the exact object `open` returned is accepted (a copy gives 'unauthenticated-invoice'), and only v1
// seller_pays fixed-token invoices without a buffer policy can be eligible (fiat quotes, v2 and payer_pays give
// 'unsupported-terms'); after revokeArtifact, lock() or a session change the result is 'stale-invoice'.
// Line items that do not add up to the signed fiat total give 'totals-mismatch', as in the apps/web review.

provider.lock(); // disposes every handle, preview and grant
```

`unwrap` stands for a consumer helper that returns `value` when `ok` is true and handles `code` otherwise.
`importArtifactFile(file, ctx)` reads a file-like object after its declared size passes the request-file bound.
`revokeArtifact(handle)` disposes any provider handle (artifact, key, passphrase, grant or private fields). For an
artifact it also disposes everything derived from it and aborts its in-flight deliveries. Roles are asserted by the
caller (P06 stand-in): the provider only refuses non-signing roles for signing, signer keys that appear in the
recipient meta-address, and the same key live under two roles at once.

## Protection modes and who can read what

| Mode              | Link contents                   | Who can read the payment terms and private text                                                                             |
| ----------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `none`            | Plain signed invoice            | Anyone who holds the link. Private text is refused (`PROTECTION_REQUIRED`).                                                 |
| `bearer-key`      | `A256GCM`, key inside the link  | Anyone who holds the link. The key travels with the ciphertext.                                                             |
| `separate-secret` | `A256GCM-PW`, scrypt passphrase | Holders of both the link and the passphrase. Chain id, signer key and KDF parameters stay in clear text in the link header. |

Notes:

- `bearer-key` only protects against parties that never see the link. It is not recipient authentication.
- A valid signature proves the signer key signed these bytes. It does not identify a seller.
- Every summary, preview and opened result carries `disclosureCodes`. A code says who can see what. None claims
  anonymity.
- The settlement itself is public on chain, and a wallet and its RPC see the payment fields.

## Error codes

Every entry point returns `{ ok: true, value }` or `{ ok: false, code, retryable }`. Results never carry input
text. `retryable` is true only for `BUSY`, `PASSPHRASE_REQUIRED` and `WRONG_PASSPHRASE`.

| Code                        | Meaning                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `DRAFT_INVALID`             | Draft is not exactly the documented shape or a field is malformed.                          |
| `DRAFT_TOO_LARGE`           | Draft or a private field exceeds its byte bound.                                            |
| `UNSUPPORTED_VERSION`       | Draft `version` is not 1.                                                                   |
| `UNSUPPORTED_FIELD`         | Draft has a key outside the closed set (including private fields other than `memo`).        |
| `UNSUPPORTED_POLICY`        | `metadataPolicyId` is not a known policy.                                                   |
| `PROTECTION_REQUIRED`       | Private text would be retained but `protection` is `none`.                                  |
| `EXPIRY_NOT_SECOND_ALIGNED` | Expiry in ms is not a multiple of 1000. It is never rounded.                                |
| `EXPIRY_OUT_OF_RANGE`       | Expiry is above 9999-12-31T23:59:59Z.                                                       |
| `EXPIRED`                   | Draft expiry is not in the future, or a preview, grant or invoice has expired.              |
| `KEY_ROLE`                  | Wrong key role, invalid key bytes, or the signer key equals a payment key in the recipient. |
| `INVALID_HANDLE`            | Handle is forged, cloned, disposed or the wrong kind.                                       |
| `HANDLE_LIMIT`              | The live handle or preview limit is reached.                                                |
| `PASSPHRASE_POLICY`         | Passphrase fails the invoice-schema policy.                                                 |
| `PASSPHRASE_REQUIRED`       | The link needs a passphrase and none was given. Retryable.                                  |
| `PASSPHRASE_UNEXPECTED`     | A passphrase was given where it does not apply.                                             |
| `WRONG_PASSPHRASE`          | Decryption failed. Wrong passphrase and tampering give the same code. Retryable.            |
| `ARTIFACT_MALFORMED`        | Imported text or file is not a well-formed invoice link or request file.                    |
| `ARTIFACT_TOO_LARGE`        | Imported text, file or envelope is over the size bound.                                     |
| `ARTIFACT_UNSUPPORTED`      | Format, version or KDF parameters are not supported.                                        |
| `ARTIFACT_TAMPERED`         | Authenticated decryption failed.                                                            |
| `ARTIFACT_UNVERIFIED`       | The artifact was imported but not yet opened, so it cannot be exported.                     |
| `INVALID_SIGNATURE`         | Signature does not verify.                                                                  |
| `UNTRUSTED_SIGNER`          | Valid signature from a key outside the required pin set.                                    |
| `SENSITIVE_URL_PART`        | The envelope marker appears outside the URL fragment.                                       |
| `URL_INVALID`               | URL or link base is not acceptable.                                                         |
| `MEDIUM_UNSUPPORTED`        | Unknown medium, or the sink does not support it.                                            |
| `QR_CAPACITY`               | The link is longer than the QR byte-mode capacity.                                          |
| `SINK_NOT_REGISTERED`       | The sink object was not registered at provider creation.                                    |
| `SINK_MISMATCH`             | The sink differs from the one previewed.                                                    |
| `SINK_FAILED`               | The sink threw. The grant is already consumed.                                              |
| `PREVIEW_UNKNOWN`           | Preview id is malformed, unknown or already used.                                           |
| `DIGEST_MISMATCH`           | Approved digest, artifact or payload differs from the preview.                              |
| `GRANT_INVALID`             | Grant is forged, consumed, or bound to another artifact or operation.                       |
| `STALE_SESSION`             | The session epoch changed.                                                                  |
| `CANCELLED`                 | The abort signal fired.                                                                     |
| `DEADLINE`                  | The deadline passed. It is capped at 30 s from the start.                                   |
| `BUSY`                      | Another passphrase KDF is in flight on this provider. Retryable.                            |
| `CONTEXT_INVALID`           | Operation context or an option is malformed, or the preview belongs to another operation.   |
| `INTERNAL`                  | Invariant or platform failure. No detail is returned.                                       |

## Limits

`LIMITS` in `src/types.ts`. These are targets pending browser and mobile benchmarking. They are not measured
guarantees.

| Name                   | Value                                                     |
| ---------------------- | --------------------------------------------------------- |
| `maxDraftBytes`        | 32768                                                     |
| `maxPrivateFieldBytes` | 2048 (invoice-schema also caps a memo at 500 code points) |
| `maxPrivateTotalBytes` | 8192                                                      |
| `maxEnvelopeBytes`     | 16384                                                     |
| `maxImportTextChars`   | 24576                                                     |
| `maxQrBytes`           | 2953                                                      |
| `operationBudgetMs`    | 30000                                                     |
| `previewTtlMs`         | 120000                                                    |
| `maxLiveHandles`       | 256                                                       |

## Commands

```bash
npm test -w @ghostpay/encrypted-offline-invoices
npm run typecheck -w @ghostpay/encrypted-offline-invoices
npm run lint -w @ghostpay/encrypted-offline-invoices
npm run build -w @ghostpay/encrypted-offline-invoices
```

Build `@ghostpay/invoice-schema` first (`npm run build:libs`).

## Docs

- [DEVIATIONS.md](DEVIATIONS.md): where this package departs from the P04 spec sketch.
- [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md): assets, adversaries, residual risk and limitations.
- [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md): requirement matrix with evidence.
