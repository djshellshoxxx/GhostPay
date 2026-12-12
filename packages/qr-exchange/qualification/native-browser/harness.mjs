// In-page harness for native-browser.mjs. Runs inside Chromium / Firefox / WebKit, imports the built dist/ ESM
// modules directly (no bundler) and exposes window.QA. Every check returns
//   { status: 'pass'|'fail'|'unavailable'|'not-applicable', notes, fidelity, failures, assertions, data }.
// Fidelity labels: real (engine API only) | virtual-camera (engine fake/mock capture device through real getUserMedia)
// | SUBSTITUTE (canvas.captureStream replaces getUserMedia) | stub (injected faults) | emulated (synthetic events).
import * as Camera from '/dist/camera.js';
import * as Readers from '/dist/readers.js';
import { qrMatrix } from '/dist/generate.js';
import { encodeMultipart } from '/dist/multipart.js';
import { Assembler } from '/dist/assembler.js';
import { QrExchangeError } from '/dist/errors.js';

// ---------- raw primitives captured before any patching ----------
const raw = {
  setTimeout: window.setTimeout.bind(window),
  clearTimeout: window.clearTimeout.bind(window),
  setInterval: window.setInterval.bind(window),
  clearInterval: window.clearInterval.bind(window),
  drawImage: CanvasRenderingContext2D.prototype.drawImage,
  getImageData: CanvasRenderingContext2D.prototype.getImageData,
};
const sleep = (ms) => new Promise((r) => raw.setTimeout(r, ms));

const S = {
  gumCalls: 0,
  lastConstraints: null,
  fault: null,
  spec: null,
  tracks: [],
  fid: new Set(),
  pageErrors: [],
  timers: { created: 0, fired: 0, cleared: 0, live: new Map() },
  spy: { drawImage: 0, getImageData: 0, raf: 0, rvfc: 0 },
  sources: 0,
  reads: 0,
};

window.addEventListener('error', (e) => S.pageErrors.push(`error: ${String(e.message).slice(0, 160)}`));
window.addEventListener('unhandledrejection', (e) => S.pageErrors.push(`unhandledrejection: ${String(e.reason?.name ?? e.reason).slice(0, 160)}`));

// Count library timers (scan loop uses setTimeout/clearTimeout) and frame requests/canvas reads.
window.setTimeout = function patchedSetTimeout(fn, ms, ...args) {
  if (typeof fn !== 'function') return raw.setTimeout(fn, ms, ...args);
  const id = raw.setTimeout(() => {
    if (S.timers.live.delete(id)) S.timers.fired++;
    fn(...args);
  }, ms);
  S.timers.created++;
  S.timers.live.set(id, ms);
  return id;
};
window.clearTimeout = function patchedClearTimeout(id) {
  if (S.timers.live.delete(id)) S.timers.cleared++;
  return raw.clearTimeout(id);
};
if (typeof window.requestAnimationFrame === 'function') {
  const orig = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => { S.spy.raf++; return orig(cb); };
}
if (typeof HTMLVideoElement.prototype.requestVideoFrameCallback === 'function') {
  const orig = HTMLVideoElement.prototype.requestVideoFrameCallback;
  HTMLVideoElement.prototype.requestVideoFrameCallback = function patched(cb) { S.spy.rvfc++; return orig.call(this, cb); };
}
CanvasRenderingContext2D.prototype.drawImage = function patchedDrawImage(...a) { S.spy.drawImage++; return raw.drawImage.apply(this, a); };
CanvasRenderingContext2D.prototype.getImageData = function patchedGetImageData(...a) { S.spy.getImageData++; return raw.getImageData.apply(this, a); };

