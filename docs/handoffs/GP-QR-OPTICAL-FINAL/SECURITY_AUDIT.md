# GP-QR-OPTICAL-FINAL Lane D: security review of `packages/qr-exchange`

**What this is.** An AI-assisted adversarial review, with tests, of one package. It is not an independent
professional audit and does not guarantee absence of defects. Nothing is deployed or audited. Items marked
**UNVERIFIED** were not tested.

- **Source:** `1366f40c` (origin/main). `packages/qr-exchange/src` is byte-identical at the lane HEAD `8a41f5a2`
  (`git diff 1366f40c HEAD -- packages/qr-exchange/src` is empty).
- **Open PRs touching the code:** #890 (GP-INPUT-QA, head `7b9ed534`) and #906 (consolidation; under `src` it adds
  tests and changes one line of `settings-exchange.ts`). Lane D treats both as read-only. Its tests pass on main
  and on #890's versions of `assembler/multipart/base64url/seller/camera/readers.ts`: 34/34, see
  `evidence/security/negative-controls.md`.

## Scope

All non-test sources under `packages/qr-exchange/src` were in scope: `multipart`, `assembler`, `base64url`, `errors`,
`camera`, `readers`, `generate`, `seller`, `settings-exchange` and `index`. Also in scope: the vendored decoder
`src/vendor/jsqr-1.4.0.mjs` with its `README`, `vendor/PROVENANCE.md` and `vendor/LICENSE`; the package `README.md`
and `DEVIATIONS.md`; the built `dist/` (egress grep and vendor equivalence); the production dependencies and their
`THIRD_PARTY.md` rows; and user-facing wording in `apps/web` and `docs/qr` that describes this package's integrity
checks.

Out of scope: real-browser camera and image behaviour (Lane C), optical robustness (Lane A), protocol scheduling
(Lane B), and the internals of `@ghostpay/core-crypto` and `@ghostpay/invoice-schema` (only their use here).

## Method

1. Line-by-line read of every in-scope source against this checklist: malformed input, unbounded allocation,
   oversized images, resource exhaustion, parser ambiguity, integer arithmetic, integrity versus authenticity
   wording, state transitions, cross-session contamination, stale transfers, payload retention, network egress,
   vendor integrity, and dependency licence and provenance.
2. A differential oracle in `src/security-qual.testutil.ts`. It is an independent chunk grammar with no regex, a
   table-free bitwise CRC-32, `node:crypto` SHA-256 for session ids, and a reference Assembler model.
