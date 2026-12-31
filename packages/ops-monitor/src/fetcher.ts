import { createHash } from 'node:crypto';
import { isUnroutableOnionFetch } from '@ghostpay/chain-adapters';
import { MonitorError, requireConfig } from './errors.js';
import type { FetchLike, FetchResponseLike, ReleaseConfig } from './types.js';
import { validateFetchUrl } from './url.js';

const DEFAULT_MAX = 8 * 1024 * 1024;
const MAX_ALLOWED_BYTES = 64 * 1024 * 1024;

function validateMaxBytes(maxBytes: number): number {
  requireConfig(Number.isSafeInteger(maxBytes) && maxBytes >= 0 && maxBytes <= MAX_ALLOWED_BYTES, 'maxBytes');
  return maxBytes;
}

/** @internal Refuses a `.onion` host before Node's `fetch` hands the name to the local resolver (RFC 7686). */
export function assertRoutableHost(url: string): void {
  if (isUnroutableOnionFetch(url)) throw new MonitorError('FETCH_FAILED', 'onion hosts are not supported');
}

/**
 * @internal Default fetch: no redirects, 10 s timeout and a hard limit enforced
 * while reading. Checking size *after* Response.arrayBuffer() would allocate an
 * arbitrary response before the configured release-artifact cap could apply.
 */
export async function defaultFetch(
  url: string,
  maxBytes = DEFAULT_MAX,
  headers?: Readonly<Record<string, string>>,
): Promise<FetchResponseLike> {
  const cap = validateMaxBytes(maxBytes);
  const parsed = validateFetchUrl(url, 'fetchUrl');
  assertRoutableHost(parsed.toString());
  const r = await fetch(parsed.toString(), {
    redirect: 'error',
    ...(headers === undefined ? {} : { headers }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) {
    try { void r.body?.cancel().catch(() => undefined); } catch { /* Best-effort body cleanup on HTTP error. */ }
  }
  return {
    ok: r.ok,
    status: r.status,
    async arrayBuffer(): Promise<ArrayBuffer> {
      if (!r.ok) throw new MonitorError('FETCH_FAILED', 'http status');
      const declared = r.headers.get('content-length');
      if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > cap) {
        // Refuse before reading, but also stop a body the caller will never consume.
        try { void r.body?.cancel().catch(() => undefined); } catch { /* Preserve the size failure. */ }
        throw new MonitorError('FETCH_FAILED', 'too large');
      }
      if (r.body === null) return new ArrayBuffer(0);
      const reader = r.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          size += value.byteLength;
          if (size > cap) throw new MonitorError('FETCH_FAILED', 'too large');
          chunks.push(value);
        }
      } catch (error) {
        // Do not wait for a hostile or stalled stream's cancellation hook.
        try { void reader.cancel().catch(() => undefined); } catch { /* Preserve the original read error. */ }
        throw error;
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes.buffer;
    },
  };
}

/** @internal Fetches `base/path` and returns the bytes; throws MonitorError FETCH_FAILED or INVALID_CONFIG. */
export async function fetchBytes(rel: ReleaseConfig, base: string, path: string): Promise<Uint8Array> {
  const max = validateMaxBytes(rel.maxBytes ?? DEFAULT_MAX);
  // An injected fetch is operator-controlled; the built-in network client must
  // apply this cap before allocating the complete untrusted response.
  const f: FetchLike = rel.fetch ?? ((target) => defaultFetch(target, max));
  // Scan only the edges; an unanchored /+ regex retries long internal slash runs.
  let baseEnd = base.length;
  while (baseEnd > 0 && base[baseEnd - 1] === '/') baseEnd -= 1;
  let pathStart = 0;
  while (pathStart < path.length && path[pathStart] === '/') pathStart += 1;
  const url = `${base.slice(0, baseEnd)}/${path.slice(pathStart)}`;
  let buf: ArrayBuffer;
  try {
    const res = await f(url);
    if (!res.ok) throw new MonitorError('FETCH_FAILED', 'http status');
    buf = await res.arrayBuffer();
  } catch (e) {
    if (e instanceof MonitorError) throw e;
    throw new MonitorError('FETCH_FAILED', 'transport');
  }
  if (buf.byteLength > max) throw new MonitorError('FETCH_FAILED', 'too large');
  return new Uint8Array(buf);
}

/** @internal Lowercase hex SHA-256. */
export function sha256Hex(b: Uint8Array | string): string {
  return createHash('sha256').update(b).digest('hex');
}
