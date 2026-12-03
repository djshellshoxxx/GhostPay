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
   provider notices the change at its next entry point. The epoch must be a safe integer that strictly increases
   and is never reused; a reading lower than one already seen, or not a safe integer, fails `STALE_SESSION`. A
   change that no provider call samples and that later returns to an earlier value (1 → 2 → 1) cannot be
   detected; a consumer that derives the epoch from state that can repeat breaks this guarantee.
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
23. **Eligibility is narrower than the spec and fails closed.** `assessPaymentEligibility` accepts only the
    exact object a provider `open` returned in this realm (`unauthenticated-invoice` otherwise; a misuse guard,
    not an isolation boundary). A result whose artifact was revoked, or whose provider was locked or changed
    session after `open`, is `stale-invoice`. Only `v: 1` `seller_pays` fixed-token invoices without a buffer
    policy can be eligible. Fiat quotes, `v: 2` buffer invoices and `payer_pays` invoices are `unsupported-terms`:
    the amount actually sent depends on a live quote, a buffer or the ADR-0026 fee gross-up
    (`grossForNet`), none of which this offline gate computes. `CurrentPaymentChecks.quoteChecked` and the
    `quote-unchecked` blocker are removed for that reason. Checks are read once; a throwing getter is
    `invalid-checks`.
24. **Opened results carry every signed term.** `OpenedInvoiceV1` adds `fiat`, `quote` (times as exact epoch-ms
    strings), `tax` and `bufferPolicy` (present exactly on `v: 2`). Nothing signed is hidden from the reviewer.
25. **`OpenOptions` is strict.** `requirePinnedSigner` must be a boolean; `pinnedSigners` must be an array of at
    most `LIMITS.maxPinnedSigners` (64) compressed keys (66 hex, no `0x`). Its `length` is read once, so a getter
    or proxy cannot grow it past the cap. Anything malformed, or a getter or proxy trap that throws, is
    `CONTEXT_INVALID`. Pins are copied and lowercased before any await.
26. **The injected clock is validated.** A reading must be a safe integer in [`MIN_CLOCK_MS` (2000-01-01),
    `MAX_EPOCH_MS`]. A throw or any other value fails closed: `INTERNAL` at the start of an operation, `DEADLINE`
    mid-operation, `EXPIRED` for export checks.
27. **Cancellation voids export authority.** A preview or grant records the abort signal of every operation it
    passed through (preview, then authorization). If any of them aborts, authorization returns `CANCELLED` and
    export returns `GRANT_INVALID`, whatever context is presented later. Aborted previews are purged with expired
    ones; dead grants (aborted or past their window) are disposed before any new handle is issued. A signal
    whose `aborted` getter throws or is not exactly `false` counts as aborted. `OperationContext` fields are read
    once; a throwing getter is `CONTEXT_INVALID`. The session check runs after the signal getter, so a lock it
    triggers blocks the operation. The sink receives a provider-owned signal that aborts on the export caller's
    cancellation (when the caller signal supports `addEventListener`), `lock()`, a session change seen by any
    provider call, or `revokeArtifact` of that artifact. It is registered before the final check, so consumer code
    run while registering cannot slip a lock past it. Preview and authorization signals are checked immediately
    before delivery, in the same final gate after the listener is registered, and again after delivery; they do not
    abort the sink signal. After delivery the guard runs again: a lock, session change, cancellation, deadline,
    revocation or a voided grant during delivery returns that failure instead of `published`. The deadline does not abort the sink
    signal. A sink that ignores its aborted signal may already have written; treat any non-`ok` export result as
    "possibly written". Aborting a scope never throws into the provider, even when a sink sabotages its signal. A preview's validity is its own window
    (`previewTtlMs`, capped by invoice expiry), not the creating call's deadline: approval may take human time, and
    an abandoned operation must abort its signal.
28. **Sinks are snapshotted at registration.** `sinkId`, a frozen copy of `media` and the original `deliver` are
    read once. Object identity stays the binding; later mutation of the consumer object has no effect.
29. **Revocation during work wins.** If the signing-key or passphrase handle is disposed while encryption or
    decryption is in flight, `prepare` or `open` returns `INVALID_HANDLE`. Artifacts prepared earlier stay valid: revoke them with
    `revokeArtifact`.
30. **One private-fields handle per artifact.** Repeated `open` calls return the same live handle instead of
    issuing a new one, so reopening cannot exhaust the handle limit.
