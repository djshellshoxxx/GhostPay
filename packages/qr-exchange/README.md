# @ghostpay/qr-exchange

Move data between computer and phone with QR codes. Pre-audit, not audited, no real keys or funds. Offline: no network, no third-party service.

## What is in it

- `encodeMultipart(bytes, {chunkChars?})` -> `string[]` chunk texts; `new Assembler({now?, maxAgeMs?})`, `add(text)` -> `{progress, received, total, complete, payload?}`, `missing()` (zero-based indices still needed), `session`, `reset()`. An incomplete transfer idle for more than `maxAgeMs` (default 10 min) throws `SESSION_EXPIRED` and is discarded.
- `startCamera(video, navigator.mediaDevices, {signal, deviceId?, secureContext?})` (call only from a user gesture) and `scanFromVideo(video, onText, {signal})`. `listVideoInputs` / `activeDeviceId` return device ids only (never labels). Errors: `CAMERA_DENIED`, `CAMERA_NOT_FOUND`, `CAMERA_IN_USE`, `CAMERA_INSECURE`, `CAMERA_UNAVAILABLE`.
- `decodeQrImage(file, {signal})` reads a selected raster image locally (up to 10 MiB and 40 MP, downscaled to 1600 px). GhostPay checks known header dimensions before decoding and checks native bitmap dimensions again after decoding. When native QR detection is unavailable, fails or finds nothing, the reader tries non-interlaced 8-bit RGB/RGBA PNG screenshots directly from the file before using a canvas. Other encodings use the browser's image decoder.
- Settings exchange: v1 `exportSettingsExchange` / `parseSettingsExchange` (5 preferences) and v2 `exportDeviceSettingsExchange` / `parseDeviceSettingsExchange` (optional preferences, RPC maps, relayer, pinned signers; <= 2900 bytes; injected URL validators plus a package minimum). Public seller pairing: `exportSellerPairing` / `parseSellerPairing`; public meta-address: `parsePublicMetaQr`.
- Readers: platform `BarcodeDetector` when it supports `qr_code`, else canvas + jsQR 1.4.0 (loaded on demand). For multiple native detections, the camera and image readers take the first nonempty text within the 4096-character limit. The camera keeps using the native reader on empty frames and switches to jsQR for the rest of that scan if the native reader throws.
- `qrMatrix(text, 'L'|'M')` and `qrSvgPath(matrix)`: local generation with `qrcode-generator` (same library and byte mode as `apps/web/src/lib/qr.ts`).

## Chunk format

`GPQ1/<session>/<i>/<n>/<crc32>/<base64url>`

- `session`: 16 lowercase hex = first 8 bytes of SHA-256(payload). After reassembly the assembler recomputes it; a mismatch discards everything (`INTEGRITY_FAILED`).
- `i` 0-based, `n` 1..64, canonical decimals. `crc32`: 8 hex over `session/i/n/data` (accidental scan corruption only, not authentication).
- Payloads contain 1–32,768 bytes in at most 64 chunks of up to 700 base64url characters each. The encoder accepts a target chunk size of 32–700 characters. The decoder also accepts shorter chunks for compatibility. Non-final chunks must have equal length and the last may be shorter. Each full chunk text fits in 737 characters. Base64url must be canonical with no padding or spare bits.
- Parser rejects on any deviation. Duplicates are ignored; another session/total -> `SESSION_MISMATCH`; same index with different body -> `CHUNK_CONFLICT`; neither changes state. Errors carry fixed messages and never include scanned text.

Integrity is not secrecy or authenticity: anyone who can show you QR frames can show you a valid transfer. Encrypt (keystore backups are already encrypted) and verify what you received (address, amount, invoice signature) after reassembly.

## QR capacity (measured with `qrcode-generator`, byte mode)

| Case | Chunks | Max chunk text | ECC L version | ECC M version |
|---|---|---|---|---|
| 1 KiB payload (default 400 chars) | 4 | 435 | 14 (73x73) | 16 |
| 16 KiB invoice link (default) | 55 | 437 | 14 | 16 |
| 32 KiB (auto-grown to ~683 chars) | 64 | 720 | 19 (93x93) | 22 |

Defaults stay at version <= 14 (L) so a phone can read it off a laptop screen. Theoretical byte-mode maximum is 2953 bytes (v40-L) but such codes are unreliable on cameras. Use M for glossy/small screens or printouts. A 16 KiB transfer is 55 frames; at about 2 frames/s that is under a minute, scanned in any order and repeatedly.

## Camera and privacy rules

- Nothing starts the camera except an explicit `startCamera` call; the page must call it from a click.
- `scanFromVideo` always (finish, abort, error) stops every track and detaches the stream. Frames stay in memory (one downscaled canvas, max 800 px), never leave the device. Decoded text is never logged here; callers must not log it either.
- Read failures: 30 consecutive failures -> `SCAN_FAILED`. Text > 4096 chars is dropped. Consecutive identical texts are skipped.
- If the camera loses all its tracks, scanning stops with `CAMERA_UNAVAILABLE`. A pending read from the disconnected camera cannot deliver its last frame. A new scan requires another user action.

## jsQR evaluation

Pinned `jsqr@1.4.0`: Apache-2.0 (package.json and LICENSE), no dependencies, no install scripts, published 2021-04-24, tarball integrity matches the lockfile. Read `dist/jsQR.js` (10k lines, webpack UMD): pure computation on `Uint8ClampedArray`, no `eval`/`Function`/network/DOM. The software reader loads a [local static ESM copy](src/vendor/README.md) with the incorrect version-23 alignment center corrected from 74 to 78 and bounded neighboring valid-dimension retries after an invalid locator estimate. Deterministic provenance tests verify the complete factory body and license against the original pinned package. The dependency manifest and lockfile are unchanged. Unmaintained since 2021: weaker than native detectors on blurry or small codes; it is only the fallback. Update path: swap `loadJsQrDecoder` implementation behind `QrFrameDecoder`.

## Using it from the web app

Wired through `apps/web/src/components/CameraImporter.tsx` (the only scanner: camera, paste, image file, and GPQ1
assembly with `multipart`) and `apps/web/src/components/QrFrame.tsx` (display, `chunks` for multi-part). Display-side
splitting lives in `apps/web/src/lib/qrMultipart.ts`. See `docs/qr/DEVELOPER_REFERENCE.md`.

Commands: `npm run build|test|lint|typecheck -w @ghostpay/qr-exchange`.
