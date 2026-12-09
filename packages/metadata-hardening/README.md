# @ghostpay/metadata-hardening

Pure-logic helpers for the `MH-*` metadata hardening menu. Spec: [`docs/remote/privacy-specs/metadata-hardening.md`](../../docs/remote/privacy-specs/metadata-hardening.md). Testnet PoC only: every entry point that takes a chain refuses anything but 31337, 11155111, 84532 (Bitcoin: testnet, signet, regtest). No network calls, no I/O, no secrets in tests. Not wired into `apps/web` or `apps/relayer`: see [`wiring/metadata-hardening.md`](../../docs/remote/privacy-specs/wiring/metadata-hardening.md). Self-reviews: [`audit-metadata-hardening.md`](../../docs/remote/privacy-specs/audit-metadata-hardening.md) and the five-lens review [`docs/audit-20261203.md`](docs/audit-20261203.md) (AI-assisted self-reviews, not an independent audit).

**Implementation status (2026-12-03): pure-logic scope implemented and AI self-reviewed in two passes.** Bitcoin verification (BIP-326, silent-payment ordering, PSBT round trip), a five-lens AI review with fixes, and a second AI pass (cryptography, EVM, web and settings) with fixes, re-checked by an AI agent that wrote none of them, are done. None of this is an independent audit. **Pending:** the spec's `AT-MH-*` acceptance tests (Playwright, anvil), a cryptographer's review of `derive.ts` (see [`docs/DERIVATION.md`](docs/DERIVATION.md)), and the cross-engine smoke on the final head. All 28 `MH-*` ids that have pure logic are built, tested and hardened at every input boundary; the rest need edits in other workspaces or are out of scope (table below). Nothing consumes the package yet. See [Verification](#verification) and [Integration still required](#integration-still-required).

Each option reduces one named leak. None makes payments anonymous: payer, amount, token, time and router use stay public. The `doesNotProtect` text in `MH_CATALOGUE` is the normative UI copy.

## Status per MH id

| Status | MH ids |
|---|---|
| **Built here** (pure logic, tested) | ID-1, ID-2 (`derive`), TAG-2 (mode helpers), ANN-1 (config check), ANN-2 (scheme policy), ANN-3 (`buildMinimalMetadata`, `classifyMetadata`), AMT-1, AMT-2, WAL-1/WAL-2 (bucket + field allowlist), REL-2 (`planRelease`), REL-3 (`padBody`/`stripPad`), REL-4 (`RelayerPinning`), NET-1 (role routing, config check), SCAN-1 (filter assertion), SCAN-2 (`alignedScanRange`), INV-1 (`padPrivatePart`), INV-3 (coarse time), FEE-1 (`buildDirectPayment` calldata), WEB-1 (anchor lint), WEB-2 (`buildCsp`), WEB-3 (SRI), BTC-1..6 (plain-data helpers), catalogue/defaults/conflict rules |
| **Built here but needs edits in existing code to take effect** | TAG-2 `ignore`/`mask` (core-crypto `checkAnnouncement`/`deriveStealthSecret` hard-fail on tag mismatch), ANN-3 (scanner calls `parseMetadata`, which rejects length != 57), ID-1/ID-2 (keystore seed, session, scanner over N keys, invoice signer), AMT-1/2, INV-1/3 (invoice-schema `validatePrivatePart` strict keys), REL-2/3, WAL-1/2, SCAN-2, NET-1, BTC-* (call from `btc-silent-payments/src/spend.ts`), FEE-1 (UI + scanner `viaRouter=false` handling), WEB-1/2/3 (scripts, `_headers`, `index.html`) |
| **Needs existing-code edits only** (nothing pure to build) | TAG-1 (keep the scheme-1 view tag: today's behaviour, default ON), ANN-1 R2/R3 tests, INV-2 (default `encrypt=true` in `CreateInvoice.tsx`), REL-1 (private submit RPC), REL-5 (zero-log mode), MH-WEB-1 R1/R2 Playwright tests, `hardening` settings object in `apps/web` |
| **Out of scope** | FEE-2 (new router contract, `packages/contracts`), NET-2 (docs), NET-3 (light client, WASM dep), SCAN-3 (PIR, separate package), real-wallet/RPC/relayer verification |

## Options and defaults (copied from the spec table)

Default ON: ANN-1, TAG-1, AMT-1 (only for `fiat_quote`), SCAN-1, WEB-1, WEB-2 (2a only: no third-party resources; 2b tight `connect-src` has no flag and is off), BTC-1, BTC-4, BTC-5. Everything else OFF. `hardenedSettings()` is the spec's "hardened" preset. `validateHardening` encodes the spec section 6 pairs that concern a settings object (not REL-2 vs HY-CON-5, NET-1 + SCAN-2 or WEB-2b vs RPC), plus TAG-1/TAG-2 exclusivity: AMT-1 vs AMT-2, FEE-1 vs FEE-2, TAG-1 vs TAG-2 are blocking conflicts; INV-1 without INV-2, ANN-3 without FEE-1, BTC-3 with PayJoin and similar are warnings.

## API sketch

- `deriveInvoiceKeys(seed, index, {chainId?, signerMode?})`: HKDF-SHA256 stream (domain `ghostpay/mh/id/v1`, or `ghostpay/mh/chain/v1` + u32be chain id) fed to core-crypto's `generateKeySet` through its `RandomSource` hook, so there is no duplicated curve code and only the public core-crypto API plus `@noble/hashes` is used. Signer modes `per-invoice | per-chain | long-lived`; `linkability` strings must be shown in the UI. Spend/view key regression vector for `SEED = 0x01..0x20`, index 0 was recomputed independently with raw `@noble` (not just snapshotted).
- `roundGross`, `addAmountNoise`, `isPaid`, `bucketGasLimit`, `assertOnlyAllowedTxFields`.
- `encodeViewTagByte`, `viewTagAccepts`, `parseTagMode`, `classifyMetadata`, `resolveSchemePolicy`, `validateAnnouncerConfig`.
- `planRelease`, `padBody`, `stripPad`, `RelayerPinning`.
- `assertNoUserAddressFilter`, `alignedScanRange`, `dedupeLogs`, `pruneSeen`, `roleForRequest`, `validateRpcRoles`.
- `padPrivatePart`, `stripPrivatePad`, `coarsenExpiry`, `coarsenQuoteTimestamp`, `coarsenQuoteExpiry`.
- `buildDirectPayment` (calldata only; never signs or sends), `buildCsp`, `findUnsafeAnchors`, `sriDigest`, `verifySri`.
- `planChange`, `normalizeFeeRate`, `chooseLocktime` (`zero`, `height`, `anti-fee-sniping` per BIP-326), `chooseSequence`, `orderInputs`, `orderOutputs`, `stripPsbtFingerprints`.
- `assertOnlyAllowedTxFields`, `pickAllowedTxFields` (frozen copy of the allowed fields: send this to the wallet); `pickLogFilter` (frozen checked copy of an `eth_getLogs` filter: send this to the RPC).
- `normalizeHardening(raw)`, `parseHardeningJson(text)`: load persisted settings (missing ids take the spec default, unknown ids are dropped, wrong types are rejected, blocking conflicts throw). `validateHardening` now needs real booleans.

## Does NOT protect (summary; full text in `MH_CATALOGUE`)

No option hides the payer, amount, token, time or router use. Reduced view tags break detection in other ERC-5564 wallets. Amount noise/rounding costs the payer money and leaves the amount public. Per-invoice keys do not stop linking through the same payer, shared sweep destination or a channel that carries two invoices; a shared signer keeps invoices linkable. Padding only hides length, and only matters with encryption (the key is in the same link). Light client and PIR are not built.

## UNVERIFIED

- Effectiveness against real wallets, RPC providers, relayers or chain-analysis tools: nothing was run against any.
- SRI: `verifySri` follows Chromium where it differs from W3C SRI section 3.3: an algorithm name counts only in exact lowercase, because Chromium 158 ignores `SHA384-…` (checked 2026-12-03). Firefox and WebKit are compared by the CI smoke job (`metadata-hardening-smoke`); the smoke also ran locally on 2026-12-09 on Chromium 158.0.8127.88, Firefox 157.0 and WebKit 27.2.
- Bitcoin: addresses are checked syntactically (network prefix and character set), not by checksum. No `bitcoind` was available on 2026-12-09, so no claim was checked against a node (regtest); the BIP checks are known-answer tests and the review notes in `docs/audit-20261203.md`.
- Chi-square and distribution tests use a seeded test RNG, which proves the algorithms are unbiased, not the platform CSPRNG.

## Input contract

Every public function re-checks its arguments at runtime, because callers sit on a trust boundary (persisted settings, a peer's JSON, a wallet bridge).

- A function returns, or throws `MetadataHardeningError` with a stable `code` and a **fixed message that never contains caller data** (URLs, addresses, keys, field names that are not plain identifiers). A property test feeds hostile strings through every export and checks both (`contract-fuzz.test.ts`).
- Wrong runtime types are `INVALID_INPUT`, never a `TypeError`, a coercion or a silent default. Examples: a number where a `bigint` is required, an unknown `asset.kind` (it used to become a native-value transfer), a non-boolean flag, an object with a `toString` where a string is required, a `Uint8Array` that is really a string or array.
- Values from another realm (iframe, `vm`) are accepted: arrays, plain objects and `Uint8Array`s are recognised without `instanceof`.
- Inputs are never mutated. Deeply frozen inputs are used in the tests as the mutation detector. Outputs are new objects.
- Exported allow-lists and the normative catalogue copy are frozen (`TESTNET_CHAIN_IDS`, `BTC_TESTNETS`, buckets, `MH_IDS`, `HARDENED_PRESET`, `MH_CATALOGUE`).
- Not covered: an argument object whose getter or proxy throws propagates its own exception (except in `padBody`, which serialises through a guarded `JSON.stringify`). The same holds for a getter or proxy that returns a different type on each read: it can pass the check and then fail inside the function with a plain `TypeError` or `RangeError` instead of `INVALID_INPUT` (seen on 2026-12-09 in `bucketGasLimit`, `buildDirectPayment`, `planChange`, `stripPsbtFingerprints`, `isAcceptedScheme`, `orderOutputs` and `roundGross`; the campaign checked outputs and found no wrong accepted value, only untyped exceptions). Not fixed: it needs a snapshot of every argument member before any check. Byte inputs to `buildDirectPayment` are snapshotted through intrinsic typed-array slots, so an own `length`, iterator or subclass cannot change what is encoded.

### Size limits (all fail typed; `LIMIT_EXCEEDED` unless noted)

| Input | Limit |
|---|---|
| endpoint URL (`parseEndpoint`) | 2048 characters (`INVALID_INPUT`) |
| markup for `findUnsafeAnchors` | 4 MiB (`MAX_MARKUP_LENGTH`); the scan is linear |
| connect origins / one origin | 32 (`INVALID_INPUT`) / 512 characters |
| `integrity` attribute | 4096 characters (`verifySri` returns `false`) |
| settings JSON | 64 KiB (`MAX_SETTINGS_JSON_LENGTH`) |
| body / plaintext buckets | at most 16 buckets, each 1..16384 bytes (`INVALID_INPUT`) |
| pending sweeps / pinned sweeps / relayers | 100 000 / 4096 / 8 |
| scan budget (`maxRequests`) / logs per `dedupeLogs` | 10 000 (`INVALID_INPUT`) / 1 000 000 |
| owned addresses / topic slots / or-list | 100 000 / 8 / 1024 |
| direct-payment metadata | 1024 bytes |
| amounts / gas estimate | 2^256-1 / 2^64-1 |
| BTC inputs, outputs, PSBT maps | 10 000 each, 100 000 records per map; scriptPubKey 10 000 bytes |

### Behaviour changes for inputs that used to work

2026-12-09 recovery qualification (lane G; see "Recovery qualification" in [`docs/audit-20261203.md`](docs/audit-20261203.md)):

- `findUnsafeAnchors` reports `UNMODELLED_CONTENT` (and scans the content as markup) for a `style`, `title`, `xmp`, `iframe`, `noembed` or `noframes` start tag between `<select>` and `</select>`, and for any raw-text or `script` start tag after a `<col>` inside an open `<template>`. Before, the content was skipped as raw text. Benign input with such a tag now gives one extra `UNMODELLED_CONTENT`; check it by hand.
- `assertNoUserAddressFilter`, `pickLogFilter` and `roleForRequest` find an owned address at any hex-digit offset of a topic (was byte-aligned offsets only), so a nibble-shifted or odd-length topic that carries it is `POLICY_REJECTED` (`query`). They also refuse a topic that carries a run of 32 or more hex digits (16 of the 20 bytes) of an owned address, at any offset, so a truncated copy (a 19-byte prefix, a cut tail, a zero-padded prefix) is `POLICY_REJECTED` too. A run of zeros alone is not a reason to refuse (an owned address with a long zero run would otherwise refuse the zero topic); the complete address always is.
- `dedupeLogs` and `pruneSeen` check `seen` with the intrinsic `Set`/`Map` methods (a forged `Symbol.toStringTag` or a `Proxy` is `INVALID_INPUT`, was a plain `TypeError`), and `pruneSeen` reads the intrinsic `Map` entries, so an own iterator on the `Map` is not called.
- `deriveInvoiceKeyRange(seed, from, 0)` with `from` above 2^32-1 is `INVALID_INPUT` (was `[]`).
- `normalizeFeeRate` never returns less than `rate` or `minRate`, also when `step` is finer than the float grid at the rate (was a few ulp below for rates near 2^32 with `step: 1e-9`).

2026-12-03 second pass (see "Second pass" in [`docs/audit-20261203.md`](docs/audit-20261203.md)):

- Exports: `requireInput` and `resolveRng`, internal guard helpers, are no longer exported. `deriveChainKeys` returns the new `ChainKeys` type (no `index`). New: `pruneSeen`, `coarsenQuoteExpiry`.
- Keys: the seed must be 32 to 64 bytes and not one repeated byte. A chain id or index outside u32 is `INVALID_INPUT`, never wrapped. `deriveChainKeys` derives with the index absent, so it returns a different meta-address than before, which was invoice 0's. MH-TAG-2 `ignore` writes a random byte, not `0x00`. `publicKeyHex` checks and prints the intrinsic length and bytes (a subclass `length` or an own iterator no longer counts).
- Amounts: `isPaid` needs `required > 0n`. `addAmountNoise` throws `LIMIT_EXCEEDED` before drawing when the noise range could pass 2^256-1. `addAmountNoise` and `assertSingleAmountMode` read each option once.
- EVM: `buildDirectPayment` returns `[announce, transfer]` (was `[transfer, announce]`; see the wiring doc for the send order). `alignedScanRange` refuses a budget that cannot reach `wantedFrom` (`windowSize * maxRequests >= (maxExtraGrids + 1) * grid`). `dedupeLogs` takes an optional `keyOf` (default: the log's `id`) and a `Map` as `seen`; `pruneSeen` forgets keys after a reorg. `planRelease` has `marginSec` (0 to 3600, default 30) and needs non-negative safe-integer times. `validateRpcRoles` (`separated`) and `validateRelayerUrls`/`RelayerPinning` compare hosts: case, one trailing dot, scheme, port and path are ignored, an IPv4-mapped IPv6 address (`[::ffff:a.b.c.d]`) is its IPv4 host, and every loopback name is one host, so two relayers on one host are `INVALID_INPUT`. `coarsenExpiry` and `coarsenQuoteExpiry` are `LIMIT_EXCEEDED` past 9999-12-31T23:59:59Z (invoice-schema `MAX_INVOICE_TIME`; was 2^53-1), and so is a `coarsenQuoteTimestamp` input past it (was rounded down and returned). `alignedScanRange` and the tag-mode functions (`encodeViewTagByte`, `viewTagAccepts`, `describeTagMode`) read each caller field once, so a getter cannot pass the check and then change.
- Web: `verifySri` counts only exact lowercase `sha256`/`sha384`/`sha512`; any other SHA-2 spelling (`SHA384`, `sha-384`) or an `ed25519` token returns `false` (was case-insensitive). `findUnsafeAnchors` adds a final `UNMODELLED_CONTENT` when input ends inside unterminated markup, lints `<form target>` like `<a>` (the ordinal counts `<a>`, `<area>` and `<form>`), reports `REFERRER_POLICY` for a `referrerpolicy` other than `no-referrer` and for a `<meta name="referrer">` with any other non-empty policy (`never` is the legacy `no-referrer`; a meta `name` holding a character reference counts as `referrer`), and reports the new `FORM_TARGET` for a `<button>`/`<input>` `formtarget` that can open a new browsing context (check the form's `rel` by hand). `verifySri` also returns `false` for any character outside printable ASCII and the five HTML whitespace characters (Chromium also splits on U+000B). An injected `RandomSource` must fill and return the given array, else `INVALID_INPUT`.
- Settings: `validateHardening` warns when MH-FEE-1 is on, because it skips the 0.25% router fee and needs an owner decision. The MH-FEE-1, MH-SCAN-2, MH-INV-3, MH-ID-1 and MH-ID-2 catalogue text changed.

First pass, 2026-12-03 review (see [`docs/audit-20261203.md`](docs/audit-20261203.md)): `assertOnlyAllowedTxFields` rejects non-enumerable, symbol and getter keys and any inherited member (the prototype must be `null` or a pristine `Object.prototype`; a polluted realm fails closed); `buildDirectPayment` requires distinct announcer, stealth address and token; `validateAnnouncerConfig` rejects the zero address; log filters with members other than `address`/`topics`/`fromBlock`/`toBlock`/`blockHash`, with getter or inherited members, arrays that are not plain data (getter elements, own or inherited `toJSON`, a non-pristine prototype), or a malformed block range are `INVALID_INPUT` (`roleForRequest`: `query`), and `strict` must be a boolean; `buildCsp` emits ten directives (adds `object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'self'`); `buildConnectSources` rejects IPv6 literals; `findUnsafeAnchors` also scans after `</noscript>` and, once any `<svg>`/`<math>` has been seen, reports `UNMODELLED_CONTENT` for every later comment, CDATA, `noscript` or raw-text element; every `target` except exactly empty, `_self`, `_top` or `_parent` is checked (named targets open a new context with `window.opener`), `<area>` is checked like `<a>`, and `<base>` with such a target is `BASE_TARGET`; `index` is the source-order ordinal among `<a>`/`<area>`; `normalizeHardening` ignores inherited members; `planChange` needs a change address of the selected network and keeps change exactly at the dust limit; `orderInputs` rejects duplicate outpoints; `stripPsbtFingerprints` rejects duplicate keys in a map. New: `pickAllowedTxFields`, `pickLogFilter`. Lead review: `planChange` accepts a `tsp1…` silent-payment change address; `buildDirectPayment` reads `amount`/`asset` once; `dedupeLogs` reads `blockNumber` once; a topic carrying an owned address at any byte-aligned offset is rejected (any hex-digit offset since 2026-12-09, see above); `srcdoc`, a `<script>` holding `<!--` and an early stop inside `<noscript>` give `UNMODELLED_CONTENT`.

Earlier (2026-11-25):

Until the second pass no export was removed or renamed and no signature changed (2026-11-25: two functions and two constants were added; 2026-12-03: `pickAllowedTxFields`, `pickLogFilter`). These valid-looking inputs now behave differently, on purpose:

- `parseEndpoint('https://h//')` returns `https://h` (was `https://h/`). `buildConnectSources`/`buildCsp` reject a host outside CSP host-source grammar (`;`, `,`, quotes, `_`), a raw `?`/`#`, control characters and non-strings.
- `findUnsafeAnchors` (2026-11-25; superseded 2026-12-03 by the any-new-context rule above): a `target` is `_blank` only as an exact keyword; `rel` splits on HTML whitespace only (a no-break space is no longer a separator); `<a-x>` is not an anchor; a `>` inside a quoted value no longer ends the tag; anchors inside comments, `script`/`style`/`textarea`/`title` content or another tag's attribute value are no longer counted; a non-string throws instead of returning `[]`.
- `verifySri` (superseded by the second pass: names now count only in exact lowercase): algorithm names are case-insensitive; a recognised algorithm with a malformed value counts as the strongest set and fails; a non-`Uint8Array` throws `INVALID_INPUT`.
- `assertNoUserAddressFilter` also rejects a user address in `address` and any topic slot (`0x` or `0X`), needs `userAddresses` to be 20-byte hex, and rejects an address or topic that is not canonical hex instead of skipping it. `roleForRequest` sends a filter it cannot read to `query`. `alignedScanRange` caps `maxRequests` at 10 000. `dedupeLogs` rejects a log without a non-negative integer `blockNumber` (`number` or `bigint`, as `chain-adapters` logs carry) and leaves `seen` untouched on error. `padLengthFor(2)` is 246 (was 245): `{}` needs no comma before the pad member, so `padPrivatePart({})` now works.
- `buildDirectPayment` rejects an unknown `asset.kind` and an `amount` above 2^256-1; `roundGross` needs `amountPolicyMode` to be `fiat_quote` or `fixed_token` and never returns more than uint256 max; `bucketGasLimit` throws `LIMIT_EXCEEDED` above 2^64-1; `classifyMetadata` needs a boolean `viaRouter`; `RelayerPinning.failover` needs `userConfirmed === true`; `assertLocktimeEffective` with a locktime and no inputs is `INVALID_INPUT` (was `CONFLICT`); `coarsenExpiry` refuses a result above 2^53 (`LIMIT_EXCEEDED`; lowered to 9999-12-31T23:59:59Z in the second pass).
- `planChange` compares bech32 addresses case-insensitively for the reuse check and rejects `inputAddresses: null`. `parseEndpoint` rejects an empty `?` or `#` and strips every trailing slash (was one). Custom padding buckets above 16384 bytes or more than 16 are rejected. Arrays with holes are rejected. `verifySri` ignores nothing after the hash: `sha384-<hash>-x` never matches. `parseHardeningJson('null')` is `INVALID_INPUT` (corrupt storage, not "no settings"); `validateHardening` throws `INVALID_INPUT` for an unknown `tagMode` and for a map that lacks an id or holds a non-boolean (run `normalizeHardening` first). `stripPsbtFingerprints` needs hex `key`/`value` and accepts any key type up to 2^32-1 (unknown types are dropped as before). `assertOnlyAllowedTxFields` names the offending field only when it is a known transaction field (`maxFeePerGas`, `nonce`, ...); any other key is "(name withheld)".

## Verification

Commands, from this directory:

```bash
npm run typecheck && npm run lint && npm run build && npm test   # unit, property, fuzz, stress, environment; coverage thresholds enforced
node scripts/browser-smoke.mjs --browser chromium|firefox|webkit  # real browser; CI job metadata-hardening-smoke runs all three
```

**2026-12-09 recovery qualification (lane G; donor PR #813 head `2ee0dbb4` recovered onto main as `d9dd04289`, then the fixes listed under "Behaviour changes"):** 53 files, 696 tests, 0 failed, 0 skipped (the recovery commit alone: 51 files, 662 tests); coverage statements 99.77 %, branches 99.23 %, functions 100 %, lines 100 % (thresholds unchanged); typecheck, lint and build clean; `node scripts/gen-derive-vectors.mjs --check` OK. Smoke exit 0 with `failures: []` on Chromium 158.0.8127.88, Firefox 157.0 and WebKit 27.2 (check B 59 cases: the 51 above plus 8 raw-text-in-`<select>` cases that must be a superset of the engine's own findings and report `UNMODELLED_CONTENT`; check C 24 SRI cases). Seeded fuzz and differential campaign, seed `0x6d682026` (plus `0x1badc0de`, `0xc0ffee` after the fixes): 455 600 cases per seed over 64 targets (every export, plus soup and structured `findUnsafeAnchors` differentials against parse5 8.0.1 with scripting on and off); the recovery commit gave oracle hits, the fixed tree none, only the untyped-exception class under "Input contract". 25 mutation spot-checks (14 on the donor code, 11 on the fixes) each failed at least one test. This is an AI-assisted qualification, not an independent audit. Details: "Recovery qualification" in [`docs/audit-20261203.md`](docs/audit-20261203.md).

**2026-12-03 second pass (PR #813, after `558ca70b`), with the fixes from two rounds of independent re-verification (head `496cf669`):** 50 files, 659 tests, 0 failed, 0 skipped; coverage statements 99.69 %, branches 99.11 %, functions 100 %, lines 100 % (thresholds unchanged); typecheck, lint and build clean; `node scripts/gen-derive-vectors.mjs --check` OK; Chromium 158 smoke exit 0 with `failures: []` (check B 51 lint cases, check C 24 SRI cases; each case `verifySri` accepts must also block a tampered file). Each code fix has a test that fails on the commit before it. Details: "Second pass", "Independent re-verification of the second pass" and "Second re-verification" in [`docs/audit-20261203.md`](docs/audit-20261203.md).

**2026-12-03 (PR #813, five-lens review):** 34 files, 527 tests, 0 failed, 0 skipped; coverage statements 99.57 %, branches 98.80 %, functions 100 %, lines 100 % (thresholds 95 / 90 / 95 / 95 unchanged); typecheck, lint and build clean; Chromium smoke (local, Chromium 1243) exit 0 with the ten-directive CSP; Firefox and WebKit smoke run in CI only. Regression file `audit-20261203.test.ts` (40 tests): round 1, 19 of 24 fail on `bf6278f4`; the round-2 (4), round-3 (3), round-4 (2) and lead-review (6, on `a3f44296`) tests for the re-verifier's bypasses fail on the previous round's commit; all pass now. Hostile 4 MiB anchor-lint inputs finish in under 200 ms. Bitcoin: `btc.anti-fee-sniping`, `btc.sp-ordering` (all 28 sending and 29 receiving BIP-352 vectors after reordering) and `btc.psbt-roundtrip` (39 valid BIP-174/370/371 vectors through `@scure/btc-signer`, v0 and v2 sign, finalize and extract) tests. Details: [`docs/audit-20261203.md`](docs/audit-20261203.md).

Earlier record (2026-11-25, commit `cb17118a3b0d8c393c9ecd5daff0cee78899fe3a`):

| Check | Result |
|---|---|
| Tests | 28 files, 403 tests, 0 failed, 0 skipped (125 existed before this work) |
| Coverage | statements 99.6 %, branches 99.08 %, functions 100 %, lines 100 % (before: 99.48 / 98.85 / 100 / 100; enforced thresholds 95 / 90 / 95 / 95 unchanged) |
| Typecheck, lint, build | clean |
| Defect evidence | the 14 new test files fail against the pre-change sources (141 of their 250 tests red); they pass now |
| Real browser | Chromium 158.0.8127.36, headless: Node and browser results byte-identical for a 15-result deterministic scenario; `findUnsafeAnchors` equals the browser's own HTML parser (DOMParser) on 33 tricky samples (quoted `>`, duplicate attributes, NBSP in `rel`, unquoted values, custom elements, Unicode, unterminated tag, comments, script/style/textarea/title content, `<a` inside another tag's attribute, declarations, character references); `verifySri` was never more permissive than Chromium's SRI enforcement on 17 cases; a `buildCsp` string gave no parse warning, blocked an unlisted `connect-src` origin and an inline script; the library made no network request |
| Firefox, WebKit | not run on 2026-11-25; CI job added later (2026-12-01) |
| Repo checks | `scripts/scan-secrets.sh` clean; `node --test scripts/agent/*.test.mjs` 12/12; affected workspaces: this one only (no dependents) |

Tests added (this directory, `src/`): `guard.endpoint`, `guard.immutability`, `web.anchors-robust`, `web.csp-origins` (incl. SRI), `serialization`, `direct.input-validation`, `direct.encode-failure`, `scan.filter-coverage`, `runtime-types`, `catalogue.settings`, `btc.input-validation`, `edge-cases`, `contract-fuzz` (every export, hostile values), `environment` (static scan of shipped sources for Node-only, network, storage, DOM and dynamic-code APIs; stubbed `fetch`/`XMLHttpRequest`/`WebSocket`/`Buffer`; no CSPRNG; cross-realm values). Property tests use fixed `fast-check` seeds, so failures reproduce.

Verified in this pass against primary sources (previously UNVERIFIED): PSBT key types in `stripPsbtFingerprints` match BIP-174, BIP-370 and BIP-371 (read from the BIP texts on 2026-11-25); SRI matching follows W3C SRI section 3.3 (strongest algorithm only; unknown algorithms skipped; options after `?` ignored) and was compared with Chromium's behaviour.

## Remaining limitations

- Not wired into `apps/web`, `apps/relayer` or any package; no effect on real payments until the edits in [`wiring/metadata-hardening.md`](../../docs/remote/privacy-specs/wiring/metadata-hardening.md) are made. Effectiveness against real wallets, RPC providers, relayers or chain analytics is unmeasured.
- Browsers: local real run on Chromium; Firefox and WebKit in the CI smoke job. Pure ES2022 plus `TextEncoder`, `URL`, `btoa`, `crypto.getRandomValues`, `BigInt` and `Object.hasOwn` (Chrome 93, Firefox 92, Safari 15.4 or newer, by feature support, not by test).
- `verifySri` is stricter than browsers: a malformed or bare strongest token next to a valid weaker one, empty or all-unknown metadata, a no-break space as separator, a SHA-2 name other than exact `sha256`/`sha384`/`sha512` (Chromium ignores `SHA384` but honours `sha-384`) and any `ed25519` token all return `false` where Chromium may load the file. It is never looser.
- `buildCsp` emits the shipped policy's directives except `frame-ancestors` (header-only; a meta CSP ignores it): add it to `_headers` separately.
- `findUnsafeAnchors` is a lint over HTML text: after any `<svg>`/`<math>` it reports `UNMODELLED_CONTENT` instead of modelling comments, CDATA or raw-text elements (noisy on pages with inline SVG; check those by hand); it does not model script double-escape, decode character references in `rel`, understand JSX (run it over rendered HTML), or decode character references in `target`, `referrerpolicy` or a `<meta>` `name` (they fail closed: a meta name holding `&` counts as `referrer`). Input that ends inside an unterminated comment, raw-text or RCDATA element, `<plaintext>`, CDATA or declaration gives a final `UNMODELLED_CONTENT`. The two readings of a raw-text start tag inside `<select>` (ignored by older tree builders, text in Chromium 158, Firefox 157 and WebKit 27.2) are both covered by one `UNMODELLED_CONTENT`; the "ignored" reading was reproduced with parse5 8.0.1 only, no engine available here shows it. The `<col>` in `<template>` case was reproduced in all three engines (inert template content). Both flags are conservative and noisy (a `<template><colgroup><col>` also sets the second). A `formtarget` is reported as `FORM_TARGET` without matching the button to its form's `rel`; a `Referrer-Policy` HTTP header is outside the lint (it reads markup only).
- `assertNoUserAddressFilter`, `pickLogFilter` and `roleForRequest` recognise a copy of an owned address only as a run of at least 32 hex digits (128 bits) inside one topic value. A shorter fragment (31 digits or fewer), a fragment split over several topic values or slots, a hash or other encoding of the address, and a lookalike address that shares its first or last digits are not recognised. The `address` member must be the complete address. Chosen because a shorter run matches an unrelated topic too often to refuse (a topic that is a small number or a repeated byte), and the checks are on caller-built filters.
- The view-tag mode is not carried by the invoice (finding CR-4): a payer in a reduced mode and a seller scanning in `full` miss most payments (wiring doc, item 8). `deriveInvoiceKeyRange` returns spend and signer secrets even for scanning; there is no view-only derivation (finding I-3).
- Host separation for RPC roles and relayer URLs is a text check without DNS: two hostnames of one provider count as separate, and so do the IPv4-compatible (`[::a.b.c.d]`) and NAT64 (`[64:ff9b::a.b.c.d]`) spellings of one IPv4 address.
- The `environment` test scans the shipped sources in two passes. A syntactic pass flags global-object and alias access, any `constructor` name or string except an equality test on `x.constructor`, and imports other than relative paths and runtime dependencies. A type-checker pass requires every free identifier to resolve locally or to one of 19 reviewed ES and web globals. A key built at run time (`x[k]`, `'constr' + 'uctor'`) is not followed.
- `stripPsbtFingerprints` drops hash-preimage records (0x0a to 0x0d), proof-of-reserves (0x09), MuSig2 (BIP-373) and silent-payment (BIP-375/376) records: a stripped PSBT cannot finalise hashlock scripts or aggregate those protocols. BIP-370 version consistency is not checked.
- By design: `classifyMetadata` returns `accepted: false` (not a throw) for a non-integer length, so a scanner drops such an announcement; `normalizeHardening` drops unknown ids without a report (forward compatibility; a misspelt id is a silent no-op); failures inside caller callbacks (`canonicalize`, `keyOf`) and the viem encoder are reported with fixed text and the original cause is discarded on purpose (it can embed caller data).
- The key-derivation scheme in `derive.ts` is unreviewed by a cryptographer; it relies on core-crypto's `RandomSource` sampling, pinned by known-answer vectors from an independent reference (`derive.kat.test.ts`, [`docs/DERIVATION.md`](docs/DERIVATION.md)). Reviews so far are AI-assisted self-reviews, not an independent audit.

## Integration still required

1. Add `@ghostpay/metadata-hardening` as a dependency of each consumer and to `build:libs` (wiring doc, "Common").
2. `apps/web`: settings migration through `normalizeHardening`, call sites for each id (wiring items 1 to 13). Pass owned addresses to `assertNoUserAddressFilter`/`roleForRequest` as 20-byte hex; call `RelayerPinning.release` for finished sweeps.
3. `packages/core-crypto`, `chain-adapters`, `invoice-schema`, `btc-silent-payments`, `apps/relayer`: the edits listed in the wiring doc.
4. Deployment: generate `index.html`/`_headers` CSP from one `buildCsp` call; keep `frame-ancestors 'none'` in `_headers`.
5. CI: the Playwright and anvil acceptance tests (`AT-MH-*`) in the spec (the smoke job already covers Chromium, Firefox and WebKit).

## Scripts

```bash
npm run typecheck && npm run lint && npm test   # from this directory
```

Runtime dependencies: `@ghostpay/core-crypto`, `@noble/hashes 2.4.0`, `viem 2.57.13` (unchanged). Test-only devDependencies: `@ghostpay/btc-silent-payments` (workspace) and `@scure/btc-signer 2.4.1` (2026-12-01), `@noble/curves 2.4.0` for the derivation reference vectors (2026-12-03); all exact pins already in the lockfile, with `THIRD_PARTY.md` rows.
