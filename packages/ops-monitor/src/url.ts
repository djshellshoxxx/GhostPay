import { BlockList, isIP } from 'node:net';
import { requireConfig } from './errors.js';

const DENIED = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  DENIED.addSubnet(network, bits, 'ipv4');
}
for (const [network, bits] of [
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  DENIED.addSubnet(network, bits, 'ipv6');
}
// Node's BlockList maps IPv4 checks against ::ffff:0:0/96; isolate it to IPv6 checks only.
const DENIED_V6_MAPPED = new BlockList();
DENIED_V6_MAPPED.addSubnet('::ffff:0:0', 96, 'ipv6');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const INTERNAL_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.intranet', '.corp', '.private', '.localdomain'];
const CONTROL_CHARS = /[\x00-\x1f\x7f]/; // eslint-disable-line no-control-regex

function normalizeCheckedHost(rawHostname: string, path: string): string {
  const raw = rawHostname.toLowerCase();
  requireConfig(raw !== '' && !raw.startsWith('.') && !raw.includes('..'), `${path}: invalid host`);
  let host = raw;
  while (host.endsWith('.')) host = host.slice(0, -1);
  requireConfig(host !== '', `${path}: empty host`);
  return host;
}

/** @internal Returns true only for public unicast IP addresses (IPv4-compat/mapped/SIIT/reserved IPv6 blocked via BlockList). */
export function isPublicIp(raw: string): boolean {
  let ip = raw.trim();
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const fam = isIP(ip);
  if (fam === 0) return false;
  if (fam === 6 && DENIED_V6_MAPPED.check(ip, 'ipv6')) return false;
  return !DENIED.check(ip, fam === 4 ? 'ipv4' : 'ipv6');
}

function assertPublicHost(host: string, path: string): void {
  const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(literal) !== 0 || /^[0-9.]+$/.test(literal) || /^0x/i.test(literal)) {
    requireConfig(isIP(literal) !== 0 && isPublicIp(literal), `${path}: non-public IP host rejected`);
    return;
  }
  requireConfig(
    host.includes('.') && !INTERNAL_SUFFIXES.some((s) => host.endsWith(s)),
    `${path}: public DNS host expected`,
  );
}

/** @internal Validates an https endpoint (rejects private/loopback/internal hosts, credentials, fragments, control chars). */
export function validatePublicHttpsUrl(
  raw: string,
  path: string,
  opts: { readonly forbidQuery?: boolean } = {},
): URL {
  requireConfig(typeof raw === 'string' && raw.length > 0 && raw.length <= 2048 && !CONTROL_CHARS.test(raw), `${path}: invalid URL`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return requireConfig(false, `${path}: invalid URL`) as never;
  }
  requireConfig(u.protocol === 'https:' && u.username === '' && u.password === '', `${path}: https URL without credentials expected`);
  requireConfig(u.hash === '' && !raw.includes('#'), `${path}: fragment not allowed`);
  if (opts.forbidQuery === true) requireConfig(u.search === '' && !raw.includes('?'), `${path}: query string not allowed`);
  const host = normalizeCheckedHost(u.hostname, path);
  assertPublicHost(host, path);
  return u;
}

/**
 * @internal Validates a fetch target URL (`https:` or loopback `http://127.0.0.1` / `localhost` / `[::1]`,
 * never credentials or fragments). Used for `defaultFetch` and relayer `/metrics`.
 */
export function validateFetchUrl(raw: string, path: string): URL {
  requireConfig(typeof raw === 'string' && raw.length > 0 && raw.length <= 2048 && !CONTROL_CHARS.test(raw), `${path}: invalid URL`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return requireConfig(false, `${path}: invalid URL`) as never;
  }
  requireConfig(u.username === '' && u.password === '' && u.hash === '' && !raw.includes('#'), `${path}: credentials and fragments are not allowed`);
  const host = normalizeCheckedHost(u.hostname, path);
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(host)) return u;
  return requireConfig(false, `${path}: https URL (or loopback http) expected`) as never;
}

/** @internal Returns true if `raw` is unsafe for release mirror checks (invalid, credentials, query/fragment, private HTTPS, or non-loopback HTTP). */
export function hasUnsafeMirrorUrl(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048 || CONTROL_CHARS.test(raw)) return true;
  if (raw.includes('?') || raw.includes('#')) return true;
  try {
    const u = new URL(raw);
    if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return true;
    if (u.protocol === 'https:') {
      validatePublicHttpsUrl(raw, 'mirror', { forbidQuery: true });
      return false;
    }
    if (u.protocol === 'http:') {
      const host = normalizeCheckedHost(u.hostname, 'mirror');
      return !LOOPBACK_HOSTS.has(host);
    }
    return true;
  } catch {
    return true;
  }
}

/** @internal Returns true if `raw` parses as a URL containing credentials (`username` or `password`), or fails to parse. */
export function hasUnsafeCredentialsOrInvalidUrl(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048 || CONTROL_CHARS.test(raw)) return true;
  try {
    const u = new URL(raw);
    return u.username !== '' || u.password !== '' || (u.protocol !== 'https:' && u.protocol !== 'http:');
  } catch {
    return true;
  }
}

/** @internal Strips control chars and redacts embedded URL credentials (`scheme://user:pass@host` or `scheme://:pass@host`). */
export function sanitizeMonitorText(text: string): string {
  const noCtrl = text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim(); // eslint-disable-line no-control-regex
  return noCtrl.replace(/\b(https?|wss?):\/\/(?:[^\s/@:]+(?::[^\s/@]*)?|:[^\s/@]+)@/gi, '$1://[REDACTED]@');
}
