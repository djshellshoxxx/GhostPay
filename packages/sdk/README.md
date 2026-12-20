# @ghostpay/sdk

Build, sign and review GhostPay invoices locally. This private workspace package is experimental and testnet only. An invoice
signature covers the invoice data. Payment confirmation requires separate on-chain evidence.

## Prepare the workspace

Use Node.js 22 with Web Crypto or a browser with Web Crypto in a secure context. From the repository root, install the
locked dependencies and build the SDK and its dependencies.

```sh
npm ci --ignore-scripts
node scripts/build-workspaces.mjs --workspace @ghostpay/sdk
```

Declare `@ghostpay/sdk` and `@ghostpay/invoice-schema` at version `0.1.0` in the consuming workspace. The two examples
below share one TypeScript module. In separate seller and payer applications, configure the same trusted checkout page
independently and create a client in each.

## Create a fixed testnet invoice

Replace the example page with the exact HTTPS URL of your verified checkout, including its path. Supply the seller's
receiving meta-address, the current Unix time in whole seconds and a **disposable 32-byte copy** of the invoice signing
key. Keep the original in your protected key store. The function clears the supplied buffer even if validation fails.
Keep spending and viewing secrets out of this flow.

```ts
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { createClient, type NewInvoice } from '@ghostpay/sdk';

const payPage = 'https://pay.example.test/GhostPay/';
const client = createClient();

async function makeLink(signingKey: Uint8Array, metaAddress: string, nowSeconds: number) {
  try {
    const expiresAt = nowSeconds + 3600;
    const fields: NewInvoice = {
      chainId: 84532,
      metaAddress,
      signer: signerPublicKeyHex(signingKey),
      token: 'native',
      amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000000000000' },
      feePolicy: 'seller_pays',
      quote: { source: 'seller:fixed', timestamp: nowSeconds, expiresAt, maxSlippageBps: 0 },
      expiresAt,
      fiat: { currency: 'USD', minorUnits: '0' },
      tax: { rateBps: 0, minorUnits: '0' },
      lineItems: [],
    };
    const invoice = client.invoices.build(fields);
    const signed = client.invoices.sign(invoice, signingKey);
    return client.invoices.toLink(signed, { baseUrl: payPage, encrypt: true });
  } finally {
    signingKey.fill(0);
  }
}
```

This requests 0.001 Base Sepolia ETH before the seller's fee. The fixed amount is a positive decimal integer string in
wei, bounded by `uint256`. The empty breakdown and zero fiat fields omit a fiat price. The SDK generates a fresh nonce.
If adding details, use at most 50 line items, 200 Unicode code points per description and 500 per memo. The entire decoded
envelope must fit in 16,384 bytes, including encryption overhead.

## Review a received link

Read the link as text without navigating to it. The SDK accepts multiple valid checkout URLs. The invoice signature
doesn't bind the page origin or path. This example first requires the configured page immediately followed by the
invoice fragment, excluding alternate origins, paths and query strings.

Obtain the trusted signing public key through an independent channel. Use the 66-character compressed hex key without
`0x`. Supply a fresh clock value for each review.

```ts
async function reviewLink(link: string, trustedSigner: string, nowSeconds: number) {
  if (!link.startsWith(payPage + '#gpi=v1.')) return { status: 'wrong-page' } as const;
  const result = await client.invoices.verify(link, {
    nowSeconds,
    expectedChainId: 84532,
    pinnedSigners: [trustedSigner],
  });
  if (!result.parsed) return { status: 'rejected', code: result.invoiceCode } as const;
  const { verdict, invoice } = result;
  if (!verdict.ok) return { status: 'blocked', blockers: verdict.blockers } as const;
  if (!verdict.mayShowVerifiedSeller) return { status: 'unknown-key' } as const;
  return { status: 'review', invoice, warnings: verdict.warnings } as const;
}
```

| Result | What to do |
|---|---|
| `wrong-page` | Stop. Verify the checkout address independently. |
| `rejected` | Stop. Use the error code without exposing the link. |
| `blocked` | Stop on any blocker, including an invalid signature, expiry or chain mismatch. Expiry starts at `expiresAt`. |
| `unknown-key` | Stop. A valid signature alone can yield `ok: true`. Check the signing key independently. |
| `review` | Show the recipient, network, asset, exact amount, fee policy, expiry and warnings before any wallet action. |

A matching pin establishes continuity with a key. It cannot establish a person's identity. If using `verifyInvoice`
on a previously parsed invoice, supply `pinnedSigners` again. The SDK reserves `mode: 'test'` for local chain IDs
31337–31399. Base Sepolia uses the default mode with `expectedChainId: 84532`.

For a passphrase-protected invoice, supply `passphrase` to `toLink` when creating the link. Share it separately and
pass it to `client.invoices.verify` or `verifyFragment` during review. A protected link opened without its passphrase
yields `PASSPHRASE_REQUIRED`.
`PASSPHRASE_POLICY` indicates an invalid passphrase format, while `PASSPHRASE` covers an incorrect passphrase or a
damaged link. `PASSPHRASE_UNEXPECTED` indicates that the supplied passphrase was for a link without passphrase protection.
Each returns `parsed: false` without a verdict. Invalid review settings, such as a malformed chain ID or clock value,
can throw a typed error instead. Keep the passphrase out of logs and URLs.

## Keep the fragment private

- Treat the entire `#gpi=v1.` fragment as a secret. With `encrypt: true`, the fragment carries the key for `lineItems`
  and `memo`. Anyone with the link can read those fields. Other invoice fields remain visible in the envelope.
- Browsers omit fragments from HTTP requests. Page scripts can read them. Keep links and parsed data out of logs,
  analytics, query strings and error reports. Render user-supplied fields as plain text.
- Set `baseUrl` on `toLink` without credentials, query or fragment. HTTP is limited to development on `localhost`,
  `127.0.0.1` or `[::1]`. For an HTTP onion mirror, omit `baseUrl`, open a separately verified copy of the app
  in Tor Browser and paste the bare fragment into Pay. The full-link example above deliberately rejects bare fragments.

The invoice helpers run without a network request. Creation can throw `SdkInputError` for bad link options or
`SdkInvoiceError` for a schema or encoding failure. `invoiceBuilder` copies ordinary data from defaults and patches
when supplied. Missing required fields surface when you call `build()`. Use `invoiceCode` and `path` where available.
See the [verification rules](../../docs/remote/usability/specs/invoice-verification-api.md)
and [privacy limits](../../docs/user/privacy-limits.md).

To check these examples from the repository root, run `npx vitest run --root packages/sdk src/readme.test.ts`.

To check the built packages together, run `npm run build:libs` followed by
`node --test packages/sdk/browser/portable.test.mjs` with Playwright Chromium installed.
Set `GHOSTPAY_CHROMIUM` to use an existing Chromium executable. The check transfers a synthetic
payment request as PNG QR images between two offline browser contexts. It also stops a canvas
video stream during a scan, so it needs no camera, wallet, RPC provider or test funds.
