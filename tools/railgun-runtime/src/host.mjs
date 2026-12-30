// Runs in the hidden runtime frame. It checks the manifest and the worker file, starts one worker and hands it the
// message port of the app. It never sees a message of the runtime protocol.
import { parseManifest } from './manifest.mjs';

export const HOST_P = 'ghostpay.railgun-runtime.host';
const HOST_V = 1;
const EPOCH = /^[0-9a-f]{32}$/;
const HEX = /^[0-9a-f]{64}$/;
const START_TIMEOUT_MS = 30_000;

const isRecord = (v, ...want) => typeof v === 'object' && v !== null && Object.keys(v).sort().join() === want.sort().join();
const toHex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const toBase64 = (hex) => btoa(String.fromCharCode(...hex.match(/../g).map((x) => parseInt(x, 16))));
class Refusal extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** @param {{window: Window, fetch: typeof fetch, Worker: typeof Worker, URL: typeof URL, startTimeoutMs?: number}} env */
export function startHost({ window, fetch, Worker, URL, startTimeoutMs = START_TIMEOUT_MS }) {
  const { parent, location } = window;
  if (parent === window) return; // opened as a page of its own: nothing to do
  const base = new URL('.', location.href).href;
  const send = (t, more = {}) => parent.postMessage({ p: HOST_P, v: HOST_V, t, ...more }, location.origin);
  /** The one accepted start: {epoch, worker, ended}. */
  let run = null;
  let blocked = false;
  window.document.addEventListener('securitypolicyviolation', () => { blocked = true; });

  const load = async (name, sha256, code, options = {}) => {
    try {
      const r = await fetch(`${base}${name}`, { cache: 'no-store', credentials: 'omit', redirect: 'error', ...options });
      const bytes = await r.arrayBuffer();
      if (r.ok && toHex(await crypto.subtle.digest('SHA-256', bytes)) === sha256) return bytes;
    } catch {
      // refused below
    }
    throw new Refusal(code);
  };

  /** Resolves when the worker has taken the port. */
  const launch = (url, init, port) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Refusal('worker')), startTimeoutMs);
    const done = (settle, value) => {
      clearTimeout(timer);
      settle(value);
    };
    try {
      run.worker = new Worker(url, { type: 'module', name: 'ghostpay-railgun-runtime' });
      run.worker.onmessage = ({ data }) => { if (isRecord(data, 't') && data.t === 'ready') done(resolve); };
      run.worker.onerror = (e) => {
        e.preventDefault?.();
        done(reject, new Refusal(blocked ? 'csp' : 'worker'));
      };
      run.worker.postMessage({ ...init, port }, [port]);
    } catch {
      done(reject, new Refusal(blocked ? 'csp' : 'worker'));
    }
  });

  async function start({ epoch, manifestSha256 }, port) {
    run = { epoch, worker: null, ended: false };
    try {
      const text = new TextDecoder().decode(await load('manifest.json', manifestSha256, 'manifest'));
      let manifest;
      try {
        manifest = parseManifest(text);
      } catch {
        throw new Refusal('manifest');
      }
      const { file, sha256 } = manifest.worker;
      const bytes = await load(file, sha256, 'worker', { integrity: `sha256-${toBase64(sha256)}` });
      if (run.ended) return;
      const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
      try {
        await launch(url, { t: 'init', epoch, base, runtime: manifest.runtime, sdk: manifest.sdk, artifacts: manifest.artifacts }, port);
      } finally {
        URL.revokeObjectURL(url);
      }
      if (!run.ended) send('started', { epoch });
    } catch (e) {
      run.worker?.terminate();
      port.close();
      if (!run.ended) send('refused', { epoch, code: e instanceof Refusal ? e.code : 'worker' });
    }
  }

  window.addEventListener('message', ({ source, origin, data, ports }) => {
    if (source !== parent || origin !== location.origin || typeof data !== 'object' || data === null || data.p !== HOST_P || data.v !== HOST_V) return;
    if (isRecord(data, 'p', 'v', 't', 'epoch', 'manifestSha256') && data.t === 'start' && ports.length === 1) {
      if (typeof data.epoch !== 'string' || !EPOCH.test(data.epoch) || typeof data.manifestSha256 !== 'string' || !HEX.test(data.manifestSha256)) return;
      if (run === null) void start(data, ports[0]);
      else ports[0].close();
    } else if (isRecord(data, 'p', 'v', 't', 'epoch') && data.t === 'terminate' && run !== null && data.epoch === run.epoch) {
      run.ended = true;
      run.worker?.terminate();
      send('terminated', { epoch: run.epoch });
    }
  });
  send('host-ready');
}
