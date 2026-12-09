# Native-browser qualification matrix (Lane C)

Generated 2026-12-09T12:40:49.262Z. Source SHA 091464b4c07b768922828635c58f18def8d7867e. Command: `node packages/qr-exchange/qualification/native-browser.mjs --engines chromium,firefox,webkit`

Scope: **desktop Linux headless engines driven by Playwright. This is NOT iOS Safari, Android Chrome, Firefox Android, Samsung Internet or any physical camera.** See PHYSICAL_DEVICE_CHECKLIST.md for what remains UNVERIFIED.

## Environments

| Engine | Browser | Version | Playwright | OS | Headless | Camera source | Date |
|---|---|---|---|---|---|---|---|
| chromium | Chromium (full build, new headless) | 158.0.8127.88 | 1.64.1 | Linux 6.18.44-fc-v1422 x64 (4 cpu, 16087 MiB) | true | virtual: --use-fake-device-for-media-stream + --use-file-for-fake-video-capture (640x480 Y4M, QR frame); canvas.captureStream where noted | 2026-12-09 |
| firefox | Firefox (Playwright build) | 157.0 | 1.64.1 | Linux 6.18.44-fc-v1422 x64 (4 cpu, 16087 MiB) | true | virtual: media.navigator.streams.fake (synthetic pattern, no QR); QR-bearing camera frames are canvas.captureStream SUBSTITUTE | 2026-12-09 |
| webkit | WebKit (Playwright build, Linux) | 27.2 | 1.64.1 | Linux 6.18.44-fc-v1422 x64 (4 cpu, 16087 MiB) | true | virtual: Playwright WebKit mock capture device (camera permission granted per context; synthetic pattern, no QR); QR-bearing frames are canvas.captureStream SUBSTITUTE | 2026-12-09 |

## Totals

| Engine | pass | fail | unavailable | not-applicable |
|---|---|---|---|---|
| chromium | 35 | 2 | 3 | 0 |
| firefox | 36 | 1 | 3 | 0 |
| webkit | 34 | 2 | 4 | 0 |
| **all** | 105 | 5 | 10 | 0 |

Status key: PASS = assertions held in that engine; FAIL = assertion violated; UNAVAILABLE = engine/environment cannot run the check (never counted as pass); N/A = check does not apply. Parenthesised label = fidelity other than a real engine path (stub, SUBSTITUTE, emulated).

## Matrix

