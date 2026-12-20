import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute, join } from 'node:path';
import type { Address } from 'viem';
import { getAddress } from 'viem';
import {
  findChain,
  findFeed,
  findToken,
  loadDeployment,
  requireEnabledChain,
  verifyObjectManifestSignature,
  type DeploymentManifest,
  type FeedConfig,
  validateRpcUrl,
} from '@ghostpay/chain-adapters';
import {
  NetTransportError,
  isValidV3OnionHost,
  parseTorConfig,
  parseTorEnv,
  validateOnionUrl,
  type TorConfig,
} from '@ghostpay/net-transport';
import { TrustedProxies } from '@ghostpay/relayer-guard';
import { parseAddress, parseObject, type JsonObject } from './codec.js';
import { parseUsdMicro, type AllowedToken } from './pricing.js';
import { ConfigError, type Env } from './secrets.js';

/** Chain id of a local development node (anvil/hardhat); accepted only with `allowDevChain`. */
export const DEV_CHAIN_ID = 31337;
/** Spec ceiling for the sweep deadline window. */
export const MAX_DEADLINE_WINDOW_SECONDS = 1800;

/** Resolved outbound transport configuration for RPC, source checks, and alert webhooks. */
export type UpstreamTransportConfig =
  | { readonly type: 'direct' }
  | {
      readonly type: 'socks5h';
      readonly tor: TorConfig;
      readonly retries: number;
      readonly baseDelayMs: number;
    };

/** Optional dedicated private-transaction submission endpoint for `eth_sendRawTransaction`. */
export interface ChainSubmitConfig {
  readonly privateEndpoint: string;
  readonly fallbackPublic: boolean;
}

/** Resolved per-chain settings. */
export interface ChainRuntimeConfig {
  readonly chainId: number;
  readonly name: string;
  readonly rpcUrl: string;
  readonly secondaryRpcUrl?: string;
  /** Optional dedicated private submit endpoint for `eth_sendRawTransaction`. */
  readonly submit?: ChainSubmitConfig;
  readonly sweepRelayer: Address;
  readonly feeTo: Address;
  readonly tokens: readonly AllowedToken[];
  readonly nativeUsdMicro?: bigint;
  /** Explicit registry-feed mode; absence retains the configured fixed-price mode. Never used as a fallback. */
  readonly nativeUsdFeed?: { readonly feed: FeedConfig & { readonly decimals: number }; readonly maxAgeSeconds: number };
  readonly gasUnits: { readonly sweep: bigint; readonly sweepWithPermit: bigint };
  readonly maxGasLimit: bigint;
  readonly maxGasPriceWei: bigint;
  readonly dailyBudgetWei: bigint;
  readonly minBalanceWei: bigint;
  /** Signature-checked manifest for this chain, when one exists; `buildChainClients` reads it back from the chain. */
  readonly manifest?: DeploymentManifest;
}

/** Rate-limit bucketing strategy (`owner+global` avoids collapsing distinct Tor users onto 127.0.0.1 or Unix sockets). */
export type RateLimitBucketBy = 'ip' | 'owner+global';

/** Resolved relayer configuration. */
export interface RelayerConfig {
  readonly host: string;
  readonly port: number;
  /** Optional Unix domain socket path for Tor `HiddenServicePort 80 unix:<path>` (mutually exclusive with host/port). */
  readonly listenUnix?: string;
  readonly allowedOrigins: readonly string[];
  /** Permit canonical Tor v3 `http://<56-base32>.onion` origins in `allowedOrigins`. Default `false`. */
  readonly allowOnionOrigins: boolean;
  readonly allowInsecureLocalhostRpc: boolean;
  /** Outbound transport for all relayer RPC, source check, and alert webhook traffic. */
  readonly upstreamTransport: UpstreamTransportConfig;
  /** Addresses or CIDR blocks of reverse proxies whose `X-Forwarded-For` is honoured (empty: ignore the header). */
  readonly trustedProxies: readonly string[];
  readonly allowFeeToHotKey: boolean;
  /** `griefReserveBps`: spec 04 griefing margin added to the gas term of the sponsor fee (default 0, operator-tuned). */
  readonly gas: { readonly coverPercent: number; readonly maxMovePercent: number; readonly quoteCacheSeconds: number; readonly griefReserveBps?: number };
  readonly quoteTtlSeconds: number;
  readonly minDeadlineSeconds: number;
  readonly maxDeadlineSeconds: number;
  readonly rateLimit: {
    readonly bucketBy?: RateLimitBucketBy;
    readonly ipPerMinute: number;
    readonly ipBurst: number;
    readonly ownerPerMinute: number;
    readonly ownerBurst: number;
    readonly maxKeys: number;
    readonly saltRotationHours: number;
    /** Process-wide `/v1/quote` budget (anonymous RPC cost control, S3-07). */
    readonly quoteGlobalPerMinute: number;
    readonly quoteGlobalBurst: number;
    /** `/v1/quote` budget per client network group (IPv4 /24, IPv6 /48), checked before the global one (L5-03). */
    readonly quoteGroupPerMinute: number;
    readonly quoteGroupBurst: number;
  };
  readonly breaker: {
    readonly windowSize: number;
    readonly minSamples: number;
    readonly failureRatio: number;
    readonly cooldownSeconds: number;
    /** A half-open probe's time for its in-lane work up to the broadcast; the breaker adds `queue.receiptTimeoutSeconds`. */
    readonly probeTimeoutSeconds: number;
  };
  /** Caps gas paid without reimbursement (reverted or front-run sweeps, S3-06). */
  readonly lossBudget: {
    readonly windowSeconds: number;
    readonly perKeyWei: bigint;
    readonly globalWei: bigint;
    readonly maxKeys: number;
  };
  /** Enables the separate metrics listener. */
  readonly metricsEnabled: boolean;
  /** Metrics listener bind address. */
  readonly metricsBind: string;
  readonly metricsPort: number;
  /** Optional bearer token for metrics routes. */
  readonly metricsToken?: string;
  /** HTTPS alert URL. */
  readonly alertWebhookUrl?: string;
  /** Exact host allowlist for the alert URL. */
  readonly alertWebhookAllowedHosts?: readonly string[];
  /** HMAC secret for signed alert payloads. */
  readonly alertWebhookSecret?: string;
  readonly queue: { readonly maxPending: number; readonly receiptTimeoutSeconds: number };
  readonly shutdownGraceSeconds: number;
  /**
   * Absolute path of the restart-safe state journal (`state.file`); `undefined` for `state.ephemeral`, where a restart
   * forgets the spent daily budget and unsettled transactions (allowed only when NODE_ENV=development or NODE_ENV=test).
   */
  readonly stateFile?: string;
  readonly chains: readonly ChainRuntimeConfig[];
}

