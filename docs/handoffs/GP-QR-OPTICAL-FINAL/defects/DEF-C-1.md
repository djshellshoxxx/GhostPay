# DEF-C-1: `scanFromVideo` keeps polling forever after every camera track has ended

- Source SHA: `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (origin/main), `packages/qr-exchange/src/camera.ts` (`git diff 1366f40c HEAD -- packages/qr-exchange/src/camera.ts` is empty at the lane HEAD).
- Found by: lane C native-browser qualification, check `e1-camera-interruption` (FAIL on Chromium, Firefox and WebKit).
- Severity: **low-medium** (availability/UX only). No confidentiality or integrity impact: the tracks are not leaked (`stopCamera` / abort still stop them and detach `srcObject`), nothing leaves the device, and no payload is ever mis-decoded.
- Reachability: real, no attacker needed. Unplugging a USB camera, revoking the permission at OS level, or another application taking an exclusive camera can make the browser end the `MediaStreamTrack` (`readyState === 'ended'`, `ended` event; exact behavior differs per browser and OS, so each case is a physical-device item, UNVERIFIED here). `scanFromVideo` never looks at `readyState`, so the returned promise stays pending, one read attempt per `intervalMs` (120 ms by default) against the frozen last frame, until the caller aborts. `apps/web/src/components/CameraImporter.tsx` has no `ended` listener either, so the UI keeps showing the scanning state over a frozen frame until the user presses Stop.
- Owning file / PR: `packages/qr-exchange/src/camera.ts` (library). `apps/web/src/components/CameraImporter.tsx` is the consumer that would surface the new `CAMERA_UNAVAILABLE` rejection. `camera.ts` is in the #890 GP-INPUT-QA scope, so coordinate with that PR. Not edited here (lane C is documentation only).

## What the README / code promise

`scanFromVideo` is the camera scan loop. Its loop condition only checks `signal.aborted` and `video.srcObject !== ownedStream`:

```ts
while (signal?.aborted !== true) {
  if (video.srcObject !== ownedStream) break;
  if (video.readyState >= HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0) { /* read a frame */ }
  ...
}
```

`startCamera` already maps `NotReadableError`, `AbortError`, `NotFoundError` and `OverconstrainedError` to `CAMERA_UNAVAILABLE` at start time, so the error vocabulary for "the camera went away" exists; it is just never raised for a device that disappears mid-scan.

## Repro 1: pure Node, no browser (ran and saw "STILL RUNNING" on 1366f40c sources)

Run after `npm run build -w @ghostpay/qr-exchange` (the script imports the built `dist/camera.js`; save it outside the repository, for example in the scratchpad, and run `node <file>`):

```js
import { scanFromVideo } from '/home/user/GhostPay/packages/qr-exchange/dist/camera.js';

let stopped = 0;
// What a browser reports after the camera was unplugged / revoked / taken by another app: every track is 'ended',
// the <video> keeps its last frame (readyState 4, videoWidth > 0).
const track = { readyState: 'ended', stop() { stopped++; } };
const stream = { getTracks: () => [track] };
const video = { srcObject: stream, readyState: 4, videoWidth: 640, videoHeight: 480, async play() {} };
let reads = 0;
const reader = { async read() { reads++; return null; } };

const ac = new AbortController();
const scan = scanFromVideo(video, () => false, { reader, signal: ac.signal, intervalMs: 20 }).then(() => 'resolved', (e) => `rejected ${e.code}`);
const outcome = await Promise.race([scan, new Promise((r) => setTimeout(() => r('STILL RUNNING after 1.5 s'), 1500))]);
console.log({ outcome, readsAfter1500ms: reads });
ac.abort();
console.log('after abort:', await scan, { srcObjectDetached: video.srcObject === null, trackStopCalls: stopped });
```

Observed on main: `outcome: 'STILL RUNNING after 1.5 s'` with about 74 reads; after `abort()` the promise resolves, `srcObject` is null and `track.stop` is called once (cleanup itself is fine). Expected after the fix: the promise rejects with `CAMERA_UNAVAILABLE` within one polling interval.

## Repro 2: real browsers (virtual camera)

```bash
node packages/qr-exchange/qualification/native-browser.mjs --only e1 --lifecycle 0 --skip-multipart --engines chromium,firefox,webkit
```

(`PLAYWRIGHT_BROWSERS_PATH` must point to a directory holding the three browsers, see `LANE_C_BROWSER.md`.) The check starts a real `startCamera` + `scanFromVideo` (60 ms interval), lets it run 1.2 s, then ends every live track (`track.stop()`, which sets `readyState === 'ended'` exactly as an unplug does) and hand-dispatches the `ended` event (a desktop VM cannot unplug a device), then waits 3 s for the scan promise to settle. Result per engine: `FAIL ... expected "settled", got "still-running"`. Fidelity label: `SUBSTITUTE+emulated` on Firefox and WebKit (the QR frames come from a canvas stream there), and `emulated` on Chromium's real fake-device stream; in all three the interruption itself is emulated. A physical unplug / OS preemption is item L4 in `PHYSICAL_DEVICE_CHECKLIST.md` and stays UNVERIFIED. Cleanup after the later `abort()` is correct on all three engines (video detached, 0 live tracks), so the runner records the defect as one failed assertion and the cleanup assertions as passing.

## Minimal proposed diff (applies cleanly to `packages/qr-exchange/src/camera.ts` on 1366f40c)

```diff
--- a/packages/qr-exchange/src/camera.ts
+++ b/packages/qr-exchange/src/camera.ts
@@ -6,6 +6,8 @@
   stop(): void;
   /** Only `deviceId` is read (to pick the next camera); labels are never read. */
   getSettings?(): { readonly deviceId?: string };
