// Small shared helpers: synthetic v3 onion names, file waiting/hashing, SOCKS record classification, redaction.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(buf) { let bits = 0; let v = 0; let out = ''; for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(v << (5 - bits)) & 31]; return out; }

/** A syntactically valid v3 onion name for a synthetic 32-byte "public key" (filled with `seed`). No real service exists. */
export function syntheticOnion(seed) {
  const pub = Buffer.alloc(32, seed);
  const sum = createHash('sha3-256').update(Buffer.concat([Buffer.from('.onion checksum'), pub, Buffer.from([3])])).digest().subarray(0, 2);
  return `${base32(Buffer.concat([pub, sum, Buffer.from([3])]))}.onion`;
}
export const sha256File = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
export const sha256Text = (s) => createHash('sha256').update(s).digest('hex');

export function listFiles(dir) { return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.endsWith('.part')).sort() : []; }
/** Waits until a file not in `before` appears (and stops growing) in dir; returns its absolute path. */
export async function waitForNewFile(dir, before, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const fresh = listFiles(dir).filter((f) => !before.includes(f));
    if (fresh.length) { const p = path.join(dir, fresh[0]); const a = fs.statSync(p).size; await new Promise((r) => setTimeout(r, 400)); if (fs.statSync(p).size === a) return p; }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('no new download appeared');
}

/**
 * app = first-party isolation key is this origin host; browser-internal = Tor Browser internal ("--unknown--"); other = anything else.
 * opts.unkeyed (plain Firefox ESR has no isolation key; attribution is by destination only):
 *   - records to opts.appHosts are 'app';
 *   - with an empty key, a destination whose exact host:port was observed in the idle-browser baseline probe
 *     (opts.baselineDestinations: iterable of 'host:port') is 'browser-internal';
 *   - everything else is 'unattributed': it cannot be told apart from app traffic, so it is NEVER a PASS (appViolation fails closed).
 * DEPRECATED legacy option opts.internalHostPattern (broad domain regex, used by i2p-assess.mjs): a match with an empty key is
 * 'browser-internal' and a non-match is 'other'. Do not use it for new attribution; it hides app traffic to Google/Mozilla hosts.
 */
export function classifySocks(rec, onions, opts = {}) {
  const key = rec.isolationKey ?? '';
  if (opts.unkeyed) {
    if ((opts.appHosts ?? onions).includes(rec.host)) return 'app';
    if (opts.internalHostPattern) return key === '' && opts.internalHostPattern.test(rec.host) ? 'browser-internal' : 'other'; // deprecated path
    const base = opts.baselineDestinations instanceof Set ? opts.baselineDestinations : new Set(opts.baselineDestinations ?? []);
    if (key === '' && base.has(`${rec.host}:${rec.port}`)) return 'browser-internal';
    return 'unattributed';
  }
  if (onions.some((o) => key === `${o}:0` || key.startsWith(`${o}:`))) return 'app';
  if (key.startsWith('--unknown--')) return 'browser-internal';
  return 'other';
}
/**
 * A connection is acceptable only when it is browser-internal or an app connection to the origin host on its port (80 for the
 * onion origin, 443 for HTTPS, the static server port for http://localhost). 'other' (another first-party key, e.g. an
 * app-initiated top-level navigation or popup, or no key at all) fails closed.
 */
export const appViolation = (rec, onion, port = 80, opts = {}) => {
  const c = classifySocks(rec, [onion], opts);
  return c !== 'browser-internal' && !(c === 'app' && rec.host === onion && rec.port === port);
};

export const redact = (s, secrets) => secrets.reduce((acc, x) => (x ? acc.split(x).join('[redacted]') : acc), String(s));
export const trunc = (s, n = 300) => (String(s).length > n ? `${String(s).slice(0, n)}...` : String(s));

/**
 * DEPRECATED (QA-EVID-05): broad domain regex for Firefox background hosts. It classes any app request to Google/Mozilla hosts as
 * browser-internal, so it is no longer used by the Tor Browser / Firefox qualification run (exact idle-baseline host:port is used
 * instead, see classifySocks opts.baselineDestinations). Kept only because i2p-assess.mjs-style callers pass it as internalHostPattern.
 */
export const FIREFOX_INTERNAL_HOSTS = /(^|\.)(mozilla\.(com|org|net)|mozaws\.net|mozgcp\.net|firefox\.com|googleapis\.com|google\.com|gstatic\.com|digicert\.com|cloudflare-dns\.com|mozilla-ohttp\.fastly-edge\.com)$/;

/**
 * Key used to compare a strace finding with the idle-browser baseline: kind, port and (for IPv4) the /16 network, because CDN
 * addresses such as Fastly's rotate between launches while the browser-internal behaviour stays the same.
 */
export const straceBaselineKey = (f) => `${f.kind}|${f.port}|${/^\d+\.\d+\./.test(f.ip) ? f.ip.split('.').slice(0, 2).join('.') : f.ip}`;
