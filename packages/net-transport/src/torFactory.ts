import net from 'node:net';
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

/** Non-public IPv4 ranges: the plain dotted-quad check, and the source of the embedded-IPv4 IPv6 ranges below. */
const NON_PUBLIC_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network", includes 0.0.0.0
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // carrier-grade NAT, RFC 6598
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, includes broadcast
];

/** The two 16-bit hex groups (no padding) of a dotted quad, as used inside an IPv6 literal. */
function v4Groups(v4: string): readonly [string, string] {
  const [a, b, c, d] = v4.split('.').map(Number) as [number, number, number, number];
  return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
}

/** Destination ranges a Tor exit can never legitimately reach and must never be told about. */
function buildNonPublicRanges(): net.BlockList {
  const list = new net.BlockList();
  for (const [addr, prefix] of NON_PUBLIC_V4) list.addSubnet(addr, prefix, 'ipv4');
  // IPv6 forms that carry an IPv4 address are refused when the carried address is non-public, so a private
  // destination cannot be reached by respelling it. IPv4-mapped `::ffff:a.b.c.d` is matched against the IPv4
  // subnets above by `BlockList.check`; NAT64, 6to4 and IPv4-translated `::ffff:0:a.b.c.d` are not, so each
  // non-public IPv4 range is also added at its position inside those three prefixes. Public embeddings stay allowed, as public IPv6 does. Teredo
  // (2001::/32) and ISATAP identifiers are not decoded: they follow the plain IPv6 rule.
  for (const [addr, prefix] of NON_PUBLIC_V4) {
    const [hi, lo] = v4Groups(addr);
    list.addSubnet(`64:ff9b::${hi}:${lo}`, 96 + prefix, 'ipv6'); // NAT64 well-known prefix, RFC 6052 (IPv4 in bits 96-127)
    list.addSubnet(`2002:${hi}:${lo}::`, 16 + prefix, 'ipv6'); // 6to4, RFC 3056 (IPv4 in bits 16-47)
    list.addSubnet(`::ffff:0:${hi}:${lo}`, 96 + prefix, 'ipv6'); // IPv4-translated (SIIT) ::ffff:0:0:0/96, RFC 2765 / RFC 7915 (IPv4 in bits 96-127)
  }
  const v6: ReadonlyArray<readonly [string, number]> = [
    ['::', 96], // unspecified, loopback and deprecated IPv4-compatible forms
    ['64:ff9b:1::', 48], // local-use NAT64
    ['100::', 64], // discard-only
    ['2001:db8::', 32], // documentation
    ['fc00::', 7], // unique local
    ['fe80::', 10], // link-local
    ['fec0::', 10], // deprecated site-local
    ['ff00::', 8], // multicast
  ];
  for (const [addr, prefix] of v6) list.addSubnet(addr, prefix, 'ipv6');
  return list;
}

const NON_PUBLIC_RANGES = buildNonPublicRanges();

/** Final labels (and `home.arpa`) that name a local or private network, never a public Tor exit target. */
const LOCAL_SUFFIXES = ['localhost', 'local', 'internal', 'lan', 'localdomain', 'home.arpa', 'intranet', 'corp', 'home'] as const;

/**
 * True when the URL-normalized `host` is a loopback, private, link-local, unspecified, multicast or
 * reserved IP literal (IPv4-mapped IPv6 included), `localhost`, a single-label name, or a name under a
 * local-network suffix. Pure string and bit arithmetic: no `dns.*` call (NP-T-3).
 *
 * @remarks `host` comes from `new URL(...).hostname`, so integer, hex, octal, short and full-width
 * spellings of an IPv4 address and percent-escaped names are already normalized.
 */
function isNonPublicHost(host: string): boolean {
  if (host.startsWith('[') && host.endsWith(']')) {
    const v6 = host.slice(1, -1);
    return !net.isIPv6(v6) || NON_PUBLIC_RANGES.check(v6, 'ipv6');
  }
  const name = host.replace(/\.+$/, '').toLowerCase();
  if (name === '') return true;
  if (net.isIPv4(name)) return NON_PUBLIC_RANGES.check(name, 'ipv4');
  if (!name.includes('.')) return true;
  return LOCAL_SUFFIXES.some((suffix) => name === suffix || name.endsWith(`.${suffix}`));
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
  // A Tor exit cannot reach a local or private destination, and sending its name or address as a SOCKS
  // destination tells the exit about the user's internal network. Refuse here, before any SOCKS traffic.
  // Fixed message: never echoes the host.
  if (isNonPublicHost(parsed.host)) {
    throw new NetTransportError('URL_REJECTED', 'destination is a local or private network address');
  }
  return parsed;
}

/** One `eth_chainId` probe through Tor, limited to `timeoutMs` (the factory's request timeout, so `--tor-timeout-ms` applies). */
async function probeChainId(t: RpcTransport, opts: SelfTestOptions, timeoutMs: number): Promise<SelfTestCheck> {
  const probe = opts.probe as NonNullable<SelfTestOptions['probe']>;
  const sig = opts.signal;
  const isAborted = (): boolean => sig?.aborted === true;
  if (isAborted()) return { id: 'probe-chain-id', ok: false, detail: 'aborted' };
  let aborted = false;
  try {
    const req = t.send(probe.url, '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', {
      timeoutMs,
      maxBytes: 4096,
      ...(sig === undefined ? {} : { signal: sig }),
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
            if (isAborted()) {
              onAbort();
              return;
            }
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

  const makeOpener = (purpose: Purpose): OpenTunnel => (host, port, remaining, signal) =>
    socks5Connect({
      proxy,
      host,
      port,
      credentials: creds.next(purpose),
      timeoutMs: Math.min(config.connectTimeoutMs, remaining),
      signal,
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
        await socks5Probe(proxy, creds.next('health'), config.connectTimeoutMs, selfOpts.signal);
        checks.push(
          { id: 'proxy-handshake', ok: true, detail: 'SOCKS5h proxy handshake well-formed' },
          { id: 'remote-dns', ok: true, detail: 'hostnames are sent to proxy (ATYP 0x03), never resolved locally' },
        );
      } catch (e) {
        checks.push({
          id: 'proxy-handshake',
          ok: false,
          detail: selfOpts.signal?.aborted === true
            ? 'aborted'
            : e instanceof NetTransportError ? `failed: ${e.code}` : 'proxy unreachable',
        });
      }
      if (selfOpts.probe !== undefined) {
        if (checks.every((c) => c.ok)) {
          checks.push(await probeChainId(rawRpc('health'), selfOpts, config.requestTimeoutMs));
        } else if (selfOpts.signal?.aborted === true) {
          checks.push({ id: 'probe-chain-id', ok: false, detail: 'aborted' });
        }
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