| Check | Req | chromium | firefox | webkit |
|---|---|---|---|---|
| `a1-detector-feature` BarcodeDetector presence and qr_code feature detection | a | PASS | PASS | PASS |
| `a2-native-decode` Native BarcodeDetector decodes video frame and image file | a | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE |
| `b1-jsqr-decode` Vendored jsQR decodes locally generated QR images (L/M, v1-v19+, unicode, negatives) | b | PASS | PASS | PASS |
| `b2-default-reader-fallback` createDefaultReader without BarcodeDetector decodes real <video> frames | b | PASS (virtual-camera) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `b3-detector-throw-fallback` Injected throwing BarcodeDetector forces jsQR fallback within the scan | b | PASS (virtual-camera) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `b4a-detector-empty-keeps-native` Empty native detections keep the native reader (no jsQR load) | b | PASS (virtual-camera) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `b4b-detector-unusable-uses-software` Detector without qr_code / throwing ctor / rejecting formats uses jsQR | b | PASS (virtual-camera) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `c1-permission-denied` Camera permission denied -> CAMERA_DENIED (real engine denial) | c | PASS | PASS | PASS |
| `c2a-no-device` No capture device -> CAMERA_NOT_FOUND (real engine, no device) | c | PASS | PASS | UNAVAILABLE |
| `c2b-unknown-device-id` Unknown exact deviceId -> CAMERA_NOT_FOUND (real OverconstrainedError) | c | PASS | PASS | PASS |
| `c3-insecure-context` Non-secure origin -> CAMERA_INSECURE (real http://insecure.test origin) | c | PASS | PASS | PASS |
| `c3b-loopback-secure` 127.0.0.1 is a secure context with mediaDevices | c | PASS | PASS | PASS |
| `c4-error-mapping-stub` Every getUserMedia error name maps to a content-free code (incl. camera-in-use) | c | PASS (stub) | PASS (stub) | PASS (stub) |
| `d1-startup-failures` Camera startup failure/abort paths: tracks stopped, srcObject cleared, constraints | d | PASS (stub+virtual-camera) | PASS (stub+virtual-camera) | PASS (stub+virtual-camera) |
| `e1-camera-interruption` Camera interruption (all tracks ended): scanFromVideo ends, tracks stopped | e | FAIL (emulated+virtual-camera) | FAIL (SUBSTITUTE+emulated) | FAIL (SUBSTITUTE+emulated) |
| `f1-track-cleanup` Live-track and srcObject cleanup after finish/abort/error/exception/replace/double stop | f | PASS (virtual-camera) | PASS (SUBSTITUTE+virtual-camera) | PASS (SUBSTITUTE+virtual-camera) |
| `g1-canvas-grabber-video` createCanvasGrabber on real <video>: 800 px cap, decode, canvas not attached | g | PASS (SUBSTITUTE+virtual-camera) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `h1a-png-decode` decodeQrImage on a real PNG File | h | PASS | PASS | PASS |
| `h1b-jpeg-decode` decodeQrImage on a real JPEG Blob | h | PASS | PASS | PASS |
| `h1c-webp-decode` decodeQrImage on a real WebP File | h | PASS | PASS | PASS |
| `h1d-gif-decode` decodeQrImage accepts a GIF (raster) and finds no code | h | PASS | PASS | PASS |
| `h1e-large-image-downscale` 10 MP PNG downscaled to 1600 px and decoded; small screenshot | h | PASS | PASS | PASS |
| `h1f-dense-v19-png` Dense version-19 chunk decoded from PNG | h | PASS | PASS | PASS |
| `h2a-reject-svg-and-nonimage` SVG / non-image / empty / null refused (BAD_INPUT) | h | PASS | PASS | PASS |
| `h2b-oversize-bytes` File over 10 MiB refused before decoding (TOO_LARGE) | h | PASS | PASS | PASS |
| `h2c-declared-pixel-bomb` Header-declared > 40 MP PNG/GIF/JPEG/WebP refused before decoding | h | PASS | PASS | PASS |
| `h2d-corrupt-image` Corrupt / truncated images fail closed (SCAN_FAILED) | h | PASS | PASS | PASS |
| `h2e-postdecode-bmp-bomb` 42 MP 1-bpp BMP (header not probed) refused after/instead of decode | h | PASS | PASS | PASS |
| `i1-cancel-scan-latency` AbortSignal during scanFromVideo: settle latency | i | PASS (virtual-camera) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `i2-cancel-decode-image` AbortSignal during decodeQrImage at 7 stages: ABORTED, bitmap closed, canvas emptied | i | PASS | PASS | PASS |
| `l1-resource-cleanup` No leaked timers/frames/reads after abort, finish and error | l | PASS (virtual-camera) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `j1-lifecycle-loop` Repeated start -> scan -> stop lifecycle loop (leaks, heap/PSS trend) | j | FAIL (virtual-camera) | PASS (virtual-camera) | FAIL (virtual-camera) |
| `k1a-real-freeze` Real Page Lifecycle freeze/resume during an active scan (CDP, Chromium only) | k | UNAVAILABLE | UNAVAILABLE | UNAVAILABLE |
| `k1b-visibility-events-emulated` Synthetic visibilitychange/pagehide/pageshow during a scan | k | PASS (emulated+virtual-camera) | PASS (emulated+virtual-camera) | PASS (emulated+virtual-camera) |
| `k1c-real-background-tab` Real hidden state via a second foreground page | k | UNAVAILABLE (virtual-camera) | UNAVAILABLE (virtual-camera) | UNAVAILABLE (virtual-camera) |
| `n1-vendor-lazy-load` Vendored jsQR emitted in dist, served 200, loaded lazily, hash matches | b | PASS | PASS | PASS |
| `o1a-multipart-16KiB-55-frames` 16 KiB / 55 frames shown at 4 fps on a virtual screen, scanned and reassembled | x | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `o1c-multipart-16KiB-55-frames-2fps` 16 KiB / 55 frames shown at 2 fps on a virtual screen, scanned and reassembled | x | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `o1b-multipart-32KiB-64-frames` 32 KiB / 64 frames shown at 4 fps on a virtual screen, scanned and reassembled | x | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) | PASS (SUBSTITUTE) |
| `m1-network-isolation` No external requests; positive control proves the guard aborts and counts | m | PASS | PASS | PASS |

