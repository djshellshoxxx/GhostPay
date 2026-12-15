# GP-INPUT-QA — Payment URI and QR Input Security Qualification (2026-12-08 UTC)

Mission: `GP-INPUT-QA`
Branch: `qa/gp-input-qa-20261208`
Base `main`: `c421830afb2082118ca07a249b7d805ab302dc95`
PR: `#890` (`https://github.com/djshellshoxxx/GhostPay/pull/890`)
Status: Qualified within package scope and isolated worktree; handed to authorized integrator for merge decision. `refs/heads/automation/ghostpay-integration-lock` (`2878d92f2278defdabfed3c5f6515305f7cfe322`) and PR #380 sequence untouched.

## 1. Worker Isolation and File Ownership

- Worktree: `/home/antigravity/worktrees/gp-input-qa` on branch `qa/gp-input-qa-20261208`.
- Ownership entry recorded in `docs/ai/ACTIVE_WORK.md`.
- Open PR overlap check confirmed zero overlapping files with open PRs `#835` (`salvage/tor-static-qualification-20261203`), `#845` (`fix/lib-contract-bughunt-20261203`), `#846` (`fix/btc-bughunt-20261203`), `#850` (`dependabot/npm_and_yarn/npm-minor-patch-8d542ad016`).
- Reserved / out-of-scope files left unmodified:
  - `packages/payment-uri/src/invoice-link.ts` (PR `#845`)
  - `packages/payment-uri/src/addresses.ts` (PR `#846`)
  - `packages/payment-uri/DEVIATIONS.md` (PRs `#845` / `#846`)
  - `packages/payment-uri/src/fuzz.test.ts`, `packages/payment-uri/src/negative.test.ts` (PR `#835`)
  - `apps/web/**`, `packages/cli/**`, `packages/invoice-schema/**`, root manifests, workflows, scripts.

## 2. Implementation & Security Audit Matrix