/** Inputs besides the JSON itself. */
export interface ConfigContext {
  readonly env: Env;
  /** Address of the hot key; default `feeTo`. */
  readonly hotKeyAddress: Address;
  /** Returns the manifest JSON text for a chain id, or `undefined` when none exists. */
  readonly readManifest: (chainId: number) => string | undefined;
  /** Compressed secp256k1 release public keys; manifests fail closed without a matching key. */
  readonly releaseKeys?: readonly string[] | undefined;
}

function bad(path: string, why: string): never {
  throw new ConfigError(`config ${path}: ${why}`);
}

function numberOr(o: JsonObject, key: string, path: string, def: number, min: number, max: number, integer = true): number {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isFinite(v) || (integer && !Number.isInteger(v)) || v < min || v > max) {
    return bad(`${path}.${key}`, `must be a number in ${String(min)}..${String(max)}`);
  }
  return v;
}

function boolOr(o: JsonObject, key: string, path: string, def: boolean): boolean {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== 'boolean') return bad(`${path}.${key}`, 'must be a boolean');
  return v;
}

function bigOf(o: JsonObject, key: string, path: string, min: bigint): bigint {
  const v = o[key];
  if (typeof v !== 'string' || !/^(?:0|[1-9][0-9]{0,40})$/.test(v) || BigInt(v) < min) {
    return bad(`${path}.${key}`, `must be a decimal string >= ${min.toString()}`);
  }
  return BigInt(v);
}

function sub(o: JsonObject, key: string, path: string, allowed: readonly string[]): JsonObject {
  const v = o[key];
  if (v === undefined) return {};
  return objectAt(v, `${path}.${key}`, [], allowed);
}

/** Converts validation errors of the shared request helpers into startup errors. */
function wrap<T>(fn: () => T, path: string): T {
  try {
    return fn();
  } catch {
    return bad(path, 'invalid');
  }
}

/** Shape of a configuration key. Anything else is not echoed back: it could be a secret pasted in the wrong place. */
const KEY_SHAPE = /^[a-z][A-Za-z0-9]{0,30}$/;

/**
 * {@link parseObject} for the configuration file, whose errors name an unknown key (L5-07): a bare `invalid` left
 * operators guessing, for example after `trustProxyHops` was replaced by `trustedProxies`.
 */
function objectAt(v: unknown, path: string, required: readonly string[], optional: readonly string[] = []): JsonObject {
  if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
    const unknown = Object.keys(v).find((k) => !required.includes(k) && !optional.includes(k));
    if (unknown === 'trustProxyHops') {
      return bad(`${path}.trustProxyHops`, 'unknown key; it was replaced by trustedProxies, the list of reverse-proxy addresses or CIDR blocks whose X-Forwarded-For is honoured (apps/relayer/README.md)');
    }
    if (unknown !== undefined) return KEY_SHAPE.test(unknown) ? bad(`${path}.${unknown}`, 'unknown key') : bad(path, 'unknown key (name not shown)');
  }
  return wrap(() => parseObject(v, 'config', required, optional), path);
}

function parseOrigins(v: unknown, allowOnionOrigins: boolean): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 32) return bad('allowedOrigins', 'must be a non-empty array (max 32)');
  return v.map((x: unknown): string => {
    if (typeof x !== 'string') return bad('allowedOrigins', 'entries must be strings');
    let u: URL;
    try {
      u = new URL(x);
    } catch {
      return bad('allowedOrigins', 'entry is not a URL');
    }
    if (u.origin !== x) return bad('allowedOrigins', 'entries must be exact origins with no path, query, or fragment');
    const bareHost = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (bareHost.endsWith('.onion')) {
      const exactRawHost = x.slice(u.protocol.length + 2).split(':')[0] ?? '';
      if (!isValidV3OnionHost(exactRawHost) || !(u.protocol === 'https:' || (u.protocol === 'http:' && allowOnionOrigins))) {
        return bad('allowedOrigins', 'onion entries must be canonical lowercase v3 .onion origins (http requires allowOnionOrigins: true)');
      }
      return x;
    }
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local))) {
      return bad('allowedOrigins', 'entries must be exact https origins (http only for localhost or v3 .onion with allowOnionOrigins); no wildcards');
    }
    return x;
  });
}