## Notes per check

### `a1-detector-feature` BarcodeDetector presence and qr_code feature detection

- **chromium**: PASS. BarcodeDetector ABSENT in this engine: only the software jsQR path exists here.
- **firefox**: PASS. BarcodeDetector ABSENT in this engine: only the software jsQR path exists here.
- **webkit**: PASS. BarcodeDetector ABSENT in this engine: only the software jsQR path exists here.

### `a2-native-decode` Native BarcodeDetector decodes video frame and image file

- **chromium**: UNAVAILABLE. BarcodeDetector missing or without qr_code in this engine, so the native decode path cannot be exercised.
- **firefox**: UNAVAILABLE. BarcodeDetector missing or without qr_code in this engine, so the native decode path cannot be exercised.
- **webkit**: UNAVAILABLE. BarcodeDetector missing or without qr_code in this engine, so the native decode path cannot be exercised.

### `b1-jsqr-decode` Vendored jsQR decodes locally generated QR images (L/M, v1-v19+, unicode, negatives)

- **chromium**: PASS. jsQR 1.4.0 (vendored) decoded canvas-rendered codes of 5..720 characters at L and M; negative frames yielded null.
- **firefox**: PASS. jsQR 1.4.0 (vendored) decoded canvas-rendered codes of 5..720 characters at L and M; negative frames yielded null.
- **webkit**: PASS. jsQR 1.4.0 (vendored) decoded canvas-rendered codes of 5..720 characters at L and M; negative frames yielded null.

### `b2-default-reader-fallback` createDefaultReader without BarcodeDetector decodes real <video> frames

- **chromium**: PASS (virtual-camera). Default reader path in this engine: software-jsqr. Forced software fallback decoded real video frames.
- **firefox**: PASS (SUBSTITUTE). Default reader path in this engine: software-jsqr. Forced software fallback decoded real video frames.
- **webkit**: PASS (SUBSTITUTE). Default reader path in this engine: software-jsqr. Forced software fallback decoded real video frames.

### `b3-detector-throw-fallback` Injected throwing BarcodeDetector forces jsQR fallback within the scan

- **chromium**: PASS (virtual-camera). Injected throwing BarcodeDetector: forced jsQR fallback decoded the camera frame; detector called exactly once.
- **firefox**: PASS (SUBSTITUTE). Injected throwing BarcodeDetector: forced jsQR fallback decoded the camera frame; detector called exactly once.
- **webkit**: PASS (SUBSTITUTE). Injected throwing BarcodeDetector: forced jsQR fallback decoded the camera frame; detector called exactly once.

### `b4a-detector-empty-keeps-native` Empty native detections keep the native reader (no jsQR load)

- **chromium**: PASS (virtual-camera). Empty native detections do not trigger jsQR (README contract); vendored jsQR must stay unrequested (checked server-side).
- **firefox**: PASS (SUBSTITUTE). Empty native detections do not trigger jsQR (README contract); vendored jsQR must stay unrequested (checked server-side).
- **webkit**: PASS (SUBSTITUTE). Empty native detections do not trigger jsQR (README contract); vendored jsQR must stay unrequested (checked server-side).

### `b4b-detector-unusable-uses-software` Detector without qr_code / throwing ctor / rejecting formats uses jsQR

- **chromium**: PASS (virtual-camera). Unusable detectors (no qr_code, throwing ctor, rejecting formats) select jsQR without calling detect().
- **firefox**: PASS (SUBSTITUTE). Unusable detectors (no qr_code, throwing ctor, rejecting formats) select jsQR without calling detect().
- **webkit**: PASS (SUBSTITUTE). Unusable detectors (no qr_code, throwing ctor, rejecting formats) select jsQR without calling detect().

### `c1-permission-denied` Camera permission denied -> CAMERA_DENIED (real engine denial)

- **chromium**: PASS. Engine really denied getUserMedia (no grant / default deny); mapped to CAMERA_DENIED.
- **firefox**: PASS. Engine really denied getUserMedia (no grant / default deny); mapped to CAMERA_DENIED.
- **webkit**: PASS. Engine really denied getUserMedia (no grant / default deny); mapped to CAMERA_DENIED.

### `c2a-no-device` No capture device -> CAMERA_NOT_FOUND (real engine, no device)

