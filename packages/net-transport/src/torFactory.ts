import type { RpcTransport } from '@ghostpay/chain-adapters';
import { CredentialSource, PURPOSES, type Purpose, type RandomBytes } from './credentials.js';
import { NetTransportError, requireConfig } from './errors.js';
import { isI2pHost } from './fetchTransport.js';
import { validateOnionUrl } from './onion.js';
import type { SelfTestCheck, SelfTestOptions, SelfTestResult } from './profile.js';
import { parseProxyUrl, type ProxyEndpoint } from './proxyUrl.js';
import { postOverTunnel, requestOverTunnel, type OpenTunnel, type TlsExtras } from './request.js';
import { socks5Connect, socks5Probe } from './socks5.js';
import { parseTorConfig, type TorConfig } from './torConfig.js';
import { parseTargetUrl, type Target } from './url.js';

/** Optional overrides for {@link createTorTransportFactory}. */
export interface TorFactoryOptions {
  /** Random byte source override (tests). */
  readonly rand?: RandomBytes;
  /** Extra TLS CA certificate. TEST ONLY. */
  readonly tlsCa?: string | Buffer;
  /** Permit plain `http://` to non-onion targets. TEST ONLY (valid v3 `.onion` uses `config.allowOnion`). */
  readonly allowPlainHttp?: boolean;
}

/** Per-fetch limits for {@link TorTransportFactory.fetch}. */
export interface TorFetchDefaults {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

/**
 * Centralized Tor SOCKS5h transport factory for all GhostPay Node outbound clients (RPC, viem,
 * webhooks, indexers, health probes). Enforces remote DNS (`ATYP 0x03`), RFC 1929 stream isolation,
 * canonical v3 `.onion` validation, and strict fail-closed behavior with zero clearnet fallback.
 */
export interface TorTransportFactory {
  /** Validated, immutable Tor configuration. */
  readonly config: TorConfig;
  /** True when `selfTest()` failed and requests are blocked until a subsequent `selfTest()` passes. */
  isBlocked(): boolean;
  /**
   * Verifies local SOCKS5h proxy reachability, RFC 1929 auth enforcement, and optional `eth_chainId`
   * probe through Tor without contacting any third-party IP-check service.
   */
  selfTest(opts?: SelfTestOptions): Promise<SelfTestResult>;
  /** Rotates cached RFC 1929 stream-isolation credentials for `purpose` so subsequent calls use a new Tor circuit. */
  rotateCircuit(purpose: Purpose): void;
  /** Returns a chain-adapters `RpcTransport` bound to the given isolation purpose. */
  rpcTransport(purpose: Purpose): RpcTransport;
  /**
   * Returns a standards-compatible `fetch` (GET and POST) routed exclusively through Tor SOCKS5h with
   * remote DNS, stream isolation, `AbortSignal`, streamed `maxBytes`, and strict 3xx redirect refusal.
   */
  fetch(purpose: Purpose, defaults?: TorFetchDefaults): typeof fetch;
}

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

function extractHeaders(raw: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === undefined) return out;
  if (raw instanceof Headers) {
    raw.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(raw)) {
    for (const pair of raw) {
      if (pair.length === 2) out[pair[0]] = pair[1];
    }
    return out;
  }
  for (const [k, v] of Object.entries(raw)) out[k] = v;
  return out;
}

function extractBody(input: BodyInit | null | undefined): string | Uint8Array | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === 'string') return input;
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new NetTransportError('INVALID_CONFIG', 'unsupported request body type');
}