function parseTokens(chainId: number, v: unknown, path: string): AllowedToken[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 64) return bad(`${path}.tokens`, 'must be a non-empty array (max 64)');
  const seen = new Set<string>();
  return v.map((raw: unknown, i): AllowedToken => {
    const p = `${path}.tokens[${String(i)}]`;
    const t = objectAt(raw, p, ['address', 'usdStable'], ['symbol', 'decimals', 'permit']);
    if (t['usdStable'] !== true) return bad(p, 'only USD stablecoins are supported in v1 (usdStable must be true)');
    const address = wrap(() => parseAddress(t['address'], 'token'), `${p}.address`);
    if (seen.has(address)) return bad(p, 'duplicate token');
    seen.add(address);
    const known = findToken(chainId, address);
    if (known !== undefined) {
      if ((t['decimals'] !== undefined && t['decimals'] !== known.decimals) || (t['permit'] !== undefined && t['permit'] !== known.permit)) {
        return bad(p, 'conflicts with the chain-adapters allowlist entry');
      }
      return { address: known.address, symbol: known.symbol, decimals: known.decimals, permit: known.permit, usdStable: true };
    }
    const symbol = t['symbol'];
    if (typeof symbol !== 'string' || !/^[A-Za-z0-9._-]{1,16}$/.test(symbol)) return bad(`${p}.symbol`, 'required for tokens outside the adapter allowlist');
    const decimals = numberOr(t, 'decimals', p, -1, 0, 36);
    if (decimals < 0) return bad(`${p}.decimals`, 'required for tokens outside the adapter allowlist');
    if (typeof t['permit'] !== 'boolean') return bad(`${p}.permit`, 'required boolean for tokens outside the adapter allowlist');
    return { address, symbol, decimals, permit: t['permit'], usdStable: true };
  });
}