- **chromium**: PASS. Engine launched without any capture device: real NotFoundError mapped to CAMERA_NOT_FOUND.
- **firefox**: PASS. Engine launched without any capture device: real NotFoundError mapped to CAMERA_NOT_FOUND.
- **webkit**: UNAVAILABLE. Playwright WebKit always exposes mock capture devices once camera permission is granted and answers NotAllowedError otherwise; a "no camera present" state cannot be produced. Unknown-deviceId (c2b) covers CAMERA_NOT_FOUND for real.

### `c2b-unknown-device-id` Unknown exact deviceId -> CAMERA_NOT_FOUND (real OverconstrainedError)

- **chromium**: PASS. Real exact-deviceId constraint failure mapped to CAMERA_NOT_FOUND.
- **firefox**: PASS. Real exact-deviceId constraint failure mapped to CAMERA_NOT_FOUND.
- **webkit**: PASS. Real exact-deviceId constraint failure mapped to CAMERA_NOT_FOUND.

### `c3-insecure-context` Non-secure origin -> CAMERA_INSECURE (real http://insecure.test origin)

- **chromium**: PASS. Insecure origin has no navigator.mediaDevices; CAMERA_INSECURE reported.
- **firefox**: PASS. Insecure origin has no navigator.mediaDevices; CAMERA_INSECURE reported.
- **webkit**: PASS. Insecure origin has no navigator.mediaDevices; CAMERA_INSECURE reported.

### `c3b-loopback-secure` 127.0.0.1 is a secure context with mediaDevices

- **chromium**: PASS. 127.0.0.1 is treated as a secure context with mediaDevices present.
- **firefox**: PASS. 127.0.0.1 is treated as a secure context with mediaDevices present.
- **webkit**: PASS. 127.0.0.1 is treated as a secure context with mediaDevices present.

### `c4-error-mapping-stub` Every getUserMedia error name maps to a content-free code (incl. camera-in-use)

- **chromium**: PASS (stub). CAMERA_IN_USE and the legacy error aliases cannot be provoked in a desktop engine; every DOMException name was injected into startCamera and mapped as documented.
- **firefox**: PASS (stub). CAMERA_IN_USE and the legacy error aliases cannot be provoked in a desktop engine; every DOMException name was injected into startCamera and mapped as documented.
- **webkit**: PASS (stub). CAMERA_IN_USE and the legacy error aliases cannot be provoked in a desktop engine; every DOMException name was injected into startCamera and mapped as documented.

### `d1-startup-failures` Camera startup failure/abort paths: tracks stopped, srcObject cleared, constraints

- **chromium**: PASS (stub+virtual-camera). Eight startCamera failure/abort paths over real streams: tracks stopped, srcObject cleared, error codes content-free.
- **firefox**: PASS (stub+virtual-camera). Eight startCamera failure/abort paths over real streams: tracks stopped, srcObject cleared, error codes content-free.
- **webkit**: PASS (stub+virtual-camera). Eight startCamera failure/abort paths over real streams: tracks stopped, srcObject cleared, error codes content-free.

### `e1-camera-interruption` Camera interruption (all tracks ended): scanFromVideo ends, tracks stopped

- **chromium**: FAIL (emulated+virtual-camera). scanFromVideo kept polling for 3 s after every track ended (40 reads); it ends only when the caller aborts. Cleanup after abort is correct. FAILURES: scanFromVideo ends by itself after every camera track ended (3 s budget): expected "settled", got "still-running"
- **firefox**: FAIL (SUBSTITUTE+emulated). scanFromVideo kept polling for 3 s after every track ended (34 reads); it ends only when the caller aborts. Cleanup after abort is correct. FAILURES: scanFromVideo ends by itself after every camera track ended (3 s budget): expected "settled", got "still-running"
- **webkit**: FAIL (SUBSTITUTE+emulated). scanFromVideo kept polling for 3 s after every track ended (37 reads); it ends only when the caller aborts. Cleanup after abort is correct. FAILURES: scanFromVideo ends by itself after every camera track ended (3 s budget): expected "settled", got "still-running"

### `f1-track-cleanup` Live-track and srcObject cleanup after finish/abort/error/exception/replace/double stop

- **chromium**: PASS (virtual-camera). Finish, abort, error, callback exception, srcObject replacement and double stop all end with zero live tracks and a detached video.
- **firefox**: PASS (SUBSTITUTE+virtual-camera). Finish, abort, error, callback exception, srcObject replacement and double stop all end with zero live tracks and a detached video.
- **webkit**: PASS (SUBSTITUTE+virtual-camera). Finish, abort, error, callback exception, srcObject replacement and double stop all end with zero live tracks and a detached video.