// ---------- assertions ----------
const show = (v) => (typeof v === 'string' ? JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}...` : v) : String(v));
function newT() {
  const fails = [];
  let n = 0;
  const data = {};
  const t = {
    data,
    ok(c, m) { n++; if (!c) fails.push(m); return Boolean(c); },
    eq(a, b, m) { n++; const same = Object.is(a, b); if (!same) fails.push(`${m}: expected ${show(b)}, got ${show(a)}`); return same; },
    fid() {
      const f = S.fid;
      const parts = [];
      if (f.has('SUBSTITUTE')) parts.push('SUBSTITUTE');
      if (f.has('stub')) parts.push('stub');
      if (f.has('emulated')) parts.push('emulated');
      if (f.has('virtual-camera')) parts.push('virtual-camera');
      return parts.length ? parts.join('+') : 'real';
    },
    done(notes) { return { status: fails.length ? 'fail' : 'pass', notes, fidelity: t.fid(), failures: fails, assertions: n, data }; },
    skip(status, notes) { return { status, notes, fidelity: t.fid(), failures: [], assertions: n, data }; },
  };
  return t;
}

async function outcome(fn) {
  try {
    return { threw: false, value: await fn() };
  } catch (e) {
    const isQr = e instanceof QrExchangeError;
    return { threw: true, isQr, code: isQr ? e.code : undefined, name: e?.name, message: String(e?.message ?? e) };
  }
}

// ---------- fixtures ----------
const detBytes = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 131 + (i >> 8) * 17 + 7) & 255);
const chunks16 = () => encodeMultipart(detBytes(16 * 1024));
const chunks32 = () => encodeMultipart(detBytes(32 * 1024));
/** Text shown by the Chromium fake camera file (and by substitute sources) in camera checks. */
const MAIN = (p) => p.y4mText ?? chunks16()[0];

function drawMatrix(ctx, m, w, h, { quiet = 4, fg = '#000', bg = '#fff', px } = {}) {
  const scale = px ?? Math.max(1, Math.floor(Math.min(w, h) / (m.size + quiet * 2)));
  const side = (m.size + quiet * 2) * scale;
  const ox = Math.floor((w - side) / 2);
  const oy = Math.floor((h - side) / 2);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = fg;
  for (let r = 0; r < m.size; r++) {
    for (let c = 0; c < m.size; c++) if (m.dark[r * m.size + c]) ctx.fillRect(ox + (c + quiet) * scale, oy + (r + quiet) * scale, scale, scale);
  }
  return scale;
}

function matrixCanvas(text, ecc, px, size) {
  const m = qrMatrix(text, ecc);
  const canvas = document.createElement('canvas');
  const dim = size ?? (m.size + 8) * px;
  canvas.width = dim;
  canvas.height = dim;
  drawMatrix(canvas.getContext('2d'), m, dim, dim, { px });
  return { canvas, matrix: m };
}

function frameOf(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return raw.getImageData.call(ctx, 0, 0, canvas.width, canvas.height);
}

const toBlob = (canvas, type, quality) => new Promise((res) => canvas.toBlob(res, type, quality));

// ---------- canvas.captureStream() SUBSTITUTE source ----------
function makeCanvasSource(spec) {
  const { w = 640, h = 480, fps = 15, frames, frameMs = 1000, ecc = 'M' } = spec;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const rendered = frames.map((t) => {
    const m = qrMatrix(t, ecc);
    const off = document.createElement('canvas');
    off.width = w;
    off.height = h;
    drawMatrix(off.getContext('2d'), m, w, h);
    return off;
  });
  const t0 = performance.now();
  const tick = () => {
    const idx = Math.floor((performance.now() - t0) / frameMs) % rendered.length;
    raw.drawImage.call(ctx, rendered[idx], 0, 0);
  };
  tick();
  const stream = canvas.captureStream(fps);
  const timer = raw.setInterval(() => {
    if (stream.getTracks().every((t) => t.readyState === 'ended')) { raw.clearInterval(timer); return; }
    tick();
  }, Math.max(15, Math.floor(1000 / fps / 2)));
  S.sources++;
  return { stream, canvas };
}

// ---------- getUserMedia instrumentation ----------
const realMD = navigator.mediaDevices;
const realGum = realMD && typeof realMD.getUserMedia === 'function' ? realMD.getUserMedia.bind(realMD) : undefined;

function makeErr(name, message) {
  try { return new DOMException(message, name); } catch { const e = new Error(message); e.name = name; return e; }
}

async function instrumentedGum(constraints) {
  S.gumCalls++;
  S.lastConstraints = JSON.parse(JSON.stringify(constraints));
  const f = S.fault;
  if (f?.delayMs) await sleep(f.delayMs);
  if (f?.reject) { S.fid.add('stub'); throw makeErr(f.reject.name, f.reject.message ?? 'injected'); }
  const spec = S.spec ?? { mode: 'native' };
  let stream;
  if (spec.mode === 'native') {
    if (realGum === undefined) throw makeErr('NotSupportedError', 'no native getUserMedia');
    stream = await realGum(constraints);
    S.fid.add('virtual-camera');
  } else {
    S.fid.add('SUBSTITUTE');
    stream = makeCanvasSource(spec).stream;
  }
  for (const t of stream.getTracks()) S.tracks.push(t);
  return stream;
}

function installGum() {
  if (!window.isSecureContext) return false;
  if (realMD) {
    Object.defineProperty(realMD, 'getUserMedia', { value: instrumentedGum, configurable: true, writable: true });
  } else {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: instrumentedGum, enumerateDevices: async () => [{ kind: 'videoinput', deviceId: 'canvas-substitute-0' }] },
    });
    S.fid.add('SUBSTITUTE');
  }
  return true;
}

/** kind: 'qr' (frames contain `text`), 'pattern' (any live video), 'canvas' (force substitute). */
function useSource(p, kind, text) {
  const frames = Array.isArray(text) ? text : [text ?? p.y4mText ?? 'GHOSTPAY-QA'];
  const native = kind === 'canvas' ? false : kind === 'qr' ? p.camera === 'native-qr' : p.camera === 'native-qr' || p.camera === 'native-pattern';
  S.spec = native ? { mode: 'native' } : { mode: 'canvas', frames, frameMs: p.frameMs ?? 1000, ecc: p.ecc ?? 'M', w: p.w ?? 640, h: p.h ?? 480, fps: p.fps ?? 15 };
  return native ? 'native' : 'canvas';
}

const liveTracks = () => S.tracks.filter((t) => t.readyState === 'live').length;
const videosInDom = () => document.querySelectorAll('video').length;
const stage = () => document.getElementById('stage');

function makeVideo() {
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.style.cssText = 'width:160px;height:120px';
  stage().appendChild(v);
  return v;
}
const dropVideo = (v) => { try { v.srcObject = null; } catch { /* ignore */ } v.remove(); };
const md = () => navigator.mediaDevices;
const startOpts = (extra = {}) => ({ secureContext: window.isSecureContext, ...extra });

async function readUntil(reader, video, ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (video.readyState >= 2 && video.videoWidth > 0) {
      const r = await reader.read(video);
      if (r !== null) return r;
    }
    await sleep(40);
  }
  return null;
}

async function supportsQr() {
  if (typeof globalThis.BarcodeDetector !== 'function') return false;
  try { return (await globalThis.BarcodeDetector.getSupportedFormats()).includes('qr_code'); } catch { return false; }
}

/** Starts a scan on a fresh camera; returns handles. `result` settles with {ok:true}|{err}. */
async function beginScan(p, { text, source = 'qr', onText = () => false, reader, intervalMs = 40, signal: given } = {}) {
  useSource(p, source, text);
  const video = makeVideo();
  const ac = given === undefined ? new AbortController() : { signal: given, abort() {} };
  await Camera.startCamera(video, md(), startOpts({ signal: ac.signal }));
  const rd = reader ?? await Readers.createDefaultReader();
  const wrapped = { async read(v) { S.reads++; return rd.read(v); } };
  const result = Camera.scanFromVideo(video, onText, { signal: ac.signal, reader: wrapped, intervalMs }).then(() => ({ ok: true }), (err) => ({ err }));
  return { video, ac, result };
}

const STUB = (name, message = 'SECRET-DEVICE-LABEL-DO-NOT-LEAK') => ({ reject: { name, message } });

// ---------- checks ----------
const CHECKS = {};

CHECKS['a1-detector-feature'] = async (p, t) => {
  const present = typeof globalThis.BarcodeDetector === 'function';
  let formats = null;
  let err = null;
  if (present) { try { formats = await globalThis.BarcodeDetector.getSupportedFormats(); } catch (e) { err = e?.name ?? String(e); } }
  const qr = Array.isArray(formats) && formats.includes('qr_code');
  const reader = await Readers.createPlatformReader(globalThis.BarcodeDetector);
  t.eq(reader !== null, qr, 'createPlatformReader() is non-null exactly when BarcodeDetector supports qr_code');
  const def = await Readers.createDefaultReader();
  t.ok(def !== null && typeof def.read === 'function', 'createDefaultReader() returns a reader in every engine');
  Object.assign(t.data, { present, formats, getSupportedFormatsError: err, supportsQr: qr });
  return t.done(present
    ? (qr ? 'BarcodeDetector present and supports qr_code: native path selectable.' : `BarcodeDetector present but qr_code not supported (formats: ${JSON.stringify(formats)}${err ? `, error ${err}` : ''}).`)
    : 'BarcodeDetector ABSENT in this engine: only the software jsQR path exists here.');
};

CHECKS['a2-native-decode'] = async (p, t) => {
  if (!(await supportsQr())) return t.skip('unavailable', 'BarcodeDetector missing or without qr_code in this engine, so the native decode path cannot be exercised.');
  const text = chunks16()[3];
  useSource(p, 'canvas', text);
  const video = makeVideo();
  await Camera.startCamera(video, md(), startOpts());
  const reader = await Readers.createPlatformReader(globalThis.BarcodeDetector);
  t.eq(await readUntil(reader, video, 8000), text, 'native BarcodeDetector decodes a frame from a real <video>');
  Camera.stopVideo(video); dropVideo(video);
  const { canvas } = matrixCanvas(text, 'M', 5);
  const blob = await toBlob(canvas, 'image/png');
  t.eq(await Readers.decodeQrImage(new File([blob], 'qr.png', { type: 'image/png' })), text, 'decodeQrImage native path on a PNG File');
  t.eq(liveTracks(), 0, 'no live tracks');
  return t.done('Native BarcodeDetector decoded a video frame and an image file.');
};

CHECKS['b1-jsqr-decode'] = async (p, t) => {
  const dec = await Readers.loadJsQrDecoder();
  const c16 = chunks16()[0];
  const c32 = chunks32()[0];
  const cases = [
    ['short-M', 'hello', 'M', 6],
    ['url-L', `https://example.test/pay#gpi=v1.${'A'.repeat(60)}`, 'L', 5],
    ['gpq1-16KiB-chunk-L', c16, 'L', 4],
    ['gpq1-16KiB-chunk-M', c16, 'M', 4],
    ['gpq1-32KiB-chunk-L', c32, 'L', 4],
    ['unicode-M', 'café € ✓', 'M', 6],
  ];
  const versions = {};
  for (const [id, text, ecc, px] of cases) {
    const { canvas, matrix } = matrixCanvas(text, ecc, px);
    versions[id] = { version: matrix.version, chars: text.length, px };
    t.eq(dec.decode(frameOf(canvas)), text, `jsQR decodes ${id} (v${matrix.version})`);
  }
  const blank = document.createElement('canvas');
  blank.width = 300; blank.height = 300;
  const bctx = blank.getContext('2d'); bctx.fillStyle = '#fff'; bctx.fillRect(0, 0, 300, 300);
  t.eq(dec.decode(frameOf(blank)), null, 'blank frame yields null');
  const { canvas: inv } = matrixCanvas('inverted-qr', 'M', 6);
  const ictx = inv.getContext('2d'); const id = raw.getImageData.call(ictx, 0, 0, inv.width, inv.height);
  for (let i = 0; i < id.data.length; i += 4) { id.data[i] ^= 255; id.data[i + 1] ^= 255; id.data[i + 2] ^= 255; }
  t.eq(dec.decode(id), null, 'inverted code is not decoded (inversionAttempts dontInvert is documented)');
  // Partial occlusion must not yield a wrong string.
  const { canvas: occ } = matrixCanvas(c16, 'M', 4);
  const octx = occ.getContext('2d'); octx.fillStyle = '#fff'; octx.fillRect(0, 0, occ.width, Math.floor(occ.height * 0.45));
  const got = dec.decode(frameOf(occ));
  t.ok(got === null || got === c16, 'occluded code yields null or the exact text, never a different string');
  t.data.versions = versions;
  return t.done('jsQR 1.4.0 (vendored) decoded canvas-rendered codes of 5..720 characters at L and M; negative frames yielded null.');
};

CHECKS['b2-default-reader-fallback'] = async (p, t) => {
  const text = MAIN(p);
  useSource(p, 'qr', text);
  const video = makeVideo();
  await Camera.startCamera(video, md(), startOpts());
  const sw = await Readers.createDefaultReader({ BarcodeDetector: undefined, document });
  t.eq(await readUntil(sw, video, 10000), text, 'createDefaultReader without BarcodeDetector decodes a real <video> frame via jsQR');
  const sw2 = await Readers.createDefaultReader({ document });
  t.eq(await readUntil(sw2, video, 10000), text, 'createDefaultReader with BarcodeDetector key absent also falls back to jsQR');
  const noDoc = await outcome(() => Readers.createDefaultReader({ BarcodeDetector: undefined }));
  t.eq(noDoc.code, 'SCAN_FAILED', 'software reader without a document throws SCAN_FAILED');
  const real = await Readers.createDefaultReader();
  t.eq(await readUntil(real, video, 10000), text, 'createDefaultReader() on globalThis decodes (whichever path this engine selects)');
  t.data.enginePath = (await supportsQr()) ? 'native-detector' : 'software-jsqr';
  Camera.stopVideo(video); dropVideo(video);
  t.eq(liveTracks(), 0, 'no live tracks');
  return t.done(`Default reader path in this engine: ${t.data.enginePath}. Forced software fallback decoded real video frames.`);
};

function fakeDetector({ formats = ['qr_code'], detect, ctorThrows = false, formatsThrows = false }) {
  const calls = { detect: 0, ctor: 0, sawVideo: 0 };
  class Fake {
    constructor() { calls.ctor++; if (ctorThrows) throw new Error('ctor'); }
    static async getSupportedFormats() { if (formatsThrows) throw new Error('formats'); return formats; }
    async detect(src) { calls.detect++; if (src instanceof HTMLVideoElement) calls.sawVideo++; return detect(src, calls); }
  }
  return { Fake, calls };
}