function parseChain(
  raw: unknown,
  i: number,
  top: { allowDevChain: boolean; insecureRpc: boolean; allowOnionHttp: boolean; allowFeeToHotKey: boolean },
  ctx: ConfigContext,
): ChainRuntimeConfig {
  const path = `chains[${String(i)}]`;
  const c = objectAt(
    raw,
    path,
    ['chainId', 'tokens', 'gasUnits', 'maxGasLimit', 'maxGasPriceWei', 'dailyBudgetWei', 'minBalanceWei'],
    ['rpcUrl', 'rpcUrlEnv', 'secondaryRpcUrl', 'secondaryRpcUrlEnv', 'submit', 'sweepRelayer', 'feeTo', 'nativeUsdPrice', 'nativeUsdFeed'],
  );
  const chainId = c['chainId'];
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId < 1) return bad(`${path}.chainId`, 'invalid');

  const known = findChain(chainId);
  const manifestText = ctx.readManifest(chainId);
  let name: string;
  if (known === undefined) {
    if (!(top.allowDevChain && chainId === DEV_CHAIN_ID)) return bad(`${path}.chainId`, 'unknown chain');
    name = 'Local development chain';
  } else {
    name = known.name;
    if (!known.testnet) {
      if (manifestText === undefined) return bad(path, 'mainnet requires a deployment manifest');
      if (ctx.env['ALLOW_MAINNET'] !== '1') return bad(path, 'mainnet requires ALLOW_MAINNET=1');
    } else {
      requireEnabledChain(chainId);
    }
  }

  let sweepRelayer: Address | undefined;
  let manifest: DeploymentManifest | undefined;
  if (manifestText !== undefined) {
    manifest = loadDeployment(manifestText, chainId);
    // CHAIN-ADAPTERS-05: authenticate the structured manifest before trusting any deployment field.
    try {
      if (verifyObjectManifestSignature(manifest, ctx.releaseKeys ?? []).status !== 'valid') throw new Error('invalid manifest signature');
    } catch {
      return bad(`${path}`, 'deployment manifest signature check failed (unsigned or invalid manifest refused)');
    }
    sweepRelayer = manifest.sweepRelayer;
  }
  if (c['sweepRelayer'] !== undefined) {
    const configured = wrap(() => parseAddress(c['sweepRelayer'], 'sweepRelayer'), `${path}.sweepRelayer`);
    if (sweepRelayer !== undefined && configured !== sweepRelayer) return bad(`${path}.sweepRelayer`, 'differs from the deployment manifest');
    sweepRelayer = configured;
  }
  if (sweepRelayer === undefined) return bad(`${path}.sweepRelayer`, 'no manifest and no sweepRelayer configured');

  const allowFeeToHotKey = top.allowFeeToHotKey;
  if (c['feeTo'] === undefined && !allowFeeToHotKey) return bad(`${path}.feeTo`, 'required; set allowFeeToHotKey only if the hot key must receive fees');
  const feeTo = c['feeTo'] === undefined ? ctx.hotKeyAddress : wrap(() => parseAddress(c['feeTo'], 'feeTo'), `${path}.feeTo`);
  if (feeTo === sweepRelayer) return bad(`${path}.feeTo`, 'must not be the sweep relayer contract');
  if (feeTo === ctx.hotKeyAddress && !allowFeeToHotKey) return bad(`${path}.feeTo`, 'must differ from the hot key unless allowFeeToHotKey is enabled');
  const feeToNumber = BigInt(feeTo);
  if (feeToNumber === 0n || (feeToNumber >= 1n && feeToNumber <= 10n)) return bad(`${path}.feeTo`, 'must not be the zero or a precompile address');

  const urlOpts = { allowInsecureLocalhost: top.insecureRpc, allowOnionHttp: top.allowOnionHttp };
  if ((c['rpcUrl'] === undefined) === (c['rpcUrlEnv'] === undefined)) return bad(path, 'set exactly one of rpcUrl and rpcUrlEnv');
  const envName = c['rpcUrlEnv'];
  if (envName !== undefined && (typeof envName !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(envName))) return bad(`${path}.rpcUrlEnv`, 'must be an env var name');
  const rpcRaw = typeof envName === 'string' ? ctx.env[envName] : c['rpcUrl'];
  if (typeof rpcRaw !== 'string' || rpcRaw === '') return bad(`${path}.rpcUrl`, 'missing');
  let rpcUrl: string;
  try {
    rpcUrl = validateRpcUrl(rpcRaw, urlOpts);
  } catch {
    return bad(`${path}.rpcUrl`, 'rejected (https/wss only; credentials in URL not allowed)');
  }

  let secondaryRpcUrl: string | undefined;
  if (c['secondaryRpcUrl'] !== undefined || c['secondaryRpcUrlEnv'] !== undefined) {
    if (c['secondaryRpcUrl'] !== undefined && c['secondaryRpcUrlEnv'] !== undefined) return bad(`${path}.secondaryRpcUrl`, 'set exactly one endpoint source');
    const secondaryEnv = c['secondaryRpcUrlEnv'];
    if (secondaryEnv !== undefined && (typeof secondaryEnv !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(secondaryEnv))) return bad(`${path}.secondaryRpcUrlEnv`, 'must be an env var name');
    const rawSecondary = typeof secondaryEnv === 'string' ? ctx.env[secondaryEnv] : c['secondaryRpcUrl'];
    try {
      if (typeof rawSecondary !== 'string') throw new Error('missing');
      secondaryRpcUrl = validateRpcUrl(rawSecondary, urlOpts);
      if (secondaryRpcUrl === rpcUrl) throw new Error('same endpoint');
    } catch { return bad(`${path}.secondaryRpcUrl`, 'must be a distinct valid endpoint'); }
  }

  let submit: ChainSubmitConfig | undefined;
  if (c['submit'] !== undefined) {
    const subCfg = objectAt(c['submit'], `${path}.submit`, [], ['privateEndpoint', 'privateEndpointEnv', 'fallbackPublic']);
    if ((subCfg['privateEndpoint'] === undefined) === (subCfg['privateEndpointEnv'] === undefined)) {
      return bad(`${path}.submit`, 'set exactly one of privateEndpoint and privateEndpointEnv');
    }
    const submitEnv = subCfg['privateEndpointEnv'];
    if (submitEnv !== undefined && (typeof submitEnv !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(submitEnv))) {
      return bad(`${path}.submit.privateEndpointEnv`, 'must be an env var name');
    }
    const rawSubmit = typeof submitEnv === 'string' ? ctx.env[submitEnv] : subCfg['privateEndpoint'];
    if (typeof rawSubmit !== 'string' || rawSubmit === '') return bad(`${path}.submit.privateEndpoint`, 'missing');
    let privateEndpoint: string;
    try {
      privateEndpoint = validateRpcUrl(rawSubmit, urlOpts);
    } catch {
      return bad(`${path}.submit.privateEndpoint`, 'rejected (valid https or Tor v3 onion endpoint required)');
    }
    if (!privateEndpoint.startsWith('http://') && !privateEndpoint.startsWith('https://')) {
      return bad(`${path}.submit.privateEndpoint`, 'must be http(s)');
    }
    submit = {
      privateEndpoint,
      fallbackPublic: boolOr(subCfg, 'fallbackPublic', `${path}.submit`, false),
    };
  }

  if ((c['nativeUsdPrice'] === undefined) === (c['nativeUsdFeed'] === undefined)) return bad(path, 'set exactly one of nativeUsdPrice and nativeUsdFeed');
  let nativeUsdMicro: bigint | undefined;
  let nativeUsdFeed: ChainRuntimeConfig['nativeUsdFeed'];
  if (c['nativeUsdFeed'] !== undefined) {
    const selection = objectAt(c['nativeUsdFeed'], `${path}.nativeUsdFeed`, ['maxAgeSeconds']);
    const feed = known === undefined ? undefined : findFeed(chainId, known.nativeSymbol, 'USD');
    if (feed?.decimals === undefined) return bad(`${path}.nativeUsdFeed`, 'no sourced native/USD feed in the configured registry');
    nativeUsdFeed = { feed: { ...feed, decimals: feed.decimals }, maxAgeSeconds: numberOr(selection, 'maxAgeSeconds', `${path}.nativeUsdFeed`, 0, 1, 604_800) };
  } else {
    try { nativeUsdMicro = parseUsdMicro(typeof c['nativeUsdPrice'] === 'string' ? c['nativeUsdPrice'] : ''); }
    catch { return bad(`${path}.nativeUsdPrice`, 'must be a positive decimal string with <= 6 fractional digits'); }
  }
  const gu = sub(c, 'gasUnits', path, ['sweep', 'sweepWithPermit']);
  const gasUnits = { sweep: bigOf(gu, 'sweep', `${path}.gasUnits`, 21_000n), sweepWithPermit: bigOf(gu, 'sweepWithPermit', `${path}.gasUnits`, 21_000n) };

  return {
    chainId,
    name,
    rpcUrl,
    ...(secondaryRpcUrl === undefined ? {} : { secondaryRpcUrl }),
    ...(submit === undefined ? {} : { submit }),
    sweepRelayer: getAddress(sweepRelayer),
    feeTo,
    tokens: parseTokens(chainId, c['tokens'], path),
    ...(nativeUsdMicro === undefined ? {} : { nativeUsdMicro }),
    ...(nativeUsdFeed === undefined ? {} : { nativeUsdFeed }),
    gasUnits,
    maxGasLimit: bigOf(c, 'maxGasLimit', path, 21_000n),
    maxGasPriceWei: bigOf(c, 'maxGasPriceWei', path, 1n),
    dailyBudgetWei: bigOf(c, 'dailyBudgetWei', path, 1n),
    minBalanceWei: bigOf(c, 'minBalanceWei', path, 0n),
    ...(manifest === undefined ? {} : { manifest }),
  };
}