### `g1-canvas-grabber-video` createCanvasGrabber on real <video>: 800 px cap, decode, canvas not attached

- **chromium**: PASS (SUBSTITUTE+virtual-camera). createCanvasGrabber on real <video> elements: downscale cap 800 px verified at 1280x720 and 1600x1200; frames decode.
- **firefox**: PASS (SUBSTITUTE). createCanvasGrabber on real <video> elements: downscale cap 800 px verified at 1280x720 and 1600x1200; frames decode.
- **webkit**: PASS (SUBSTITUTE). createCanvasGrabber on real <video> elements: downscale cap 800 px verified at 1280x720 and 1600x1200; frames decode.

### `h1a-png-decode` decodeQrImage on a real PNG File

- **chromium**: PASS. image/png produced in-page by canvas.toBlob and decoded locally (16371 bytes).
- **firefox**: PASS. image/png produced in-page by canvas.toBlob and decoded locally (28303 bytes).
- **webkit**: PASS. image/png produced in-page by canvas.toBlob and decoded locally (6135 bytes).

### `h1b-jpeg-decode` decodeQrImage on a real JPEG Blob

- **chromium**: PASS. image/jpeg produced in-page by canvas.toBlob and decoded locally (105343 bytes).
- **firefox**: PASS. image/jpeg produced in-page by canvas.toBlob and decoded locally (143434 bytes).
- **webkit**: PASS. image/jpeg produced in-page by canvas.toBlob and decoded locally (105343 bytes).

### `h1c-webp-decode` decodeQrImage on a real WebP File

- **chromium**: PASS. image/webp produced in-page by canvas.toBlob and decoded locally (18060 bytes).
- **firefox**: PASS. image/webp produced in-page by canvas.toBlob and decoded locally (18302 bytes).
- **webkit**: PASS. image/webp produced in-page by canvas.toBlob and decoded locally (18786 bytes).

### `h1d-gif-decode` decodeQrImage accepts a GIF (raster) and finds no code

- **chromium**: PASS. GIF is a raster type: accepted by the MIME gate and header probe, decoded by the engine, no code found (no GIF QR encoder available in-page).
- **firefox**: PASS. GIF is a raster type: accepted by the MIME gate and header probe, decoded by the engine, no code found (no GIF QR encoder available in-page).
- **webkit**: PASS. GIF is a raster type: accepted by the MIME gate and header probe, decoded by the engine, no code found (no GIF QR encoder available in-page).

### `h1e-large-image-downscale` 10 MP PNG downscaled to 1600 px and decoded; small screenshot

- **chromium**: PASS. 10 MP and 400 px screenshots both decode.
- **firefox**: PASS. 10 MP and 400 px screenshots both decode.
- **webkit**: PASS. 10 MP and 400 px screenshots both decode.

### `h1f-dense-v19-png` Dense version-19 chunk decoded from PNG

- **chromium**: PASS. 719-character chunk decoded from PNG.
- **firefox**: PASS. 719-character chunk decoded from PNG.
- **webkit**: PASS. 719-character chunk decoded from PNG.

### `h2a-reject-svg-and-nonimage` SVG / non-image / empty / null refused (BAD_INPUT)

- **chromium**: PASS. SVG, non-image, empty-type, empty and null inputs refused with BAD_INPUT before any decode.
- **firefox**: PASS. SVG, non-image, empty-type, empty and null inputs refused with BAD_INPUT before any decode.
- **webkit**: PASS. SVG, non-image, empty-type, empty and null inputs refused with BAD_INPUT before any decode.

### `h2b-oversize-bytes` File over 10 MiB refused before decoding (TOO_LARGE)

- **chromium**: PASS. Size cap enforced before decoding; boundary value passes the gate.
- **firefox**: PASS. Size cap enforced before decoding; boundary value passes the gate.
- **webkit**: PASS. Size cap enforced before decoding; boundary value passes the gate.

### `h2c-declared-pixel-bomb` Header-declared > 40 MP PNG/GIF/JPEG/WebP refused before decoding

