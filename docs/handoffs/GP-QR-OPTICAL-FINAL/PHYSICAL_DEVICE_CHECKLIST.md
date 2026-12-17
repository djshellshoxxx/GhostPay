# Physical-device acceptance checklist (GP-QR-OPTICAL-FINAL, Lane C)

**Status: UNVERIFIED. No physical device, real camera, real mobile browser or real screen-to-screen transfer has been tested for this work.**
Every result cell below is `UNVERIFIED` until a named person runs the case on the named hardware and fills in the recorded fields.
Nothing in this file may be changed to PASS from desktop, emulator, virtual-camera or CI evidence.

Source under test: `packages/qr-exchange` at origin/main `1366f40c` plus the branch that carries this handoff (record the exact commit you test).
Scope: `@ghostpay/qr-exchange` camera scanning (`startCamera`, `scanFromVideo`), software/native readers (`createDefaultReader`, jsQR 1.4.0), `decodeQrImage`, and multipart transfer (`GPQ1` chunks, 16 KiB = 55 frames, 32 KiB = 64 frames), as wired through `apps/web` `CameraImporter`.

This list is **additional** to `docs/qr/PHYSICAL_DEVICE_ACCEPTANCE.md` (app-level cases P1-A2, also all pending). Run both; do not merge their results.

## What the automated evidence does and does not cover

`evidence/browser/browser-matrix.md` (Playwright, desktop Linux headless Chromium / Firefox / WebKit) proves browser-API behaviour of the library against virtual cameras. It cannot prove, and this checklist therefore requires a human to verify:

| Not provable on a desktop VM | Why |
|---|---|
| iOS Safari, iOS standalone (Home Screen) web app, Android Chrome, Firefox Android, Samsung Internet | Different engines builds, permission UIs and media pipelines. Playwright WebKit on Linux is not iOS Safari. Chromium desktop is not Android Chrome. |
| Real sensors | Autofocus, exposure, white balance, HDR, rolling shutter, motion blur, lens distortion, glare, low light, torch. |
| Real permission UI and policy | Prompt wording, "Allow once", remembered denial, revocation in OS settings, iOS per-launch prompts in standalone mode. |
| Real interruption | Phone call, lock screen, app switch, OS camera preemption, USB unplug, thermal shutdown. Desktop run only emulates an ended track (see DEF-C-1). |
| Real screens | Moire, refresh/PWM flicker, brightness, screen-to-screen at 1, 2 and 4 frames per second with a real display chain. |
| Battery and thermals | No power or thermal telemetry in the desktop VM. |
| Assistive technology | VoiceOver, TalkBack, Switch Control, Voice Control, font scaling. |

## Rules for every run

1. Serve the exact commit over HTTPS (or `http://localhost` through a tunnel/port-forward). A plain `http://<LAN-ip>` origin must show `CAMERA_INSECURE` (case P6); it is not a place to scan.
2. Throwaway data only: test-network invoices, a throwaway keystore, generated payloads. Never scan or photograph a real seller key, keystore backup or secret QR.
3. Generate the transfers from the repo: `encodeMultipart(bytes)` for the payload sizes below (16 KiB = 55 frames; 32 KiB = 64 frames, default chunking) and show them in the app's animated QR display, or render them with `apps/web/e2e/qr-video.mjs` approach to a second screen. Record the payload SHA-256 so reassembly can be compared.
4. Use remote inspection (Safari Web Inspector for iOS, `chrome://inspect` for Android Chrome and Samsung Internet, `about:debugging` for Firefox Android) only to confirm network and track state; do not rely on it for pass/fail of visible behaviour.
5. A case passes only if **every** pass criterion holds. Anything else is FAIL with notes; "could not test" is `BLOCKED` with a reason, never PASS.

## Recorded fields (copy this block for every case run)

```
case:                 (e.g. P3)
environment:          (E1..E8)
device model:         (exact, e.g. iPhone 14 / Pixel 8 / Galaxy S23)
OS + version:         (e.g. iOS 19.1 / Android 16, security patch)
browser + version:    (e.g. Safari 19.1 / Chrome 146.0.x / Firefox 150 / Samsung Internet 28)
install mode:         tab | standalone/Home Screen | installed PWA
camera used:          rear main | rear ultrawide | front
commit under test:
display device:       (model, brightness %, refresh rate, size) -- screen-to-screen cases
ambient light:        (lux if measured, else lit/dim/dark)
result:               PASS | FAIL | BLOCKED
measurements:         (times, counts, battery %, as the case requires)
tester + date:
notes / screenshot ref (crop the QR out; never photograph a secret code):
```

