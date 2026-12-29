# @ghostpay/address-safety

Pure checks that an address or display text means what it appears to mean. Spec: [`docs/remote/specs/address-safety.md`](../../docs/remote/specs/address-safety.md).

- `parseStrictAddress`: `0x` + 40 hex; lowercase accepted, mixed case must be valid EIP-55, all-uppercase rejected unless it is exactly the EIP-55 form. Returns the checksummed address or a `Reason`.
- `lookalikeScore`, `findLookalikes`: first/last N nibble matches against known addresses (address poisoning).
- `classifyDestination`: `saved`, `own_stealth`, `fee_recipient`, `lookalike_of_saved` (hard stop) or `new`.
- `fingerprint`: full address in fixed four-nibble groups, never truncated.
- `metaAddressFingerprint`: 80-bit SHA-256 digest for out-of-band comparison.
- `payeeTrust`: `pinned`, `unpinned_valid_signature` (needs explicit confirmation) or `invalid`.
- `sanitizeDisplayText`: rejects bidi controls, default-ignorable, private-use, tag characters, control characters and unpaired surrogates; marks tokens that mix Latin with Cyrillic, Greek, Armenian, Cherokee, Coptic, Lisu or Canadian Syllabics letters (`isMixedScriptToken`).

Runtime dependency: `viem` (checksum only) and `@noble/hashes` (`sha256` in `metaAddressFingerprint`; zero `node:*` imports). Wired into `apps/web`: `lib/sweep.ts` (strict destination parsing, lookalike refusal, destination classification) and `lib/displayText.ts` (invoice memo and line-item text, seller fingerprint on the Pay page). `payeeTrust` and the wallet-name sanitising are not wired. Browser bundling is verified via `@ghostpay/web`; the dedicated Playwright cross-engine check in the spec remains open.

```bash
npm run typecheck && npm run lint && npm test   # from this directory
```

## Status and deviations

Imported by `apps/web` (sweep destination, invoice display); no external audit.
Differences from the spec and open items: [`DEVIATIONS.md`](./DEVIATIONS.md). Scripts (`package.json`): `build`, `typecheck`, `test` (`vitest run --coverage`), `lint`.