- **chromium**: PASS. PNG/GIF/JPEG/WebP headers declaring > 40 MP are refused before createImageBitmap.
- **firefox**: PASS. PNG/GIF/JPEG/WebP headers declaring > 40 MP are refused before createImageBitmap.
- **webkit**: PASS. PNG/GIF/JPEG/WebP headers declaring > 40 MP are refused before createImageBitmap.

### `h2d-corrupt-image` Corrupt / truncated images fail closed (SCAN_FAILED)

- **chromium**: PASS. Corrupt and truncated images fail closed with SCAN_FAILED (platform decoder rejection or header probe).
- **firefox**: PASS. Corrupt and truncated images fail closed with SCAN_FAILED (platform decoder rejection or header probe).
- **webkit**: PASS. Corrupt and truncated images fail closed with SCAN_FAILED (platform decoder rejection or header probe).

### `h2e-postdecode-bmp-bomb` 42 MP 1-bpp BMP (header not probed) refused after/instead of decode

- **chromium**: PASS. 42 MP BMP outcome: TOO_LARGE after 398 ms (engine decoded it and the post-decode cap refused it).
- **firefox**: PASS. 42 MP BMP outcome: TOO_LARGE after 218 ms (engine decoded it and the post-decode cap refused it).
- **webkit**: PASS. 42 MP BMP outcome: TOO_LARGE after 312 ms (engine decoded it and the post-decode cap refused it).

### `i1-cancel-scan-latency` AbortSignal during scanFromVideo: settle latency

- **chromium**: PASS (virtual-camera). Scan abort latency (default reader, 120 ms interval): p50 0.8 ms, max 1 ms; abort inside a 400 ms read settled in 250.6 ms.
- **firefox**: PASS (SUBSTITUTE). Scan abort latency (default reader, 120 ms interval): p50 0 ms, max 1 ms; abort inside a 400 ms read settled in 244 ms.
- **webkit**: PASS (SUBSTITUTE). Scan abort latency (default reader, 120 ms interval): p50 54 ms, max 55 ms; abort inside a 400 ms read settled in 308 ms.

### `i2-cancel-decode-image` AbortSignal during decodeQrImage at 7 stages: ABORTED, bitmap closed, canvas emptied

- **chromium**: PASS. AbortSignal at 7 stages of decodeQrImage (jsQR decode itself is synchronous and not interruptible): ABORTED where applicable, bitmap closed and canvas emptied on every path.
- **firefox**: PASS. AbortSignal at 7 stages of decodeQrImage (jsQR decode itself is synchronous and not interruptible): ABORTED where applicable, bitmap closed and canvas emptied on every path.
- **webkit**: PASS. AbortSignal at 7 stages of decodeQrImage (jsQR decode itself is synchronous and not interruptible): ABORTED where applicable, bitmap closed and canvas emptied on every path.

### `l1-resource-cleanup` No leaked timers/frames/reads after abort, finish and error

- **chromium**: PASS (virtual-camera). After abort, finish and error: zero pending timers, zero further reads/draws/getImageData/getUserMedia in a 1 s window. The scan loop is timer-based and never uses requestAnimationFrame.
- **firefox**: PASS (SUBSTITUTE). After abort, finish and error: zero pending timers, zero further reads/draws/getImageData/getUserMedia in a 1 s window. The scan loop is timer-based and never uses requestAnimationFrame.
- **webkit**: PASS (SUBSTITUTE). After abort, finish and error: zero pending timers, zero further reads/draws/getImageData/getUserMedia in a 1 s window. The scan loop is timer-based and never uses requestAnimationFrame.

### `j1-lifecycle-loop` Repeated start -> scan -> stop lifecycle loop (leaks, heap/PSS trend)

- **chromium**: FAIL (virtual-camera). 1000 start->scan->stop cycles in 144.3 s (p50 140 ms, p95 171 ms). Live tracks after loop 0; videos left 0; getUserMedia calls 1000. JS heap after GC: 2.2 -> 2.4 MiB (slope 0.21 KiB/iter); DOM nodes 22 -> 22; listeners 15 -> 15; browser process-tree PSS 613 -> 1047 MiB (+434 MiB). FAILURES: browser process-tree PSS grew 434 MiB (> 400 MiB)
- **firefox**: PASS (virtual-camera). 200 start->scan->stop cycles in 25.8 s (p50 124 ms, p95 158 ms). Live tracks after loop 0; videos left 0; getUserMedia calls 200. no heap APIbrowser process-tree PSS 933 -> 1039 MiB (+105 MiB).
- **webkit**: FAIL (virtual-camera). 200 start->scan->stop cycles in 70.0 s (p50 347 ms, p95 388 ms). Live tracks after loop 0; videos left 0; getUserMedia calls 200. no heap APIbrowser process-tree PSS 635 -> 1239 MiB (+604 MiB). FAILURES: browser process-tree PSS grew 604 MiB (> 400 MiB)