/** Parse the release-key allowlist from its comma-separated environment setting. */
export function parseReleaseKeys(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === '') return [];
  const keys = value.split(',').map((key) => key.trim());
  if (keys.length > 8 || keys.some((key) => !/^(?:02|03)[0-9a-fA-F]{64}$/.test(key))) {
    throw new ConfigError('GHOSTPAY_RELEASE_PUBKEYS must contain up to 8 compressed secp256k1 keys');
  }
  return keys;
}

function bigOr(o: JsonObject, key: string, path: string, def: bigint): bigint {
  const v = o[key];
  if (v === undefined) return def;
  if (typeof v !== 'string' || !/^(?:0|[1-9][0-9]{0,30})$/.test(v)) return bad(`${path}.${key}`, 'must be a decimal string of wei');
  return BigInt(v);
}

function parseTrustedProxies(v: unknown): readonly string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 32) return bad('trustedProxies', 'must be an array of at most 32 addresses or CIDR blocks');
  const out: string[] = [];
  for (const e of v) {
    if (typeof e !== 'string' || e.length > 64) return bad('trustedProxies', 'entries must be strings');
    try {
      new TrustedProxies([e]);
    } catch {
      return bad('trustedProxies', 'entry is not an IP address or CIDR block');
    }
    out.push(e);
  }
  return out;
}

function parseUpstreamTransport(raw: unknown, ctx: ConfigContext): UpstreamTransportConfig {
  if (raw === undefined) {
    let envTor: TorConfig;
    try {
      envTor = parseTorEnv(ctx.env);
    } catch (e) {
      return bad('upstream.transport', e instanceof NetTransportError ? `${e.code}: ${e.message}` : 'invalid GHOSTPAY_TOR_* environment');
    }
    if (!envTor.enabled) return { type: 'direct' };
    return { type: 'socks5h', tor: envTor, retries: 2, baseDelayMs: 500 };
  }
  const up = objectAt(raw, 'upstream', ['transport']);
  const tr = objectAt(
    up['transport'],
    'upstream.transport',
    ['type'],
    ['url', 'urlEnv', 'isolate', 'connectTimeoutMs', 'requestTimeoutMs', 'retries', 'baseDelayMs', 'allowOnion', 'allowNonLoopbackProxy'],
  );
  const type = tr['type'];
  if (type === 'direct') {
    const extra = Object.keys(tr).find((k) => k !== 'type');
    if (extra !== undefined) return bad(`upstream.transport.${extra}`, 'not allowed when type is direct');
    return { type: 'direct' };
  }
  if (type !== 'socks5h') return bad('upstream.transport.type', 'must be direct or socks5h');
  if (tr['url'] !== undefined && tr['urlEnv'] !== undefined) return bad('upstream.transport', 'set at most one of url and urlEnv');
  let proxyUrl: string | undefined;
  if (tr['urlEnv'] !== undefined) {
    const name = tr['urlEnv'];
    if (typeof name !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) return bad('upstream.transport.urlEnv', 'must be an env var name');
    const val = ctx.env[name];
    if (typeof val !== 'string' || val.trim() === '') return bad('upstream.transport.urlEnv', 'environment variable is unset');
    proxyUrl = val.trim();
  } else if (tr['url'] !== undefined) {
    if (typeof tr['url'] !== 'string' || tr['url'].trim() === '') return bad('upstream.transport.url', 'must be a non-empty string');
    proxyUrl = tr['url'].trim();
  }
  const retries = numberOr(tr, 'retries', 'upstream.transport', 2, 0, 5);
  const baseDelayMs = numberOr(tr, 'baseDelayMs', 'upstream.transport', 500, 1, 30_000);
  try {
    const tor = parseTorConfig({
      enabled: true,
      strict: true,
      ...(proxyUrl === undefined ? {} : { proxyUrl }),
      ...(tr['isolate'] === undefined ? {} : { isolate: tr['isolate'] }),
      ...(tr['connectTimeoutMs'] === undefined ? {} : { connectTimeoutMs: tr['connectTimeoutMs'] }),
      ...(tr['requestTimeoutMs'] === undefined ? {} : { requestTimeoutMs: tr['requestTimeoutMs'] }),
      ...(tr['allowOnion'] === undefined ? {} : { allowOnion: tr['allowOnion'] }),
      ...(tr['allowNonLoopbackProxy'] === undefined ? {} : { allowNonLoopbackProxy: tr['allowNonLoopbackProxy'] }),
    });
    return { type: 'socks5h', tor, retries, baseDelayMs };
  } catch (e) {
    return bad('upstream.transport', e instanceof NetTransportError ? `${e.code}: ${e.message}` : 'invalid Tor transport config');
  }
}