| Audit Area | Primary Code | Findings & Disposition |
| --- | --- | --- |
| Malformed payment URIs | `parse.ts`, `query.ts`, `eip681.ts`, `eip3770.ts`, `bitcoin.ts`, `solana.ts`, `tron.ts` | Fixed runtime type/non-null object guards and URI bounds (`BUG-URI-04`, `BUG-URI-05`); unknown schemes and syntax errors fail closed with `PaymentUriError`. |
| Invalid address formats | `addresses.ts` (reserved), `eip681.ts`, `solana.ts`, `tron.ts`, `bitcoin.ts` | EVM, Base58, TRC-20 Base58Check, and Bech32/Bech32m validated; added strict BOLT11 HRP, amount multiplier, and bech32 charset validation (`BUG-URI-04`). Reported PR `#846` `bc1x` prefix finding without editing `addresses.ts`. |
| Wrong-chain addresses | `eip681.ts`, `eip3770.ts`, `bitcoin.ts`, `solana.ts`, `tron.ts`, `recipient.ts` | Chain IDs, EIP-3770 shortnames, Bitcoin mainnet/testnet/regtest HRPs, and Solana/TRON targets strictly bound; snapshotted `expectedChainId` once (`BUG-URI-02`). |
| Incorrect asset identifiers | `eip681.ts`, `solana.ts`, `tron.ts` | ERC-20 `transfer`/`approve` contracts, SPL `spl-token` mints, and `trc20:` Base58Check contracts validated; native/token target mismatch rejected. |
| Duplicate parameters | `query.ts` | `parseQuery` enforces case-folded `DUPLICATE_KEY` rejection on duplicate query keys. |
| Conflicting payment amounts | `bitcoin.ts`, `eip681.ts` | Cross-checked BIP-21 `amount=` against embedded BOLT11 amount (`m`/`u`/`n`/`p`/none) and rejected mismatch, sub-satoshi mismatch, or overflow (`BUG-URI-04`). |
| Integer overflow and underflow | `decimal.ts`, `eip681.ts` | Validated `parseDecimal(..., max)` (`typeof max === 'bigint' && max > 0n`) and snapshotted `Decimal` fields once in `toAtomic` (`BUG-URI-01`). |
| Decimal precision and rounding | `decimal.ts` | Exact integer-string scaling; no floating-point conversion; excess precision rejected (`BAD_AMOUNT`). |
| Negative and zero amounts | `decimal.ts`, `eip681.ts`, `bitcoin.ts`, `solana.ts`, `tron.ts` | Leading signs (`-`/`+`) rejected everywhere; zero-amount policy preserved per scheme and option (`allowZero`). |
| Scientific notation | `eip681.ts`, `decimal.ts` | Rejected leading-zero exponents (`1e00`, `1e01`) in `parseEip681Number` (`BUG-URI-02`); disallowed outside EIP-681. |
| Unicode confusables | `text.ts` | Added non-string guard in `hasMixedScript` (`BUG-URI-03`); preserves Latin/Cyrillic/Greek/CJK mixed-script rejection. |
| Invisible characters | `text.ts`, `seller.ts` | Added `\p{Cf}` and non-`0x20` `\p{Zs}` (`\u00A0`, `\u1680`, `\u2000-\u200A`, `\u202F`, `\u205F`) to `UNSAFE` (`BUG-URI-03`). Replaced `.trim()` with ASCII-only trim (`trimAscii`) in `seller.ts` (`BUG-QR-02`) so BOM/NBSP fail closed. |
| Null bytes | `text.ts`, `query.ts`, `seller.ts`, `settings-exchange.ts`, `multipart.ts` | NUL, C0, DEL controls, and unpaired UTF-16 surrogates rejected fail-closed (`BUG-URI-03`, `BUG-QR-02`, `BUG-QR-03`). |
| Invalid percent encoding | `query.ts` | `pctDecode` rejects truncated/non-hex `%` escapes and invalid UTF-8 sequences; `MAX_URI_LENGTH` bounded in `pctEncode`/`pctDecode` (`BUG-URI-05`). |
| Double encoding | `query.ts`, scheme parsers | Single-pass percent decode; encoded delimiters stay literal data and fail strict domain checks when unexpected. |
| Oversized payloads | `text.ts`, `query.ts`, `readers.ts`, `multipart.ts`, `settings-exchange.ts`, `seller.ts`, `invoice-link.ts` | Enforced `MAX_URI_LENGTH = 2048`, `MAX_IMAGE_BYTES = 10 MiB`, `MAX_IMAGE_PIXELS = 40M`, bounded `maxDim`/`maxBytes` (`BUG-QR-04`), multipart `32768` B / `64` chunks, invoice links `22200` chars. |
| Malformed invoice fragments | `invoice-link.ts` (reserved), `input-qa.fuzz.test.ts` | Audited `parseInvoiceLink` / `buildInvoiceLink`; executed 25,000 malformed fragment fuzz mutations (`0` invariant violations). Reported reserved defects to PR `#845` owner. |
| Invalid URL schemes | `parse.ts`, `settings-exchange.ts`, `bitcoin.ts`, `solana.ts`, `tron.ts`, `eip681.ts` | Strict scheme allowlists preserved (`ethereum`, `bitcoin`, `solana`, `tron`, `https:` / localhost HTTP for settings `floorUrl`). |
| Embedded credentials | `settings-exchange.ts`, `invoice-link.ts` | Rejected authority `@` (`user:pass@`) in `floorUrl` (`BUG-QR-03`); `parseInvoiceLink` already rejects credentials. |
| Redirect and origin confusion | `settings-exchange.ts`, `invoice-link.ts` | Rejected backslashes `\` and trailing bare `?` in `floorUrl` (`BUG-QR-03`). Confirmed suffix-confusion in reserved `buildInvoiceLink` (`BUG-RES-01`) for PR `#845` owner. |
| QR frame corruption | `multipart.ts`, `base64url.ts`, `assembler.ts` | CRC-32 ASCII and strict unpadded Base64URL verified; added runtime guards on `crc32Ascii`, `sessionIdOf`, `encodeMultipart`, `b64urlDecode` (`BUG-QR-05`). |
| Multipart QR ordering | `multipart.ts`, `assembler.ts` | Arbitrary out-of-order frame arrival up to 64 chunks reconstructs exact original bytes. |
| Missing and duplicate frames | `assembler.ts` | Duplicate identical chunk returns `{ status: 'duplicate' }`; post-completion divergent chunks fail closed with `CHUNK_CONFLICT` (`BUG-QR-01`); missing frames never complete. |
| Mixed QR sessions | `assembler.ts` | Different session ID triggers `SESSION_MISMATCH`; chunk count mismatch triggers `CHUNK_CONFLICT`; 10,000 cross-session fuzz tests verified zero bleed. |
| Replay and stale frame handling | `assembler.ts` | Enforced `now()` finiteness, clock-rollback `SESSION_EXPIRED` reset, and `reset()` resetting `#lastActivity = 0` (`BUG-QR-01`). |
| Unbounded parser memory | `readers.ts`, `assembler.ts`, `query.ts` | Pre-decode JPEG/PNG header dimension check (`Uint8Array` + SOF `>= 7` check `BUG-QR-04`) blocks decompression bombs before `createImageBitmap`; bounded `maxDim`/`maxBytes`; canvas/bitmap cleanup guaranteed. |
| Sensitive diagnostic logging | All `payment-uri` & `qr-exchange` sources + fuzz assertions | Zero payload/secret/URI reflections in `PaymentUriError` / `QrError` messages; fuzz suites inject marker secrets and assert absence from all errors. |