function resolveTarget(url: string, allowOnion: boolean, allowPlainHttp: boolean): Target {
  if (/^https?:\/\/[^/?#]*\.onion\.?(?:[:/?#]|$)/i.test(url)) {
    if (!allowOnion) throw new NetTransportError('ONION_URL', 'onion destinations are disabled');
    const checked = validateOnionUrl(url, { allowHttp: true });
    return parseTargetUrl(checked, { allowPlainHttp: true });
  }
  const parsed = parseTargetUrl(url, allowPlainHttp ? { allowPlainHttp: true } : {});
  if (parsed.host.replace(/\.+$/, '').endsWith('.onion')) {
    throw new NetTransportError('ONION_URL', 'onion destinations require valid v3 onion URLs');
  }
  if (isI2pHost(parsed.host)) {
    throw new NetTransportError('URL_REJECTED', 'i2p destinations need the i2p-outproxy profile');
  }
  return parsed;
}

async function probeChainId(t: RpcTransport, opts: SelfTestOptions): Promise<SelfTestCheck> {
  const probe = opts.probe as NonNullable<SelfTestOptions['probe']>;
  const sig = opts.signal;
  const isAborted = (): boolean => sig?.aborted === true;
  if (isAborted()) return { id: 'probe-chain-id', ok: false, detail: 'aborted' };
  let aborted = false;
  try {
    const req = t.send(probe.url, '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', {
      timeoutMs: 30_000,
      maxBytes: 4096,
    });
    let onAbort: (() => void) | undefined;
    const text =
      sig === undefined
        ? await req
        : await new Promise<string>((resolve, reject) => {
            onAbort = () => {
              aborted = true;
              void req.catch(() => undefined);
              reject(new Error('aborted'));
            };
            sig.addEventListener('abort', onAbort, { once: true });
            req.then(resolve, reject);
          }).finally(() => {
            if (onAbort !== undefined) sig.removeEventListener('abort', onAbort);
          });
    if (aborted || isAborted()) return { id: 'probe-chain-id', ok: false, detail: 'aborted' };
    const j = JSON.parse(text) as { result?: unknown };
    const want = `0x${probe.expectedChainId.toString(16)}`;
    const got = typeof j.result === 'string' ? j.result.toLowerCase().replace(/^0x0+(?=.)/, '0x') : '';
    return got === want
      ? { id: 'probe-chain-id', ok: true, detail: 'eth_chainId matched over Tor' }
      : { id: 'probe-chain-id', ok: false, detail: 'eth_chainId did not match' };
  } catch (e) {
    if (aborted || isAborted()) return { id: 'probe-chain-id', ok: false, detail: 'aborted' };
    return {
      id: 'probe-chain-id',
      ok: false,
      detail: e instanceof NetTransportError ? `failed: ${e.code}` : 'request failed',
    };
  }
}

/**
 * Builds the centralized fail-closed Tor transport factory.
 *
 * @throws {NetTransportError} `INVALID_CONFIG` when `cfg.enabled` is false or config is invalid;
 * `PROXY_LOCAL_DNS` when proxy scheme resolves DNS locally.
 */
export function createTorTransportFactory(rawConfig: TorConfig, opts: TorFactoryOptions = {}): TorTransportFactory {
  const config = parseTorConfig(rawConfig);
  requireConfig(config.enabled, 'tor transport factory requires enabled Tor configuration');
  const proxy: ProxyEndpoint = parseProxyUrl(
    config.proxyUrl,
    config.allowNonLoopbackProxy ? { allowNonLoopback: true } : {},
  );
  const creds = new CredentialSource(config.isolate, opts.rand);
  const extras: TlsExtras = { ca: opts.tlsCa };
  const allowPlainHttp = opts.allowPlainHttp === true;
  let blocked = false;

  const checkPurpose = (purpose: Purpose): void => {
    if (!PURPOSES.includes(purpose)) throw new NetTransportError('INVALID_CONFIG', 'unknown purpose');
  };

  const makeOpener = (purpose: Purpose): OpenTunnel => (host, port, remaining) =>
    socks5Connect({
      proxy,
      host,
      port,
      credentials: creds.next(purpose),
      timeoutMs: Math.min(config.connectTimeoutMs, remaining),
    });

  const rawRpc = (purpose: Purpose): RpcTransport => ({
    send(url, body, init) {
      let target: Target;
      try {
        target = resolveTarget(url, config.allowOnion, allowPlainHttp);
      } catch (e) {
        return Promise.reject(e instanceof Error ? e : new NetTransportError('URL_REJECTED', 'destination URL rejected'));
      }
      return postOverTunnel(target, body, init, makeOpener(purpose), extras);
    },
  });

  return {
    config,
    isBlocked: () => blocked,
    async selfTest(selfOpts: SelfTestOptions = {}): Promise<SelfTestResult> {
      const checks: SelfTestCheck[] = [];
      try {
        await socks5Probe(proxy, creds.next('health'), config.connectTimeoutMs);
        checks.push(
          { id: 'proxy-handshake', ok: true, detail: 'SOCKS5h proxy handshake well-formed' },
          { id: 'remote-dns', ok: true, detail: 'hostnames are sent to proxy (ATYP 0x03), never resolved locally' },
        );
      } catch (e) {
        checks.push({
          id: 'proxy-handshake',
          ok: false,
          detail: e instanceof NetTransportError ? `failed: ${e.code}` : 'proxy unreachable',
        });
      }
      if (selfOpts.probe !== undefined && checks.every((c) => c.ok)) {
        checks.push(await probeChainId(rawRpc('health'), selfOpts));
      }
      const ok = checks.every((c) => c.ok);
      blocked = !ok;
      return { ok, checks };
    },
    rotateCircuit(purpose: Purpose): void {
      checkPurpose(purpose);
      creds.next(purpose, true);
    },
    rpcTransport(purpose: Purpose): RpcTransport {
      checkPurpose(purpose);
      const inner = rawRpc(purpose);
      return {
        send(url, body, init) {
          if (blocked) {
            return Promise.reject(new NetTransportError('PROFILE_SELFTEST', 'Tor transport failed self-test; requests are blocked'));
          }
          return inner.send(url, body, init);
        },
      };
    },
    fetch(purpose: Purpose, defaults: TorFetchDefaults = {}): typeof fetch {
      checkPurpose(purpose);
      const timeoutMs = defaults.timeoutMs ?? config.requestTimeoutMs;
      const maxBytes = defaults.maxBytes ?? DEFAULT_MAX_BYTES;
      requireConfig(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 2_147_483_647, 'timeoutMs must be a positive integer up to 2147483647');
      requireConfig(Number.isSafeInteger(maxBytes) && maxBytes > 0, 'maxBytes must be a positive integer');
      return async (input, init) => {
        if (blocked) {
          throw new NetTransportError('PROFILE_SELFTEST', 'Tor transport failed self-test; requests are blocked');
        }
        const request = typeof input === 'string' || input instanceof URL ? undefined : input;
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const rawMethod = (init?.method ?? request?.method ?? 'GET').toUpperCase();
        if (rawMethod !== 'GET' && rawMethod !== 'POST') {
          throw new NetTransportError('INVALID_CONFIG', 'only GET and POST are supported over Tor transport');
        }
        const signal = init?.signal === undefined ? request?.signal : init.signal ?? undefined;
        if (signal?.aborted === true) throw new DOMException('request aborted', 'AbortError');
        const target = resolveTarget(url, config.allowOnion, allowPlainHttp);
        const headers = {
          ...extractHeaders(request?.headers),
          ...extractHeaders(init?.headers),
        };
        const body =
          rawMethod !== 'POST'
            ? undefined
            : init?.body !== undefined
              ? extractBody(init.body)
              : request !== undefined && request.body !== null
                ? new Uint8Array(await request.arrayBuffer())
                : undefined;
        const res = await requestOverTunnel(
          target,
          {
            method: rawMethod,
            body,
            headers,
            timeoutMs,
            maxBytes,
            signal,
            allowNon2xx: true,
          },
          makeOpener(purpose),
          extras,
        );
        const responseHeaders = new Headers();
        if (res.contentType !== undefined) responseHeaders.set('content-type', res.contentType);
        const bytes = new Uint8Array(res.body.byteLength);
        bytes.set(res.body);
        return new Response(res.status === 204 || res.status === 205 || res.status === 304 ? null : bytes, {
          status: res.status,
          headers: responseHeaders,
        });
      };
    },
  };
}
