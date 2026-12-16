// A synthetic, minimal, clean runtime capture with the same shape as lib/runtime.mjs produces. Used by the analysis
// unit tests: each test mutates a deep copy and expects a specific finding. Nothing here comes from a browser.
import { STEP_NAMES } from './runtime-analysis.mjs';

const emptyStorage = () => ({ local: [], session: [], idb: [], cookies: '', caches: [], serviceWorkers: 0 });
const call = (n, site = 'assets/index-X.js:1:1', detail = [], phases = ['load']) => ({ n, sites: [site], detail, phases });

export function cleanCapture(canaries) {
  const settings = JSON.stringify({ rpcUrls: { 11155111: `https://rpc.canary-audit.invalid/v2/${canaries.rpcKey}` }, theme: 'dark' });
  return {
    version: 'synthetic', siteOrigin: '(loopback)', scenario: 'full',
    requests: [
      { phase: 'load', method: 'GET', origin: 'http://127.0.0.1:1', path: '/GhostPay/', hasQuery: false, resourceType: 'document', navigation: true, offSite: false, referer: null, urlCanary: [], headerCanary: [], postCanary: [], postLength: 0, rpcMethods: [], outcome: 'continued' },
      { phase: 'settings-rpc', method: 'POST', origin: 'https://rpc.canary-audit.invalid', path: '/v2/KEY', hasQuery: false, resourceType: 'fetch', navigation: false, offSite: true, referer: null, urlCanary: ['rpcKey'], headerCanary: [], postCanary: [], postLength: 59, rpcMethods: ['eth_chainId'], outcome: 'fulfilled-rpc' },
      { phase: 'external-link', method: 'GET', origin: 'https://eips.ethereum.org', path: '/EIPS/eip-5564', hasQuery: false, resourceType: 'document', navigation: true, offSite: true, referer: null, urlCanary: [], headerCanary: [], postCanary: [], postLength: 0, rpcMethods: [], outcome: 'fulfilled-external-page' },
    ],
    console: [], pageErrors: [], websockets: [], popups: [], dialogs: [], downloads: [{ phase: 'keystore-download', name: 'ghostpay-keystore.json' }],
    urls: [
      { phase: 'open-invoice', where: 'after-step', hash: false, query: false, canary: [], titleCanary: [], nameCanary: [], windowName: false, referrer: false, iframes: 0 },
    ],
    steps: STEP_NAMES.map((name) => ({ name, ok: true })),
    hooks: {
      calls: {
        'navigator.languages': call(2), 'navigator.onLine': call(5), 'crypto.getRandomValues': call(3), 'subtle.digest': call(1),
        'storage.setItem': call(1, 'assets/index-X.js:2:2', [{ store: 'localStorage', key: 'ghostpay.settings.v1', len: 90, canary: ['rpcKey'] }], ['settings-rpc']),
        'new BroadcastChannel': call(1, 'assets/index-X.js:3:3', ['ghostpay.app-lock.v1']),
        'document.createElement': call(10, 'assets/index-X.js:4:4', ['div', 'button', 'link']),
        'port.postMessage': call(40, 'assets/index-X.js:5:5'),
        'document.referrer': { n: 3, sites: [], detail: [], phases: ['load'] }, // harness-only read, excluded
      },
      listeners: { 'window:storage': 2, 'window:hashchange': 1, 'document:visibilitychange': 3 },
      log: [], randoms: [],
    },
    storageAfterLoad: emptyStorage(),
    storageFinal: { ...emptyStorage(), local: [['ghostpay.settings.v1', settings]] },
    frame: { crossOriginFramed: true, rendered: true },
    externalLink: { requested: true, referer: null, origin: 'https://eips.ethereum.org' },
    identity: { a: emptyStorage(), b: emptyStorage(), offSiteA: 0, offSiteB: 0 },
    errorInjection: { requestsDuring: 0 },
    randoms: [],
  };
}

export const clone = (v) => JSON.parse(JSON.stringify(v));