## Environments

| ID | Device / OS | Browser | Mode |
|---|---|---|---|
| E1 | iPhone, current iOS | Safari | tab |
| E2 | Same iPhone as E1 | Safari | standalone web app (Add to Home Screen) |
| E3 | iPhone, previous major iOS | Safari | tab |
| E4 | Android, current, mid-range | Chrome | tab |
| E5 | Android | Firefox for Android | tab |
| E6 | Samsung Galaxy | Samsung Internet | tab |
| E7 | Android low-end (camera <= 8 MP) | Chrome | tab |
| E8 | Desktop with a real USB/integrated webcam (optional baseline) | Chrome, Firefox, Safari | tab |

Priority: **P0** cases must PASS on E1, E2, E4, E5 and E6 before the optical path may be described as device-qualified. **P1** cases must be run and any FAIL triaged. **P2** are recorded observations.

## Cases and pass criteria

### Permission

| ID | Pri | Procedure | Pass criteria |
|---|---|---|---|
| P1 | P0 | Fresh profile. Open the scanner page. Tap "Scan with camera". | No camera prompt and no camera indicator before the tap. Prompt appears only after the tap. After Allow, preview shows within 3 s. Recorded: seconds to first frame. |
| P2 | P0 | Tap Scan, choose Deny/Block. | Message maps to `CAMERA_DENIED` wording; paste and image import still work; no auto-retry loop; no camera indicator. |
| P3 | P0 | Allow, start scanning, then revoke camera for the site/app in OS or browser settings while scanning. | Scan ends or reports an error within 5 s; camera indicator turns off; UI is not left showing a live-looking frozen preview with "scanning" state (see DEF-C-1); a fresh tap works after re-granting. |
| P4 | P1 | With permission previously denied in site settings, tap Scan. | Same as P2; message tells how to re-enable. |
| P5 | P1 | Start the camera in another app (video call, camera app), then tap Scan. | `CAMERA_IN_USE` style message; no crash; closing the other app and tapping again works. |
| P6 | P0 | Open the page over plain `http://<LAN-ip>:port` (not localhost). | Scan shows the secure-context message (`CAMERA_INSECURE`); no scan attempt; no console errors that expose content. |
| P7 | P1 | iOS standalone (E2): launch from Home Screen twice, scan each time. | Record whether the prompt reappears each launch; either behaviour must still end with working scan and indicator off after Stop. |
| P8 | P2 | Switch camera (multi-lens devices) three times. | Old stream stops (indicator never doubles) before the next starts; `activeDeviceId` follows the choice; no more than one stream live. |

### Lifecycle and interruption

| ID | Pri | Procedure | Pass criteria |
|---|---|---|---|
| L1 | P0 | Scan in progress, press lock/power; wait 10 s; unlock. | Camera indicator off while locked; on return the app does not resume capturing by itself; a new tap starts a working scan; no stuck "scanning" state. |
| L2 | P0 | Scan in progress, send the browser/app to the background (home gesture, app switcher) for 10 s, return. | Indicator off while backgrounded (`visibilitychange` hidden stops the camera in `CameraImporter`); new tap needed; partial multipart transfer reset message shown. |
| L3 | P0 | Scan in progress, rotate portrait to landscape and back twice. | Same single stream continues (or restarts cleanly); no second live track; decode still works after rotation; no layout overflow. |
| L4 | P0 | Scan in progress, receive a phone call / FaceTime / alarm that takes the camera or audio session. | After the interruption ends: no live-looking frozen preview; tracks ended; Stop and a fresh tap recover. Record the exact UI state during the interruption (DEF-C-1 expects the library to keep polling a stale frame until the user stops). |
| L5 | P1 | Tap Scan then Stop, 50 times in a row (no reload). | Indicator off after every Stop; no growth in tab memory visible in the remote inspector (heap snapshot before/after within 10 MB); no slowdown of first frame (record first and 50th). Desktop headless Chromium with its fake camera shows a bounded renderer-memory ramp (about +470 MiB, then flat) caused by canvas reads of the video (`evidence/browser/lifecycle-memory-diagnosis.md`); record whether a real device ramps and whether it plateaus. |
| L6 | P1 | Navigate away to another route and back while scanning; also browser Back/Forward (bfcache). | Indicator off after leaving; coming back requires a new tap; no duplicate streams. |
| L7 | P1 | Leave the scanner open in the foreground, screen on, for 10 minutes without a QR. | No crash; scan loop stays responsive (Stop works within 1 s); camera indicator remains on only while the scanner is visible. |
| L8 | P2 | Dim/auto-lock timeout while scanning (do not touch the screen). | Same as L1 when the display sleeps. |