CHECKS['b3-detector-throw-fallback'] = async (p, t) => {
  const text = MAIN(p);
  useSource(p, 'qr', text);
  const { Fake, calls } = fakeDetector({ detect: () => { throw new Error('native detector rejects video frames'); } });
  const video = makeVideo();
  await Camera.startCamera(video, md(), startOpts());
  const reader = await Readers.createDefaultReader({ BarcodeDetector: Fake, document });
  const seen = [];
  const ac = new AbortController();
  await Camera.scanFromVideo(video, (x) => { seen.push(x); return true; }, { reader, signal: ac.signal, intervalMs: 40 });
  t.eq(seen[0], text, 'scan completes through jsQR after the injected detector throws');
  t.eq(calls.detect, 1, 'native detector is tried once, then jsQR is used for the rest of the scan');
  t.ok(calls.sawVideo >= 1, 'detector received the <video> element');
  t.eq(video.srcObject, null, 'video detached after finish');
  t.eq(liveTracks(), 0, 'no live tracks after finish');
  dropVideo(video);
  return t.done('Injected throwing BarcodeDetector: forced jsQR fallback decoded the camera frame; detector called exactly once.');
};

CHECKS['b4a-detector-empty-keeps-native'] = async (p, t) => {
  const { Fake, calls } = fakeDetector({ detect: () => [] });
  useSource(p, 'qr', MAIN(p));
  const video = makeVideo();
  await Camera.startCamera(video, md(), startOpts());
  const reader = await Readers.createDefaultReader({ BarcodeDetector: Fake, document });
  let got = 'sentinel';
  for (let i = 0; i < 6; i++) { got = await reader.read(video); await sleep(20); }
  t.eq(got, null, 'empty native results stay null');
  t.eq(calls.detect, 6, 'native detector keeps being used on empty frames (no silent switch to jsQR)');
  Camera.stopVideo(video); dropVideo(video);
  return t.done('Empty native detections do not trigger jsQR (README contract); vendored jsQR must stay unrequested (checked server-side).');
};

CHECKS['b4b-detector-unusable-uses-software'] = async (p, t) => {
  const text = MAIN(p);
  useSource(p, 'qr', text);
  const video = makeVideo();
  await Camera.startCamera(video, md(), startOpts());
  const variants = {
    'formats-without-qr_code': fakeDetector({ formats: ['ean_13'], detect: () => [] }),
    'constructor-throws': fakeDetector({ ctorThrows: true, detect: () => [] }),
    'getSupportedFormats-rejects': fakeDetector({ formatsThrows: true, detect: () => [] }),
  };
  for (const [name, { Fake, calls }] of Object.entries(variants)) {
    const reader = await Readers.createDefaultReader({ BarcodeDetector: Fake, document });
    t.eq(await readUntil(reader, video, 10000), text, `${name}: software reader decodes`);
    t.eq(calls.detect, 0, `${name}: detect() never called`);
  }
  Camera.stopVideo(video); dropVideo(video);
  return t.done('Unusable detectors (no qr_code, throwing ctor, rejecting formats) select jsQR without calling detect().');
};

// ---- camera permission / device paths (real engine behaviour) ----
async function startOutcome(p, opts = {}) {
  const video = makeVideo();
  const res = await outcome(() => Camera.startCamera(video, md(), startOpts(opts)));
  const state = { srcObjectNull: video.srcObject === null, live: liveTracks() };
  dropVideo(video);
  return { res, ...state };
}

CHECKS['c1-permission-denied'] = async (p, t) => {
  useSource(p, 'pattern');
  S.spec = { mode: 'native' };
  const r = await startOutcome(p);
  Object.assign(t.data, { code: r.res.code, name: r.res.name });
  t.ok(r.res.threw && r.res.isQr, 'startCamera rejects with QrExchangeError');
  t.eq(r.res.code, 'CAMERA_DENIED', 'denied permission maps to CAMERA_DENIED');
  t.ok(/^qr-exchange: /.test(r.res.message ?? ''), 'message is the fixed qr-exchange text');
  t.eq(r.srcObjectNull, true, 'video.srcObject stays null');
  t.eq(r.live, 0, 'no live tracks');
  return t.done('Engine really denied getUserMedia (no grant / default deny); mapped to CAMERA_DENIED.');
};

CHECKS['c2a-no-device'] = async (p, t) => {
  S.spec = { mode: 'native' };
  const r = await startOutcome(p);
  Object.assign(t.data, { code: r.res.code });
  t.eq(r.res.code, 'CAMERA_NOT_FOUND', 'no capture device maps to CAMERA_NOT_FOUND');
  t.eq(r.srcObjectNull, true, 'video.srcObject stays null');
  t.eq(r.live, 0, 'no live tracks');
  return t.done('Engine launched without any capture device: real NotFoundError mapped to CAMERA_NOT_FOUND.');
};

CHECKS['c2b-unknown-device-id'] = async (p, t) => {
  S.spec = { mode: 'native' };
  const r = await startOutcome(p, { deviceId: 'no-such-camera-0000' });
  Object.assign(t.data, { code: r.res.code });
  t.eq(r.res.code, 'CAMERA_NOT_FOUND', 'exact deviceId that does not exist (OverconstrainedError) maps to CAMERA_NOT_FOUND');
  t.eq(r.live, 0, 'no live tracks');
  return t.done('Real exact-deviceId constraint failure mapped to CAMERA_NOT_FOUND.');
};

CHECKS['c3-insecure-context'] = async (p, t) => {
  t.data.isSecureContext = window.isSecureContext;
  t.data.origin = location.origin;
  t.data.hasMediaDevices = Boolean(navigator.mediaDevices);
  t.eq(window.isSecureContext, false, 'origin is not a secure context (non-localhost http)');
  const r = await startOutcome(p);
  t.data.code = r.res.code;
  if (navigator.mediaDevices) {
    // Engine exposes mediaDevices on an insecure origin: getUserMedia itself must refuse; any content-free code is acceptable.
    t.ok(r.res.threw && r.res.isQr, 'startCamera rejects with QrExchangeError');
    t.ok(['CAMERA_DENIED', 'CAMERA_INSECURE', 'CAMERA_UNAVAILABLE'].includes(r.res.code), `insecure origin with mediaDevices present gives a refusal code (got ${r.res.code})`);
  } else {
    t.eq(r.res.code, 'CAMERA_INSECURE', 'navigator.mediaDevices missing on an insecure origin maps to CAMERA_INSECURE');
  }
  t.eq(r.live, 0, 'no live tracks');
  return t.done(navigator.mediaDevices ? 'Insecure origin exposed mediaDevices; refusal mapped.' : 'Insecure origin has no navigator.mediaDevices; CAMERA_INSECURE reported.');
};

CHECKS['c3b-loopback-secure'] = async (p, t) => {
  t.data = Object.assign(t.data, { origin: location.origin, isSecureContext: window.isSecureContext });
  t.eq(window.isSecureContext, true, '127.0.0.1 counts as a secure context');
  t.eq(typeof navigator.mediaDevices?.getUserMedia, 'function', 'mediaDevices.getUserMedia exists on 127.0.0.1');
  return t.done('127.0.0.1 is treated as a secure context with mediaDevices present.');
};

CHECKS['c4-error-mapping-stub'] = async (p, t) => {
  const table = [
    ['NotAllowedError', 'CAMERA_DENIED'], ['SecurityError', 'CAMERA_DENIED'], ['PermissionDeniedError', 'CAMERA_DENIED'],
    ['NotFoundError', 'CAMERA_NOT_FOUND'], ['OverconstrainedError', 'CAMERA_NOT_FOUND'], ['DevicesNotFoundError', 'CAMERA_NOT_FOUND'],
    ['NotReadableError', 'CAMERA_IN_USE'], ['AbortError', 'CAMERA_IN_USE'], ['TrackStartError', 'CAMERA_IN_USE'],
    ['TypeError', 'CAMERA_UNAVAILABLE'], ['UnknownError', 'CAMERA_UNAVAILABLE'], ['InvalidStateError', 'CAMERA_UNAVAILABLE'],
  ];
  for (const [name, code] of table) {
    const video = makeVideo();
    const fake = { getUserMedia: async () => { throw makeErr(name, 'SECRET-DEVICE-LABEL-DO-NOT-LEAK'); } };
    const r = await outcome(() => Camera.startCamera(video, fake, { secureContext: true }));
    t.eq(r.code, code, `${name} -> ${code}`);
    t.ok(!/SECRET/.test(r.message ?? ''), `${name}: error message never carries platform text`);
    dropVideo(video);
  }
  S.fid.add('stub');
  const v2 = makeVideo();
  t.eq((await outcome(() => Camera.startCamera(v2, undefined, { secureContext: false }))).code, 'CAMERA_INSECURE', 'missing mediaDevices + insecure -> CAMERA_INSECURE');
  t.eq((await outcome(() => Camera.startCamera(v2, undefined, { secureContext: true }))).code, 'CAMERA_UNAVAILABLE', 'missing mediaDevices + secure -> CAMERA_UNAVAILABLE');
  t.eq((await outcome(() => Camera.startCamera(v2, {}, { secureContext: true }))).code, 'CAMERA_UNAVAILABLE', 'getUserMedia not a function -> CAMERA_UNAVAILABLE');
  dropVideo(v2);
  return t.done('CAMERA_IN_USE and the legacy error aliases cannot be provoked in a desktop engine; every DOMException name was injected into startCamera and mapped as documented.');
};