31. **Test randomness is named `unsafeTestRng`.** The former `rng` dependency feeds nonces, keys, IVs, salts and
    preview ids; the name marks it as fixture-only.
32. **Pasted links are checked more strictly than the spec.** Before the fragment, the parsed origin, path and query
    are refused (`SENSITIVE_URL_PART`) when they contain the marker or the envelope body, raw or after byte-wise
    `%XX` decoding repeated to a fixed point; input still changing after 8 rounds is refused. Byte-wise decoding
    never throws, so ordinary links such as `/50%25off` or `/caf%E9` stay valid.
33. **Hostile input never throws.** File-like objects with throwing getters, `Uint8Array` subclasses with lying
    `length` or throwing iterators, and proxies are closed failures. Key bytes are copied through the intrinsic
    TypedArray length and `set`, never through overridable properties.
34. **Eligibility clock range.** `CurrentPaymentChecks.nowMs` must be a safe integer in [`MIN_CLOCK_MS`,
    `MAX_EPOCH_MS`], the provider clock range. Seconds passed as milliseconds, `0` and sentinel values are
    `invalid-checks` instead of comparing against a time in 1970.
35. **Totals rule from apps/web.** `open` computes `totalsConsistent` (no line items, or signed line items plus
    signed tax equal the signed fiat total, integer math) and eligibility blocks `totals-mismatch`, matching the
    apps/web `reviewInvoice` rule. The apps/web fixed-amount-versus-fiat check needs token decimals and price
    configuration, so it stays with the consumer.
36. **One key, one role.** Roles stay caller-asserted (P06 stand-in), but the same public key cannot be live
    under two roles at once (`KEY_ROLE`). A key imported only as `invoice-authentication` is not recognised as a
    payment key unless it appears in the recipient meta-address.
37. **A failed open leaves the artifact unverified.** The artifact becomes exportable only when `open` returns
    success; a later failure (for example `HANDLE_LIMIT` for the private-fields handle) changes nothing.
38. **Consumer code cannot slip a lock or revocation past issuance.** Purging dead grants reads their signals
    (consumer getters) inside `issue`, after the caller's last check. If that triggers `lock()`, the new handle is
    not issued (`STALE_SESSION`); if it revokes an input (signer, passphrase or artifact), nothing is issued
    (`INVALID_HANDLE`). `lock()` and every observed session change dispose, then abort deliveries, then dispose
    again, so a handle issued re-entrantly by an abort listener does not survive. `revokeArtifact` disposes the
    artifact and its grants before aborting its deliveries, so an abort listener cannot start another export of
    it. An invalid epoch reading disposes everything and makes the next valid reading dispose again. The registry
    never runs a disposal callback twice when disposal re-enters it, even from the predicate deciding that entry.
    The same rule holds wherever consumer code (a clock read, a signal getter, a check getter) runs after the last
    check: `lock()` bumps the generation once more after its second disposal, so an asynchronous operation an abort
    listener started there ends `STALE_SESSION`; a key imported under another role during the purge makes the
    first import fail `KEY_ROLE`; `open` reads the clock before its last check; `previewExport` re-checks the
    generation and the artifact before storing the preview; `export` reads the grant signals before its internal
    checks; and `assessPaymentEligibility` re-checks liveness after reading the checks (`stale-invoice`).
39. **`containsSensitiveUrlPart` is bounded and NFKC-aware.** A pre-fragment part longer than
    `LIMITS.maxImportTextChars` counts as sensitive without decoding. Otherwise the raw form, its NFKC form and,
    when it parses, the parsed URL (host percent-decoded and normalized, as the importer checks it) are each
    checked with the importer's repeated percent-decoding. NFKC can expand text; the worst case measured at the
    size limit is about 0.1 s.
40. **Every operation signal on an export aborts the sink.** The exporting, previewing and authorizing operations'
    signals each get an abort listener until `export` decides its result, so cancelling any of them, even from
    consumer code during the final check, aborts the signal passed to `deliver` before or during the hand-over.
    Any such abort seen before the result is decided fails the export with that signal's code: `CANCELLED` for the
    exporting signal, `GRANT_INVALID` for a preview or authorization signal. A signal-like object without
    `addEventListener` is only polled: if consumer code aborts it after the final poll, the sink can receive the
    payload with a live signal, and `export` still reports a failure if the abort precedes the post-delivery poll.
    Use a real `AbortSignal`.
