// Shared build-time scan for the standalone offline GhostPay tools (offline recovery utility, payment journal reader).
// Both are single HTML files that must stay offline and storage-free. A bundled dependency that starts reaching for
// the network, browser storage or a worker would otherwise be embedded silently. The scan is deliberately strict:
// a hit on a lookalike (for example a property named `fetch`) fails the build and must be reviewed, never allowed.
// Dependency free by design: the tools are built from a clean checkout and this file adds no package.

// Identifier boundaries instead of \b so `$fetch` and `_fetch` are not mistaken for the API, while `x.fetch` still is.
const word = (name) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`);

export const OFFLINE_BUNDLE_RULES = Object.freeze([
  ['fetch', word('fetch')],
  ['XMLHttpRequest', word('XMLHttpRequest')],
  ['WebSocket', word('WebSocket')],
  ['EventSource', word('EventSource')],
  ['sendBeacon', word('sendBeacon')],
  ['importScripts', word('importScripts')],
  ['Worker', word('Worker')],
  ['SharedWorker', word('SharedWorker')],
  ['serviceWorker', word('serviceWorker')],
  ['RTCPeerConnection', word('RTCPeerConnection')],
  ['WebTransport', word('WebTransport')],
  ['BroadcastChannel', word('BroadcastChannel')],
  ['localStorage', word('localStorage')],
  ['sessionStorage', word('sessionStorage')],
  ['indexedDB', word('indexedDB')],
  ['caches', word('caches')],
  // Match both dot and bracket reads, including ES2022 optional chaining.
  ['document.cookie', /(?<![\w$])document\s*(?:(?:\.|\?\.)\s*cookie(?![\w$])|(?:\?\.\s*)?\[\s*(['"`])cookie\1\s*\])/],
  // A dynamic import() call. A `.import(` method or a longer identifier ending in `import` is not one.
  ['dynamic import(', /(?<![\w$.])import\s*\(/],
  // Any absolute network URL, case-insensitive and without a boundary so nothing can hide behind a prefix.
  ['external URL', /https?:\/\/|wss?:\/\//i],
  // Would end the inline script element early.
  ['</script', /<\/script/i],
].map(([name, pattern]) => Object.freeze({ name, pattern })));

/**
 * Throws when the final inline script uses a forbidden network, storage or worker API, a dynamic import, an absolute
 * network URL or a sequence that could close its script element. The message names only the label and the APIs,
 * never any bundle text.
 * @param {string} code The exact script text that is embedded in the HTML.
 * @param {string} label What is being scanned, for the error message.
 */
export function assertOfflineBundle(code, label) {
  if (typeof code !== 'string') throw new TypeError('assertOfflineBundle: code must be a string');
  if (typeof label !== 'string' || label === '') throw new TypeError('assertOfflineBundle: label must be a non-empty string');
  const hits = OFFLINE_BUNDLE_RULES.filter((rule) => rule.pattern.test(code)).map((rule) => rule.name);
  if (hits.length > 0) {
    throw new Error(`Refusing build: ${label} references forbidden offline APIs or content: ${hits.join(', ')}`);
  }
}
