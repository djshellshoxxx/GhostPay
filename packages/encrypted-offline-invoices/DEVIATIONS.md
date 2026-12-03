# Deviations and design decisions (encrypted-offline-invoices)

Source of truth for the spec is P04 SPEC §4 on branch `future/p04-encrypted-offline-invoices`. Each item below
was checked against `src/`.

1. **Draft adds required `feePolicy`, `referenceCurrency` and `protection`.** The SPEC §4 sketch has none of
   them. They are signed (or select the envelope), so the facade never defaults them. A missing one is
   `DRAFT_INVALID`.
2. **`privateFields` supports only `memo`.** Any other key is `UNSUPPORTED_FIELD`. Drafts cannot add line items.
   Opening a legacy invoice that has line items still works, and `revealPrivateFields` returns them.
3. **Prepared invoices are fixed-token only.** `amountPolicy.mode` is `fixed_token`, fiat `minorUnits` is `"0"`,
   there are no line items, tax is 0, the quote source is `seller:fixed`, `quote.timestamp` is the whole-second
   floor of the injected clock, `quote.expiresAt` equals the invoice expiry, and `maxSlippageBps` is 0.
   `apps/web/src/lib/invoiceCreate.ts` uses the form slippage instead. The payer ignores quote fields for
   `fixed_token` (`apps/web/src/lib/pay.ts`, around line 123), so this does not change what is paid.
4. **Signature changes.** `prepare` takes an optional 4th argument, a passphrase handle. `open` takes an
   optional 4th argument, `OpenOptions` (`pinnedSigners`, `requirePinnedSigner`).
5. **Added entry points:** `importSigningKey` (role-tagged stand-in for P06), `createPassphrase`,
   `importArtifact`, `importArtifactFile`, `revealPrivateFields` and `lock`. `importArtifact` takes no context and
   is synchronous. The artifact stays unverified until `open` succeeds.
6. **Preview adds `payloadDigest`** (sha256 of the exact payload text for the medium). Preview `expiresAt` is
   `min(now + 120 s, invoice expiry)`.
7. **P06 and P11 are spec-only on their branches.** `KeyRole` and the two closed metadata policies
   (`p04.minimal.v1`, `p04.private-notes.v1`) are local stand-ins. The capability descriptor reports
   `requires: ['P06', 'P11']`, `evidence: 'fixture-only'` and an empty `chainsAndAssets`.
8. **COMMON vocabulary types are local copies** in `src/types.ts` (`ModuleResult`, `OperationContext`,
   `AssetRefV1`, `CapabilityDescriptorV1`, `SecretHandle`). Another copy exists in
   `packages/confidential-amounts/src/future/p13`. Unify only after review.
9. **A session-epoch change disposes every handle, preview and grant.** This is stronger than the spec. The
   provider notices the change at its next entry point.
10. **One passphrase KDF in flight per provider.** A second one gets `BUSY` (retryable). scrypt cannot be
    interrupted, so a cancelled, stale or late result is discarded after the KDF finishes.
11. **Minimization removes optional private text only.** It does not coarsen timestamps.
    `packages/metadata-hardening` `coarsenExpiry` and `coarsenQuoteTimestamp` are not applied, because that would
    change signed values. It needs an owner decision.
12. **The facade never reads or clears `location` or history.** The consumer keeps fragment clearing
    (`apps/web/src/lib/fragment.ts`, `clearFragment`) and `Referrer-Policy: no-referrer`.
13. **Opened results expose authenticated payment terms** (needed to show the exact payment intent). Private
    text is available only through `revealPrivateFields`.
14. **`open` does not refuse an expired invoice.** It reports `expiry: 'expired' | 'unexpired'` at the injected
    clock. Preview and export refuse an expired invoice (`EXPIRED`). Payment eligibility is a separate
    function, `assessPaymentEligibility`, not a provider method.
15. **`open` refuses an invalid signature.** invoice-schema's default parser returns a flag instead of
    throwing. The facade maps it to `INVALID_SIGNATURE`.
16. **Extra key-role rule.** Besides requiring the `invoice-authentication` role, `prepare` refuses a signer key
    that equals the spend or view key inside the recipient meta-address (`KEY_ROLE`).
17. **A draft expiry must be in the future** at the injected clock (`EXPIRED`) and second-aligned. The all-zero
    token address is refused as `assetId`.
18. **Preview and grant bindings.** A preview is bound to the operation id and session epoch it was created in.
    Any `authorizeExport` attempt consumes the preview, even a failed one. `export` consumes the grant before
    any other check.
19. **Previews are counted separately from handles.** They live in a provider map with the same cap
    (`maxLiveHandles`), not in the handle registry. Expired previews are purged when a new preview is requested;
    otherwise a preview is removed by `authorizeExport`, `revokeArtifact`, `lock` or an epoch change. See
    THREAT_MODEL, limitation 12.
20. **`createPassphrase` pre-check is coarse.** It refuses an empty string or one longer than 1024 UTF-16
    units (`PASSPHRASE_POLICY`). The real policy (NFKC, 10 code points, 1024 UTF-8 bytes, no lone surrogates)
    is enforced by invoice-schema when the passphrase is used.
21. **Configuration errors throw `TypeError`** from `createOfflineInvoiceProvider` (clock, session epoch, link
    base, `scryptN` outside the invoice-schema allow-list, malformed or duplicate sinks). Every runtime entry
    point returns a `ModuleResult` instead of throwing.
22. **Limits are targets.** `LIMITS` values follow the SPEC §6 proposals and are not benchmarked. Spec bounds
    of 50 line items and similar do not apply because drafts carry no line items.