## 3. Defects Fixed (Red -> Green)

Red baseline captured before source edits in `docs/handoffs/gp-input-qa-20261208/red-baseline.json`:
`@ghostpay/payment-uri` `11 failed / 13 total`; `@ghostpay/qr-exchange` `9 failed / 10 total`.

- **BUG-URI-01 (`packages/payment-uri/src/decimal.ts`)**: `parseDecimal` now validates `max` (`typeof max === 'bigint' && max > 0n`); `toAtomic` snapshots and validates `Decimal` properties once to prevent TOCTOU/negative-bound bypasses.
- **BUG-URI-02 (`packages/payment-uri/src/eip681.ts`)**: `parseEip681Number` rejects leading-zero exponents (`1e00`, `1e01`); builders and `expectedChainId` snapshot and validate inputs once.
- **BUG-URI-03 (`packages/payment-uri/src/text.ts`)**: Added `\p{Cf}` and non-`0x20` `\p{Zs}` whitespace to `UNSAFE`; validated `maxBytes` and guarded `hasMixedScript` against non-string runtime inputs.
- **BUG-URI-04 (`packages/payment-uri/src/bitcoin.ts`)**: Enforced strict BOLT11 case consistency + bech32 charset (`^ln(bcrt|bc|tb)(?:([1-9][0-9]*)([munp])?)?1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{50,1500}$`), cross-checked BIP-21 `amount=` vs BOLT11 embedded amount (`m`/`u`/`n`/`p`/none), rejected sub-satoshi mismatch and overflow, snapshotted `buildBitcoinUri` inputs.
- **BUG-URI-05 (`packages/payment-uri/src/{solana,tron,eip3770,parse,query,recipient}.ts`)**: Validated non-null objects/arrays, bounded `pctEncode`/`pctDecode`/`parseQuery` with `MAX_URI_LENGTH`, snapshotted `buildSolanaPay` inputs once, validated `recipientInfo` `kind`/`canonical`.
- **BUG-QR-01 (`packages/qr-exchange/src/assembler.ts`)**: Enforced post-completion `CHUNK_CONFLICT` check, finite `now()` validation, clock-rollback `SESSION_EXPIRED` reset, option validation, and `reset()` clearing `#lastActivity = 0`.
- **BUG-QR-02 (`packages/qr-exchange/src/seller.ts`)**: Rejected uppercase hex in `parsePublicMetaQr`, replaced `.trim()` with ASCII-only `trimAscii`, rejected unpaired surrogates and invalid runtime types.
- **BUG-QR-03 (`packages/qr-exchange/src/settings-exchange.ts`)**: Hardened `floorUrl` against authority `@`, `\`, and empty `?` query; used `Object.hasOwn` in `validateDeviceSettings`; guarded surrogates and options.
- **BUG-QR-04 (`packages/qr-exchange/src/readers.ts`)**: Bounded `maxBytes`/`maxDim`, checked `createCanvasGrabber` `maxDim`, added `Uint8Array` + JPEG SOF `length >= 7` check in `imageHeaderDimensions`, clamped header probe bytes, handled malformed `BarcodeDetector` entries, mapped throwing decoders to `SCAN_FAILED`.
- **BUG-QR-05 (`packages/qr-exchange/src/{multipart,base64url,camera}.ts`)**: Added runtime type/option guards on `crc32Ascii`, `sessionIdOf`, `encodeMultipart`, `b64urlDecode`, `startCamera`, and `scanFromVideo` (`intervalMs` finite `>= 0` and string guard on reader output).

## 4. Reserved / Out-of-Scope Defects Reported to Owners

None of these files were edited in this branch because they belong to other workers or PRs:

1. **`packages/payment-uri/src/invoice-link.ts` (PR `#845`, `fix/lib-contract-bughunt-20261203`)**:
   - **Host suffix confusion in `buildInvoiceLink`**: Executed against built dist (`node -e 'import("./packages/payment-uri/dist/index.js").then(P => console.log("buildInvoiceLink suffix check:", P.buildInvoiceLink("https://a", "#gpi=v1.AAAA", ".example/pay")));'`) returned `"https://a.example/pay#gpi=v1.AAAA"`. Concatenating `origin + path + fragment` without enforcing `path.startsWith('/')` and an origin without trailing path mutates the destination host.
   - **Case-insensitive fragment prefix**: Regex `/i` flag accepts `#GPI=V1.` on `main` (already addressed in PR `#845`).
   - **Non-canonical base64url trailing pad bits**: `payload.length % 4 === 1` check omits non-zero trailing pad-bit check (`packages/payment-uri/DEVIATIONS.md` item 10).
