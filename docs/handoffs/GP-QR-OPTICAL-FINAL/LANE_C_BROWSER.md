# Lane C: native-browser camera and decoder qualification (GP-QR-OPTICAL-FINAL)

Scope: `packages/qr-exchange` (`startCamera`, `scanFromVideo`, `createDefaultReader`, `createCanvasGrabber`, `decodeQrImage`, vendored jsQR 1.4.0) run in real Chromium, Firefox and WebKit through Playwright 1.64.1. Source base `origin/main` `1366f40c`; `packages/qr-exchange/src` is unchanged at the lane HEAD recorded in the matrix (`git diff 1366f40c HEAD -- packages/qr-exchange/src` is empty for non-test files).

> **DESKTOP LINUX HEADLESS ENGINES AND VIRTUAL CAMERAS. This is NOT physical-device qualification.** No iPhone, iPad, Android phone, real sensor, real screen, real permission prompt or real unplug was used. Playwright WebKit on Linux is not iOS Safari; headless Chromium is not Android Chrome. Every row says which kind of camera or event it used. What stays unverified is in `PHYSICAL_DEVICE_CHECKLIST.md` (all cases `UNVERIFIED`).

## Result in one paragraph

3 engines x 40 checks = 120 results: **107 pass, 3 fail, 10 unavailable, 0 not-applicable**. The 3 failures are one production defect seen in all three engines (`e1-camera-interruption`, **DEF-C-1**: `scanFromVideo` keeps polling a frozen frame forever after every camera track has ended). The 10 unavailable results are environment limits listed below, never counted as pass. Chromium ran **1,000** start -> scan -> stop cycles (Firefox and WebKit 400 each) with 0 failed cycles, 0 live tracks afterwards, flat JS heap/DOM/listeners in Chromium. **Zero external network requests** in all engines (a deliberate external fetch was blocked and counted 3 of 3 times by the positive control). Negative controls: **15 of 15 behaved as required** (13 injected defects each made the targeted checks fail, the precondition check refused a broken `dist`, and the DEF-C-1 fix made `e1` pass).

## Files (all new; no existing file edited)

| File | Role |
|---|---|
| `packages/qr-exchange/qualification/native-browser.mjs` | runner: builds `dist`, serves it locally, drives each engine, writes the evidence below; exit 1 if any check fails |
| `packages/qr-exchange/qualification/native-browser/{index.html,harness.mjs}` | test page and in-page checks (imports the built `dist` ES modules through an import map; no bundling, no network) |
| `packages/qr-exchange/qualification/native-browser/lib.mjs` | pure/Node helpers (option parsing, summaries, markdown); unit-tested |
| `packages/qr-exchange/qualification/native-browser.test.mjs` | `node --test` unit tests of the helpers (10 tests) |
| `packages/qr-exchange/qualification/native-browser/negative-controls.mjs` | mutation controls: breaks a copy of the library and requires the targeted checks to fail |
| `packages/qr-exchange/qualification/native-browser/chromium-drawimage-memory.mjs` | bare-page diagnostic that explains the Chromium memory ramp (no library code) |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/browser/browser-matrix.{json,md}`, `run.log` | the result matrix, per-check notes, lifecycle stats with memory samples, network counts |
| `.../evidence/browser/negative-controls.{json,md}` | negative-control results |
| `.../evidence/browser/lifecycle-memory-diagnosis.md`, `lifecycle-first-run-retain.json`, `chromium-drawimage-memory.txt` | analysis of the first (failed) lifecycle memory criterion |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/defects/DEF-C-1.md` | defect, runnable repro, proposed diff (not applied) |
| `docs/handoffs/GP-QR-OPTICAL-FINAL/PHYSICAL_DEVICE_CHECKLIST.md` | what real devices must still prove |

