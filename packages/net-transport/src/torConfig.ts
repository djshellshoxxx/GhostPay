import type { Isolation } from './credentials.js';
import { NetTransportError, requireConfig } from './errors.js';
import { parseProxyUrl } from './proxyUrl.js';

/** Default Tor daemon SOCKS5h endpoint on loopback (remote DNS enforced). */
export const DEFAULT_TOR_PROXY_URL = 'socks5h://127.0.0.1:9050';

/** Resolved Tor transport configuration shared across GhostPay Node services and CLI. */
export interface TorConfig {
  /** Whether Tor routing is active. Default `false` (preserves non-Tor behavior). */
  readonly enabled: boolean;
  /**
   * Fail-closed privacy mode. Defaults to `true` whenever `enabled` is `true`: refuses to fall back
   * to clearnet or start when the Tor SOCKS5h proxy is unreachable or misconfigured.
   */
  readonly strict: boolean;
  /** Validated `socks5h://` (or `socks://`) proxy endpoint. `socks5://` is rejected (`PROXY_LOCAL_DNS`). */
  readonly proxyUrl: string;
  /** Stream isolation credential rotation policy. Default `'per-purpose'`. */
  readonly isolate: Isolation;
  /** SOCKS5h TCP connect + handshake deadline in ms (accounts for Tor circuit setup). Default 30 000. */
  readonly connectTimeoutMs: number;
  /** Overall per-request deadline in ms over Tor. Default 45 000. */
  readonly requestTimeoutMs: number;
  /** Bounded retries for idempotent operations on transient Tor circuit drops (0..5). Default 3. */
  readonly retries: number;
  /** Base exponential backoff delay in ms for Tor retries. Default 500. */
  readonly baseDelayMs: number;
  /** Permit canonical v3 `.onion` (`http://` and `https://`) destinations over Tor. Default `true`. */
  readonly allowOnion: boolean;
  /** Permit a non-loopback SOCKS5h proxy IP literal. Default `false`. */
  readonly allowNonLoopbackProxy: boolean;
}

/** Partial/untrusted input accepted by {@link parseTorConfig}. */
export type TorConfigInput = Partial<Record<keyof TorConfig, unknown>>;

/** Default configuration: Tor disabled until explicitly opted in; Tor-resilient defaults ready when enabled. */
export const DEFAULT_TOR_CONFIG: TorConfig = Object.freeze({
  enabled: false,
  strict: false,
  proxyUrl: DEFAULT_TOR_PROXY_URL,
  isolate: 'per-purpose',
  connectTimeoutMs: 30_000,
  requestTimeoutMs: 45_000,
  retries: 3,
  baseDelayMs: 500,
  allowOnion: true,
  allowNonLoopbackProxy: false,
});

const ALLOWED_KEYS: ReadonlySet<string> = new Set<string>([
  'enabled',
  'strict',
  'proxyUrl',
  'isolate',
  'connectTimeoutMs',
  'requestTimeoutMs',
  'retries',
  'baseDelayMs',
  'allowOnion',
  'allowNonLoopbackProxy',
]);

function intIn(v: unknown, def: number, min: number, max: number, name: string): number {
  if (v === undefined) return def;
  requireConfig(typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max, `${name} out of range`);
  return v as number;
}

function boolOr(v: unknown, def: boolean, name: string): boolean {
  if (v === undefined) return def;
  requireConfig(typeof v === 'boolean', `${name} must be a boolean`);
  return v as boolean;
}

function parseIsolation(v: unknown): Isolation {
  if (v === undefined) return DEFAULT_TOR_CONFIG.isolate;
  requireConfig(v === 'per-purpose' || v === 'per-request' || v === 'none', 'unknown isolation mode');
  return v as Isolation;
}

/**
 * Validates and resolves a {@link TorConfig} from untrusted structured input.
 *
 * @security Fail-closed: rejects unknown keys, local-DNS proxy schemes (`PROXY_LOCAL_DNS`),
 * non-loopback proxies without explicit opt-in, out-of-range timeouts/retries, and contradictory
 * `enabled: false` with `strict: true`. Error messages never echo URLs, hosts or credentials.
 */
