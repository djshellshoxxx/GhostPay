import { fail, type ExternalPoolErrorCode } from '@ghostpay/external-pools';

function stripTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 0x2f) end -= 1;
  return end === path.length ? path : path.slice(0, end);
}

/**
 * Canonical form of a third-party base URL: https (http for localhost only), no credentials, query or fragment.
 *
 * @param u Candidate URL.
 * @param who Name used in error messages.
 * @param code Error code on rejection.
 */
export function normaliseBaseUrl(u: unknown, who: string, code: ExternalPoolErrorCode): string {
  if (typeof u !== 'string') return fail(code, `${who} URL is not a URL`);
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    return fail(code, `${who} URL is not a URL`);
  }
  if (url.hostname === '' || url.hostname.endsWith('.')) return fail(code, `${who} URL hostname is invalid`);
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return fail(code, `${who} URL must use https (http only for localhost)`);
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    return fail(code, `${who} URL has credentials, query or fragment`);
  }
  return `${url.origin}${stripTrailingSlashes(url.pathname)}`;
}

/**
 * Reads a response body as UTF-8 while never buffering more than `maxBytes`.
 *
 * @param res Response.
 * @param maxBytes Upper bound.
 * @param bad Throws the caller's own typed error.
 */
export async function readBoundedText(res: Response, maxBytes: number, bad: (why: 'is too large' | 'is not JSON') => never): Promise<string> {
  if (res.body !== null && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const val = step.value;
        total += val.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return bad('is too large');
        }
        chunks.push(val);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(merged);
    } catch {
      return bad('is not JSON');
    }
  }
  const text = await res.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) return bad('is too large');
  return text;
}
