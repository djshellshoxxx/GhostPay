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