export function parseTorConfig(raw: unknown): TorConfig {
  if (raw === undefined || raw === null) return DEFAULT_TOR_CONFIG;
  requireConfig(typeof raw === 'object' && !Array.isArray(raw), 'tor config must be an object');
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    requireConfig(ALLOWED_KEYS.has(k), 'unknown tor config option');
  }
  const enabled = boolOr(o['enabled'], false, 'enabled');
  const strict = boolOr(o['strict'], enabled, 'strict');
  requireConfig(!strict || enabled, 'strict tor mode requires tor to be enabled');
  const allowNonLoopbackProxy = boolOr(o['allowNonLoopbackProxy'], DEFAULT_TOR_CONFIG.allowNonLoopbackProxy, 'allowNonLoopbackProxy');
  const proxyRaw = o['proxyUrl'] === undefined ? DEFAULT_TOR_PROXY_URL : o['proxyUrl'];
  requireConfig(typeof proxyRaw === 'string' && proxyRaw.length > 0 && proxyRaw.length <= 256, 'proxyUrl must be a string');
  // Always validate the proxy URL when supplied or when Tor is enabled so socks5:// never slips through.
  if (enabled || o['proxyUrl'] !== undefined) {
    parseProxyUrl(proxyRaw as string, allowNonLoopbackProxy ? { allowNonLoopback: true } : {});
  }
  const isolate = parseIsolation(o['isolate']);
  const connectTimeoutMs = intIn(o['connectTimeoutMs'], DEFAULT_TOR_CONFIG.connectTimeoutMs, 100, 120_000, 'connectTimeoutMs');
  const requestTimeoutMs = intIn(o['requestTimeoutMs'], DEFAULT_TOR_CONFIG.requestTimeoutMs, 100, 300_000, 'requestTimeoutMs');
  const retries = intIn(o['retries'], DEFAULT_TOR_CONFIG.retries, 0, 5, 'retries');
  const baseDelayMs = intIn(o['baseDelayMs'], DEFAULT_TOR_CONFIG.baseDelayMs, 1, 10_000, 'baseDelayMs');
  const allowOnion = boolOr(o['allowOnion'], DEFAULT_TOR_CONFIG.allowOnion, 'allowOnion');
  return Object.freeze({
    enabled,
    strict,
    proxyUrl: proxyRaw as string,
    isolate,
    connectTimeoutMs,
    requestTimeoutMs,
    retries,
    baseDelayMs,
    allowOnion,
    allowNonLoopbackProxy,
  });
}

function parseEnvBool(raw: string | undefined, name: string): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  throw new NetTransportError('INVALID_CONFIG', `${name} must be 0, 1, true or false`);
}

function parseEnvInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const trimmed = raw.trim();
  if (!/^(?:0|[1-9][0-9]{0,8})$/.test(trimmed)) {
    throw new NetTransportError('INVALID_CONFIG', `${name} must be a non-negative integer`);
  }
  return Number(trimmed);
}

const ENV_NAMES: ReadonlySet<string> = new Set([
  'GHOSTPAY_TOR_ENABLED',
  'GHOSTPAY_TOR_PROXY',
  'GHOSTPAY_TOR_STRICT',
  'GHOSTPAY_TOR_ISOLATE',
  'GHOSTPAY_TOR_CONNECT_TIMEOUT_MS',
  'GHOSTPAY_TOR_REQUEST_TIMEOUT_MS',
  'GHOSTPAY_TOR_RETRIES',
  'GHOSTPAY_TOR_BASE_DELAY_MS',
  'GHOSTPAY_TOR_ALLOW_ONION',
  'GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY',
  // Container image names in deploy/docker-compose.yml; not transport settings.
  'GHOSTPAY_TOR_IMAGE',
  'GHOSTPAY_TOR_BASE_IMAGE',
]);

/**
 * Refuses a non-empty `GHOSTPAY_TOR` or `GHOSTPAY_TOR_*` variable this version does not know. Someone who sets
 * `GHOSTPAY_TOR=1` or `GHOSTPAY_TOR_PROXY_URL=...` expects Tor; ignoring the name would send the traffic in clearnet.
 */
function assertKnownEnvNames(env: Readonly<Record<string, string | undefined>>): void {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value.trim() === '') continue;
    if ((name === 'GHOSTPAY_TOR' || name.startsWith('GHOSTPAY_TOR_')) && !ENV_NAMES.has(name)) {
      throw new NetTransportError('INVALID_CONFIG', 'unknown GHOSTPAY_TOR variable; check its name');
    }
  }
}

