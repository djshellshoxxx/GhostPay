import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { ChainAdapterError, RpcHttpError } from '@ghostpay/chain-adapters';
import { NetTransportError } from './errors.js';
import type { Target } from './url.js';

/** Per-call limits from the `RpcTransport` contract. */
export interface RequestLimits {
  /** Overall deadline, ms (connect + handshake + request + response). */
  readonly timeoutMs: number;
  /** Maximum response body bytes. */
  readonly maxBytes: number;
  /** Optional caller abort; immediately destroys the tunnel socket on abort (`RpcTransport` contract). */
  readonly signal?: AbortSignal | undefined;
}

/** Options for {@link requestOverTunnel}. */
export interface TunnelRequestOptions extends RequestLimits {
  /** HTTP method. Only GET and POST are permitted. */
  readonly method: 'GET' | 'POST';
  /** Optional request payload (POST only). */
  readonly body?: string | Uint8Array | undefined;
  /** Optional explicit safe headers; smuggling/ambient headers and CRLF characters are rejected. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /**
   * When true, non-2xx (4xx/5xx) responses are returned instead of throwing `RpcHttpError`.
   * Redirects (3xx) are ALWAYS refused so traffic can never be redirected to clearnet.
   */
  readonly allowNon2xx?: boolean | undefined;
}

/** Structured response returned by {@link requestOverTunnel}. */
export interface TunnelResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly body: Uint8Array;
}

/** Opens a connected tunnel socket to `host:port` within `timeoutMs`. */
export type OpenTunnel = (host: string, port: number, timeoutMs: number, signal?: AbortSignal) => Promise<net.Socket>;

/** Extra TLS options (tests inject a CA; production passes none and uses the system store). */
export interface TlsExtras {
  /** Extra CA certificates. TEST ONLY. */
  readonly ca?: string | Buffer | undefined;
}

const TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
// eslint-disable-next-line no-control-regex
const HEADER_CTRL_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const FORBIDDEN_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'cookie',
  'proxy-authorization',
  'te',
  'upgrade',
  'referer',
]);

function sanitizeHeaders(input: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (input === undefined) return out;
  for (const [k, v] of Object.entries(input)) {
    const lower = k.toLowerCase();
    if (!TOKEN_RE.test(k) || FORBIDDEN_HEADERS.has(lower) || typeof v !== 'string' || v.length > 4096 || HEADER_CTRL_RE.test(v)) {
      throw new NetTransportError('INVALID_CONFIG', 'header name or value rejected');
    }
    out[lower] = v;
  }
  return out;
}

/**
 * Sends a bounded GET or POST request over a tunnel created by `open`, never calling `dns.lookup`.
 *
 * @security Uses `http.request({createConnection})` with NO agent so Node's built-in DNS/direct path is
 * unreachable. Redirects (3xx) always fail closed. TLS enforces `minVersion: 'TLSv1.2'` and strict SNI
 * verification against `target.host`.
 */
