# Offline invoice and timing review (P11)

This dormant testnet library lets a client review a signed invoice before making a new, privacy-minimized copy, and check proposed payment times before the first leg. It implements the offline review feature in the [P11 specification](https://github.com/djshellshoxxx/GhostPay/blob/7af8c93edbaa98677c5c3f18ed3b8c997bb37b13/docs/future/modules/P11-metadata-timing-policy/SPEC.md). It has no app route, storage, telemetry, timer, wallet or submission interface.

## Reviewing an invoice

1. Call `reviewInvoice(fragment, policy, options)` with `POLICY_REVISION`, the expected testnet, a locally trusted invoice-signing public key, the current session generation and mode. Supply the original passphrase for a passphrase-protected fragment. The existing invoice parser authenticates the signature and enforces its original format and size limits.
2. Show the returned `retained`, `omitted`, `emptied` and `regenerated` field names. Minimal mode omits the memo and empties the required line-item array. Totals, tax, token, network, signer, fee responsibility and v2 gas-buffer terms survive. Compatible mode retains optional content. Both modes prepare a new invoice with a fresh nonce and require a new signature. Reissuing leaves the original invoice independently usable until its own expiry.
3. After explicit review, call `prepareReviewedInvoice` with the **current** source and policy and the approved digest. Give the resulting unsigned invoice to the existing issuer for separate authorization and signing. Convert the returned protection level with `reissueEncodingOptions(prepared.protection, passphrase)`, then pass those options to `encodeFragment(signed, options)`. Omit the passphrase argument for plaintext and AES key-in-link sources. A missing passphrase for a protected source stops reissuance. The draft is sensitive in memory. The review digest is for local comparison only.
4. Advance `sessionEpoch` on lock, reload or identity change. Pass an operation-scoped `AbortSignal` and abort outstanding work when the session or policy changes. A removed field cannot be recovered from the projected copy. The original authenticated envelope remains unmodified.

## Reviewing a timing proposal

Serialize a `TimingRequest` with `JSON.stringify`. Use the current payment authorization's SHA-256 commitment as `operationDigest`; the caller owns its binding to session, account, destinations, asset, amounts and fee quote. Pass both nominal and already sampled offsets. These can come from `@ghostpay/amount-blur`'s `planSchedule`. P11 does not draw random samples.

`reviewTiming(text, nowMs)` returns absolute due times, the effective expiry and a review digest bound to the exact terms and review time. Before the first leg, pass the **current** proposal, clock and saved review to `checkReviewedTiming`. The caller must invalidate its review when its clock rolls back, the user locks the session, or its context changes. A clock below review time, a missed first leg, or an expired quote or invoice is refused. The schedule window is inclusive, both expiries are exclusive, offsets strictly increase, and every nominal and sampled instant must fit. A fee or scope change requires a fresh operation commitment and review.

The caller owns execution and subsequent-leg reconciliation. Invoice projections and timing comparisons confer no authority to spend. On-chain amounts, destinations and timing remain observable. No announcement transforms, wallet/transport field transforms or live application integrations are included in this feature.

## Reproduce the checks

From the repository root with locked dependencies installed:

```sh
node scripts/build-workspaces.mjs --workspace @ghostpay/metadata-timing-policy
npm run typecheck -w @ghostpay/metadata-timing-policy
npm run lint -w @ghostpay/metadata-timing-policy
npm test -w @ghostpay/metadata-timing-policy
npx playwright install chromium firefox webkit
npm run test:browser -w @ghostpay/metadata-timing-policy
```

The browser check exercises the built library with encrypted, synthetic testnet inputs from a local file, switches each browser context offline and counts requests. Set `P11_CHROMIUM_EXECUTABLE`, `P11_FIREFOX_EXECUTABLE` or `P11_WEBKIT_EXECUTABLE` to qualify a specific compatible browser binary.