3. `src/security-qual.malformed.fuzz.test.ts`:
   - 100,000 deterministic malformed or grammar-generated frames (seed `0x5ec0d1`) against `parseChunk` and
     `Assembler.add` through `src/index.ts`. The cases cover byte flips, bit flips, truncation, extension,
     delimiter insertion and duplication, Unicode, fullwidth and zero-width digits, lookalike letters,
     NUL/CR/LF/U+2028 prefixes and suffixes, inputs up to 1 MiB, non-strings (null, numbers, BigInt, Symbol,
     arrays, coercion spies, hostile Proxy), boundary integers, and field swaps.
   - 22 explicit ambiguity regressions.
   - A runtime egress test with `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `Worker`, `SharedWorker`,
     `importScripts`, `RTCPeerConnection` and `navigator.sendBeacon` poisoned.
4. `src/security-qual.isolation.test.ts`:
   - 10,000 model-checked session-isolation cases (seed `0x1501a7e`). The mixes are interleaved transfers,
     per-transfer Assembler instances, forged frames relabelled with the victim session and a valid CRC, same-prefix
     and same-total payloads, replay after reset, and fresh-copy checks.
   - Expiry and stale-transfer tests.
   - Tests that assert the documented limits.
5. Negative controls: 23 production mutations, each applied on a throwaway copy. All 23 were killed.
6. Vendor and dependency checks: sha256 of the vendored, published and emitted decoder; the existing provenance
   tests; `npm ls --omit=dev`; licences and install scripts; `THIRD_PARTY.md` rows; an egress grep of
   `src`/`vendor`/`dist`. Evidence: `evidence/security/vendor-deps-egress.txt`.

## Results (exact counts)

| Run | Cases | Accepted | Rejected | Failures | Duration | Evidence |
|---|---|---|---|---|---|---|
| Malformed fuzz, full (`QR_SEC_FULL=1`) | 100,000 | 11,444 | 88,556 (all `BAD_CHUNK`) | 0 | 6.7 s; max 31.6 ms per case (budget 250 ms) | `evidence/security/malformed-fuzz-results.json` |
| Malformed fuzz, fast (default) | 3,000 | 305 | 2,695 (all `BAD_CHUNK`) | 0 | <1 s | `evidence/security/malformed-fuzz-results.fast.json` |
| Isolation, full (`QR_SEC_FULL=1`) | 10,000 | 525,216 model-checked adds; 26,782 completions | 320,711 `SESSION_MISMATCH`, 18,524 `CHUNK_CONFLICT`, 1,716 `INTEGRITY_FAILED` | 0 | 29.2 s | `evidence/security/isolation-results.json` |
| Isolation, fast (default) | 500 | 26,726 adds; 1,359 completions | 16,146 / 966 / 81 | 0 | 1.7 s | `evidence/security/isolation-results.fast.json` |
| Negative controls | 23 mutants | n/a | n/a | 23 killed, 0 survived | about 3 s each | `evidence/security/negative-controls.md` |

The fuzz harness keeps differential discrepancies, error-shape violations, coercion of non-strings, Assembler state
changes on rejection, and per-case time over budget as minimized failures, rather than stopping at the first one.
In every run, the parser's accept/reject decision matched the independent oracle on every case. Every accepted frame
re-serialized byte-for-byte to its canonical form with a valid CRC. Every error was a `QrExchangeError` with its
fixed message.

## Findings

Severities: critical, high, medium, low, info. Line numbers are at `1366f40c`.

| ID | Sev | Location | Finding and evidence | Reachability | Remediation | Status |
|---|---|---|---|---|---|---|
| F-D-01 | low | `src/assembler.ts:66` | Idle expiry assumes a finite clock that only moves forward. If `now()` returns `NaN` once, expiry is permanently off. A backward clock jump extends the idle window. Repro `evidence/security/repro/findings.mjs` gives `clockNaN_afterHugeIdle: 2` (accepted after 1e15 ms) and `clockBackward_acceptedReceived: 2`. | `NaN` only via an injected `now`; production uses `Date.now`. No production caller passes `assemblerOptions`: `CameraImporter.tsx:190` is the only `new Assembler(...)` with options, and they come from a prop set only in tests. The CLI uses `new Assembler()` (`packages/cli/src/commands/qr.ts:96`). A backward jump needs the system clock to change during a scan. | PR #890: `Number.isFinite(now)` gives `BAD_INPUT`; `now < lastActivity` gives `SESSION_EXPIRED`; `reset()` clears `lastActivity`. | Verified on main; fix open in #890 (unmerged) |
| F-D-02 | info | `src/assembler.ts:77` | After completion, a frame with the same session and index but a different body (forged, valid CRC) returns the cached completion instead of `CHUNK_CONFLICT`. The payload is unchanged (repro `completedThenForgedSameSession: {complete:true, same:true}`; isolation test). The only loss is the signal that frames were forged. | Anyone who can show frames | PR #890 throws `CHUNK_CONFLICT`. Lane D tests accept both behaviours. | Verified; fix open in #890 |
| F-D-03 | low | `src/readers.ts:254`, `:296` | `decodeQrImage` does not validate the caller options `maxBytes`/`maxDim`. `maxBytes: NaN` disables the 10 MiB cap (repro: a 50 MiB file reached `SCAN_FAILED` instead of `TOO_LARGE`). `maxDim: NaN` would give `NaN` canvas sizes (**UNVERIFIED** at runtime). | Caller-controlled only. The web app passes only `signal` (`CameraImporter.tsx:321`). Untrusted image bytes cannot set these. | PR #890 validates both: safe integer, greater than 0, at most the default. | Verified (`maxBytes`); fix open in #890 |
| F-D-04 | info | `src/multipart.ts:6` | The comment says all hard limits apply on decode, but `MIN_CHUNK_CHARS` is enforced on encode only. Transfers built from 4-character chunks complete. See `defects/DEF-D-1.md`. | Anyone who can show frames; no security impact (all other bounds hold) | Comment-only fix proposed. Enforcing it on decode breaks `multipart.test.ts:159` and needs an owner decision. | Verified; not fixed |
| F-D-05 | info | `src/readers.ts:203`, `:273`, `:282` | Formats without a header parser (BMP, TIFF, AVIF, HEIC, ...) and sources without `slice` are pixel-capped only after `createImageBitmap` has allocated the bitmap. A small crafted file can make the browser decode a large bitmap. This is documented (`README.md:9`). | Image import of an attacker-supplied file | Accept as documented residual, or restrict MIME types to PNG/GIF/JPEG/WebP (owner decision) | Code read; browser memory behaviour **UNVERIFIED** (Lane C) |
| F-D-06 | info | `src/assembler.ts:21`, `:39-41`, `:132`; `src/readers.ts:71`, `:80`; `src/camera.ts:256` | Payload retention. Parts and the completed payload stay until `reset()` or GC, and completed transfers never expire. Each completed `add` returns a new `slice()` copy, so copies multiply. The camera grabber reuses one canvas and keeps the last frame's pixels until the reader is collected. `scanFromVideo` keeps the last decoded text during the scan. Nothing is wiped. `DEVIATIONS.md:9` says so ("no secure wipe ... JS limits"). No text in the package, `docs/qr` or the web QR strings claims guaranteed erasure. The web app resets the Assembler before delivery (`CameraImporter.tsx`, "Drop the transfer before delivery"). | Local memory inspection only | Keep the wording as is; never claim erasure | Verified (code, wording grep) |
| F-D-07 | info | `THIRD_PARTY.md:235` | The `jsqr` row says "Transitive dependency", but it is a direct runtime dependency of `@ghostpay/qr-exchange`. The row also does not mention that the runtime uses a locally modified copy (`src/vendor/jsqr-1.4.0.mjs`: version-23 alignment fix plus bounded dimension retries). That copy is documented in `src/vendor/README.md` and `vendor/PROVENANCE.md`. | Documentation only | Update the purpose/review-note cell via `docs/tools/third-party-table.mjs` or its curated notes (owner: THIRD_PARTY maintainers) | Verified |
| F-D-08 | info | `dist/vendor/jsqr-1.4.0.mjs` (build output) | `tsc` re-emits the vendored module (sha256 `d23bfdd6...`), so it differs byte-wise from the provenance-checked `src` copy (`59aacb21...`). A TypeScript-scanner token comparison shows they are identical apart from comments and whitespace (48,489 tokens each). The provenance tests do not cover `dist`. The web app bundles from `src` (`apps/web/vite.config.ts:54` alias). | Consumers of `dist` (CLI) | Optional build-time check of token equivalence | Verified locally for this build only |
| F-D-09 | info | `src/assembler.ts:70-75`, `:82-84` | Session poisoning is a denial of service only. A forged first frame with the victim's session and another total blocks every genuine frame (`SESSION_MISMATCH`) until reset. A forged body at a held index causes `CHUNK_CONFLICT`, which the web app answers by clearing. No forged bytes are ever accepted (isolation test, mutants M10/M12/M13/M14/M19). | Anyone who can show frames | Inherent to an unauthenticated optical channel; tested and documented | Verified |
| F-D-10 | info | `DEVIATIONS.md:6-7`, `README.md:19`, `:23` | Documented limits, asserted by tests. CRC-32 and the 64-bit SHA-256 prefix are integrity, not authenticity: an attacker who supplies every frame with a matching session id gets their payload accepted (test `documented limit: integrity is not authenticity`). The session id leaks 64 bits of `SHA-256(payload)`. | By design | Authenticity must come from payload signature or encryption (already stated) | Verified |
| F-D-11 | info | `apps/web/locales/en.json:266` (outside this package) | `"sellerKeys.wiped": "Keys wiped from memory."` could be read as guaranteed erasure, which JavaScript cannot provide. This concerns seller keys, not qr-exchange. | UI wording | Owner decision: for example "Keys removed from this tab" | Wording only; implementation **UNVERIFIED** |

### Checked with no finding

| Area | Evidence |
|---|---|
| Regex anchoring and `$` | `multipart.ts:18` has `^...$` and no `m` flag, so in JavaScript `$` does not match before a trailing LF. Trailing and leading LF/CRLF/U+2028/BOM are rejected even with a CRC recomputed over them (explicit regressions; mutants M01/M02 killed). |
| Unicode, fullwidth and zero-width digits, lookalike letters | Classes are ASCII-only (`[0-9]`, `[0-9a-f]`, `[A-Za-z0-9_-]`). Fuzz and regressions passed; mutant M09 (`\p{Nd}` with `u`) killed. |
| Integer parsing | `Number()` only sees `0` or `[1-9][0-9]?` (0..99). Exponent, hex, sign, space, float, NaN and Infinity forms are rejected by the grammar. Caps: `total <= 64`, `index < total`, data at most 700 (M04/M06/M07 killed). |
| Length gate before work | `multipart.ts:54`: `text.length > 737` is rejected before the regex. 1 MiB inputs took at most 31.6 ms per case in the full run (including the oracle and Assembler). |
| Non-string input | `typeof` check first. No coercion: the `toString`/`valueOf`/`toPrimitive` spies were never called and the hostile Proxy was never touched (M23 killed). |
| Error content | `errors.ts` has fixed messages per code. Each fuzz error message equals `new QrExchangeError(code).message` (M08 killed). |
| Cross-session isolation and fresh copies | 10,000 cases with 0 failures. Mutants M10 (session compare), M11 (`slice()` copy), M12 (SHA-256 prefix), M13/M14 (conflict), M15 (reset residue) and M19 (total compare) killed. |
| Stale transfers | Expiry, the exact boundary, deadlines not refreshed by rejected frames, and pre-expiry parts unable to complete. M16/M17/M18 killed. |
| Integrity wording | `multipart.ts:30`, `seller.ts:9`, `README.md:19`/`:23`, `DEVIATIONS.md:6`, `docs/qr/DEVELOPER_REFERENCE.md:50` and `docs/qr/SECURITY_REVIEW.md` all say "not authentication". Web strings `camera.multipart.*` (`apps/web/locales/en.json:1158-1169`) say "integrity check" only. The CLI says `authenticationVerified: false`. No authentication claim was found. |
| Network egress | Grep of `src`, `vendor` and `dist`: only `import()` of local modules (`readers.ts:103` vendor, `camera.ts:241` readers) plus one JSDoc `import('jsqr')` type comment (vendor line 212). No fetch, XHR, WebSocket, Worker or eval. The runtime poisoned-global test (parse, assemble, generate, jsQR decode, image path, settings and meta parsers) recorded 0 calls; M21/M22 killed. Note: in a bundler the lazy vendor `import()` may become a same-origin chunk load. That is not third-party egress (**UNVERIFIED** in the built web app). |
| Vendored decoder | sha256 of `src/vendor/jsqr-1.4.0.mjs` is `59aacb21...`; `node_modules/jsqr/dist/jsQR.js` is `bc40c8a1...`; the LICENSE is `c6596eb7...` in both places. All match `src/vendor/README.md` and `vendor/PROVENANCE.md`. The two provenance test files pass (5/5). |
| Dependencies | Exact pins: `@noble/hashes 2.4.0` (MIT), `jsqr 1.4.0` (Apache-2.0), `qrcode-generator 2.0.4` (MIT); none has dependencies or install scripts. Workspace deps are `@ghostpay/core-crypto` and `@ghostpay/invoice-schema` at 0.1.0. `THIRD_PARTY.md` rows exist (`:130`, `:235`, `:244`). ADR-0004 crypto rule: only noble is used here. |
| `generate.ts` | Rejects lone surrogates, caps by length before `TextEncoder`, and does not mutate global `qrcode-generator` settings. `qrSvgPath` validates shape and booleans. Code read only; not fuzzed by Lane D. |
| `seller.ts` / `settings-exchange.ts` | Bounded sizes, exact-key objects, fixed errors, URL floor (no credentials, no fragment, ASCII only), and `check` documented as non-authentication. Code read only; #890 and #906 add hardening and fuzz there. |

## Items needing an owner decision

1. Merge #890's clock and conflict hardening (F-D-01, F-D-02) and option validation (F-D-03). Lane D tests already
   tolerate both behaviours.
2. DEF-D-1: fix the comment (recommended), or enforce `MIN_CHUNK_CHARS` on decode, which changes the wire contract
   and an existing test.
3. Whether to narrow image MIME types to the formats with header parsers (F-D-05).
4. `THIRD_PARTY.md` `jsqr` row wording (F-D-07). Optional `dist` vendor equivalence check (F-D-08).
5. Seller-key "wiped from memory" wording (F-D-11, outside this package).

## Residual risks

- Optical frames are unauthenticated by design. Anyone in view of the camera can inject a full valid transfer or
  block one (F-D-09/F-D-10). Downstream parsers and signature checks are the trust boundary.
- No memory wiping in JavaScript (F-D-06).
- Browser decoders and `BarcodeDetector` are platform code. Real-device and browser behaviour is untested here
  (Lane C, `DEVIATIONS.md:4`).
- The fuzz oracle encodes the current contract. A change to the contract must update `refParse` and `RefAssembler`
  deliberately.

## How to rerun

```
cd packages/qr-exchange
npx vitest run src/security-qual.malformed.fuzz.test.ts src/security-qual.isolation.test.ts --coverage=false            # fast
QR_SEC_FULL=1 QR_SEC_EVIDENCE=1 npx vitest run src/security-qual.malformed.fuzz.test.ts src/security-qual.isolation.test.ts --coverage=false
cd ../.. && python3 docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/security/mutate-d.py   # negative controls
```

Final verification on this tree:

- The fast tiers passed: 34/34 tests.
- One `QR_SEC_FULL=1` run passed: 34/34 tests in 30.9 s.
- `eslint` on the Lane D files is clean, and `tsc --noEmit` for the package passes.
- The original tests plus the Lane D tests pass with coverage at the unchanged thresholds: 16 files, 311 tests,
  statements 97.5, branches 95.05, functions 100, lines 99.11.
- At the time of the run, `npm run lint` and `npm test` for the whole package failed only because of other lanes'
  files. The lint errors are `no-unnecessary-type-assertion` in `optical-corpus.test.ts`, `protocol-model.test.ts`
  and `protocol-model.testutil.ts`. The test failure is in `protocol-resilience.test.ts` (Lane B).