/**
 * Parses Tor settings from `GHOSTPAY_TOR_*` environment variables.
 *
 * Supported variables:
 * - `GHOSTPAY_TOR_ENABLED` (`0|1|true|false`; implicitly enabled if `GHOSTPAY_TOR_PROXY` is set and this is unset)
 * - `GHOSTPAY_TOR_PROXY` (`socks5h://host:port`; rejects `socks5://` with `PROXY_LOCAL_DNS`)
 * - `GHOSTPAY_TOR_STRICT` (`0|1|true|false`; defaults to `true` when Tor is enabled)
 * - `GHOSTPAY_TOR_ISOLATE` (`per-purpose|per-request|none`)
 * - `GHOSTPAY_TOR_CONNECT_TIMEOUT_MS` (integer ms, 100..120000)
 * - `GHOSTPAY_TOR_REQUEST_TIMEOUT_MS` (integer ms, 100..300000)
 * - `GHOSTPAY_TOR_RETRIES` (integer, 0..5)
 * - `GHOSTPAY_TOR_BASE_DELAY_MS` (integer ms, 1..10000)
 * - `GHOSTPAY_TOR_ALLOW_ONION` (`0|1|true|false`, default `true`)
 * - `GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY` (`0|1|true|false`, default `false`)
 *
 * Any other non-empty `GHOSTPAY_TOR` or `GHOSTPAY_TOR_*` name is refused (`INVALID_CONFIG`).
 */
export function parseTorEnv(env: Readonly<Record<string, string | undefined>>): TorConfig {
  assertKnownEnvNames(env);
  const explicitEnabled = parseEnvBool(env['GHOSTPAY_TOR_ENABLED'], 'GHOSTPAY_TOR_ENABLED');
  const rawProxy = env['GHOSTPAY_TOR_PROXY'];
  if (rawProxy !== undefined && rawProxy !== '' && rawProxy.trim() === '') {
    throw new NetTransportError('INVALID_CONFIG', 'GHOSTPAY_TOR_PROXY must not be blank');
  }
  const proxyRaw = rawProxy?.trim();
  const hasProxy = proxyRaw !== undefined && proxyRaw !== '';
  const enabled = explicitEnabled ?? hasProxy;
  const strict = parseEnvBool(env['GHOSTPAY_TOR_STRICT'], 'GHOSTPAY_TOR_STRICT');
  const isolateRaw = env['GHOSTPAY_TOR_ISOLATE']?.trim();
  const input: Record<string, unknown> = { enabled };
  if (strict !== undefined) input['strict'] = strict;
  if (hasProxy) input['proxyUrl'] = proxyRaw;
  if (isolateRaw !== undefined && isolateRaw !== '') input['isolate'] = isolateRaw;
  const connectTimeoutMs = parseEnvInt(env['GHOSTPAY_TOR_CONNECT_TIMEOUT_MS'], 'GHOSTPAY_TOR_CONNECT_TIMEOUT_MS');
  if (connectTimeoutMs !== undefined) input['connectTimeoutMs'] = connectTimeoutMs;
  const requestTimeoutMs = parseEnvInt(env['GHOSTPAY_TOR_REQUEST_TIMEOUT_MS'], 'GHOSTPAY_TOR_REQUEST_TIMEOUT_MS');
  if (requestTimeoutMs !== undefined) input['requestTimeoutMs'] = requestTimeoutMs;
  const retries = parseEnvInt(env['GHOSTPAY_TOR_RETRIES'], 'GHOSTPAY_TOR_RETRIES');
  if (retries !== undefined) input['retries'] = retries;
  const baseDelayMs = parseEnvInt(env['GHOSTPAY_TOR_BASE_DELAY_MS'], 'GHOSTPAY_TOR_BASE_DELAY_MS');
  if (baseDelayMs !== undefined) input['baseDelayMs'] = baseDelayMs;
  const allowOnion = parseEnvBool(env['GHOSTPAY_TOR_ALLOW_ONION'], 'GHOSTPAY_TOR_ALLOW_ONION');
  if (allowOnion !== undefined) input['allowOnion'] = allowOnion;
  const allowNonLoopbackProxy = parseEnvBool(env['GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY'], 'GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY');
  if (allowNonLoopbackProxy !== undefined) input['allowNonLoopbackProxy'] = allowNonLoopbackProxy;
  return parseTorConfig(input);
}
