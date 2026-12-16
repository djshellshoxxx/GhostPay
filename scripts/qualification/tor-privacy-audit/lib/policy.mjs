// Reviewed allowlists for the static detectors. Everything not listed here is a finding. Each entry carries the reason
// it is acceptable, so a reviewer who adds one must write that reason down. Counts are upper bounds: a new use of an
// allowed API fails the audit until a reviewer raises the bound and says why.
//
// Provenance of the baseline: lean Pages artifact of main d428dff (see docs/qualification/tor/PRIVACY_SECURITY_AUDIT.md).

/** Third-party hosts that may appear as text inside shipped JavaScript. None of them is fetched by the app. */
export const JS_ORIGIN_LITERALS = Object.freeze({
  'www.w3.org': 'XML namespace identifiers (SVG, XLink, MathML, XML) used by React DOM to create elements; never requested.',
  'react.dev': 'React production error decoder URL printed inside an error message text; never requested by the app.',
  'viem.sh': 'documentation link inside a viem error message text; never requested by the app.',
  '4byte.sourcify.dev': 'viem error hint text (`?q=<selector>`); never requested by the app.',
});

/** Hosts a user can navigate to by clicking an anchor in the static pages. Navigation discloses the visit to that host. */
export const HTML_NAV_HOSTS = Object.freeze({
  'github.com': 'project, SECURITY.md, THIRD_PARTY.md, docs link, jsQR and qrcode-generator links',
  'eips.ethereum.org': 'EIP-5564 and EIP-6538 references',
  'bitcoin.org': 'Bitcoin reference',
  'paulmillr.com': 'noble libraries reference',
  'viem.sh': 'viem reference',
  'react.dev': 'React reference',
  'djshellshoxxx.github.io': 'Circuit Drift Labs pages (same github.io origin family as the app mirror)',
});

/**
 * A reviewed per-source allowance on top of an `allow` rule's baseline `max`. The baseline is what the main-equivalent
 * artifact uses, so a new read on main-equivalent still fails. `add` more uses are accepted only when `marker` appears as
 * an exact string literal (a comment, an identifier or a longer literal does not count) in a JavaScript file that also
 * contains the rule's own hits. The marker is a reviewer tripwire, not authentication: someone who plants both a read and
 * the marker string passes this check, so a new marker needs a written reason and a reviewer, like a raised bound.
 */
const READBACK_CHECK = Object.freeze({
  add: 1,
  marker: 'READBACK_UNRELIABLE',
  source: 'packages/qr-exchange/src/readers.ts (readbackIsFaithful; error code READBACK_UNRELIABLE thrown only by the opt-in readback check)',
  why: 'synthetic readback fidelity check in qr-exchange readers.ts, runs only after a user-chosen image produced no QR, touches no user pixels',
});

/**
 * Browser APIs by policy. `forbid`: no use in shipped code (finding if present). `allow`: used for a stated local
 * purpose, count bounded. Patterns run on code with literals blanked, so help text that names an API never matches.
 */