2. **`packages/payment-uri/src/addresses.ts` (PR `#846`, `fix/btc-bughunt-20261203`)**:
   - **Bech32 HRP prefix match before first `'1'`**: Accepts checksum-valid non-standard HRP strings such as `bc1x...` on `main` (already addressed in PR `#846`).
3. **`apps/web/src/components/CameraImporter.tsx` (lines 220 and 238, `apps/web` owner)**:
   - Uses `new TextDecoder('utf-8', { fatal: true })` without `ignoreBOM: true` when decoding multipart bytes, and `.trim()` (which trims non-ASCII whitespace / BOM) before `qrClassify`.

## 5. Verification, Fuzzing, Stress, and Cross-Engine QA

All commands run in `/home/antigravity/worktrees/gp-input-qa` on branch `qa/gp-input-qa-20261208`:

### Build, Typecheck, Lint, and Package Unit/Regression Tests

- `node scripts/agent/affected.mjs --base origin/main --run --checks typecheck,lint` — **PASS** (rebuilt 25 internal dependencies; passed `typecheck` and `lint` for `apps/web`, `packages/cli`, `packages/payment-uri`, `packages/qr-exchange`).
- `npm run build -w @ghostpay/payment-uri && npm run build -w @ghostpay/qr-exchange` — **PASS**.
- `npm test -w @ghostpay/payment-uri` — **PASS**: `18` test files, `308` tests passed (`97.28%` stmts, `96.85%` branches, `100%` funcs, `99.07%` lines; thresholds `95/90/95/95` intact).
- `npm test -w @ghostpay/qr-exchange` — **PASS**: `16` test files, `290` tests passed (`97.74%` stmts, `95.65%` branches, `100%` funcs, `99.51%` lines; thresholds `95/90/95/95` intact).
- Dependent read-only suites:
  - `apps/web` QR unit/component tests: `9` files, `124` tests passed (`qrClassify.test.ts`, `qrClassify.fuzz.test.ts`, `qr.test.ts`, `qrMultipart.test.ts`, `qrPayload.test.ts`, `CameraImporter.{behavior,multipart,lifecycle}.test.tsx`, `PaymentRequestQr.test.tsx`).
  - `packages/cli` QR tests: `2` files, `66` tests passed (`exchange-security.test.ts`, `qr-local-config.test.ts`).
