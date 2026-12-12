import { expect, it } from 'vitest';
import { scanFromVideo } from './camera.js';

it('DEF-C-1: scanFromVideo settles (CAMERA_UNAVAILABLE) once every track has ended', async () => {
  let stopped = 0;
  const track = { readyState: 'ended', stop() { stopped++; } };
  const stream = { getTracks: () => [track] };
  const video = { srcObject: stream as unknown, readyState: 4, videoWidth: 640, videoHeight: 480, async play() {} };
  let reads = 0;
  const reader = { read() { reads++; return Promise.resolve(null); } };
  const ac = new AbortController();
  const scan = scanFromVideo(video, () => false, { reader, signal: ac.signal, intervalMs: 20 }).then(() => 'resolved', (e: { code?: string }) => `rejected ${String(e.code)}`);
  const outcome = await Promise.race([scan, new Promise((r) => setTimeout(() => r('STILL RUNNING'), 600))]);
  ac.abort();
  await scan;
  expect(video.srcObject).toBeNull();
  expect(stopped).toBe(1);
  expect({ outcome, readsBounded: reads <= 2 }).toEqual({ outcome: 'rejected CAMERA_UNAVAILABLE', readsBounded: true });
});