### `k1a-real-freeze` Real Page Lifecycle freeze/resume during an active scan (CDP, Chromium only)

- **chromium**: UNAVAILABLE. Page.setWebLifecycleState was accepted but the page saw no freeze/resume events (events: []), so a real freeze was not observed; not counted as pass. Scan cleanup after end: live=0.
- **firefox**: UNAVAILABLE. Page Lifecycle freeze/resume is Chromium-only; Firefox and WebKit expose no automation hook to freeze a page.
- **webkit**: UNAVAILABLE. Page Lifecycle freeze/resume is Chromium-only; Firefox and WebKit expose no automation hook to freeze a page.

### `k1b-visibility-events-emulated` Synthetic visibilitychange/pagehide/pageshow during a scan

- **chromium**: PASS (emulated+virtual-camera). Events are SYNTHETIC (dispatched by the page; document.visibilityState overridden), not a real tab hide. The library has no visibility handling: 10 read(s) happened while emulated-hidden, 10 after emulated-visible; callers (apps/web CameraImporter) own the stop-on-hidden policy. Abort afterwards settled in 0.9 ms with 0 live tracks.
- **firefox**: PASS (emulated+virtual-camera). Events are SYNTHETIC (dispatched by the page; document.visibilityState overridden), not a real tab hide. The library has no visibility handling: 10 read(s) happened while emulated-hidden, 10 after emulated-visible; callers (apps/web CameraImporter) own the stop-on-hidden policy. Abort afterwards settled in 1 ms with 0 live tracks.
- **webkit**: PASS (emulated+virtual-camera). Events are SYNTHETIC (dispatched by the page; document.visibilityState overridden), not a real tab hide. The library has no visibility handling: 9 read(s) happened while emulated-hidden, 9 after emulated-visible; callers (apps/web CameraImporter) own the stop-on-hidden policy. Abort afterwards settled in 56 ms with 0 live tracks.

### `k1c-real-background-tab` Real hidden state via a second foreground page

- **chromium**: UNAVAILABLE (virtual-camera). Opening and focusing a second page did not change document.visibilityState (stayed "visible"): this headless chromium never reports a real hidden tab, so real background suspension could not be observed. Cleanup after the scan: live=0.
- **firefox**: UNAVAILABLE (virtual-camera). Opening and focusing a second page did not change document.visibilityState (stayed "visible"): this headless firefox never reports a real hidden tab, so real background suspension could not be observed. Cleanup after the scan: live=0.
- **webkit**: UNAVAILABLE (virtual-camera). Opening and focusing a second page did not change document.visibilityState (stayed "visible"): this headless webkit never reports a real hidden tab, so real background suspension could not be observed. Cleanup after the scan: live=0.

### `n1-vendor-lazy-load` Vendored jsQR emitted in dist, served 200, loaded lazily, hash matches

- **chromium**: PASS. dist/vendor/jsqr-1.4.0.mjs emitted (389876 bytes, sha256 d23bfdd6b72d5505...), requested lazily after first software decode, served 200 with identical bytes. dist copy is NOT byte-identical to src/vendor (tsc re-emits the .mjs; provenance test covers src).
- **firefox**: PASS. dist/vendor/jsqr-1.4.0.mjs emitted (389876 bytes, sha256 d23bfdd6b72d5505...), requested lazily after first software decode, served 200 with identical bytes. dist copy is NOT byte-identical to src/vendor (tsc re-emits the .mjs; provenance test covers src).
- **webkit**: PASS. dist/vendor/jsqr-1.4.0.mjs emitted (389876 bytes, sha256 d23bfdd6b72d5505...), requested lazily after first software decode, served 200 with identical bytes. dist copy is NOT byte-identical to src/vendor (tsc re-emits the .mjs; provenance test covers src).

### `o1a-multipart-16KiB-55-frames` 16 KiB / 55 frames shown at 4 fps on a virtual screen, scanned and reassembled