function envNameOf(o: JsonObject, key: string): string | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^[A-Z_][A-Z0-9_]{0,63}$/.test(v)) return bad(key, 'must be an env var name');
  return v;
}

/** Resolves the metrics bearer token and the alert webhook URL from the environment (names only in the file). */
function optionalSecrets(
  o: JsonObject,
  ctx: ConfigContext,
  allowOnionWebhook: boolean,
): { metricsEnabled: boolean; metricsBind: string; metricsPort: number; metricsToken?: string; alertWebhookUrl?: string; alertWebhookAllowedHosts?: readonly string[]; alertWebhookSecret?: string } {
  const out: { metricsEnabled: boolean; metricsBind: string; metricsPort: number; metricsToken?: string; alertWebhookUrl?: string; alertWebhookAllowedHosts?: readonly string[]; alertWebhookSecret?: string } = {
    metricsEnabled: ctx.env['METRICS_ENABLED'] === '1',
    metricsBind: ctx.env['METRICS_BIND'] ?? '127.0.0.1',
    metricsPort: Number(ctx.env['METRICS_PORT'] ?? '9464'),
  };
  if (ctx.env['METRICS_ENABLED'] !== undefined && !['0', '1'].includes(ctx.env['METRICS_ENABLED'] ?? '')) return bad('METRICS_ENABLED', 'must be 0 or 1');
  if (ctx.env['METRICS_BIND'] !== undefined && isIP(out.metricsBind) === 0) return bad('METRICS_BIND', 'must be an IP address');
  if (ctx.env['METRICS_PORT'] !== undefined && !/^\d{1,5}$/.test(ctx.env['METRICS_PORT'])) return bad('METRICS_PORT', 'must be an integer from 0 to 65535');
  if (!Number.isInteger(out.metricsPort) || out.metricsPort < 0 || out.metricsPort > 65535) return bad('METRICS_PORT', 'must be an integer from 0 to 65535');
  if (ctx.env['METRICS_TOKEN'] !== undefined) {
    const token = ctx.env['METRICS_TOKEN'];
    if (!/^[A-Za-z0-9._~+/=-]{32,256}$/.test(token)) return bad('METRICS_TOKEN', 'must hold a token of 32..256 URL-safe characters');
    out.metricsToken = token;
  }
  const tokenVar = envNameOf(o, 'metricsTokenEnv');
  if (tokenVar !== undefined) {
    const t = out.metricsToken ?? ctx.env[tokenVar];
    if (typeof t !== 'string' || !/^[A-Za-z0-9._~+/=-]{32,256}$/.test(t)) return bad('metricsTokenEnv', 'variable must hold a token of 32..256 URL-safe characters');
    out.metricsToken = t;
  }
  const hookVar = envNameOf(o, 'alertWebhookUrlEnv');
  const rawUrl = ctx.env['ALERT_WEBHOOK_URL'] ?? (hookVar === undefined ? undefined : ctx.env[hookVar]);
  if (rawUrl !== undefined || hookVar !== undefined) {
    let u: URL | undefined;
    try {
      u = rawUrl === undefined ? undefined : new URL(rawUrl);
    } catch {
      u = undefined;
    }
    const bareHost = u?.hostname.toLowerCase().replace(/\.+$/, '') ?? '';
    let validWebhook = false;
    if (u !== undefined && u.username === '' && u.password === '') {
      if (bareHost.endsWith('.onion')) {
        if (allowOnionWebhook) {
          try {
            validateOnionUrl(rawUrl as string, { allowHttp: true });
            validWebhook = true;
          } catch {
            validWebhook = false;
          }
        }
      } else if (u.protocol === 'https:') {
        validWebhook = true;
      }
    }
    if (u === undefined || !validWebhook) return bad('alertWebhookUrlEnv', 'variable must hold an https URL (or Tor v3 onion URL when Tor egress is active) without credentials');
    out.alertWebhookUrl = u.toString();
    const hosts = (ctx.env['ALERT_WEBHOOK_ALLOWED_HOSTS'] ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
    const validHost = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))+$/;
    if (hosts.length === 0 || hosts.some((h) => !validHost.test(h)) || !hosts.includes(u.hostname.toLowerCase().replace(/\.$/, ''))) return bad('ALERT_WEBHOOK_ALLOWED_HOSTS', 'must allow the alert URL host');
    out.alertWebhookAllowedHosts = hosts;
    const secret = ctx.env['ALERT_WEBHOOK_SECRET'];
    if (typeof secret !== 'string' || secret.length < 32 || secret.length > 256) return bad('ALERT_WEBHOOK_SECRET', 'must contain 32..256 characters');
    out.alertWebhookSecret = secret;
  }
  return out;
}

/**
 * Validates the raw configuration object strictly (unknown keys rejected, everything bounded).
 *
 * @param raw Parsed JSON.
 * @param ctx Environment, hot-key address and manifest reader.
 * @returns Resolved configuration.
 * @throws {ConfigError} on any problem; the message never contains secret values.
 */