export const API_POLICY = Object.freeze([
  // Fingerprinting surface the app has no reason to read.
  { id: 'navigator.userAgent', policy: 'forbid', re: /\buserAgent\b/g },
  { id: 'navigator.userAgentData', policy: 'forbid', re: /\buserAgentData\b/g },
  { id: 'navigator.appVersion', policy: 'forbid', re: /\bnavigator\s*\??\.\s*(?:appVersion|appName|appCodeName|product|productSub|vendorSub|buildID|oscpu)\b/g },
  { id: 'navigator.platform', policy: 'forbid', re: /\bnavigator\s*\??\.\s*(?:platform|vendor)\b/g },
  { id: 'navigator.hardwareConcurrency', policy: 'forbid', re: /\bhardwareConcurrency\b/g },
  { id: 'navigator.deviceMemory', policy: 'forbid', re: /\bdeviceMemory\b/g },
  { id: 'navigator.plugins', policy: 'forbid', re: /\b(?:plugins|mimeTypes)\b(?=\s*[.[;,)\]}])/g },
  { id: 'navigator.maxTouchPoints', policy: 'forbid', re: /\bmaxTouchPoints\b/g },
  { id: 'navigator.doNotTrack', policy: 'forbid', re: /\b(?:doNotTrack|globalPrivacyControl)\b/g },
  { id: 'navigator.webdriver', policy: 'forbid', re: /\bnavigator\s*\??\.\s*webdriver\b/g },
  { id: 'navigator.getBattery', policy: 'forbid', re: /\bgetBattery\b/g },
  { id: 'device APIs (bluetooth, usb, hid, serial, geolocation, xr, gpu)', policy: 'forbid', re: /\bnavigator\s*\??\.\s*(?:bluetooth|usb|hid|serial|geolocation|xr|gpu|ink|keyboard|presentation|credentials|share|contacts)\b/g },
  { id: 'screen metrics', policy: 'forbid', re: /\b(?:window\s*\.\s*)?screen\s*\??\.\s*(?:width|height|availWidth|availHeight|availLeft|availTop|colorDepth|pixelDepth|orientation)\b/g },
  { id: 'window.screenX/Y, outerWidth, outerHeight', policy: 'forbid', re: /\b(?:window|self|globalThis)\s*\??\.\s*(?:screenX|screenY|screenLeft|screenTop|outerWidth|outerHeight)\b/g },
  { id: 'Date.getTimezoneOffset', policy: 'forbid', re: /\bgetTimezoneOffset\b/g },
  { id: 'Intl resolvedOptions / timeZone', policy: 'forbid', re: /\b(?:resolvedOptions|timeZoneName|supportedValuesOf)\b/g },
  { id: 'canvas readback (toDataURL, toBlob, captureStream)', policy: 'forbid', re: /\b(?:toDataURL|toBlob|convertToBlob|captureStream)\b/g },
  { id: 'WebGL', policy: 'forbid', re: /\b(?:WebGLRenderingContext|WebGL2RenderingContext|webgl2?|experimental-webgl|getSupportedExtensions|WEBGL_debug_renderer_info)\b/g },
  { id: 'AudioContext', policy: 'forbid', re: /\b(?:AudioContext|OfflineAudioContext|webkitAudioContext|createOscillator|createAnalyser)\b/g },
  { id: 'font probing (measureText, FontFace, document.fonts, queryLocalFonts)', policy: 'forbid', re: /\b(?:measureText|FontFace|queryLocalFonts)\b|\bdocument\s*\.\s*fonts\b/g },
  { id: 'RTCPeerConnection / WebRTC', policy: 'forbid', re: /\b(?:RTCPeerConnection|webkitRTCPeerConnection|RTCDataChannel|RTCSessionDescription)\b/g },
  // Transport and background channels the app does not use.
  { id: 'navigator.sendBeacon', policy: 'forbid', re: /\bsendBeacon\b/g },
  { id: 'XMLHttpRequest', policy: 'forbid', re: /\bXMLHttpRequest\b/g },
  { id: 'WebSocket', policy: 'forbid', re: /\bWebSocket(?:Stream)?\b/g },
  { id: 'EventSource', policy: 'forbid', re: /\bEventSource\b/g },
  { id: 'service worker / importScripts / SharedWorker', policy: 'forbid', re: /\b(?:serviceWorker|ServiceWorkerRegistration|importScripts|SharedWorker|registerProtocolHandler|PushManager|BackgroundFetchManager|PeriodicSyncManager)\b/g },
  { id: 'WebAssembly', policy: 'forbid', re: /\bWebAssembly\b/g },
  { id: 'SharedArrayBuffer / Atomics', policy: 'forbid', re: /\b(?:SharedArrayBuffer|Atomics)\b/g },
  { id: 'Notification', policy: 'forbid', re: /\bNotification\b/g },
  { id: 'cookies', policy: 'forbid', re: /\bdocument\s*\.\s*cookie\b|\bcookieStore\b/g },
  { id: 'persistent storage grants', policy: 'forbid', re: /\bstorage\s*\??\.\s*(?:persist|persisted|estimate|getDirectory)\b/g },
  { id: 'indexedDB.databases() enumeration', policy: 'forbid', re: /\bindexedDB\s*\??\.\s*databases\b/g },
  { id: 'window.open / opener control', policy: 'forbid', re: /\b(?:window|self|globalThis)\s*\??\.\s*open\s*\(|\b(?:window|self|globalThis)\s*\??\.\s*opener\b/g },
  { id: 'document.referrer', policy: 'forbid', re: /\bdocument\s*\??\.\s*referrer\b/g },
  { id: 'location.search / URLSearchParams', policy: 'forbid', re: /\blocation\s*\??\.\s*search\b|\bURLSearchParams\b/g },
  { id: 'window.name channel', policy: 'forbid', re: /\b(?:window|self|globalThis)\s*\.\s*name\s*=(?!=)/g },
  { id: 'cross-window postMessage', policy: 'forbid', re: /\b(?:parent|top|opener|frames|contentWindow|source|window)\s*\??\.\s*postMessage\s*\(/g },
  { id: 'iframe creation', policy: 'forbid', re: /createElement\(\s*[`"']i?frame[`"']/g, literalsToo: true },
  // Allowed reads with a local purpose and a bound.
  { id: 'navigator.wakeLock', policy: 'allow', max: 1, re: /\bnavigator\s*\??\.\s*wakeLock\b/g, why: 'keeps the screen on while a QR is shown; a request with no data, no permission prompt in Firefox' },
  { id: 'navigator.language(s)', policy: 'allow', max: 2, re: /\bnavigator\s*\??\.\s*languages?\b/g, why: 'i18n locale choice (apps/web/src/i18n/context.tsx); not transmitted' },
  { id: 'canvas 2d getContext', policy: 'allow', max: 2, plus: [READBACK_CHECK], re: /\.getContext\s*\(/g, why: 'QR image decode (packages/qr-exchange readers.ts); no readback beyond getImageData for decode' },
  { id: 'canvas getImageData', policy: 'allow', max: 2, plus: [READBACK_CHECK], re: /\bgetImageData\b/g, why: 'QR decode of a user-selected image (readers.ts); TB randomises it, W1 added a truthful message' },
  { id: 'matchMedia', policy: 'allow', max: 5, re: /\bmatchMedia\b/g, why: 'prefers-reduced-motion and similar; reveals a local preference only to page script' },
  { id: 'devicePixelRatio / innerWidth / innerHeight', policy: 'allow', max: 8, re: /\b(?:devicePixelRatio|innerWidth|innerHeight)\b/g, why: 'React DOM and visibility checks; read locally, never sent' },
  { id: 'navigator.connection', policy: 'allow', max: 2, re: /\bnavigator\s*\??\.\s*connection\b/g, why: 'React DOM estimateBandwidth (Suspense throttling); guarded, local only' },
  { id: 'enumerateDevices / getUserMedia', policy: 'allow', max: 4, re: /\b(?:enumerateDevices|getUserMedia)\b/g, why: 'camera QR scan after an explicit user action; navigator.mediaDevices is undefined in Tor Browser' },
  { id: 'navigator.clipboard', policy: 'allow', max: 60, re: /\bnavigator\s*\??\.\s*clipboard\b/g, why: 'explicit copy actions and clipboard auto-clear; content never sent' },
  { id: 'toLocaleString family', policy: 'allow', max: 6, re: /\btoLocale(?:String|DateString|TimeString|UpperCase|LowerCase)\b/g, why: 'number and date formatting in the UI language; locale only' },
  { id: 'Intl formatters', policy: 'allow', max: 16, re: /\bIntl\s*\.\s*(?:NumberFormat|DateTimeFormat|PluralRules|Locale|getCanonicalLocales|ListFormat|RelativeTimeFormat|Collator|Segmenter|DisplayNames)\b/g, why: 'formatting in the UI language; resolvedOptions() is forbidden above' },
]);

/** Storage names the lean artifact is allowed to contain, with how each is stored. Unlisted `ghostpay` names fail. */
export const STORAGE_NAMES = Object.freeze({
  // localStorage (persists in a normal profile; Tor Browser discards it on restart / New Identity)
  'ghostpay.settings.v1': { store: 'localStorage', sensitivity: 'plaintext, may hold RPC URL with a provider key and pinned signers' },
  'ghostpay.scanPrivacy.v1': { store: 'localStorage', sensitivity: 'plaintext, scan endpoints and transport choice' },
  'ghostpay.scanLanes.v1': { store: 'localStorage', sensitivity: 'plaintext, scan lane settings' },
  'ghostpay.locale': { store: 'localStorage', sensitivity: 'plaintext, language choice' },
  'ghostpay.wallet-attempts.v1': { store: 'localStorage', sensitivity: 'plaintext payment-attempt journal (payer account, invoice ids)' },
  'ghostpay.sweep-attempts.v1': { store: 'localStorage', sensitivity: 'plaintext sweep-attempt journal' },
  'ghostpay.app-lock.v1': { store: 'BroadcastChannel', sensitivity: 'lock signal, no payload' },
  'ghostpay.app-lock.signal.v1': { store: 'localStorage', sensitivity: 'lock signal timestamp' },
  'ghostpay.privacy-mode.v1': { store: 'localStorage', sensitivity: 'masking preference' },
  'ghostpay.invoice-preview-retention.v1': { store: 'localStorage', sensitivity: 'retention preference' },
  'ghostpay.proof-preview-retention.v1': { store: 'localStorage', sensitivity: 'retention preference' },
  'ghostpay.reconciliation.records.v1': { store: 'localStorage', sensitivity: 'legacy plaintext ledger (migrated to the encrypted vault)' },
  'ghostpay.reconciliation.enabled.v1': { store: 'localStorage', sensitivity: 'preference' },
  'ghostpay.destination-review.v1': { store: 'sessionStorage', sensitivity: 'review state for the open tab' },
  'ghostpay.invoice-draft.v3.': { store: 'sessionStorage', sensitivity: 'invoice draft slots, encrypted with a session key (v3) or legacy plaintext (v2)' },
  'ghostpay.invoice-draft.v2.': { store: 'sessionStorage', sensitivity: 'legacy invoice draft slot, plaintext' },
  'ghostpay.scan.checkpoint.v4.': { store: 'localStorage', sensitivity: 'scan checkpoint keyed by an HKDF of the viewing key' },
  'ghostpay.scan.checkpoint.v3.': { store: 'localStorage', sensitivity: 'legacy scan checkpoint' },
  'ghostpay.scan.checkpoint.v2.': { store: 'localStorage', sensitivity: 'legacy scan checkpoint' },
  'ghostpay.scan.checkpoint.v1.': { store: 'localStorage', sensitivity: 'legacy scan checkpoint' },
  // IndexedDB databases
  'ghostpay-encrypted-seller-vault': { store: 'IndexedDB', sensitivity: 'passphrase-encrypted seller keys' },
  'ghostpay-reconciliation-encrypted': { store: 'IndexedDB', sensitivity: 'encrypted reconciliation vault' },
  'ghostpay-tags': { store: 'IndexedDB', sensitivity: 'address tags (plaintext labels)' },
  'ghostpay-wallet-attempt-journal': { store: 'IndexedDB', sensitivity: 'payment-attempt journal snapshot (plaintext)' },
  // Web Locks and broadcast names (same-origin coordination, no payload secrets)
  'ghostpay:durable-wallet-attempts:v1': { store: 'WebLocks', sensitivity: 'lock name' },
  'ghostpay:wallet-attempts': { store: 'BroadcastChannel', sensitivity: 'change notification' },
  'ghostpay:reconciliation-vault-change': { store: 'BroadcastChannel', sensitivity: 'change notification' },
  'ghostpay:reconciliation-invalidation': { store: 'BroadcastChannel', sensitivity: 'change notification' },
  'ghostpay:reconciliation-ledger-change': { store: 'BroadcastChannel', sensitivity: 'change notification' },
  'ghostpay:invoice-preview-retention': { store: 'BroadcastChannel', sensitivity: 'change notification' },
  'ghostpay:proof-preview-retention': { store: 'BroadcastChannel', sensitivity: 'change notification' },
  'ghostpay-capability-probe': { store: 'WebLocks', sensitivity: 'probe name, removed after the check' },
  'ghostpay-tag-profile-ok': { store: 'IndexedDB', sensitivity: 'probe record' },
});

/**
 * Names that belong to a branch's own feature and are not in the base inventory. Each is accepted only when the repository
 * inventory (lib/inventory.mjs) carries `row` and lists the name in `list`, so the artifact and the inventory cannot drift:
 * on a tree without the row (the W5 base, main) the name is an unclassified finding. `store` is null for a form-field
 * name, which is an input name and never a storage key.
 *
 * W2 journal backup (branch tor/w2-journal-backup, apps/web/src/lib/journalBackup/marker.ts and
 * apps/web/src/components/JournalBackup.tsx). The marker and the acknowledgement are unauthenticated interface state.
 */
export const INVENTORY_BACKED_NAMES = Object.freeze({
  'ghostpay.journal-backup.v1': { row: 'journal-backup-state', list: 'storageNames', store: 'localStorage', sensitivity: 'last checked journal backup: fingerprint and counts, unauthenticated interface state (any same-origin script can write it)' },
  'ghostpay.journal-backup.ack.v1': { row: 'journal-backup-state', list: 'storageNames', store: 'sessionStorage', sensitivity: 'missing-backup acknowledgement with its time, unauthenticated interface state' },
  'ghostpay-journal-backup-export': { row: 'journal-backup-state', list: 'formFieldNames', store: null, sensitivity: 'passphrase input name of the backup export form; never a storage key' },
  'ghostpay-journal-backup-restore': { row: 'journal-backup-state', list: 'formFieldNames', store: null, sensitivity: 'passphrase input name of the backup restore form; never a storage key' },
});

/**
 * Literals that start with `ghostpay` but are not storage names: download file names, element ids, wire-format and AAD
 * domain strings. A literal that matches neither STORAGE_NAMES nor one of these is a new name that needs a decision.
 */
export const NON_STORAGE_LITERALS = Object.freeze([
  /^ghostpay-[a-z0-9-]+\.(?:json|txt|svg|gpa|gpr\.json|png)$/, // download file names
  /^ghostpay-(?:export|step-up|vault|verify|stealth|payment-request|invoice|proof|shareable|bearer|device|caution|secret|local)-?[a-z0-9-]*$/,
  /^ghostpay-(?:app-lock|reconciliation|public-meta|seller-public|settings|keystore|receipt|receipts|policy-record|tags)$/,
  /^ghostpay-$/, // id prefix
  /^GhostPay[.:]/, // AAD / domain-separation strings and message prefixes
]);

/** Analytics, telemetry and error-reporting products. Matched on the whole file text, case-insensitive. */
export const TELEMETRY_VENDORS = Object.freeze([
  'googletagmanager', 'google-analytics', 'googleadservices', 'doubleclick\\.net', 'gtag\\(', 'ga\\(\\s*[\'"`]create', 'analytics\\.js',
  'segment\\.(?:io|com)', 'cdn\\.segment', 'mixpanel', 'amplitude\\.com', 'api\\.amplitude', 'sentry\\.io', '\\bSentry\\s*\\.', '@sentry',
  'bugsnag', 'rollbar', 'datadoghq', 'DD_RUM', 'newrelic', 'nr-data\\.net', 'hotjar', 'fullstory', 'logrocket', 'clarity\\.ms',
  'plausible\\.io', 'matomo', 'piwik', 'posthog', 'cloudflareinsights', 'beacon\\.min\\.js', '_vercel/insights', 'speed-insights',
  '\\bfbq\\(', 'connect\\.facebook\\.net', 'intercom', 'hubspot', 'crisp\\.chat', 'mouseflow', 'heap-?analytics', 'trackjs', 'raygun',
  'honeybadger', 'airbrake', 'appsignal', 'elastic-apm', 'opentelemetry', 'otlp', 'statcounter', 'umami\\.is', 'goatcounter',
]);

/** Query-string names that would put a secret into a URL (flagged in links and string literals). */
export const SECRET_QUERY_NAMES = Object.freeze([
  'key', 'apikey', 'api_key', 'api-key', 'token', 'access_token', 'secret', 'password', 'passphrase', 'seed', 'mnemonic',
  'privatekey', 'private_key', 'private-key', 'auth', 'signature', 'sig', 'session', 'sid', 'code',
]);

/** File names and extensions the artifact must not contain. */
export const FORBIDDEN_FILES = Object.freeze({
  extensions: ['.map', '.wasm', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.webmanifest', '.pem', '.key', '.env', '.sh', '.php', '.exe', '.zip', '.gz', '.tar'],
  names: [/^sw[.-]/i, /service-?worker/i, /^workbox/i, /^manifest\.json$/i, /^browserconfig\.xml$/i, /^robots\.txt$/i, /^sitemap/i, /^crossdomain\.xml$/i, /^\.env/i, /^\.git/i],
});

/** Reviewed shape of build-info.json (no timestamps, host names, user or path data). */
export const BUILD_INFO_KEYS = Object.freeze(['app', 'commit', 'manifestsSha256', 'pagesOrigin']);

/** 32-byte hex constants that are public by construction (curve parameters, event topic, SHA-256 known-answer test). */
export const PUBLIC_HEX64 = Object.freeze({
  'fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f': 'secp256k1 field prime',
  'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141': 'secp256k1 group order',
  '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798': 'secp256k1 generator x',
  '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8': 'secp256k1 generator y',
  '7ae96a2b657c07106e64479eac3434e99cf0497512f58995c1396c28719501ee': 'secp256k1 curve constant',
  'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef': 'ERC-20 Transfer(address,address,uint256) topic0',
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad': 'SHA-256("abc") known-answer test (browser self-check)',
});