export function requestOverTunnel(
  target: Target,
  opts: TunnelRequestOptions,
  open: OpenTunnel,
  extras: TlsExtras = {},
): Promise<TunnelResponse> {
  if (
    !Number.isInteger(opts.timeoutMs) ||
    opts.timeoutMs < 1 ||
    opts.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(opts.maxBytes) ||
    opts.maxBytes < 1
  ) {
    return Promise.reject(new NetTransportError('INVALID_CONFIG', 'invalid transport limits'));
  }
  if (opts.method === 'GET' && opts.body !== undefined) {
    return Promise.reject(new NetTransportError('INVALID_CONFIG', 'GET request cannot include a body'));
  }
  let extraHeaders: Record<string, string>;
  try {
    extraHeaders = sanitizeHeaders(opts.headers);
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new NetTransportError('INVALID_CONFIG', 'invalid headers'));
  }
  const abortError = (): DOMException => new DOMException('request aborted', 'AbortError');
  if (opts.signal?.aborted === true) return Promise.reject(abortError());

  return new Promise<TunnelResponse>((resolve, reject) => {
    let settled = false;
    let sock: net.Socket | undefined;
    let req: http.ClientRequest | undefined;
    const ctl = new AbortController();
    const onAbort = (): void => {
      done(() => {
        ctl.abort();
        sock?.destroy();
        req?.destroy();
        reject(abortError());
      });
    };
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      done(() => {
        ctl.abort();
        sock?.destroy();
        req?.destroy();
        reject(new ChainAdapterError('RPC_FAILURE', 'transport timeout'));
      });
    }, opts.timeoutMs);
    const failTransport = (): void => {
      done(() => {
        ctl.abort();
        sock?.destroy();
        reject(new ChainAdapterError('RPC_FAILURE', 'transport error'));
      });
    };

    open(target.host, target.port, opts.timeoutMs, ctl.signal)
      .then((tunnel) => {
        sock = tunnel;
        if (settled) {
          tunnel.destroy();
          return;
        }
        let conn: net.Socket = tunnel;
        if (target.tls) {
          const bare = target.host.startsWith('[') ? target.host.slice(1, -1) : target.host;
          conn = tls.connect({
            socket: tunnel,
            host: bare,
            ...(net.isIP(bare) === 0 ? { servername: bare } : {}),
            ...(extras.ca !== undefined ? { ca: extras.ca } : {}),
            minVersion: 'TLSv1.2',
            // Explicit, so NODE_TLS_REJECT_UNAUTHORIZED=0 cannot hand the request to an intercepting exit or proxy.
            rejectUnauthorized: true,
          });
          conn.on('error', failTransport);
          sock = conn;
        }
        tunnel.resume();
        const payload =
          opts.body === undefined
            ? undefined
            : typeof opts.body === 'string'
              ? Buffer.from(opts.body, 'utf8')
              : Buffer.from(opts.body);
        const defaultPort = target.tls ? 443 : 80;
        const hostHeader = target.port === defaultPort ? target.host : `${target.host}:${String(target.port)}`;
        const headers: Record<string, string> = {
          accept: 'application/json',
          ...extraHeaders,
          host: hostHeader,
          connection: 'close',
        };
        if (payload !== undefined) {
          if (headers['content-type'] === undefined) headers['content-type'] = 'application/json';
          headers['content-length'] = String(payload.length);
        }
        req = http.request({
          createConnection: () => conn,
          method: opts.method,
          host: target.host,
          port: target.port,
          path: target.path,
          headers,
        });
        req.on('error', failTransport);
        req.on('response', (res) => {
          const status = res.statusCode as number;
          const isRedirect = status >= 300 && status <= 399;
          if (isRedirect) {
            res.destroy();
            done(() => {
              conn.destroy();
              reject(
                opts.allowNon2xx === true
                  ? new NetTransportError('URL_REJECTED', 'redirect refused')
                  : new RpcHttpError(status),
              );
            });
            return;
          }
          if ((status < 200 || status > 299) && opts.allowNon2xx !== true) {
            res.destroy();
            done(() => {
              conn.destroy();
              reject(new RpcHttpError(status));
            });
            return;
          }
          const declared = Number(res.headers['content-length']);
          if (Number.isFinite(declared) && declared > opts.maxBytes) {
            res.destroy();
            done(() => {
              conn.destroy();
              reject(new ChainAdapterError('RESPONSE_TOO_LARGE', 'response exceeds cap'));
            });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (c: Buffer) => {
            total += c.length;
            if (total > opts.maxBytes) {
              res.destroy();
              done(() => {
                conn.destroy();
                reject(new ChainAdapterError('RESPONSE_TOO_LARGE', 'response exceeds cap'));
              });
              return;
            }
            chunks.push(c);
          });
          let ended = false;
          res.on('close', () => {
            if (!ended) failTransport();
          });
          res.on('end', () => {
            ended = true;
            const ct = res.headers['content-type'];
            const contentType = typeof ct === 'string' ? ct : Array.isArray(ct) ? ct[0] : undefined;
            done(() => {
              conn.destroy();
              resolve({ status, contentType, body: new Uint8Array(Buffer.concat(chunks, total)) });
            });
          });
          res.on('error', failTransport);
        });
        if (payload !== undefined) req.end(payload);
        else req.end();
      })
      .catch((e: unknown) => {
        done(() => {
          reject(e instanceof Error ? e : new ChainAdapterError('RPC_FAILURE', 'transport error'));
        });
      });
  });
}

/**
 * POSTs `body` to `target` over a tunnel created by `open`, honouring the `RpcTransport` contract:
 * overall `timeoutMs`; `maxBytes` cap (`RESPONSE_TOO_LARGE`); non-2xx -> {@link RpcHttpError}; a 3xx is
 * a failure (never followed); TLS is verified against `servername = host` for https.
 */
export async function postOverTunnel(
  target: Target,
  body: string,
  limits: RequestLimits,
  open: OpenTunnel,
  extras: TlsExtras = {},
): Promise<string> {
  const res = await requestOverTunnel(
    target,
    {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      timeoutMs: limits.timeoutMs,
      maxBytes: limits.maxBytes,
      signal: limits.signal,
    },
    open,
    extras,
  );
  return new TextDecoder().decode(res.body);
}