+  /** MediaStreamTrack.readyState; 'ended' once the device is gone or the track was stopped. */
+  readonly readyState?: string;
 }
 export interface MediaStreamLike {
   getTracks(): readonly MediaTrackLike[];
@@ -62,6 +64,17 @@
   return typeof v === 'object' && v !== null && typeof (v as { getTracks?: unknown }).getTracks === 'function';
 }
 
+/** True when the stream has tracks and every one reports readyState 'ended' (device unplugged, revoked or stopped elsewhere). */
+function allTracksEnded(stream: unknown): boolean {
+  if (!isStream(stream)) return false;
+  try {
+    const tracks = stream.getTracks();
+    return tracks.length > 0 && tracks.every((t) => t.readyState === 'ended');
+  } catch {
+    return false;
+  }
+}
+
 /** Stops tracks on a captured stream without touching a video element that may now own another stream. */
 function stopStream(stream: unknown): void {
   if (!isStream(stream)) return;
@@ -243,6 +256,7 @@
     let failures = 0;
     while (signal?.aborted !== true) {
       if (video.srcObject !== ownedStream) break;
+      if (allTracksEnded(ownedStream)) throw new QrExchangeError('CAMERA_UNAVAILABLE');
       if (video.readyState >= HAVE_CURRENT_DATA && video.videoWidth > 0 && video.videoHeight > 0) {
         let text: string | null = null;
```

Notes on the diff:

- `readyState` is optional on `MediaTrackLike`, so existing callers and test doubles that omit it keep the current behavior (never "all ended").
- The throw happens inside the existing `try`/`finally` of `scanFromVideo`, so the existing cleanup (`stopVideo`) still runs and the tracks are stopped and detached before the rejection is observed.
- `CAMERA_UNAVAILABLE` is already a documented `QrExchangeErrorCode` and already has a UI string in the consumer. `CameraImporter.tsx` already catches a rejected `scanFromVideo`, shows `cameraMessage(error)` and sets `running` to false (`apps/web/src/components/CameraImporter.tsx`, the `catch`/`finally` after `await scanFromVideo(...)`), so no consumer change is needed for the rejection to surface.
- A consumer that prefers an event-driven UI can additionally listen for `ended` on the tracks; the polling check is the minimum that makes the library itself safe for any caller.

## Verification of the proposed diff

The diff was applied to a copy of `src` under the git-excluded `packages/_mut-C/fix1`, compiled with `tsc`, and the runner was pointed at it with `--dist` (`negative-controls.mjs`, control `FIX1`). Result in `docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/browser/negative-controls.md`: with the fix applied `e1-camera-interruption` passes in Chromium, and `f1-track-cleanup`, `i1-cancel-scan-latency` and `l1-resource-cleanup` still pass. The copy was removed afterwards; `packages/qr-exchange/src` was not edited. Only Chromium was run for FIX1; the same change is engine-neutral (it reads `MediaStreamTrack.readyState`), but Firefox and WebKit were not re-run with it.

Not covered by the fix or the check: whether `readyState` becomes `'ended'` for a real unplug or preemption in each browser (browsers differ; this lane could not test it). That is checklist case L4 and stays UNVERIFIED; an event-driven `ended` listener in `CameraImporter` would be the belt to this braces.