// ---- startup failure paths over real streams ----
CHECKS['d1-startup-failures'] = async (p, t) => {
  // 1. aborted before the call: no getUserMedia
  useSource(p, 'pattern');
  S.gumCalls = 0;
  let video = makeVideo();
  const pre = new AbortController(); pre.abort();
  t.eq((await outcome(() => Camera.startCamera(video, md(), startOpts({ signal: pre.signal })))).code, 'ABORTED', 'pre-aborted signal -> ABORTED');
  t.eq(S.gumCalls, 0, 'pre-aborted: getUserMedia never called');
  dropVideo(video);
  // 2. abort while getUserMedia is pending (stream arrives later and must be stopped)
  S.fault = { delayMs: 250 };
  video = makeVideo();
  const ac2 = new AbortController();
  const pending = outcome(() => Camera.startCamera(video, md(), startOpts({ signal: ac2.signal })));
  await sleep(60); ac2.abort();
  t.eq((await pending).code, 'ABORTED', 'abort during pending getUserMedia -> ABORTED');
  t.eq(liveTracks(), 0, 'late stream stopped after abort');
  t.eq(video.srcObject, null, 'video not attached after abort');
  S.fault = null; dropVideo(video);
  // 3. play() rejects
  video = makeVideo();
  video.play = () => Promise.reject(makeErr('NotAllowedError', 'autoplay refused'));
  S.fid.add('stub');
  t.eq((await outcome(() => Camera.startCamera(video, md(), startOpts()))).code, 'CAMERA_UNAVAILABLE', 'play() rejection -> CAMERA_UNAVAILABLE');
  t.eq(liveTracks(), 0, 'play() rejection: tracks stopped');
  t.eq(video.srcObject, null, 'play() rejection: srcObject cleared');
  dropVideo(video);
  // 4. srcObject setter throws
  video = makeVideo();
  Object.defineProperty(video, 'srcObject', { configurable: true, get: () => null, set() { throw new TypeError('no srcObject'); } });
  t.eq((await outcome(() => Camera.startCamera(video, md(), startOpts()))).code, 'CAMERA_UNAVAILABLE', 'srcObject setter throwing -> CAMERA_UNAVAILABLE');
  t.eq(liveTracks(), 0, 'srcObject failure: tracks stopped');
  video.remove();
  // 5. abort while play() pending
  video = makeVideo();
  const ac5 = new AbortController();
  const realPlay = video.play.bind(video);
  video.play = async () => { await realPlay(); ac5.abort(); };
  t.eq((await outcome(() => Camera.startCamera(video, md(), startOpts({ signal: ac5.signal })))).code, 'ABORTED', 'abort during play() -> ABORTED');
  t.eq(liveTracks(), 0, 'abort during play(): tracks stopped');
  t.eq(video.srcObject, null, 'abort during play(): srcObject cleared');
  dropVideo(video);
  // 6. srcObject replaced while play() pending
  video = makeVideo();
  const realPlay6 = video.play.bind(video);
  video.play = async () => { await realPlay6(); video.srcObject = null; };
  t.eq((await outcome(() => Camera.startCamera(video, md(), startOpts()))).code, 'CAMERA_UNAVAILABLE', 'srcObject replaced during play() -> CAMERA_UNAVAILABLE');
  t.eq(liveTracks(), 0, 'srcObject replaced: tracks stopped');
  dropVideo(video);
  // 7. invalid device ids are refused before any capture
  S.gumCalls = 0;
  for (const bad of ['', 'x'.repeat(513), 7, null]) {
    video = makeVideo();
    t.eq((await outcome(() => Camera.startCamera(video, md(), startOpts({ deviceId: bad })))).code, 'BAD_INPUT', `invalid deviceId ${show(bad)} -> BAD_INPUT`);
    dropVideo(video);
  }
  t.eq(S.gumCalls, 0, 'invalid deviceId: getUserMedia never called');
  // 8. constraints are exactly the documented, label-free, audio-free ones
  video = makeVideo();
  await Camera.startCamera(video, md(), startOpts());
  t.eq(JSON.stringify(S.lastConstraints), JSON.stringify({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false }), 'default constraints: rear camera, ideal width 1280, audio false');
  const ids = await Camera.listVideoInputs(md());
  t.data.videoInputs = ids.length;
  t.ok(ids.length <= 16 && ids.every((x) => typeof x === 'string' && x.length > 0), 'listVideoInputs returns at most 16 non-empty ids');
  const active = Camera.activeDeviceId(video);
  t.data.activeDeviceId = active === undefined ? 'undefined' : 'string';
  Camera.stopVideo(video); dropVideo(video);
  t.eq(liveTracks(), 0, 'cleanup after constraint probe');
  if (ids.length > 0 && S.spec.mode === 'native') {
    video = makeVideo();
    await Camera.startCamera(video, md(), startOpts({ deviceId: ids[0] }));
    t.eq(JSON.stringify(S.lastConstraints.video.deviceId), JSON.stringify({ exact: ids[0] }), 'explicit deviceId uses exact constraint');
    Camera.stopVideo(video); dropVideo(video);
  }
  t.eq(liveTracks(), 0, 'no live tracks at the end');
  return t.done('Eight startCamera failure/abort paths over real streams: tracks stopped, srcObject cleared, error codes content-free.');
};

// ---- interruption ----
CHECKS['e1-camera-interruption'] = async (p, t) => {
  const text = MAIN(p);
  const texts = [];
  const { video, ac, result } = await beginScan(p, { text, onText: (x) => { texts.push(x); return false; }, intervalMs: 60 });
  await sleep(1200);
  const before = { reads: S.reads, readyState: video.readyState, w: video.videoWidth };
  // Emulated unplug: the platform ends the track (readyState 'ended') and fires 'ended'. track.stop() gives the same
  // readyState; the event is dispatched by hand. Real unplug cannot be done in a desktop VM.
  S.fid.add('emulated');
  const tracks = video.srcObject.getTracks();
  for (const tr of tracks) { tr.stop(); tr.dispatchEvent(new Event('ended')); }
  const settled = await Promise.race([result.then(() => 'settled'), sleep(3000).then(() => 'still-running')]);
  const readsDuring = S.reads - before.reads;
  Object.assign(t.data, {
    texts: texts.length,
    afterEnded: { readyState: video.readyState, videoWidth: video.videoWidth, videoEnded: video.ended, paused: video.paused, srcObjectIsNull: video.srcObject === null },
    settledWithin3sOfTrackEnd: settled === 'settled',
    readsInThe3sAfterTrackEnded: readsDuring,
    before,
  });
  t.eq(settled, 'settled', 'scanFromVideo ends by itself after every camera track ended (3 s budget)');
  const t1 = performance.now();
  ac.abort();
  const res = await result;
  t.data.settleMsAfterAbort = +(performance.now() - t1).toFixed(1);
  t.ok(res.ok === true || res.err instanceof QrExchangeError, 'scan promise ends cleanly or with a QrExchangeError');
  t.eq(video.srcObject, null, 'video detached after the scan ended');
  t.eq(liveTracks(), 0, 'no live tracks after interruption + abort');
  dropVideo(video);
  return t.done(settled === 'settled'
    ? 'scanFromVideo ended on its own after the camera track ended.'
    : `scanFromVideo kept polling for 3 s after every track ended (${readsDuring} reads); it ends only when the caller aborts. Cleanup after abort is correct.`);
};

