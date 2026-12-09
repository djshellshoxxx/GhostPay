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

/** app = first-party isolation key is this onion; browser = Tor Browser internal ("--unknown--"); other = anything else. */
export function classifySocks(rec, onions) {
  const key = rec.isolationKey ?? '';
  if (onions.some((o) => key === `${o}:0` || key.startsWith(`${o}:`))) return 'app';
  if (key.startsWith('--unknown--')) return 'browser-internal';
  return 'other';
}
/**
 * A connection is acceptable only when it is browser-internal or an app connection to the onion origin on port 80.
 * 'other' (another first-party key, e.g. an app-initiated top-level navigation or popup, or no key at all) fails closed.
 */
export const appViolation = (rec, onion) => {
  const c = classifySocks(rec, [onion]);
  return c !== 'browser-internal' && !(c === 'app' && rec.host === onion && rec.port === 80);
};

export const redact = (s, secrets) => secrets.reduce((acc, x) => (x ? acc.split(x).join('[redacted]') : acc), String(s));
export const trunc = (s, n = 300) => (String(s).length > n ? `${String(s).slice(0, n)}...` : String(s));
