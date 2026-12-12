# DEF-D-1: decode does not apply `MIN_CHUNK_CHARS`, but the comment says every hard limit is enforced on decode

- **Source:** `1366f40c` (`packages/qr-exchange/src` is unchanged at the lane HEAD). Open PR #890 does not change this.
- **Severity:** info. This is a mismatch between documentation and code. It has no security impact found.
- **Owner:** `packages/qr-exchange/src/multipart.ts`. That file is under PR #890 (GP-INPUT-QA), so it is read-only for Lane D.
- **Found by:** Lane D (AI-assisted review). This was not an independent professional audit.

## What

`multipart.ts:6` says `/** Hard limits (all enforced on encode and decode). */`, and `MIN_CHUNK_CHARS = 32` is one
of those limits. `encodeMultipart` enforces it (`multipart.ts` encode path, `chunkChars < MIN_CHUNK_CHARS` gives
`BAD_INPUT`). `parseChunk` (`multipart.ts:54-63`) and `Assembler.#finish` (`assembler.ts:99-117`) do not. A transfer
whose non-last chunks are shorter than 32 characters is accepted and completes.

## Reachability and impact

Anyone who can show QR frames can produce such frames. The transfer still stays within all the other limits:
at most 64 chunks, at most 700 characters per chunk, at most 32 KiB of payload, canonical base64url, equal non-last
chunk lengths, and the 64-bit SHA-256 session prefix check. The only effect is that more frames are needed for the
same payload. Nothing is mixed in, unbounded or authenticated by mistake. The README makes no claim that relies on
this minimum.

## Repro (run, observed)

```
npm run build -w @ghostpay/qr-exchange   # repro imports dist/
node docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/repro/def-d-1.mjs
```

Observed output:

```
{ MIN_CHUNK_CHARS: 32, chunkChars: 4, total: 10, complete: true, equal: true }
encode refuses chunkChars=4: BAD_INPUT
```

## Proposed minimal diff (comment only, preferred)

```diff
-/** Hard limits (all enforced on encode and decode). */
+/** Hard limits. MIN_CHUNK_CHARS is an encode-side limit; decode enforces the others (count, chunk and text length). */
```

## Alternative, tried and rejected (needs an owner decision)

I tried enforcing the limit on decode, in `parseChunk` after the existing range check:

```diff
+  if (index < total - 1 && data.length < MIN_CHUNK_CHARS) throw new QrExchangeError('BAD_CHUNK');
```

I applied it on a mutation copy (`packages/_mut-D`, since deleted) and ran every original test file plus the Lane D
files: 2 failed and 309 passed. `src/multipart.test.ts > Assembler > fails integrity on uneven chunk sizes,
non-canonical base64 and empty-decode` builds 4-character chunks on purpose and expects `INTEGRITY_FAILED`. The Lane D
oracle (`security-qual.testutil.ts refParse`) also models the current contract. Enforcing the limit therefore changes
the wire contract. Choosing it would need that test, the oracle and the README chunk-format text to change together.