`apps/web/**` was only read. The harness copies minimal logic (one-line source comments) and never imports across the package boundary. `packages/qr-exchange/qualification/browser-qa.mjs` and `stress-input-qa.mjs` (PR #890) were not created or touched. `dist/` is git-ignored and is rebuilt by the runner.

## Method

**Page.** `index.html` + `harness.mjs` are served by a loopback Node server on `127.0.0.1` with a CSP (`connect-src 'self'`). An import map serves the built `dist/*.js`, `qrcode-generator` and `@noble/hashes` from local files, so the page loads exactly the library build under test. The non-secure origin check uses a synthetic `http://insecure.test:<port>` whose requests are fulfilled from the same local server by a Playwright route (so the browser really sees a non-secure origin).

**Network guard.** Every context routes all requests: loopback is served, anything else is aborted and counted. A positive control (a deliberate `fetch` to `http://external-control.invalid`) proves the guard aborts and counts, so "0 external requests" cannot be a broken counter.

**Cameras, per engine (fidelity labels used in every table).**

| Label | Meaning |
|---|---|
| real | real engine API and behavior, no camera involved (decode of image files, error mapping through real denial, ...) |
| virtual-camera | real `getUserMedia` on the engine's fake capture device |
| SUBSTITUTE | `canvas.captureStream()` replacing `getUserMedia`, because that engine's fake device cannot show a QR code |
| stub | an injected `DOMException` from a stubbed `getUserMedia` (error names the engine will not produce on demand) |
| emulated | events dispatched by hand (track `ended`, visibility events) |

- Chromium 158.0.8127.88 (full build, new headless): `--use-fake-device-for-media-stream --use-file-for-fake-video-capture=<640x480 Y4M with a QR frame> --use-fake-ui-for-media-stream`; the camera shows a real QR code, so QR scans use the real virtual camera. Denied profile: no fake-ui flag. No-device profile: no fake-device flag. Playwright 1.64.1 expects Chromium revision 1248 but 1243 is installed, so the runner launches `/opt/pw-browsers/chromium` by `executablePath`.
- Firefox 157.0 (Playwright build): prefs `media.navigator.streams.fake`, `media.navigator.permission.disabled`, `permissions.default.camera: 2` (denied profile). Fake camera is a synthetic pattern with no QR, so QR-bearing frames come from the canvas SUBSTITUTE.
- WebKit 27.2 (Playwright WPE build, Linux): Playwright mock capture device after granting the `camera` permission to the context (the `<video>` must be attached before `getUserMedia`). A "no camera at all" state cannot be produced. Also a synthetic pattern, so QR frames use the SUBSTITUTE.

Firefox and WebKit were installed into a scratch browsers directory (`PLAYWRIGHT_BROWSERS_PATH`), not into `/opt/pw-browsers`; WebKit needed OS libraries (`playwright install-deps webkit`).

**Native `BarcodeDetector`.** None of the three Linux engines exposes `BarcodeDetector` with `qr_code`, so the native decode path (`a2`) is UNAVAILABLE and every decode in this report is the vendored jsQR 1.4.0 (`createPlatformReader` correctly returns `null`; `a1`). The native path is exercised only through injected fake detectors (`b3`, `b4a`, `b4b`), which prove the library's switching logic, not a real platform detector.

**Mutation controls.** Each control patches a copy of `src/` under the git-excluded `packages/_mut-C/<id>`, compiles it with `tsc`, serves it with `--dist`, and requires the targeted checks to fail (the copies were removed afterwards; production sources were never edited).

## Results by requirement

Status per engine as chromium / firefox / webkit. Fidelity labels as above.

| Req | Checks | Status | Notes |
|---|---|---|---|
| (a) BarcodeDetector | `a1` feature detection; `a2` native decode | a1 pass x3; **a2 UNAVAILABLE x3** | absent in all three Linux engines; `createPlatformReader` is `null` exactly when `qr_code` is unsupported |
| (b) jsQR / fallback | `b1` decode matrix (L/M, v1 to v19+, Unicode, negatives); `b2` default reader on real `<video>` frames; `b3` throwing detector forces jsQR within the scan; `b4a` empty native results keep the native reader (jsQR never requested); `b4b` unusable detectors use jsQR; `n1` vendored jsQR emitted in `dist`, loaded lazily on first software decode, served byte-identical | all pass x3 | `b2`/`b3`/`b4*` are virtual-camera on Chromium and SUBSTITUTE on Firefox/WebKit. `dist/vendor/jsqr-1.4.0.mjs` (389,876 bytes) is not byte-identical to `src/vendor` (tsc re-emits it) but the two parse to the identical AST (acorn, positions ignored) |
| (c) permission, device, context | `c1` real denial -> `CAMERA_DENIED`; `c2a` no device -> `CAMERA_NOT_FOUND`; `c2b` unknown exact deviceId -> `CAMERA_NOT_FOUND` (real `OverconstrainedError`); `c3` real non-secure origin -> `CAMERA_INSECURE`; `c3b` `127.0.0.1` is secure; `c4` every error name maps to a content-free code incl. camera-in-use | pass x3 except **c2a WebKit UNAVAILABLE** | `c4` is a stub (names the engines will not raise on demand). Real "camera in use by another app" and real permission prompts are physical-device items |
| (d) startup failures | `d1` eight failure/abort paths over real streams (pre-aborted signal, abort during pending `getUserMedia`, `play()` rejection, `srcObject` setter throwing, abort during `play()`, constraint and deviceId probes) | pass x3 (stub + virtual-camera) | tracks stopped, `srcObject` cleared, codes content-free |
| (e) interruption | `e1` all tracks ended during a scan | **FAIL x3 (DEF-C-1)** | `scanFromVideo` keeps polling for the 3 s budget (41 / 35 / 37 reads) and ends only on abort. Cleanup after abort is correct. The interruption is emulated (see below) |
| (f) track cleanup | `f1` finish / abort / reader error / callback exception / `srcObject` replacement / double stop / `stop()` throwing | pass x3 | live tracks 0 and `srcObject` null in every path; a foreign replacement stream is left running |
| (g) canvas grabber | `g1` real `<video>`, 800 px cap at 1280x720 and 1600x1200, canvas never attached | pass x3 | |
| (h) image files | PNG, JPEG, WebP, GIF decode; 10 MP downscale to 1600 px; dense v19 PNG; SVG / non-image / empty refused; 10 MiB + 1 refused before decoding; header-declared > 40 MP PNG/GIF/JPEG/WebP refused before `createImageBitmap`; corrupt images fail closed; 42 MP 1-bpp BMP | all 11 pass x3 | the BMP is not header-probed: each engine decoded it and the post-decode cap refused it (`TOO_LARGE`, about 245 ms). This is real-engine evidence for audit item F-D-05 (no crash in these engines; a phone with less memory is a physical-device question) |
| (i) cancellation | `i1` abort latency of `scanFromVideo`; `i2` abort of `decodeQrImage` at 7 stages | pass x3 | abort settles in <= 1 ms (Chromium, Firefox) and 54 ms (WebKit, all 12 runs; engine timer behavior not examined); an abort during a 400 ms read settles when that read returns (250 / 250 / 305 ms). jsQR's decode is synchronous and cannot be interrupted; bitmaps are closed and canvases emptied on every abort path |
| (j) lifecycle loop | `j1`: 1,000 (Chromium) / 400 (Firefox, WebKit) cycles of `startCamera` -> `createDefaultReader` -> `scanFromVideo` -> stop | pass x3 | table below |
| (k) suspend / resume | `k1a` real freeze (CDP); `k1b` synthetic visibility events; `k1c` real hidden tab | k1b pass x3 (emulated); **k1a UNAVAILABLE x3; k1c UNAVAILABLE x3** | `k1a`: `Page.setWebLifecycleState` was accepted but no `freeze`/`resume` events arrived; Firefox/WebKit have no hook. `k1c`: a second foreground page never made the first one `hidden` in any headless engine. `k1b` shows the library has no visibility handling (reads continue while emulated-hidden); the stop-on-hidden policy belongs to the consumer (`CameraImporter`) |
| (l) timers/frames | `l1` after abort, finish and error: no pending timers, no further reads, `drawImage`, `getImageData`, `getUserMedia`, `requestAnimationFrame` in a 1 s window | pass x3 | the scan loop is timer-based and never uses `requestAnimationFrame` |
| (m) network | `m1` | pass x3 | 0 external requests; control blocked 3 of 3; 1,746 local requests served |
| extra | `o1a` 16 KiB / 55 frames at 4 fps; `o1c` same at 2 fps; `o1b` 32 KiB / 64 frames at 4 fps, scanned from a virtual screen and reassembled | all pass x3 (**SUBSTITUTE**) | frames are shown on a canvas and read through `canvas.captureStream`, i.e. this is a decoder/assembler end-to-end run on a virtual screen, not an optical transfer. Assembly times 13.5 s (4 fps) and 26.9 s (2 fps) |

### Lifecycle loops

| Engine | Mode | Cycles | Duration | ms/cycle p50 / p95 / max | Failed cycles | Live tracks after | Memory (post-GC where available) |
|---|---|---|---|---|---|---|---|
| Chromium | real `getUserMedia` on the virtual camera; even cycles end on a decoded QR, odd by abort after 2 reads | 1000 | 149 s | 137 / 162 / 216 | 0 | 0 | JS heap 2.2 -> 2.3 MiB, DOM nodes 22 -> 22, listeners 15 -> 15; process-tree PSS 594 -> 979 MiB, tail slope 0.000 MiB/cycle (cycles 600-1000) |
| Firefox | real `getUserMedia` on the fake device; every cycle ends by abort after 2 reads | 400 | 47 s | 114 / 131 / 182 | 0 | 0 | PSS 941 -> 1046 MiB, tail slope -0.113 MiB/cycle |
| WebKit | real `getUserMedia` on the mock device; every cycle ends by abort after 2 reads | 400 | 132 s | 326 / 362 / 472 | 0 | 0 | PSS 516 -> 565 MiB, tail slope +0.101 MiB/cycle |

Every cycle checks `getUserMedia` calls equal cycles, no `<video>` left in the DOM, and no live track. Memory criteria: JS heap growth <= 8 MiB after GC, DOM nodes <= +20, listeners <= +50 (Chromium), and process-tree PSS slope over the last 40 % of cycles <= 0.25 MiB/cycle (all engines). Thresholds are coarse leak detectors, not a memory budget. Adopted wording (independent review section 4): "no unbounded memory growth attributable to the library was observed"; it does not prove release of memory and does not exclude slow or bounded leaks below about 0.25 MiB/cycle after warm-up.

**The first full run FAILED this check and the criterion was changed afterwards.** Under the originally written criterion (PSS growth from the first sample to the end <= 400 MiB) Chromium grew 434 MiB and WebKit 604 MiB in 200 cycles. I investigated before touching the criterion (`evidence/browser/lifecycle-memory-diagnosis.md`, all numbers there):

1. WebKit's growth was caused by the harness keeping every ended `MediaStreamTrack` in an array (A/B: retained +4.06 MiB/cycle, dropped flat). Fixed in the harness; not the library.
2. Chromium's renderer ramps about 1.18 MiB per cycle for the first ~400 cycles and then stops dead at a ceiling, while JS heap, DOM and listeners stay flat and live tracks stay 0. A bare page with no library code (`chromium-drawimage-memory.txt`) shows the same: repeated `drawImage(<video from the fake device>)` + `getImageData` grows the renderer about 0.19 MiB per call from 78 to 533 MiB over ~2,450 calls, then holds 535 +/- 1 MiB; without `drawImage` it stays at 83 MiB. A control loop with no library code (`--lifecycle-variant raw`) is flat on Chromium (+2 MiB in 500 cycles). So the ramp is a bounded Chromium cache fed by canvas reads of the fake device, which `createCanvasGrabber` must do. It may differ with real cameras; L5 in the checklist covers it.
3. The total-growth criterion cannot tell warm-up from a leak, so it became the tail-slope criterion above. Negative controls `M12` (retain every frame) and `M13` (retain every canvas) prove the new criteria still detect leaks.

WebKit cannot be forced to garbage-collect, and its raw control (no library code) also grows (+1.67 MiB/cycle over 300 cycles) while the library loop does not; WebKit PSS is therefore a coarse indicator only.

## Defect

**DEF-C-1** (`defects/DEF-C-1.md`, severity low-medium, availability/UX only): `scanFromVideo` never looks at `MediaStreamTrack.readyState`, so after an unplug, OS revocation or camera preemption the promise stays pending against a frozen frame until the caller aborts; `CameraImporter` has no `ended` listener either. Repro: a pure-Node script (in the defect file) and `node packages/qr-exchange/qualification/native-browser.mjs --only e1 --lifecycle 0 --skip-multipart`. The proposed diff (about 14 added lines) to `camera.ts` was applied to a copy and negative control `FIX1` shows `e1` passing with `f1`, `i1`, `l1` still passing. Not applied (production code is out of scope for this lane); `camera.ts` is in PR #890's area, so coordinate there.

No other production defect was found. Observations that are not defects: abort waits for the read in flight; jsQR decoding is uninterruptible; the library has no visibility handling (consumer-owned); BMP/other non-probed formats are only capped after the browser allocated the bitmap (already F-D-05).

## What is emulated or substituted, per result

- `e1` interruption: `track.stop()` (which sets `readyState: 'ended'` as an unplug does) plus a hand-dispatched `ended` event. Real unplug, OS revocation and call/lock-screen/app-switch preemption are checklist items L1, L2 and L4.
- `k1b` visibility: dispatched events with `document.visibilityState` overridden; not a hidden tab.
- Firefox and WebKit QR scans, Chromium multipart: canvas SUBSTITUTE, not a camera.
- `c4` camera-in-use and other names: stubbed errors.
- All engines are desktop headless; none is a phone.

## Unavailable results (10), with reasons

| Check | Engines | Reason |
|---|---|---|
| `a2-native-decode` | chromium, firefox, webkit | no `BarcodeDetector` with `qr_code` in any Linux engine |
| `c2a-no-device` | webkit | Playwright WebKit always exposes mock devices after permission is granted; "no camera" cannot be produced (`c2b` covers `CAMERA_NOT_FOUND` for real) |
| `k1a-real-freeze` | chromium, firefox, webkit | CDP `Page.setWebLifecycleState` frozen produced no events in this headless Chromium; no automation hook elsewhere |
| `k1c-real-background-tab` | chromium, firefox, webkit | headless engines never report a real hidden state |

## Rerun

```bash
npm ci --ignore-scripts && npm run build:libs     # as in CLAUDE.md
# Browsers: Chromium via GHOSTPAY_CHROMIUM (or --chromium-executable, default /opt/pw-browsers/chromium);
# Firefox and WebKit from a Playwright browsers directory (do not install into /opt/pw-browsers):
PLAYWRIGHT_BROWSERS_PATH=<dir> npx playwright install firefox webkit     # WebKit also needed: npx playwright install-deps webkit (apt, root)
PLAYWRIGHT_BROWSERS_PATH=<dir> node packages/qr-exchange/qualification/native-browser.mjs --engines chromium,firefox,webkit
#   --lifecycle N (Chromium, default 1000)  --lifecycle-other N (Firefox/WebKit, default 400)  --lifecycle-variant library|library-retain|raw
#   --only e1,f1  --skip-multipart  --skip-build  --out DIR  --dist DIR  --engines chromium-shell (optional headless shell)
node --test packages/qr-exchange/qualification/native-browser.test.mjs
PLAYWRIGHT_BROWSERS_PATH=<dir> node packages/qr-exchange/qualification/native-browser/negative-controls.mjs
PLAYWRIGHT_BROWSERS_PATH=<dir> node packages/qr-exchange/qualification/native-browser/chromium-drawimage-memory.mjs
```

The runner exits 1 while DEF-C-1 is unfixed (`e1` fails by design); a full run takes about 11 minutes, the negative controls about 13. A run shorter than the defaults can leave warm-up inside the tail window and fail the PSS criterion conservatively (compare `--lifecycle-variant raw`).

## Negative controls

| ID | Defect injected into a copy of the library | Targeted check(s) | Verdict |
|---|---|---|---|
| M1 | skip track.stop() in stream cleanup | `f1-track-cleanup`, `d1-startup-failures`, `l1-resource-cleanup`, `i1-cancel-scan-latency` | DETECTED |
| M1b | skip track.stop() (lifecycle loop leaks live tracks) | `j1-lifecycle-loop` | DETECTED |
| M2 | stopVideo no longer detaches srcObject | `f1-track-cleanup` | DETECTED |
| M3 | no jsQR fallback after the native detector throws | `b3-detector-throw-fallback` | DETECTED |
| M4 | canvas grabber downscale cap removed | `g1-canvas-grabber-video` | DETECTED |
| M5 | image byte-size gate removed | `h2b-oversize-bytes` | DETECTED |
| M6 | NotAllowedError no longer maps to CAMERA_DENIED | `c1-permission-denied`, `c4-error-mapping-stub` | DETECTED |
| M7 | scan wait timer never cleared on abort | `l1-resource-cleanup` | DETECTED |
| M8 | decodeQrImage leaks the ImageBitmap (close() removed) | `i2-cancel-decode-image` | DETECTED |
| M9 | jsQR decoder always returns null | `b1-jsqr-decode`, `b2-default-reader-fallback` | DETECTED |
| M10 | scan loop ignores abort (never checks signal) | `i1-cancel-scan-latency` | DETECTED |
| M12 | canvas grabber keeps every frame (ImageData) alive: native-memory leak with flat DOM | `j1-lifecycle-loop` | DETECTED |
| M13 | canvas grabber keeps every canvas element alive (DOM-node leak) | `j1-lifecycle-loop` | DETECTED |
| M11 | vendored jsQR missing from dist (precondition) | runner precondition (exit 2) | DETECTED |
| FIX1 | DEF-C-1 proposed fix: scanFromVideo ends when every camera track has ended | `e1-camera-interruption`, `f1-track-cleanup`, `i1-cancel-scan-latency`, `l1-resource-cleanup` | FIX-VERIFIED |

Chromium only. DETECTED = the runner reported `fail` (or exit 2 for the precondition) for every targeted check; FIX-VERIFIED = every targeted check passed with the proposed fix applied. M12 additionally requires the failure text to be the PSS tail-slope criterion (flat DOM, so only native memory grows) and M13 the DOM-node criterion. M3 and M10 fail by the runner's per-check timeout, because the mutated library hangs there (a scan that never falls back, a scan that never stops). Details and observed failure text: `evidence/browser/negative-controls.{md,json}`, the exact patched lines in `native-browser/negative-controls.mjs`; the mutation copies under `packages/_mut-C` were removed.