- Repo security & release invariant gates:
  - `bash scripts/scan-secrets.sh` — **PASS**.
  - `node scripts/agent/package-map.mjs --check` — **PASS**.
  - `node --test scripts/tests/lean-core-reachability.test.mjs scripts/tests/release-exclusions.test.mjs` — **PASS** (`23/23`).

### Deterministic Fuzzing (`735,000` Standalone Cases + CI Suites)

Artifact: `docs/handoffs/gp-input-qa-20261208/fuzz-results.json` (`node packages/payment-uri/qualification/fuzz-input-qa.mjs`)

- Payment URI mutations: `250,000` runs, seed `0x47505501` — `0` unexpected errors, `0` invariant violations.
- QR payload mutations: `250,000` runs, seed `0x47505102` — `0` unexpected errors, `0` invariant violations.
- Malformed multipart frame sequences: `100,000` runs, seed `0x47504d03` — `0` unexpected errors, `0` invariant violations.
- Amount and decimal boundary cases: `50,000` runs, seed `0x47504104` — `0` unexpected errors, `0` invariant violations.
- Unicode and encoding cases: `50,000` runs, seed `0x47504505` — `0` unexpected errors, `0` invariant violations.
- Malformed invoice fragment cases: `25,000` runs, seed `0x47504906` — `0` unexpected errors, `0` invariant violations.
- Cross-session contamination cases: `10,000` runs, seed `0x47505307` — `0` unexpected errors, `0` invariant violations.
- Outbound `fetch` intercept attempts across all `735,000` runs: `0`.
- CI Vitest seeded suites (`src/input-qa.fuzz.test.ts`, seeds `0x47505511`, `0x47504111`, `0x47504911`, `0x47505111`, `0x47504d11`): all **PASS**.

### Bounded Stress Testing

Artifact: `docs/handoffs/gp-input-qa-20261208/stress-results.json` (`node packages/qr-exchange/qualification/stress-input-qa.mjs --soak-seconds 60`)

- `1,000,000` lightweight parser operations: `108,247.93 ms` (`9,238 ops/s`), `p50=6.58 us`, `p95=8.47 us`, `p99=36.84 us`, `max=539.9 us`, heapDelta `+10,880,800 B`.
- `10,000` multipart QR reconstructions (`351,997` frames): `10,000/10,000` completed in `11,116.81 ms`, heapDelta `-12,488,688 B`.
- Concurrent isolated sessions: `128` `Assembler`s + `32` async image decoders + `32` async camera scanners completed in `29.48 ms`; `32/32` closed bitmaps, `32/32` zeroed canvases, `32/32` stopped tracks.
- Maximum permitted payload boundaries: URI `2048` (`2049` rejected), invoice link `22200`, multipart `32768` B (`64` chunks), device settings `1956` B, seller pairing `2048` B, image `10,485,760` B / `40,000,000` px (`decompressionBombBlockedPreDecode: true`).
- Repeated cancellation and reset: `10,000` `Assembler` resets + `500` async aborts (`500` aborts observed, `500` tracks stopped) in `111.16 ms`.
- Corrupted frame flood: `100,000/100,000` corrupted frames rejected in `3,125.97 ms`; post-flood valid completion succeeded (`completedAfterFlood: true`).
- Sustained soak: `60s` (`60,001.05 ms`), `3,286,503` ops (`54,774 ops/s`), RSS `78.27 -> 77.98 MB`, heap `18.23 -> 27.58 MB`, `0` fetch attempts.
- **1-hour sustained soak status**: `INCOMPLETE_RESOURCE_BOUNDED` (capped at `60s` to protect shared devbox/runner budgets; full 1-hour run command: `node packages/qr-exchange/qualification/stress-input-qa.mjs --soak-seconds 3600`).