- **chromium**: PASS (SUBSTITUTE). 16 KiB / 55 parts at 4 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 13.4 s.
- **firefox**: PASS (SUBSTITUTE). 16 KiB / 55 parts at 4 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 13.6 s.
- **webkit**: PASS (SUBSTITUTE). 16 KiB / 55 parts at 4 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 13.4 s.

### `o1c-multipart-16KiB-55-frames-2fps` 16 KiB / 55 frames shown at 2 fps on a virtual screen, scanned and reassembled

- **chromium**: PASS (SUBSTITUTE). 16 KiB / 55 parts at 2 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 27.0 s.
- **firefox**: PASS (SUBSTITUTE). 16 KiB / 55 parts at 2 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 27.1 s.
- **webkit**: PASS (SUBSTITUTE). 16 KiB / 55 parts at 2 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 26.9 s.

### `o1b-multipart-32KiB-64-frames` 32 KiB / 64 frames shown at 4 fps on a virtual screen, scanned and reassembled

- **chromium**: PASS (SUBSTITUTE). 32 KiB / 64 parts at 4 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 15.7 s.
- **firefox**: PASS (SUBSTITUTE). 32 KiB / 64 parts at 4 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 15.8 s.
- **webkit**: PASS (SUBSTITUTE). 32 KiB / 64 parts at 4 display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: assembled in 15.7 s.

### `m1-network-isolation` No external requests; positive control proves the guard aborts and counts

- **chromium**: PASS. External requests during all checks so far: 0. Positive control (fetch to http://external-control.invalid) was blocked:TypeError and counted 1 time(s) separately. Local requests served: 596.
- **firefox**: PASS. External requests during all checks so far: 0. Positive control (fetch to http://external-control.invalid) was blocked:TypeError and counted 1 time(s) separately. Local requests served: 1178.
- **webkit**: PASS. External requests during all checks so far: 0. Positive control (fetch to http://external-control.invalid) was blocked:TypeError and counted 1 time(s) separately. Local requests served: 1746.

## Lifecycle loops (start -> scan -> stop)

| Engine | Iterations | Duration s | ms/iter p50 | p95 | max | Live tracks after | Failures | Heap/RSS trend |
|---|---|---|---|---|---|---|---|---|
| chromium | 1000 | 144.3 | 140.2 | 171.2 | 291.1 | 0 | 0 | JS heap after GC: 2.2 -> 2.4 MiB (slope 0.21 KiB/iter); DOM nodes 22 -> 22; listeners 15 -> 15; browser process-tree PSS 613 -> 1047 MiB (+434 MiB) |
| firefox | 200 | 25.8 | 124.0 | 158.0 | 276.0 | 0 | 0 | no heap APIbrowser process-tree PSS 933 -> 1039 MiB (+105 MiB) |
| webkit | 200 | 70.0 | 347.0 | 388.2 | 613.0 | 0 | 0 | no heap APIbrowser process-tree PSS 635 -> 1239 MiB (+604 MiB) |

## Network isolation

- External (non-localhost) requests attempted by pages during checks: **0**
- Local requests served by the qualification server: 1746
- Positive control (deliberate external fetch, aborted and counted separately): 3 blocked of 3 attempted

## Limitations

- Desktop engines on a headless Linux VM. No iOS Safari (standalone/PWA), Android Chrome, Firefox Android or Samsung Internet; see PHYSICAL_DEVICE_CHECKLIST.md (all UNVERIFIED).
- Chromium camera = fake capture device playing a Y4M file; Firefox camera = built-in synthetic pattern; WebKit camera = Playwright mock device. None has autofocus, exposure, glare, motion blur, low light, real permission UI or real unplug.
- Where a check needs QR content in a camera frame and the engine device cannot show it, canvas.captureStream() replaces getUserMedia (labelled SUBSTITUTE). That proves decode/lifecycle logic on a real MediaStream/<video>, not a camera.
- Camera-in-use, unplug and OS-level revocation cannot be produced here: those paths use injected getUserMedia errors (stub) or hand-fired track events (emulated).
- Memory trend: Chromium uses CDP (forced GC + Runtime.getHeapUsage); every engine also gets browser-process-tree PSS (smaps_rollup) from /proc. Thresholds are coarse leak detectors, not a memory budget.
- Page-level network guard only: browser-internal traffic (updates, telemetry, safe-browsing) is not visible to page.route.

