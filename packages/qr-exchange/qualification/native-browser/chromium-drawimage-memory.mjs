// Supplementary diagnostic for LANE_C_BROWSER.md (not part of the check plan, no @ghostpay code involved).
//
// Question: why does the Chromium renderer's memory ramp by several hundred MiB during the 1,000-cycle lifecycle
// loop although JS heap, DOM nodes and listeners stay flat, and is that the library?
// Method: a bare page on http://127.0.0.1 holds one <video> fed by Chromium's fake capture device. Each variant
// calls the canvas API the way createCanvasGrabber does (640x480, willReadFrequently, drawImage(video), getImageData)
// and nothing else. The renderer's PSS is read after a forced GC every 50 calls.
//
//   node packages/qr-exchange/qualification/native-browser/chromium-drawimage-memory.mjs [shared-iterations] [other-iterations]
//
// Needs a Chromium that Playwright can launch (GHOSTPAY_CHROMIUM, else /opt/pw-browsers/chromium, else Playwright's own).
import http from 'node:http';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const { chromium } = createRequire(join(ROOT, 'package.json'))('playwright-core');
const sharedN = Number(process.argv[2] ?? 3000);
const otherN = Number(process.argv[3] ?? 300);

function rendererPssMiB() {
  let kib = 0;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (!readFileSync(`/proc/${name}/cmdline`, 'utf8').includes('--type=renderer')) continue;
      const m = /^Pss:\s+(\d+) kB/m.exec(readFileSync(`/proc/${name}/smaps_rollup`, 'utf8'));
      kib += m === null ? 0 : Number(m[1]);
    } catch { /* process gone */ }
  }
  return Math.round(kib / 1024);
}

const executablePath = [process.env.GHOSTPAY_CHROMIUM, '/opt/pw-browsers/chromium'].filter(Boolean).find((p) => existsSync(p));
const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>x</title><body></body>'); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ headless: true, ...(executablePath === undefined ? {} : { executablePath }), args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });

async function run(variant, total) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const cdp = await ctx.newCDPSession(page);
  await page.evaluate(async () => {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; document.body.append(v);
    v.srcObject = await navigator.mediaDevices.getUserMedia({ video: true });
    await v.play();
    while (!(v.videoWidth > 0)) await new Promise((r) => setTimeout(r, 20));
    window.__v = v;
    window.__shared = document.createElement('canvas');
  });
  const series = [rendererPssMiB()];
  for (let done = 0; done < total; done += 50) {
    await page.evaluate(async ([name, k]) => {
      const v = window.__v;
      for (let i = 0; i < k; i++) {
        const c = name === 'fresh-canvas' ? document.createElement('canvas') : window.__shared;
        c.width = v.videoWidth; c.height = v.videoHeight;
        const ctx2d = c.getContext('2d', { willReadFrequently: true });
        if (name !== 'no-drawImage') ctx2d.drawImage(v, 0, 0, c.width, c.height);
        ctx2d.getImageData(0, 0, c.width, c.height);
        await new Promise((r) => setTimeout(r, 5));
      }
    }, [variant, 50]);
    await cdp.send('HeapProfiler.collectGarbage');
    await new Promise((r) => setTimeout(r, 300));
    series.push(rendererPssMiB());
  }
  await ctx.close();
  console.log(`${variant.padEnd(14)} ${total} calls, renderer PSS MiB after GC every 50 calls:\n  ${series.join(' ')}`);
}

console.log(`Chromium ${browser.version()} fake capture device, 640x480`);
await run('shared-canvas', sharedN);
await run('fresh-canvas', otherN);
await run('no-drawImage', otherN);
await browser.close();
server.close();