### Optical quality (single QR)

Use the 437-character chunk (16 KiB transfer, QR version 14 at level L) unless stated. Each case: tester attempts 10 acquisitions; pass criteria need at least 9 of 10 within the time limit.

| ID | Pri | Procedure | Pass criteria |
|---|---|---|---|
| Q1 | P0 | Screen-to-screen at normal distance (30-40 cm), screen 100% brightness. | Decodes in <= 3 s, 10/10. |
| Q2 | P0 | Dim room (~50 lux), screen brightness 50%. | Decodes in <= 8 s, 9/10, or fails gracefully (no crash, user can fall back to paste). |
| Q3 | P1 | Very dim (~10 lux), torch off. | Decodes or fails gracefully; record result. If torch/flash control exists in the UI, repeat with it. |
| Q4 | P0 | Glare: lamp reflecting on the screen at an angle. | Decodes within 10 s by adjusting angle, or fails gracefully. |
| Q5 | P0 | Small code (about 2 cm on screen). | Decodes within 10 s or the user can fall back; record minimum module size in px that works. |
| Q6 | P0 | Dense chunk: 720-character chunk from a 32 KiB transfer (version 19, level L). | Decodes within 10 s, 9/10, on E1, E4, E5 and E6. |
| Q7 | P1 | Printed code (laser, 300 dpi, A4) and a glossy printout. | Decodes within 5 s matte, within 10 s glossy. |
| Q8 | P1 | Dark-mode display (inverted colours). | Not decoded when light quiet zone is missing (documented: `inversionAttempts: dontInvert`); decodes when a light quiet zone is kept. Record both. |
| Q9 | P1 | Hand shake / walking motion. | No false text, no crash; decode succeeds once held still. |
| Q10 | P2 | Autofocus: start at 10 cm, then 40 cm. | Record time for focus to settle; note if the camera never focuses (macro lens). |

### Multipart transfers (screen-to-screen)

Transmitter: a second device running the animated QR display. Receiver: the device under test. Set display rate exactly as listed. Reassembled payload SHA-256 must equal the sent SHA-256 on every pass.

| ID | Pri | Procedure | Pass criteria |
|---|---|---|---|
| M1 | P0 | 16 KiB (55 frames), display 4 fps, normal light. | Completes (assembler `complete`) within 90 s, hash identical; record loops needed and missing-frame count at 30 s. |
| M2 | P0 | 16 KiB (55 frames), display 2 fps. | Completes within 150 s, hash identical. |
| M3 | P0 | 16 KiB (55 frames), display 1 fps. | Completes within 300 s, hash identical. |
| M4 | P0 | 32 KiB (64 frames, chunks up to 720 chars), display 4 fps. | Completes within 180 s, hash identical, on E1, E4, E5, E6. |
| M5 | P0 | 32 KiB (64 frames), display 2 fps and 1 fps. | Completes within 360 s (2 fps) / 600 s (1 fps), hash identical. |
| M6 | P1 | Interrupt: cover the lens for 5 s mid-transfer, repeat three times. | Progress counter never goes backwards; missing list shrinks over later loops; completes; hash identical. |
| M7 | P1 | Start transfer A, then point at transfer B. | "Different transfer" message; no mixing; Start over works. |
| M8 | P1 | Scan frames in a shuffled order and with each frame shown twice. | Duplicates ignored; completes; hash identical. |
| M9 | P1 | Lock/background mid-transfer (L1/L2) then resume. | Partial transfer reset (per `CameraImporter`); nothing from the earlier partial leaks into the new one. |
| M10 | P2 | Reduced-motion enabled on the display device. | Animation does not auto-advance; manual next/previous works; the scan of manually advanced frames completes. |

### Controls, image import and network