### Cross-Engine QA & Synthetic Image Qualification

Artifact: `docs/handoffs/gp-input-qa-20261208/qa-results.json` (`node packages/qr-exchange/qualification/browser-qa.mjs`)

- Qualified engines (`21/21` vector parity, `0` external network requests, `0` page errors, multipart PNG round-trip + duplicate + interrupted reset + `BAD_CHUNK`/`SESSION_MISMATCH` pass):
  - `Node v22.23.5` — **PASS**
  - `Chromium (chromium-1255)` — **PASS**
  - `Firefox (firefox-1572)` — **PASS**
  - `WebKit (webkit-2388)` — **PASS**
- Image-decoder vs payload-parser separation (synthetic QR PNG scenarios across Chromium/Firefox/WebKit):
  - `clean`, `rotated_90`, `rotated_180`, `rotated_270`, `rotated_5deg`, `rotated_15deg`, `reduced_contrast_medium`, `partial_obstruction_10pct_ecc_m`: decoder recovered exact string -> parser produced `ACCEPTED_EXACT`.
  - `reduced_contrast_severe`, `heavy_obstruction_45pct_wipe`: decoder returned `null` (image-layer unreadable) -> fail-closed safe, zero fallback mutation or payment side effect.
- Existing `apps/web` Chromium E2E (`apps/web/playwright.config.ts --project=desktop`, read-only): `6/6` passed (`qr-camera-multipart.spec.ts`, 4 tests in `qr-camera.spec.ts`, `qr-invoice-image.spec.ts`), `0` skipped.
- Explicitly **UNQUALIFIED** environments:
  - `Tor Browser` (binary not installed in remote sandbox).
  - Physical hardware cameras (Android / iOS / desktop webcams unavailable in headless Linux sandbox).

## 6. Privacy, Safety, and Stop-Work Directive Compliance

- Network isolation verified: both headless fuzz/stress (`fetch` hooked) and Playwright request listeners recorded `0` network requests across `payment-uri` and `qr-exchange`.
- Non-custodial & manual-review invariants: parsers only return typed data or fail closed (`PaymentUriError` / `QrError`); no auto-signing, no wallet prompts, no RPC calls, no telemetry.
- November 25 stop-work directive preserved: no excluded/dormant features (`F01`, `F02`, `F04`, `F08`, `F09`, `F11`, `F12`, `F13`, `F14`, `P07`) enabled or advertised; lean-core reachability & release-exclusion tests pass `23/23`.
- Review scope note: security audit and code review performed by AI coding agent with deterministic fuzzing, stress harnesses, and Playwright browser harnesses (not an external third-party human security audit).

## 7. Next Steps for Authorized Integrator

1. Wait for PR `#890` required CI checks (`Analyze`, `CLI`, `beta acceptance`, `kit`, `qualify-ghostpay-web`, Snyk) on final head commit and inspect results.
2. Merge via the authorized integration lease; coordinate reserved findings (`#845` `buildInvoiceLink` host-suffix check, `#846` `bc1x`, `apps/web` `CameraImporter.tsx` BOM/trim) with their respective PR/component owners.
3. Optional hardware/Tor follow-up outside this VM: run `packages/qr-exchange/qualification/browser-qa.mjs` in Tor Browser and `packages/qr-exchange/qualification/stress-input-qa.mjs --soak-seconds 3600` on a dedicated benchmark runner.