export function parseConfig(raw: unknown, ctx: ConfigContext): RelayerConfig {
  const o = objectAt(
    raw,
    '$',
    ['allowedOrigins', 'chains'],
    ['listen', 'upstream', 'allowOnionOrigins', 'allowDevChain', 'allowInsecureLocalhostRpc', 'trustedProxies', 'allowFeeToHotKey', 'gas', 'quoteTtlSeconds', 'deadline', 'rateLimit', 'breaker', 'lossBudget', 'queue', 'shutdownGraceSeconds', 'metricsTokenEnv', 'alertWebhookUrlEnv', 'state'],
  );
  const stateFile = parseState(o['state'], ctx);
  const upstreamTransport = parseUpstreamTransport(o['upstream'], ctx);
  const allowOnionHttp = upstreamTransport.type === 'socks5h' && upstreamTransport.tor.allowOnion;
  const allowOnionOrigins = boolOr(o, 'allowOnionOrigins', '$', false);
  const listen = sub(o, 'listen', '$', ['host', 'port', 'unix']);
  let listenUnix: string | undefined;
  if (listen['unix'] !== undefined) {
    if (listen['host'] !== undefined || listen['port'] !== undefined) {
      return bad('listen.unix', 'mutually exclusive with listen.host and listen.port');
    }
    const u = listen['unix'];
    if (typeof u !== 'string' || !isAbsolute(u) || u.length < 2 || u.length > 104 || u.includes('\0') || u.endsWith('/')) {
      return bad('listen.unix', 'must be an absolute POSIX socket path (<= 104 chars, no trailing slash)');
    }
    listenUnix = u;
  }
  const host = listen['host'] ?? '127.0.0.1';
  if (typeof host !== 'string' || host === '' || host.length > 255) return bad('listen.host', 'invalid');
  const dl = sub(o, 'deadline', '$', ['minSeconds', 'maxSeconds']);
  const minDeadlineSeconds = numberOr(dl, 'minSeconds', 'deadline', 30, 1, MAX_DEADLINE_WINDOW_SECONDS);
  const maxDeadlineSeconds = numberOr(dl, 'maxSeconds', 'deadline', MAX_DEADLINE_WINDOW_SECONDS, 1, MAX_DEADLINE_WINDOW_SECONDS);
  if (minDeadlineSeconds >= maxDeadlineSeconds) return bad('deadline', 'minSeconds must be below maxSeconds');
  const rl = sub(o, 'rateLimit', '$', ['bucketBy', 'ipPerMinute', 'ipBurst', 'ownerPerMinute', 'ownerBurst', 'maxKeys', 'saltRotationHours', 'quoteGlobalPerMinute', 'quoteGlobalBurst', 'quoteGroupPerMinute', 'quoteGroupBurst']);
  const rawBucketBy = rl['bucketBy'];
  let bucketBy: RateLimitBucketBy;
  if (rawBucketBy === undefined) {
    bucketBy = listenUnix !== undefined ? 'owner+global' : 'ip';
  } else if (rawBucketBy === 'ip' || rawBucketBy === 'owner+global') {
    if (listenUnix !== undefined && rawBucketBy === 'ip') {
      return bad('rateLimit.bucketBy', 'listen.unix requires bucketBy = "owner+global" (Unix sockets have no client IP)');
    }
    bucketBy = rawBucketBy;
  } else {
    return bad('rateLimit.bucketBy', 'must be "ip" or "owner+global"');
  }
  const br = sub(o, 'breaker', '$', ['windowSize', 'minSamples', 'failureRatio', 'cooldownSeconds', 'probeTimeoutSeconds']);
  const lb = sub(o, 'lossBudget', '$', ['windowSeconds', 'perKeyWei', 'globalWei', 'maxKeys']);
  const ga = sub(o, 'gas', '$', ['coverPercent', 'maxMovePercent', 'quoteCacheSeconds', 'griefReserveBps']);
  const q = sub(o, 'queue', '$', ['maxPending', 'receiptTimeoutSeconds']);
  const allowDevChain = boolOr(o, 'allowDevChain', '$', false);
  const allowInsecureLocalhostRpc = boolOr(o, 'allowInsecureLocalhostRpc', '$', false);
  const allowFeeToHotKey = boolOr(o, 'allowFeeToHotKey', '$', false);

  const chainsRaw = o['chains'];
  if (!Array.isArray(chainsRaw) || chainsRaw.length === 0 || chainsRaw.length > 16) return bad('chains', 'must be a non-empty array (max 16)');
  const chains = chainsRaw.map((x: unknown, i) => parseChain(x, i, { allowDevChain, insecureRpc: allowInsecureLocalhostRpc, allowOnionHttp, allowFeeToHotKey }, ctx));
  if (new Set(chains.map((c) => c.chainId)).size !== chains.length) return bad('chains', 'duplicate chainId');

  const windowSize = numberOr(br, 'windowSize', 'breaker', 20, 2, 1000);
  return {
    host,
    port: numberOr(listen, 'port', 'listen', 8787, 0, 65535),
    ...(listenUnix === undefined ? {} : { listenUnix }),
    allowedOrigins: parseOrigins(o['allowedOrigins'], allowOnionOrigins),
    allowOnionOrigins,
    allowInsecureLocalhostRpc,
    upstreamTransport,
    trustedProxies: parseTrustedProxies(o['trustedProxies']),
    allowFeeToHotKey,
    gas: {
      coverPercent: numberOr(ga, 'coverPercent', 'gas', 100, 1, 300),
      maxMovePercent: numberOr(ga, 'maxMovePercent', 'gas', 25, 0, 500),
      quoteCacheSeconds: numberOr(ga, 'quoteCacheSeconds', 'gas', 3, 0, 60),
      griefReserveBps: numberOr(ga, 'griefReserveBps', 'gas', 0, 0, 5000),
    },
    // Spec 04: quote TTL <= 60 s bounds how long a priced gas cost can be held against the relayer.
    quoteTtlSeconds: numberOr(o, 'quoteTtlSeconds', '$', 60, 10, 60),
    minDeadlineSeconds,
    maxDeadlineSeconds,
    rateLimit: {
      bucketBy,
      ipPerMinute: numberOr(rl, 'ipPerMinute', 'rateLimit', 30, 1, 100_000, false),
      ipBurst: numberOr(rl, 'ipBurst', 'rateLimit', 10, 1, 100_000, false),
      ownerPerMinute: numberOr(rl, 'ownerPerMinute', 'rateLimit', 6, 1, 100_000, false),
      ownerBurst: numberOr(rl, 'ownerBurst', 'rateLimit', 3, 1, 100_000, false),
      maxKeys: numberOr(rl, 'maxKeys', 'rateLimit', 10_000, 16, 1_000_000),
      saltRotationHours: numberOr(rl, 'saltRotationHours', 'rateLimit', 24, 1, 24),
      quoteGlobalPerMinute: numberOr(rl, 'quoteGlobalPerMinute', 'rateLimit', 600, 1, 1_000_000, false),
      quoteGlobalBurst: numberOr(rl, 'quoteGlobalBurst', 'rateLimit', 100, 1, 1_000_000, false),
      quoteGroupPerMinute: numberOr(rl, 'quoteGroupPerMinute', 'rateLimit', 60, 1, 1_000_000, false),
      quoteGroupBurst: numberOr(rl, 'quoteGroupBurst', 'rateLimit', 20, 1, 1_000_000, false),
    },
    breaker: {
      windowSize,
      minSamples: numberOr(br, 'minSamples', 'breaker', Math.min(5, windowSize), 1, windowSize),
      failureRatio: numberOr(br, 'failureRatio', 'breaker', 0.5, 0.01, 1, false),
      cooldownSeconds: numberOr(br, 'cooldownSeconds', 'breaker', 60, 1, 86_400),
      probeTimeoutSeconds: numberOr(br, 'probeTimeoutSeconds', 'breaker', 60, 1, 3600),
    },
    lossBudget: {
      windowSeconds: numberOr(lb, 'windowSeconds', 'lossBudget', 3600, 60, 86_400),
      perKeyWei: bigOr(lb, 'perKeyWei', 'lossBudget', 5n * 10n ** 15n),
      globalWei: bigOr(lb, 'globalWei', 'lossBudget', 5n * 10n ** 16n),
      maxKeys: numberOr(lb, 'maxKeys', 'lossBudget', 10_000, 16, 1_000_000),
    },
    ...optionalSecrets(o, ctx, allowOnionHttp),
    queue: {
      maxPending: numberOr(q, 'maxPending', 'queue', 16, 1, 1024),
      receiptTimeoutSeconds: numberOr(q, 'receiptTimeoutSeconds', 'queue', 120, 5, 3600),
    },
    shutdownGraceSeconds: numberOr(o, 'shutdownGraceSeconds', '$', 15, 1, 300),
    ...(stateFile === undefined ? {} : { stateFile }),
    chains,
  };
}

