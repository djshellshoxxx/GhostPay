# @ghostpay/sdk

Typed helpers for GhostPay invoices: build, sign, share as a link, and verify a received link.

**Status.** Experimental. Testnet only. Not audited. Nothing is deployed or hosted. The package is private and
`UNLICENSED`: it is a workspace package, not published to npm. Read the root `README.md` "Status" section and
`docs/user/privacy-limits.md` before describing GhostPay to anyone. GhostPay reduces address reuse. It gives no
anonymity guarantee.

## What it does

- Builds and validates invoices (`@ghostpay/invoice-schema` is the only runtime dependency).
- Signs an invoice with a 32-byte secp256k1 key that you hold. The SDK never stores, logs or sends the key.
- Encodes a signed invoice as a link whose `#gpi=v1.` fragment carries the invoice. Optional encryption of line items and memo.
- Verifies a received link into a structured verdict (`ok`, `blockers`, `warnings`, `trust`). `verifyInvoice` and `verifyFragment` use no network, no clock and no randomness: you pass `nowSeconds`. `client.invoices.verify` takes the time from the client clock (`now` option, default `Date.now`) unless you pass `nowSeconds`.
- Emits local-only events to listeners you register. Nothing leaves the process.
- Ships typed errors, JSON Schemas and React hook factories. React is not a dependency.

Everything above works offline, in Node 22 or later or in a browser, and needs no server. It needs Web Crypto: `crypto.getRandomValues` for fresh nonces and keys, and `crypto.subtle` for `encrypt: true` and passphrase links. Without them the call throws `SdkInvoiceError`.

## Use it from another workspace package

```bash
npm ci --ignore-scripts && npm run build:libs
```

Consumers import from `dist/`, so rebuild with `npm run build -w @ghostpay/sdk` after changing the SDK.
Add `"@ghostpay/sdk": "0.1.0"` to the consumer's `package.json` dependencies (exact pin, workspace link).

## Quick start

You supply three things: `signingKey` (32 bytes you keep safe), `metaAddress` (your receiving meta-address) and
`nowSeconds` (a clock value, whole seconds). `signerPublicKeyHex` comes from `@ghostpay/invoice-schema`; the SDK does
not re-export it.

```ts
import { createClient, type NewInvoice } from '@ghostpay/sdk';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';

const signer = signerPublicKeyHex(signingKey);

const newInvoice: NewInvoice = {
  chainId: 84532, // Base Sepolia (testnet)
  metaAddress, // the receiving meta-address you generated
  fiat: { currency: 'USD', minorUnits: '12345' }, // $123.45, integer minor units as a string
  token: 'native',
  amountPolicy: { mode: 'fiat_quote' },
  quote: { source: 'chainlink:eth-usd', timestamp: nowSeconds, expiresAt: nowSeconds + 600, maxSlippageBps: 50 },
  expiresAt: nowSeconds + 3600,
  lineItems: [{ description: 'Consulting, 2 hours', quantity: '2', unitMinorUnits: '5000' }],
  tax: { rateBps: 500, minorUnits: '345' },
  feePolicy: 'seller_pays',
  signer, // public key of signingKey, from signerPublicKeyHex
};
```

Build, sign and turn it into a link:

```ts
const client = createClient();
const invoice = client.invoices.build(newInvoice);
const signed = client.invoices.sign(invoice, signingKey);
const link = await client.invoices.toLink(signed, { baseUrl: 'https://pay.example.test/', encrypt: true });
```

Money is always a decimal string in integer minor units. The SDK never rounds and never uses floating point for amounts.
Zero `signingKey` after use. The SDK cannot do that for you because you own the buffer.

### The link is a secret

The link fragment is a secret. The part after `#` is the invoice. With `encrypt: true` it also holds the decryption key. Browsers do not send the
fragment to servers, so keep it there: do not move it into a query string, a log line, an analytics event or an error
report. Treat a link like a bearer credential.

## Verify a received link

```ts
const result = await client.invoices.verify(link, {
  nowSeconds,
  pinnedSigners: [signer], // keys you trust from a channel other than the link itself
  expectedChainId: 84532,
});
if (!result.parsed) return `rejected: ${result.invoiceCode}`;
if (!result.verdict.ok) return `blocked: ${result.verdict.blockers.join(', ')}`;
const trusted = result.verdict.mayShowVerifiedSeller; // true only for a valid signature from a pinned key
```

`verify` never throws on a bad link. An unparsable link returns `parsed: false` with an invoice-schema error code, and
never echoes the input. `verifyFragment` and `verifyInvoice` are the same logic without a client.

### Reading the verdict

`ok` is true when there is no blocker. It means "no known problem". It is not a statement about who the seller is.
A valid signature proves the invoice was not altered under the embedded key. Only a key you pinned out of band
(`trust: 'trusted-seller'`) ties it to a seller you chose to trust, and `mayShowVerifiedSeller` is true only then.
Do not show seller-identity wording to a user unless that flag is true.

