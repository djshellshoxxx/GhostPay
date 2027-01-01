// Test page: the app side of the host handshake and a bare client of protocol v1, one instance for each frame.
// It keeps every message, so that a test can look at what crossed the port.
const P = 'ghostpay.railgun-runtime';
const HOST_P = `${P}.host`;
const LOCK = 'ghostpay.railgun.v1.engine';
const hex = (b) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16)).buffer;
const runs = new Map();

/** Starts one runtime frame. Resolves to `started`, or to the refusal code. */
async function start(name, { src = '/railgun-runtime/index.html', manifestSha256 } = {}) {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.title = 'RAILGUN runtime';
  const epoch = hex(crypto.getRandomValues(new Uint8Array(16)));
  const { port1, port2 } = new MessageChannel();
  const run = { frame, epoch, port: port1, id: 0, calls: new Map(), log: [], fatal: null, host: [] };
  const pin = manifestSha256 ?? hex(await crypto.subtle.digest('SHA-256', await (await fetch('/railgun-runtime/manifest.json')).arrayBuffer()));
  const outcome = new Promise((resolve) => {
    run.listener = ({ source, origin, data }) => {
      if (source !== frame.contentWindow || origin !== location.origin || data?.p !== HOST_P) return;
      run.host.push(data.t);
      if (data.t === 'host-ready') frame.contentWindow.postMessage({ p: HOST_P, v: 1, t: 'start', epoch, manifestSha256: pin }, location.origin, [port2]);
      if (data.t === 'started') resolve('started');
      if (data.t === 'refused') resolve(data.code);
    };
    addEventListener('message', run.listener);
  });
  port1.onmessage = ({ data }) => {
    run.log.push(data);
    if (data.t === 'fatal') run.fatal = data.code;
    const call = run.calls.get(data.id);
    if (data.t === 'evt') call?.events.push(data.n);
    if (data.t === 'res' && call !== undefined) {
      run.calls.delete(data.id);
      call.resolve({ ...(data.ok ? { ok: true, value: data.value } : { ok: false, code: data.code }), events: call.events, ms: Math.round(performance.now() - call.at) });
    }
  };
  frame.src = src;
  document.body.append(frame);
  runs.set(name, run);
  return outcome;
}

/** `$hex` and `$text` in the arguments become buffers. Buffers in the answer come back as text. */
const encode = (args) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v?.$hex !== undefined ? unhex(v.$hex) : v?.$text !== undefined ? new TextEncoder().encode(v.$text).buffer : v]));
const decode = (v) => (v?.mnemonic instanceof ArrayBuffer ? { ...v, mnemonic: new TextDecoder().decode(v.mnemonic) } : v);
function send(name, op, args = {}) {
  const run = runs.get(name);
  run.id += 1;
  const id = run.id;
  const wire = encode(args);
  const buffers = Object.values(wire).filter((v) => v instanceof ArrayBuffer);
  const answer = new Promise((resolve) => { run.calls.set(id, { resolve, events: [], at: performance.now() }); });
  run.port.postMessage({ p: P, v: 1, epoch: run.epoch, id, t: 'req', op, args: wire }, buffers);
  return { id, answer };
}
const lockFree = () => navigator.locks.request(LOCK, { ifAvailable: true }, (l) => l !== null);

window.rg = {
  start,
  async call(name, op, args) {
    const r = await send(name, op, args).answer;
    return r.ok ? { ...r, value: decode(r.value) } : r;
  },
  /** Sends without waiting. */
  post(name, op, args) { void send(name, op, args); },
  /** Number of events of the latest call, to act in the middle of it. */
  events: (name) => runs.get(name).log.filter((m) => m.t === 'evt').length,
  fatal: (name) => runs.get(name).fatal,
  log: (name) => runs.get(name).log.map((m) => (m.value?.mnemonic instanceof ArrayBuffer ? { ...m, value: { ...m.value, mnemonic: '[seed]' } } : m)),
  lockFree,
  /** Ends the worker as the app does, then waits for the lock. Returns the times in ms. */
  async terminate(name, { waitForLock = true } = {}) {
    const run = runs.get(name);
    const at = performance.now();
    run.frame.contentWindow.postMessage({ p: HOST_P, v: 1, t: 'terminate', epoch: run.epoch }, location.origin);
    while (!run.host.includes('terminated')) await new Promise((r) => { setTimeout(r, 5); });
    const terminated = performance.now() - at;
    while (waitForLock && !await lockFree()) {
      if (performance.now() - at > 10_000) throw new Error('the engine lock is still held');
      await new Promise((r) => { setTimeout(r, 20); });
    }
    const free = performance.now() - at;
    removeEventListener('message', run.listener);
    run.port.close();
    run.frame.remove();
    runs.delete(name);
    return { terminated: Math.round(terminated), free: Math.round(free) };
  },
};
document.documentElement.dataset.ready = '1';