/**
 * `state`: exactly one of `{ "file": "/abs/path.json" }` (restart-safe budget and transaction journal) or
 * `{ "ephemeral": true }`. Required, so an operator cannot lose restart safety by omission.
 */
function parseState(raw: unknown, ctx: ConfigContext): string | undefined {
  if (raw === undefined) return bad('state', 'required: { "file": "/abs/path" } or { "ephemeral": true }');
  const s = objectAt(raw, 'state', [], ['file', 'ephemeral']);
  const file = s['file'];
  const ephemeral = s['ephemeral'];
  if ((file === undefined) === (ephemeral === undefined)) return bad('state', 'set exactly one of file or ephemeral');
  if (ephemeral !== undefined) {
    if (ephemeral !== true) return bad('state.ephemeral', 'must be true');
    const mode = ctx.env['NODE_ENV'];
    if (mode !== 'development' && mode !== 'test') return bad('state.ephemeral', 'requires NODE_ENV=development or NODE_ENV=test');
    return undefined;
  }
  if (typeof file !== 'string' || !isAbsolute(file) || file.length > 1024 || file.includes('\0') || file.endsWith('/'))
    return bad('state.file', 'must be an absolute file path');
  return file;
}

/**
 * Reads the JSON config file and a manifest directory.
 *
 * @param configPath Path to the config JSON (max 64 KiB).
 * @param deploymentsDir Directory holding `<chainId>.json` manifests.
 * @param ctxBase Environment and hot-key address.
 * @returns Resolved configuration.
 * @throws {ConfigError} on read, parse or validation failure.
 */
export function loadConfigFile(configPath: string, deploymentsDir: string, ctxBase: Omit<ConfigContext, 'readManifest'>): RelayerConfig {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    throw new ConfigError('config file not readable');
  }
  if (text.length > 65_536) throw new ConfigError('config file too large');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError('config file is not valid JSON');
  }
  const readManifest = (chainId: number): string | undefined => {
    try {
      return readFileSync(join(deploymentsDir, `${String(chainId)}.json`), 'utf8');
    } catch {
      return undefined;
    }
  };
  return parseConfig(raw, { ...ctxBase, readManifest });
}
