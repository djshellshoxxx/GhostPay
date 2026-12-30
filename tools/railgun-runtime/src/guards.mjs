// Limits what code in the worker can reach. This is a second layer: the CSP of index.html is the boundary, and the
// self-check below proves that it is active before anything else runs. Only the CSP can stop import() of foreign code.
import { isRuntimePolicy } from './csp.mjs';
import { RuntimeError } from './protocol.mjs';

/** Never resolves (reserved top-level domain). The CSP must refuse it before any lookup. */
export const PROBE_URL = 'https://ghostpay-csp-check.invalid/';
const PROBE_TIMEOUT_MS = 2000;
const REMOVED = Object.freeze(['WebSocket', 'WebSocketStream', 'EventSource', 'WebTransport', 'importScripts', 'BroadcastChannel', 'SharedWorker',
  'RTCPeerConnection', 'caches', 'FontFace']);
const installed = new WeakSet();

/** Sets a fixed value on the object and on every prototype that has the name, so the original is not left behind. */
function lock(target, name, value) {
  for (let o = target; o !== null; o = Object.getPrototypeOf(o)) {
    if (o === target || Object.prototype.hasOwnProperty.call(o, name)) Object.defineProperty(o, name, { value, writable: false, configurable: false, enumerable: false });
  }
}

/**
 * Installs the guards on a worker scope. Must run before any SDK module is evaluated.
 * @returns {{fetch: typeof fetch, refused: () => number, workers: () => number, onRefused: (listener: () => void) => void}}
 *   `fetch` is the original, for the self-check only. The listener hears every refusal, also one from before it was set.
 */
export function installGuards(scope) {
  const { origin } = scope;
  if (installed.has(scope)) throw new RuntimeError('fatal', 'guards are installed already');
  if (typeof origin !== 'string' || !/^https?:\/\/[^/]+$/.test(origin)) throw new RuntimeError('fatal', 'the worker has no origin');
  installed.add(scope);
  let refused = 0;
  let workers = 0;
  let listener = null;
  const report = () => listener?.();
  /** Absolute url of the own origin as text. Everything else throws. */
  const allow = (input) => {
    const text = typeof input === 'string' ? input : input instanceof URL ? input.href : '';
    const url = URL.canParse(text) ? new URL(text) : null;
    if (url === null || url.origin !== origin || !/^https?:$/.test(url.protocol) || url.username !== '' || url.password !== '') {
      refused += 1;
      report();
      throw new RuntimeError('egress-refused');
    }
    return url.href;
  };
  const rawFetch = scope.fetch.bind(scope);
  lock(scope, 'fetch', async (input, init) => rawFetch(allow(input), { ...init, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' }));
  if (scope.XMLHttpRequest !== undefined) {
    const proto = scope.XMLHttpRequest.prototype;
    const { open } = proto;
    lock(proto, 'open', function guardedOpen(method, url, ...rest) { return open.call(this, method, allow(url), ...rest); });
  }
  for (const name of REMOVED) if (name in scope) lock(scope, name, undefined);
  if (scope.navigator !== undefined && 'sendBeacon' in scope.navigator) lock(scope.navigator, 'sendBeacon', undefined);
  lock(scope, 'Worker', class {
    constructor() {
      workers += 1;
      report();
      throw new RuntimeError('egress-refused', 'nested worker');
    }
  });
  return Object.freeze({ fetch: rawFetch, refused: () => refused, workers: () => workers,
    onRefused: (fn) => {
      listener = fn;
      if (refused + workers > 0) report();
    } });
}

/**
 * Passes only when the browser refuses `eval` and reports an enforced `connect-src` violation for the probe address,
 * by a policy with exactly the agreed text. A plain network error is not enough: it also happens without any policy.
 */
export async function selfCheck(scope, guards, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const fail = (why) => new RuntimeError('csp-not-enforced', why);
  let ran = true;
  try {
    const indirect = scope.eval;
    indirect('1+1');
  } catch {
    ran = false;
  }
  if (ran) throw fail('eval runs');
  let timer;
  let onViolation;
  try {
    const violation = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(fail('no violation of the agreed policy')), timeoutMs);
      onViolation = (e) => {
        if (e.effectiveDirective === 'connect-src' && e.disposition === 'enforce' && `${String(e.blockedURI).replace(/\/$/, '')}/` === PROBE_URL && isRuntimePolicy(e.originalPolicy)) resolve();
      };
      scope.addEventListener('securitypolicyviolation', onViolation);
    });
    const request = guards.fetch(PROBE_URL, { mode: 'no-cors', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' })
      .then(() => { throw fail('the probe request went out'); }, () => {});
    await Promise.all([violation, request]);
  } finally {
    clearTimeout(timer);
    scope.removeEventListener('securitypolicyviolation', onViolation);
  }
}