| Code | Severity | When |
|---|---|---|
| `invalid-signature` | block | The signature does not match the invoice. |
| `invoice-expired` | block | `nowSeconds` is at or after `expiresAt`. |
| `chain-mismatch` | block | `expectedChainId` is set and differs. |
| `test-invoice-in-live-mode` | block | Chain id 31337 to 31399 while `mode` is `live` (the default). |
| `live-invoice-in-test-mode` | block | Any other chain id while `mode` is `test`. |
| `test-chain-without-marker` | warn | Test chain id without the `[TEST - NO REAL FUNDS] ` memo prefix. |
| `quote-expired` | warn | The quote lapsed but the invoice has not. |
| `expires-soon` | warn | Less than 300 seconds left. |
| `unpinned-signer` | warn | Valid signature from a key you did not pin. |
| `unencrypted-private-part` | info | Line items travel in clear in the link. |

An expired invoice is a client-side warning. It does not reverse or cancel any transfer.

## Errors

Every error extends `SdkError` and has a fixed message. Messages never contain request bodies, response bodies, API
keys, fragments or other caller input. Switch on `code`.

| Class | `code` | Extra fields |
|---|---|---|
| `SdkConfigError` | `CONFIG` | none |
| `SdkInputError` | `INPUT` | `field` |
| `SdkInvoiceError` | `INVOICE` | `invoiceCode`, `path` |
| `SdkHttpError` | `HTTP` | `status` |
| `SdkNetworkError` | `NETWORK` | none |
| `SdkResponseError` | `RESPONSE` | none |
| `SdkAbortedError` | `ABORTED` | none |

```ts
try {
  client.invoices.build({ ...newInvoice, chainId: 0 });
} catch (error) {
  if (error instanceof SdkInvoiceError) return { code: error.invoiceCode, path: error.path };
  throw error;
}
```

`SdkInvoiceError` is imported from `@ghostpay/sdk`. `path` names the offending schema field.

## Events

```ts
const client = createClient({ onEvent: (event) => void events.push(event) });
client.invoices.sign(client.invoices.build(newInvoice), signingKey);
```

Events carry codes, counts and booleans only. They never carry fragments, keys, memos, line items or API keys.
A throwing listener cannot break the call that emitted the event. `client.on(listener)` returns an unsubscribe function.

## React

```ts
const { useInvoiceVerdict, useGhostPayEvents } = createReactHooks(React);
```

Pass the real `React` (or a compatible subset such as Preact compat). The SDK never imports `react`.
`useInvoiceVerdict(fragment, options)` re-verifies when its inputs change and drops stale results. Give it a coarse
`nowSeconds` from state, not `Date.now()` on every render.

## JSON Schemas

`@ghostpay/sdk/schema/invoice.v1.schema.json` and `@ghostpay/sdk/schema/webhook-event.v1.schema.json` are emitted from
`invoiceJsonSchema` and `webhookEventJsonSchema` (`npm run emit:schema -w @ghostpay/sdk`). A test guards drift.
They are a tooling aid. The authoritative check is `validateInvoice` in `@ghostpay/invoice-schema`. The invoice schema
describes `v: 1` invoices only; it does not describe the `bufferPolicy` field of `v: 2` invoices.

## Merchant API client (optional, not used by the static Pages beta)

`createMerchantApi`, `client.merchant`, the webhook schema and `WEBHOOK_EVENT_TYPES` talk to a status server that the
integrator runs. The static Pages beta does not use them and no hosted GhostPay service exists. Creating a client
never touches the network. `baseUrl` must be https (http only for loopback) with no credentials, query or fragment.
Responses are strictly validated and capped at `MAX_RESPONSE_CHARS`. Only public invoice facts are sent, never a
fragment or a key. Wire format: `docs/remote/usability/openapi/ghostpay-merchant-api.yaml`.

## Export reference

| Area | Runtime exports |
|---|---|
| Client | `createClient` |
| Build and link | `buildInvoice`, `signInvoiceWith`, `encodeInvoiceLink`, `parseInvoiceLink`, `invoiceBuilder` |
| Verify | `verifyInvoice`, `verifyFragment`, `TEST_CHAIN_ID_MIN`, `TEST_CHAIN_ID_MAX`, `TEST_MEMO_PREFIX`, `EXPIRES_SOON_SECONDS` |
| Errors | `SdkError`, `SdkConfigError`, `SdkInputError`, `SdkInvoiceError`, `SdkHttpError`, `SdkNetworkError`, `SdkResponseError`, `SdkAbortedError`, `wrapInvoice`, `wrapInvoiceAsync` |
| Events | `TypedEmitter` |
| React | `createReactHooks` |
| Schemas | `invoiceJsonSchema`, `webhookEventJsonSchema`, `schemaFiles`, `WEBHOOK_EVENT_TYPES` |
| Merchant API | `createMerchantApi`, `normalizeBaseUrl`, `MAX_RESPONSE_CHARS` |

Types (`Invoice`, `NewInvoice`, `SignedInvoice`, `ParsedInvoice`, `TrustLevel`, `Verdict`, `VerifyOptions`,
`FragmentVerification`, `SdkEvent`, `GhostPayClient`, `ReactLike` and the merchant API types) ship in `dist/index.d.ts`.

## Tests

```bash
npm test -w @ghostpay/sdk
```

`src/readme.test.ts` runs the snippets above. Editing a snippet in the README without changing the tested code, or
the reverse, fails that test.