// ---- track cleanup ----
CHECKS['f1-track-cleanup'] = async (p, t) => {
  const text = MAIN(p);
  const ended = (label, video) => { t.eq(liveTracks(), 0, `${label}: live tracks`); t.eq(video.srcObject, null, `${label}: video.srcObject`); };
  // finish via onText -> true
  let s = await beginScan(p, { text, onText: () => true });
  t.eq((await s.result).ok, true, 'finish: scan resolves');
  ended('finish', s.video); dropVideo(s.video);
  // abort mid-scan
  s = await beginScan(p, { text, onText: () => false });
  await sleep(300); s.ac.abort();
  t.eq((await s.result).ok, true, 'abort: scan resolves');
  ended('abort', s.video); dropVideo(s.video);
  // reader throws -> SCAN_FAILED after 30 consecutive failures
  let calls = 0;
  s = await beginScan(p, { text, reader: { read: async () => { calls++; throw new Error('boom'); } }, intervalMs: 0 });
  const failed = await s.result;
  t.eq(failed.err?.code, 'SCAN_FAILED', 'error: SCAN_FAILED after consecutive read failures');
  t.eq(calls, 30, 'error: exactly 30 failures tolerated');
  ended('error', s.video); dropVideo(s.video);
  // onText callback throws
  s = await beginScan(p, { text, onText: () => { throw new RangeError('callback bug'); } });
  const cb = await s.result;
  t.eq(cb.err?.name, 'RangeError', 'onText exception propagates to the caller');
  ended('onText-throws', s.video); dropVideo(s.video);
  // caller replaces srcObject mid-scan: old stream stopped, new one untouched
  s = await beginScan(p, { text, onText: () => false });
  await sleep(250);
  const before = S.tracks.length;
  const second = await md().getUserMedia({ video: true, audio: false });
  s.video.srcObject = second;
  t.eq((await s.result).ok, true, 'replace: scan resolves when srcObject changes');
  const oldTracks = S.tracks.slice(0, before).filter((x) => x.readyState === 'live').length;
  t.eq(oldTracks, 0, 'replace: owned (old) stream stopped');
  t.ok(second.getTracks().every((x) => x.readyState === 'live'), 'replace: foreign (new) stream left running');
  Camera.stopVideo(s.video);
  t.eq(liveTracks(), 0, 'replace: stopVideo stops the new stream too');
  dropVideo(s.video);
  // stopVideo twice, and stop() throwing on the first of two tracks
  useSource(p, 'pattern');
  const v = makeVideo();
  await Camera.startCamera(v, md(), startOpts());
  const [first] = v.srcObject.getTracks();
  const extra = first.clone(); S.tracks.push(extra); v.srcObject.addTrack(extra);
  const origStop = first.stop.bind(first);
  first.stop = () => { throw new Error('stop failed'); };
  Camera.stopVideo(v); Camera.stopVideo(v);
  t.eq(extra.readyState, 'ended', 'stop() throwing on one track does not prevent stopping the others');
  origStop();
  t.eq(liveTracks(), 0, 'stopVideo twice is safe; all tracks ended');
  t.eq(v.srcObject, null, 'stopVideo detaches');
  dropVideo(v);
  t.eq(videosInDom(), 0, 'no <video> elements left in the DOM');
  return t.done('Finish, abort, error, callback exception, srcObject replacement and double stop all end with zero live tracks and a detached video.');
};

// ---- canvas grabber ----
CHECKS['g1-canvas-grabber-video'] = async (p, t) => {
  const text = MAIN(p);
  const created = [];
  const mk = () => { const c = document.createElement('canvas'); created.push(c); return c; };
  const grab = Readers.createCanvasGrabber(mk);
  const cases = [
    { label: 'engine-source', size: undefined },
    { label: 'canvas-1280x720', size: [1280, 720] },
    { label: 'canvas-1600x1200', size: [1600, 1200] },
    { label: 'canvas-400x300', size: [400, 300] },
  ];
  const dec = await Readers.loadJsQrDecoder();
  for (const c of cases) {
    if (c.size === undefined) useSource(p, 'qr', text); else { useSource(p, 'canvas', text); S.spec = { ...S.spec, w: c.size[0], h: c.size[1] }; }
    const video = makeVideo();
    await Camera.startCamera(video, md(), startOpts());
    let frame = null;
    for (let i = 0; i < 100 && frame === null; i++) { if (video.readyState >= 2 && video.videoWidth > 0) frame = grab.grab(video); else await sleep(40); }
    t.ok(frame !== null, `${c.label}: frame grabbed`);
    if (frame !== null) {
      const vw = video.videoWidth; const vh = video.videoHeight;
      const scale = Math.min(1, 800 / Math.max(vw, vh));
      t.eq(frame.width, Math.max(1, Math.round(vw * scale)), `${c.label}: width capped (video ${vw}x${vh})`);
      t.eq(frame.height, Math.max(1, Math.round(vh * scale)), `${c.label}: height capped`);
      t.ok(Math.max(frame.width, frame.height) <= 800, `${c.label}: longest side <= 800`);
      t.eq(frame.data.length, frame.width * frame.height * 4, `${c.label}: RGBA length`);
      if (c.size !== undefined || p.camera === 'native-qr') t.eq(dec.decode(frame), text, `${c.label}: jsQR decodes the downscaled frame`);
      (t.data.frames ??= {})[c.label] = `${vw}x${vh}->${frame.width}x${frame.height}`;
    }
    Camera.stopVideo(video); dropVideo(video);
  }
  t.eq(created.length, 1, 'grabber reuses one canvas');
  t.eq(created.every((c) => !c.isConnected), true, 'grabber canvas is never attached to the page');
  const zero = Readers.createCanvasGrabber(mk).grab({ videoWidth: 0, videoHeight: 0 });
  t.eq(zero, null, 'zero-size video yields no frame');
  t.eq(liveTracks(), 0, 'no live tracks');
  return t.done('createCanvasGrabber on real <video> elements: downscale cap 800 px verified at 1280x720 and 1600x1200; frames decode.');
};

// ---- image decoding ----
async function qrFile(text, { type, ecc = 'M', px = 6, quality, name = 'qr', size, asFile = true }) {
  const { canvas } = matrixCanvas(text, ecc, px, size);
  const blob = await toBlob(canvas, type, quality);
  return { blob, file: asFile ? new File([blob], name, { type: blob.type }) : blob, canvas };
}

const imgCheck = (type, ext) => async (p, t) => {
  const text = chunks16()[5];
  const { blob, file } = await qrFile(text, { type, quality: 0.92, name: `qr.${ext}`, asFile: ext !== 'jpg' });
  t.data.producedType = blob.type;
  t.data.bytes = blob.size;
  if (blob.type !== type) return t.skip('unavailable', `canvas.toBlob cannot encode ${type} in this engine (produced ${blob.type}); decode path for ${type} not exercised.`);
  t.eq(await Readers.decodeQrImage(file), text, `decodeQrImage reads a ${type} ${file instanceof File ? 'File' : 'Blob'}`);
  const none = document.createElement('canvas');
  none.width = 200; none.height = 200;
  const nctx = none.getContext('2d'); nctx.fillStyle = '#fff'; nctx.fillRect(0, 0, 200, 200); nctx.fillStyle = '#444'; nctx.fillRect(40, 40, 60, 60);
  const blank = await toBlob(none, type, 0.92);
  t.eq(await Readers.decodeQrImage(blank), null, 'image without a QR code resolves null');
  return t.done(`${type} produced in-page by canvas.toBlob and decoded locally (${blob.size} bytes).`);
};
CHECKS['h1a-png-decode'] = imgCheck('image/png', 'png');
CHECKS['h1b-jpeg-decode'] = imgCheck('image/jpeg', 'jpg');
CHECKS['h1c-webp-decode'] = imgCheck('image/webp', 'webp');

CHECKS['h1d-gif-decode'] = async (p, t) => {
  const bytes = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (c) => c.charCodeAt(0));
  const r = await outcome(() => Readers.decodeQrImage(new Blob([bytes], { type: 'image/gif' })));
  t.eq(r.threw, false, 'a valid 1x1 GIF is accepted and decoded (raster type)');
  t.eq(r.value, null, 'a GIF without a QR resolves null');
  return t.done('GIF is a raster type: accepted by the MIME gate and header probe, decoded by the engine, no code found (no GIF QR encoder available in-page).');
};

CHECKS['h1e-large-image-downscale'] = async (p, t) => {
  const text = chunks16()[7];
  const { file, canvas } = await qrFile(text, { type: 'image/png', px: 12, size: 3200, name: 'big.png' });
  t.data.dimensions = `${canvas.width}x${canvas.height}`;
  t.eq(await Readers.decodeQrImage(file), text, '3200x3200 PNG (10 MP) decoded after downscale to 1600 px');
  const small = await qrFile(text, { type: 'image/png', px: 3, size: 400, name: 'small.png' });
  t.eq(await Readers.decodeQrImage(small.file), text, '400x400 PNG with 3 px modules decodes without upscaling');
  return t.done('10 MP and 400 px screenshots both decode.');
};

CHECKS['h1f-dense-v19-png'] = async (p, t) => {
  const text = chunks32()[0];
  const { file, canvas } = await qrFile(text, { type: 'image/png', ecc: 'L', px: 5, name: 'dense.png' });
  t.data.chars = text.length; t.data.size = `${canvas.width}x${canvas.height}`;
  t.eq(await Readers.decodeQrImage(file), text, '32 KiB-transfer chunk (version 19, L) decodes from a PNG');
  return t.done(`${text.length}-character chunk decoded from PNG.`);
};

CHECKS['h2a-reject-svg-and-nonimage'] = async (p, t) => {
  const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'], { type: 'image/svg+xml' });
  t.eq((await outcome(() => Readers.decodeQrImage(svg))).code, 'BAD_INPUT', 'SVG refused');
  t.eq((await outcome(() => Readers.decodeQrImage(new Blob(['GIF89a'], { type: 'text/plain' })))).code, 'BAD_INPUT', 'text/plain refused');
  t.eq((await outcome(() => Readers.decodeQrImage(new Blob([new Uint8Array(10)], { type: '' })))).code, 'BAD_INPUT', 'empty MIME type refused');
  t.eq((await outcome(() => Readers.decodeQrImage(new Blob([], { type: 'image/png' })))).code, 'BAD_INPUT', 'zero-byte image refused');
  t.eq((await outcome(() => Readers.decodeQrImage(new Blob([new Uint8Array(10)], { type: 'IMAGE/SVG+XML' })))).code, 'BAD_INPUT', 'SVG MIME case-insensitive');
  t.eq((await outcome(() => Readers.decodeQrImage(null))).code, 'BAD_INPUT', 'null refused');
  return t.done('SVG, non-image, empty-type, empty and null inputs refused with BAD_INPUT before any decode.');
};