| ID | Pri | Procedure | Pass criteria |
|---|---|---|---|
| C1 | P2 | Torch: if the app/browser exposes a torch control, toggle it while scanning. | Record availability. `qr-exchange` does not request torch; absence is a recorded observation, not a failure. |
| C2 | P2 | Tap-to-focus / continuous autofocus behaviour on rear camera. | Record whether the OS camera keeps refocusing; if the page cannot focus, note it. |
| I1 | P0 | Image import: photo of a QR (camera roll), screenshot, 12 MP photo, photo with EXIF rotation (portrait). | All decode locally; no upload (remote inspector network panel shows zero external requests); correct orientation. |
| I2 | P1 | iOS HEIC photo and Android HEIF/AVIF photo. | Decodes or fails with a clear message; no crash; record format and result. |
| I3 | P1 | Oversize (> 10 MiB) and non-image file via the picker. | Refused with the documented messages; no hang. |
| N1 | P0 | Airplane mode, then scan a single QR and a 16 KiB transfer. | Works fully offline. |
| N2 | P0 | Remote inspector network panel during scan, image import and multipart. | Zero requests to any host other than the app origin; no third-party calls. |

### Battery, thermal and performance

| ID | Pri | Procedure | Pass criteria |
|---|---|---|---|
| B1 | P1 | Charge >= 80%, brightness 50%, continuous scan of a looping 16 KiB transfer for 10 minutes. | Battery drop <= 6 percentage points (proposed threshold, record real value); device not uncomfortably hot; preview stays smooth (no multi-second stalls); Stop within 1 s at the end. |
| B2 | P1 | Same on E7 (low-end). | No browser crash or tab reload; first frame <= 5 s; record battery and temperature note. |
| B3 | P2 | OS thermal warning (if shown). | If a thermal warning appears: scan stops or degrades gracefully; indicator off after Stop. |

### Accessibility

| ID | Pri | Procedure | Pass criteria |
|---|---|---|---|
| A1 | P0 | VoiceOver (E1, E2) and TalkBack (E4, E6) through: open scanner, grant permission, scan, multipart progress, completion, error. | Buttons named; scanning state, permission-denied, multipart progress (parts received/missing) and completion are announced; focus never lands on a hidden control; Stop reachable. |
| A2 | P1 | Switch Control / Voice Control (iOS) and Switch Access / Voice Access (Android) to start and stop a scan. | Operable without touch. |
| A3 | P1 | 200% text size and landscape. | No clipped controls, no horizontal scroll. |
| A4 | P1 | Reduced-motion, high-contrast, dark mode. | Status text remains legible; progress is not conveyed by colour alone. |

## Sign-off table (all results UNVERIFIED)

Cell values: `UNVERIFIED` until run; then `PASS`, `FAIL` or `BLOCKED` plus a reference to the recorded-fields block.

| Case | E1 iOS Safari | E2 iOS standalone | E3 iOS prev | E4 Android Chrome | E5 Firefox Android | E6 Samsung Internet | E7 Android low-end | E8 Desktop webcam |
|---|---|---|---|---|---|---|---|---|
| P1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| P2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| P3 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| P4 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| P5 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| P6 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| P7 | UNVERIFIED | UNVERIFIED | n/a | n/a | n/a | n/a | n/a | n/a |
| P8 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| L1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | n/a |
| L2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| L3 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | n/a |
| L4 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | n/a |
| L5 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| L6 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| L7 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| L8 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | n/a |
| Q1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q3 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q4 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q5 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q6 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q7 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q8 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q9 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Q10 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M3 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M4 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M5 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M6 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M7 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M8 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| M9 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | n/a |
| M10 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| C1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| C2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| I1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| I2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| I3 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| N1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| N2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| B1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | n/a |
| B2 | n/a | n/a | n/a | n/a | n/a | n/a | UNVERIFIED | n/a |
| B3 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | n/a |
| A1 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| A2 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| A3 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| A4 | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |

## Run log (append one row per run; do not edit earlier rows)

| Date | Commit | Env | Cases | Result | Tester | Notes |
|---|---|---|---|---|---|---|
| none yet | n/a | n/a | n/a | UNVERIFIED | n/a | No physical-device run has been performed. |

## Acceptance sign-off (all UNVERIFIED)

| Role | Name | Date | Decision | Signature |
|---|---|---|---|---|
| Device tester (iOS) | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Device tester (Android: Chrome, Firefox, Samsung Internet) | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Accessibility reviewer | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Security/privacy reviewer (N1, N2, P1, P6, I1) | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |
| Release owner | UNVERIFIED | UNVERIFIED | UNVERIFIED | UNVERIFIED |

Release classification while this file is unsigned: **implementation and virtual-camera qualified; NOT device-qualified**.
