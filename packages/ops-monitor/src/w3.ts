import { requireConfig } from './errors.js';
import { fetchBytes, sha256Hex } from './fetcher.js';
import type { Finding, Probe } from './types.js';
import { hasUnsafeCredentialsOrInvalidUrl } from './url.js';
import { errTag, mk } from './util.js';

const MAX_SHA256SUMS_BYTES = 2 * 1024 * 1024;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/; // eslint-disable-line no-control-regex

function isSafeRelativeFilePath(path: string): boolean {
  if (path === '' || path.length > 512 || CONTROL_CHARS.test(path)) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('?') || path.includes('#')) return false;
  const segments = path.split('/');
  return !segments.some((seg) => seg === '' || seg === '.' || seg === '..');
}

function normalizeSumPath(raw: string): string | null {
  let p = raw;
  while (p.startsWith('./')) p = p.slice(2);
  return isSafeRelativeFilePath(p) ? p : null;
}

/**
 * Parses a `SHA256SUMS` text (`<64 hex>  <path>` or `<64 hex> *<path>`); malformed lines are ignored.
 *
 * @param text File content (at most 2 MiB).
 * @returns Map path to lowercase hash.
 * @throws {MonitorError} `INVALID_CONFIG` if the input exceeds size/control limits or contains conflicting duplicate paths.
 */
export function parseSha256Sums(text: string): Map<string, string> {
  requireConfig(
    typeof text === 'string' && text.length <= MAX_SHA256SUMS_BYTES && Buffer.byteLength(text, 'utf8') <= MAX_SHA256SUMS_BYTES,
    'SHA256SUMS too large',
  );
  requireConfig(!/\r(?!\n)/.test(text) && !text.includes('\0'), 'SHA256SUMS contains invalid control bytes');
  const m = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const g = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    if (g?.[1] === undefined || g[2] === undefined) continue;
    const norm = normalizeSumPath(g[2]);
    if (norm === null) continue;
    const digest = g[1].toLowerCase();
    const existing = m.get(norm);
    requireConfig(existing === undefined || existing === digest, 'conflicting duplicate entry in SHA256SUMS');
    m.set(norm, digest);
  }
  return m;
}

/**
 * W3 release integrity: SHA-256 of each configured file as served by each mirror against `SHA256SUMS`.
 *
 * @security A mirror that serves a different file (compromised host/CDN) is `page`. Unreachable or
 * oversized responses are `warn`. The check proves nothing if `SHA256SUMS` itself came from the mirror;
 * pass the copy from the signed release. Credentialed mirror URLs and traversal paths are refused without echoing secrets.
 */
export const w3Probe: Probe = {
  id: 'W3',
  async run(ctx) {
    const rel = ctx.release;
    if (rel === undefined) return [mk('W3', 'warn', 'monitor', 'no release configuration supplied')];
    if (rel.mirrors.length === 0 || rel.files.length === 0) {
      return [mk('W3', 'warn', 'monitor', 'incomplete release mirrors or files configuration')];
    }
    let sums: Map<string, string>;
    try {
      sums = parseSha256Sums(rel.sha256sums);
    } catch (e) {
      return [mk('W3', 'warn', 'monitor', `invalid SHA256SUMS (${errTag(e)})`)];
    }
    const out: Finding[] = [];
    for (const mirror of rel.mirrors) {
      if (hasUnsafeCredentialsOrInvalidUrl(mirror)) {
        out.push(mk('W3', 'warn', 'monitor', 'mirror URL is invalid or contains credentials'));
        continue;
      }
      let bad = 0;
      for (const file of rel.files) {
        if (!isSafeRelativeFilePath(file)) {
          bad++;
          out.push(mk('W3', 'warn', mirror, 'configured release file path is invalid'));
          continue;
        }
        const want = sums.get(file);
        if (want === undefined) {
          bad++;
          out.push(mk('W3', 'warn', mirror, `${file} is not listed in SHA256SUMS`));
          continue;
        }
        try {
          const got = sha256Hex(await fetchBytes(rel, mirror, file));
          if (got !== want) {
            bad++;
            out.push(mk('W3', 'page', mirror, `${file} served sha256 ${got} differs from release ${want}`));
          }
        } catch (e) {
          bad++;
          out.push(mk('W3', 'warn', mirror, `${file} could not be fetched (${errTag(e)})`));
        }
      }
      if (bad === 0) out.push(mk('W3', 'info', mirror, 'served files match SHA256SUMS'));
    }
    return out;
  },
};