CHECKS['h2b-oversize-bytes'] = async (p, t) => {
  let bitmapCalls = 0;
  const env = { createImageBitmap: (...a) => { bitmapCalls++; return createImageBitmap(...a); }, document };
  const big = new Blob([new Uint8Array(10 * 1024 * 1024 + 1)], { type: 'image/png' });
  t.eq((await outcome(() => Readers.decodeQrImage(big, { env }))).code, 'TOO_LARGE', '10 MiB + 1 byte refused');
  t.eq(bitmapCalls, 0, 'size gate runs before the platform decoder');
  const ok = new Blob([new Uint8Array(10 * 1024 * 1024)], { type: 'image/png' });
  const r = await outcome(() => Readers.decodeQrImage(ok, { env }));
  t.ok(r.code === 'SCAN_FAILED' || r.code === undefined, 'exactly 10 MiB passes the size gate (decoder then rejects the zero bytes)');
  return t.done('Size cap enforced before decoding; boundary value passes the gate.');
};

function pngHeader(w, h) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w); new DataView(b.buffer).setUint32(20, h);
  b[24] = 8; b[25] = 6;
  return b;
}
function gifHeader(w, h) { const b = new Uint8Array(13); b.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]); new DataView(b.buffer).setUint16(6, w, true); new DataView(b.buffer).setUint16(8, h, true); return b; }
function jpegHeader(w, h) {
  const b = new Uint8Array(21);
  b.set([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8]);
  new DataView(b.buffer).setUint16(7, h); new DataView(b.buffer).setUint16(9, w);
  b[11] = 3;
  return b;
}
function webpVp8x(w, h) {
  const b = new Uint8Array(30);
  b.set([0x52, 0x49, 0x46, 0x46, 22, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58, 10, 0, 0, 0]);
  const wm = w - 1; const hm = h - 1;
  b[24] = wm & 255; b[25] = (wm >> 8) & 255; b[26] = (wm >> 16) & 255;
  b[27] = hm & 255; b[28] = (hm >> 8) & 255; b[29] = (hm >> 16) & 255;
  return b;
}

CHECKS['h2c-declared-pixel-bomb'] = async (p, t) => {
  let bitmapCalls = 0;
  const env = { createImageBitmap: (...a) => { bitmapCalls++; return createImageBitmap(...a); }, document };
  const bombs = [
    ['png', 'image/png', pngHeader(20000, 20000)],
    ['gif', 'image/gif', gifHeader(60000, 60000)],
    ['jpeg', 'image/jpeg', jpegHeader(30000, 30000)],
    ['webp-vp8x', 'image/webp', webpVp8x(16000, 16000)],
  ];
  for (const [name, type, bytes] of bombs) {
    const r = await outcome(() => Readers.decodeQrImage(new Blob([bytes], { type }), { env }));
    t.eq(r.code, 'TOO_LARGE', `${name}: header-declared pixel bomb refused`);
  }
  t.eq(bitmapCalls, 0, 'no platform decode attempted for any declared bomb');
  return t.done('PNG/GIF/JPEG/WebP headers declaring > 40 MP are refused before createImageBitmap.');
};

CHECKS['h2d-corrupt-image'] = async (p, t) => {
  const garbage = crypto.getRandomValues(new Uint8Array(200));
  t.eq((await outcome(() => Readers.decodeQrImage(new Blob([garbage], { type: 'image/png' })))).code, 'SCAN_FAILED', 'random bytes typed image/png -> SCAN_FAILED');
  const { blob } = await qrFile(chunks16()[0], { type: 'image/png' });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const truncated = new Blob([bytes.slice(0, 40)], { type: 'image/png' });
  t.eq((await outcome(() => Readers.decodeQrImage(truncated))).code, 'SCAN_FAILED', 'PNG truncated after IHDR -> SCAN_FAILED');
  t.eq((await outcome(() => Readers.decodeQrImage(new Blob([bytes.slice(0, 10)], { type: 'image/png' })))).code, 'SCAN_FAILED', 'PNG truncated inside signature -> SCAN_FAILED');
  t.eq((await outcome(() => Readers.decodeQrImage(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' })))).code, 'SCAN_FAILED', 'JPEG with no frame header -> SCAN_FAILED');
  return t.done('Corrupt and truncated images fail closed with SCAN_FAILED (platform decoder rejection or header probe).');
};

CHECKS['h2e-postdecode-bmp-bomb'] = async (p, t) => {
  // 7000x6000 1-bpp BMP = 42 MP decoded, ~5.3 MB file: the header probe does not know BMP, so only the post-decode cap can refuse it.
  const w = 7000; const h = 6000;
  const rowBytes = Math.ceil(w / 32) * 4;
  const dataSize = rowBytes * h;
  const buf = new Uint8Array(14 + 40 + 8 + dataSize);
  const dv = new DataView(buf.buffer);
  buf[0] = 0x42; buf[1] = 0x4d; dv.setUint32(2, buf.length, true); dv.setUint32(10, 62, true);
  dv.setUint32(14, 40, true); dv.setInt32(18, w, true); dv.setInt32(22, h, true); dv.setUint16(26, 1, true); dv.setUint16(28, 1, true);
  dv.setUint32(34, dataSize, true); dv.setUint32(46, 2, true);
  buf.set([0, 0, 0, 0, 255, 255, 255, 0], 54);
  const t0 = performance.now();
  const r = await outcome(() => Readers.decodeQrImage(new Blob([buf], { type: 'image/bmp' })));
  t.data.ms = Math.round(performance.now() - t0); t.data.code = r.code; t.data.value = r.value === undefined ? 'threw' : r.value;
  t.ok(r.threw && (r.code === 'TOO_LARGE' || r.code === 'SCAN_FAILED'), `42 MP BMP refused (TOO_LARGE by post-decode cap, or SCAN_FAILED when the engine itself refuses); got ${r.threw ? r.code : 'a value'}`);
  return t.done(`42 MP BMP outcome: ${r.code} after ${t.data.ms} ms (${r.code === 'TOO_LARGE' ? 'engine decoded it and the post-decode cap refused it' : 'engine refused to decode'}).`);
};

// ---- cancellation ----
CHECKS['i1-cancel-scan-latency'] = async (p, t) => {
  const runs = p.runs ?? 12;
  const lat = [];
  const text = chunks16()[0];
  for (let i = 0; i < runs; i++) {
    const s = await beginScan(p, { text, onText: () => false, intervalMs: 120 });
    await sleep(180 + (i % 5) * 41);
    const t0 = performance.now();
    s.ac.abort();
    await s.result;
    lat.push(performance.now() - t0);
    t.eq(liveTracks(), 0, `run ${i}: live tracks after abort`);
    t.eq(s.video.srcObject, null, `run ${i}: srcObject after abort`);
    dropVideo(s.video);
  }
  const sorted = [...lat].sort((a, b) => a - b);
  const q = (x) => sorted[Math.min(sorted.length - 1, Math.floor(x * sorted.length))];
  t.data.defaultInterval = { runs, p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +sorted[sorted.length - 1].toFixed(1) };
  t.ok(sorted[sorted.length - 1] < 500, `abort settles in < 500 ms with the default reader (max ${sorted[sorted.length - 1].toFixed(1)} ms)`);
  // A read in flight cannot be interrupted: latency is bounded by that read.
  const slow = { async read() { await sleep(400); return null; } };
  const s = await beginScan(p, { text, reader: slow, intervalMs: 120 });
  await sleep(150);
  const t1 = performance.now(); s.ac.abort(); await s.result; const slowMs = performance.now() - t1;
  t.data.slowReaderMs = +slowMs.toFixed(1);
  t.ok(slowMs < 400 + 250, `abort during a 400 ms read settles within that read + 250 ms (${slowMs.toFixed(1)} ms)`);
  t.eq(liveTracks(), 0, 'slow reader: tracks stopped');
  dropVideo(s.video);
  return t.done(`Scan abort latency (default reader, 120 ms interval): p50 ${t.data.defaultInterval.p50} ms, max ${t.data.defaultInterval.max} ms; abort inside a 400 ms read settled in ${t.data.slowReaderMs} ms.`);
};

CHECKS['i2-cancel-decode-image'] = async (p, t) => {
  const text = chunks16()[0];
  const stats = { bitmaps: 0, closes: 0, canvases: [] };
  const mkEnv = () => ({
    createImageBitmap: async (src) => {
      stats.bitmaps++;
      const bmp = await createImageBitmap(src);
      const close = bmp.close.bind(bmp);
      bmp.close = () => { stats.closes++; close(); };
      mkEnv.onBitmap?.();
      return bmp;
    },
    BarcodeDetector: undefined,
    document: { createElement: (tag) => { const c = document.createElement(tag); stats.canvases.push(c); return c; } },
  });
  const { file } = await qrFile(text, { type: 'image/png', name: 'qr.png' });
  const reset = () => { stats.bitmaps = 0; stats.closes = 0; stats.canvases.length = 0; mkEnv.onBitmap = undefined; };
  const timed = async (label, fn, expectCode) => {
    const t0 = performance.now();
    const r = await outcome(fn);
    const ms = +(performance.now() - t0).toFixed(1);
    (t.data.latencyMs ??= {})[label] = ms;
    t.eq(r.code, expectCode, `${label}: ${expectCode ?? 'resolves'}`);
    return r;
  };
  // 1 pre-aborted
  reset();
  const a1 = new AbortController(); a1.abort();
  await timed('pre-aborted', () => Readers.decodeQrImage(file, { signal: a1.signal, env: mkEnv() }), 'ABORTED');
  t.eq(stats.bitmaps, 0, 'pre-aborted: no bitmap created');
  // 2 abort right after the call (during the header probe)
  reset();
  const a2 = new AbortController();
  const p2 = outcome(() => Readers.decodeQrImage(file, { signal: a2.signal, env: mkEnv() }));
  a2.abort();
  t.eq((await p2).code, 'ABORTED', 'abort during header probe: ABORTED');
  t.eq(stats.bitmaps, 0, 'abort during header probe: no bitmap created');
  // 3 abort while the bitmap is being created
  reset();
  const a3 = new AbortController();
  mkEnv.onBitmap = () => a3.abort();
  await timed('abort-in-createImageBitmap', () => Readers.decodeQrImage(file, { signal: a3.signal, env: mkEnv() }), 'ABORTED');
  t.eq(stats.closes, stats.bitmaps, 'abort in createImageBitmap: every bitmap closed');
  t.eq(stats.canvases.length, 0, 'abort in createImageBitmap: no canvas allocated');
  // 4 abort while the native detector is running (async stage); the jsQR decode itself is synchronous and cannot be interrupted
  reset();
  const a4 = new AbortController();
  class AbortingDetector {
    static async getSupportedFormats() { return ['qr_code']; }
    async detect() { a4.abort(); return []; }
  }
  const env4 = mkEnv(); env4.BarcodeDetector = AbortingDetector;
  await timed('abort-in-native-detect', () => Readers.decodeQrImage(file, { signal: a4.signal, env: env4 }), 'ABORTED');
  t.eq(stats.closes, stats.bitmaps, 'abort in detect(): bitmap closed');
  t.eq(stats.canvases.length, 0, 'abort in detect(): no canvas allocated');
  // 5 decoder throws
  reset();
  await timed('decoder-throws', () => Readers.decodeQrImage(file, { env: mkEnv(), decoder: { decode: () => { throw new Error('decoder bug'); } } }), undefined);
  t.eq(stats.closes, stats.bitmaps, 'decoder throws: bitmap closed');
  t.ok(stats.canvases.every((c) => c.width === 0 && c.height === 0), 'decoder throws: canvas emptied');
  // 6 happy path cleans up too
  reset();
  const ok = await timed('happy-path', () => Readers.decodeQrImage(file, { env: mkEnv() }), undefined);
  t.eq(ok.value, text, 'happy path decodes');
  t.eq(stats.closes, stats.bitmaps, 'happy path: bitmap closed');
  t.ok(stats.canvases.every((c) => c.width === 0 && c.height === 0), 'happy path: canvas emptied');
  // 7 abort a big decode via timer
  reset();
  const big = await qrFile(text, { type: 'image/png', px: 14, size: 3600, name: 'big.png' });
  const a7 = new AbortController();
  const t7 = performance.now();
  const p7 = outcome(() => Readers.decodeQrImage(big.file, { signal: a7.signal, env: mkEnv() }));
  raw.setTimeout(() => a7.abort(), 0);
  const r7 = await p7;
  t.data.latencyMs['abort-timer-big-image'] = +(performance.now() - t7).toFixed(1);
  t.ok(r7.code === 'ABORTED' || r7.value === text, `timer abort during a 13 MP decode ends ABORTED or (if already done) returns the text; got ${r7.code ?? 'value'}`);
  t.eq(stats.closes, stats.bitmaps, 'timer abort: bitmap closed');
  return t.done('AbortSignal at 7 stages of decodeQrImage (jsQR decode itself is synchronous and not interruptible): ABORTED where applicable, bitmap closed and canvas emptied on every path.');
};

// ---- timers/frames after cancellation ----
CHECKS['l1-resource-cleanup'] = async (p, t) => {
  const text = MAIN(p);
  const baselineTimers = new Set(S.timers.live.keys());
  const scenarios = [
    ['abort', async () => { const s = await beginScan(p, { text, onText: () => false }); await sleep(400); s.ac.abort(); await s.result; return s; }],
    ['finish', async () => { const s = await beginScan(p, { text, onText: () => true }); await s.result; return s; }],
    ['error', async () => { const s = await beginScan(p, { text, reader: { read: async () => { throw new Error('x'); } }, intervalMs: 0 }); await s.result; return s; }],
  ];
  for (const [label, run] of scenarios) {
    const s = await run();
    const leaked = [...S.timers.live.keys()].filter((id) => !baselineTimers.has(id));
    t.eq(leaked.length, 0, `${label}: no pending library timers right after the scan settled`);
    const snap = { reads: S.reads, draw: S.spy.drawImage, gid: S.spy.getImageData, gum: S.gumCalls, raf: S.spy.raf, rvfc: S.spy.rvfc };
    await sleep(1000);
    t.eq(S.reads - snap.reads, 0, `${label}: no frame reads in the following 1 s`);
    t.eq(S.spy.drawImage - snap.draw, 0, `${label}: no canvas drawImage in the following 1 s`);
    t.eq(S.spy.getImageData - snap.gid, 0, `${label}: no canvas getImageData in the following 1 s`);
    t.eq(S.gumCalls - snap.gum, 0, `${label}: no new getUserMedia in the following 1 s`);
    t.eq(S.spy.raf - snap.raf + (S.spy.rvfc - snap.rvfc), 0, `${label}: no requestAnimationFrame/requestVideoFrameCallback`);
    t.eq([...S.timers.live.keys()].filter((id) => !baselineTimers.has(id)).length, 0, `${label}: no timers appeared in the following 1 s`);
    t.eq(liveTracks(), 0, `${label}: live tracks`);
    dropVideo(s.video);
  }
  t.data.timers = { created: S.timers.created, fired: S.timers.fired, cleared: S.timers.cleared, live: S.timers.live.size };
  t.data.frameApis = { raf: S.spy.raf, requestVideoFrameCallback: S.spy.rvfc };
  return t.done('After abort, finish and error: zero pending timers, zero further reads/draws/getImageData/getUserMedia in a 1 s window. The scan loop is timer-based and never uses requestAnimationFrame.');
};

// ---- lifecycle loop (chunked so the runner can sample memory between chunks) ----
const LIFE = { done: 0, failures: [], iterMs: [], created: 0 };
/** Control iteration that uses the browser directly (getUserMedia -> <video> -> stop), without any @ghostpay/qr-exchange code. */
async function rawIteration(p, i) {
  useSource(p, p.camera === 'native-qr' ? 'qr' : 'pattern', MAIN(p));
  const video = makeVideo();
  try {
    const stream = await md().getUserMedia({ video: true, audio: false });
    video.srcObject = stream;
    await Promise.race([video.play().catch(() => {}), sleep(4000)]);
    for (let k = 0; k < 150 && !(video.videoWidth > 0); k++) await sleep(20);
    await sleep(40);
    for (const t of stream.getTracks()) t.stop();
    video.srcObject = null;
  } catch (e) {
    LIFE.failures.push(`iter ${i}: ${e?.code ?? e?.name}: ${String(e?.message).slice(0, 80)}`);
  }
  const leaked = liveTracks() !== 0;
  if (leaked) LIFE.failures.push(`iter ${i}: leak live=${liveTracks()}`);
  dropVideo(video);
}
async function lifeIteration(p, i) {
  if (p.lifeVariant === 'raw') return rawIteration(p, i);
  const kind = p.camera === 'native-pattern' ? 'pattern' : 'qr';
  const byDecode = kind === 'qr' && i % 2 === 0;
  useSource(p, kind, MAIN(p));
  const video = makeVideo();
  const ac = new AbortController();
  let reads = 0;
  try {
    await Camera.startCamera(video, md(), startOpts({ signal: ac.signal }));
    const reader = await Readers.createDefaultReader();
    const wrapped = { async read(v) { reads++; S.reads++; const r = await reader.read(v); if (!byDecode && reads >= 2) ac.abort(); return r; } };
    await Camera.scanFromVideo(video, () => true, { signal: ac.signal, reader: wrapped, intervalMs: 20 });
  } catch (e) {
    LIFE.failures.push(`iter ${i}: ${e?.code ?? e?.name}: ${String(e?.message).slice(0, 80)}`);
  }
  const leaked = liveTracks() !== 0 || video.srcObject !== null;
  if (leaked) LIFE.failures.push(`iter ${i}: leak live=${liveTracks()} srcObject=${video.srcObject === null ? 'null' : 'set'}`);
  dropVideo(video);
}

async function lifeChunk(p, n) {
  for (let k = 0; k < n; k++) {
    const t0 = performance.now();
    const before = S.tracks.length;
    await lifeIteration(p, LIFE.done);
    LIFE.iterMs.push(+(performance.now() - t0).toFixed(1));
    LIFE.done++;
    LIFE.created += S.tracks.length - before;
    // The harness itself must not be what keeps ended tracks alive: drop ended tracks from the registry between
    // iterations (counted in LIFE.created). "library-retain" keeps every track, the behavior of the first full run.
    if (p.lifeVariant !== 'library-retain') S.tracks = S.tracks.filter((t) => t.readyState === 'live');
  }
  const ms = LIFE.iterMs.splice(0);
  return {
    done: LIFE.done,
    iterMs: ms,
    failures: LIFE.failures.slice(0, 20),
    failureCount: LIFE.failures.length,
    liveTracks: liveTracks(),
    tracksCreated: p.lifeVariant === 'library-retain' ? S.tracks.length : LIFE.created,
    gumCalls: S.gumCalls,
    videosInDom: videosInDom(),
    timersLive: S.timers.live.size,
    perfMemory: performance.memory ? { used: performance.memory.usedJSHeapSize, total: performance.memory.totalJSHeapSize } : null,
    domNodes: document.getElementsByTagName('*').length,
  };
}

// ---- suspension / resumption ----
const K = { video: null, ac: null, result: null, events: [], reads: [] };
function k1Begin(p) {
  K.events.length = 0; K.reads.length = 0;
  for (const [target, names] of [[document, ['visibilitychange', 'freeze', 'resume']], [window, ['pagehide', 'pageshow', 'blur', 'focus']]]) {
    for (const n of names) target.addEventListener(n, (e) => K.events.push({ type: e.type, at: Math.round(performance.now()), vis: document.visibilityState, persisted: e.persisted }));
  }
  return beginScan(p, {
    text: p.y4mText,
    onText: () => false,
    intervalMs: 60,
    reader: { async read() { K.reads.push(Math.round(performance.now())); return null; } },
  }).then((s) => { K.video = s.video; K.ac = s.ac; K.result = s.result; return { live: liveTracks() }; });
}
function k1Snapshot() {
  return { now: Math.round(performance.now()), reads: K.reads.length, lastReadAt: K.reads.at(-1) ?? null, events: [...K.events], live: liveTracks(), visibility: document.visibilityState, hidden: document.hidden, readyState: K.video?.readyState, paused: K.video?.paused };
}
async function k1Emulate() {
  const before = K.reads.length;
  const def = (v) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => v === 'hidden' }); };
  def('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  await sleep(600);
  const during = K.reads.length - before;
  def('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  await sleep(600);
  delete document.visibilityState; delete document.hidden;
  return { readsWhileEmulatedHidden: during, readsAfterEmulatedShow: K.reads.length - before - during, live: liveTracks() };
}
async function k1End() {
  const t0 = performance.now();
  K.ac.abort();
  const res = await K.result;
  const ms = +(performance.now() - t0).toFixed(1);
  const out = { settleMs: ms, ok: res.ok === true, live: liveTracks(), srcObjectNull: K.video.srcObject === null, errCode: res.err?.code };
  dropVideo(K.video);
  return out;
}

// ---- multipart over a virtual screen (canvas substitute for the camera) ----
async function multipart(p) {
  const t = newT();
  const bytes = p.bytes;
  const payload = detBytes(bytes);
  const chunks = encodeMultipart(payload);
  const fps = p.displayFps;
  const maxLen = Math.max(...chunks.map((c) => c.length));
  const asm = new Assembler({ maxAgeMs: 10 * 60 * 1000 });
  useSource({ ...p, camera: 'none', frameMs: 1000 / fps, ecc: 'L', fps: Math.max(10, fps * 4) }, 'canvas', chunks);
  const video = makeVideo();
  const ac = new AbortController();
  await Camera.startCamera(video, md(), startOpts({ signal: ac.signal }));
  const reader = await Readers.createDefaultReader();
  const seenTexts = new Set();
  let addErrors = 0; let result = null; let reads = 0;
  const t0 = performance.now();
  const timeout = raw.setTimeout(() => ac.abort(), p.timeoutMs);
  await Camera.scanFromVideo(video, (text) => {
    seenTexts.add(text);
    try {
      const r = asm.add(text);
      if (r.complete) { result = r; return true; }
    } catch { addErrors++; }
    return false;
  }, { signal: ac.signal, reader: { async read(v) { reads++; return reader.read(v); } }, intervalMs: 20 });
  raw.clearTimeout(timeout);
  const ms = Math.round(performance.now() - t0);
  Object.assign(t.data, { bytes, chunks: chunks.length, maxChunkChars: maxLen, displayFps: fps, durationMs: ms, distinctTexts: seenTexts.size, reads, addErrors, completed: result !== null });
  t.ok(result !== null, `all ${chunks.length} parts received within ${p.timeoutMs} ms`);
  if (result !== null) {
    t.eq(result.payload?.length, bytes, 'payload length');
    t.ok(result.payload !== undefined && result.payload.every((b, i) => b === payload[i]), 'payload bytes identical (session id re-verified by the assembler)');
  }
  t.eq(addErrors, 0, 'no assembler errors from decoded frames');
  t.eq(liveTracks(), 0, 'no live tracks');
  t.eq(video.srcObject, null, 'video detached');
  dropVideo(video);
  return t.done(`${bytes / 1024} KiB / ${chunks.length} parts at ${fps} display fps through canvas.captureStream (SUBSTITUTE for a camera) and jsQR/native reader: ${result !== null ? `assembled in ${(ms / 1000).toFixed(1)} s` : 'NOT assembled'}.`);
}

// ---------- API ----------
async function env() {
  const bd = typeof globalThis.BarcodeDetector === 'function';
  let formats = null;
  if (bd) { try { formats = await globalThis.BarcodeDetector.getSupportedFormats(); } catch { formats = null; } }
  return {
    userAgent: navigator.userAgent,
    origin: location.origin,
    isSecureContext: window.isSecureContext,
    hasMediaDevices: Boolean(navigator.mediaDevices),
    hasGetUserMedia: typeof navigator.mediaDevices?.getUserMedia === 'function',
    barcodeDetector: bd,
    barcodeFormats: formats,
    createImageBitmap: typeof createImageBitmap === 'function',
    captureStream: typeof HTMLCanvasElement.prototype.captureStream === 'function',
    performanceMemory: Boolean(performance.memory),
    importMap: typeof HTMLScriptElement.supports === 'function' ? HTMLScriptElement.supports('importmap') : 'unknown',
  };
}

window.QA = {
  ready: true,
  env,
  installGum,
  state: () => ({ gumCalls: S.gumCalls, live: liveTracks(), tracks: S.tracks.length, videos: videosInDom(), pageErrors: [...S.pageErrors], timersLive: S.timers.live.size }),
  async run(id, p) {
    const fn = CHECKS[id];
    if (fn === undefined) return { status: 'fail', notes: `unknown check ${id}`, fidelity: 'real', failures: ['unknown check'], assertions: 0, data: {} };
    const t = newT();
    try {
      return await fn(p, t);
    } catch (e) {
      return { status: 'fail', notes: `check threw ${e?.name}: ${String(e?.message).slice(0, 200)}`, fidelity: t.fid(), failures: [`exception ${e?.name}: ${String(e?.message).slice(0, 200)}${e instanceof QrExchangeError ? ` (code ${e.code})` : ''}`], assertions: 0, data: t.data };
    }
  },
  checkIds: () => Object.keys(CHECKS),
  lifeChunk,
  k1Begin, k1Snapshot, k1Emulate, k1End,
  multipart: async (p) => { try { return await multipart(p); } catch (e) { return { status: 'fail', notes: `multipart threw ${e?.name}: ${String(e?.message).slice(0, 200)}`, fidelity: 'SUBSTITUTE', failures: [`exception ${e?.name}`], assertions: 0, data: {} }; } },
  async cameraProbe() {
    if (!navigator.mediaDevices?.getUserMedia) return { ok: false, error: 'no getUserMedia' };
    S.spec = { mode: 'native' };
    const v = makeVideo(); // attached before capture starts, like the real scanner (WebKit's mock device stalls otherwise)
    try {
      const stream = await Promise.race([navigator.mediaDevices.getUserMedia({ video: true, audio: false }), sleep(8000).then(() => { throw makeErr('HungError', 'getUserMedia pending 8 s'); })]);
      v.srcObject = stream;
      await Promise.race([v.play().catch(() => {}), sleep(4000)]);
      for (let i = 0; i < 50 && !(v.videoWidth > 0); i++) await sleep(60);
      const out = { ok: v.videoWidth > 0, tracks: stream.getTracks().length, width: v.videoWidth, height: v.videoHeight };
      if (!out.ok) out.error = 'stream attached but no frames within ~7 s';
      stream.getTracks().forEach((t) => t.stop());
      dropVideo(v);
      return out;
    } catch (e) {
      dropVideo(v);
      return { ok: false, error: `${e?.name}: ${String(e?.message).slice(0, 120)}` };
    }
  },
  async probeExternal() { try { await fetch('http://external-control.invalid/ping', { mode: 'no-cors' }); return 'fetched'; } catch (e) { return `blocked:${e?.name}`; } },
};
