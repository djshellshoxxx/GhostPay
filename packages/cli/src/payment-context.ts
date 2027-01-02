import { createHash } from 'node:crypto';
import {
  ChainAdapterError, MAX_MANIFEST_BYTES, RpcHttpError, createClient, findChain, manifestDigest, validateManifest,
  validateRpcUrl, verifyDeployment, verifyObjectManifestSignature,
  type ChainConfig, type DeploymentManifest, type ManifestSignatureResult, type RpcClient, type RpcTransport,
} from '@ghostpay/chain-adapters';
import { SolanaStealthError } from '@ghostpay/chain-solana';
import { TronError } from '@ghostpay/chain-tron';
import { parseStrictJson } from '@ghostpay/invoice-schema';
import {
  DEFAULT_TOR_CONFIG, NetTransportError, createResilientTorTransport, parseTorConfig, parseTorEnv,
  type Purpose, type TorConfig,
} from '@ghostpay/net-transport';
import { parseIntOption, requireValue, type Parsed } from './args.js';
import type { Ctx } from './ctx.js';
import { CliError, failError, ioError, usageError } from './io.js';

export const TOR_OPTS = {
  tor: 'flag',
  'tor-proxy': 'value',
  'tor-strict': 'flag',
  'tor-isolate': 'value',
  'tor-timeout-ms': 'value',
  'tor-allow-non-loopback-proxy': 'flag',
} as const;
export const ONLINE_OPTS = {
  online: 'flag',
  'rpc-file': 'value',
  'rpc-env': 'value',
  'secondary-rpc-file': 'value',
  'secondary-rpc-env': 'value',
  'allow-insecure-localhost': 'flag',
  ...TOR_OPTS,
} as const;
export const MANIFEST_OPTS = { manifest: 'value', 'manifest-digest': 'value', 'release-key': 'multi' } as const;
const MAX_RPC_CALLS = 256;
const MAX_RPC_BYTES = 16 * 1024 * 1024;
const RPC_DEADLINE_MS = 60_000;
const ONION_HOST_RE = /^https?:\/\/[^/?#]*\.onion\.*(?:[:/?#]|$)/i;

function mapNetTransportError(error: NetTransportError): CliError {
  const isConfig = ['PROXY_LOCAL_DNS', 'INVALID_CONFIG', 'ONION_URL', 'URL_REJECTED'].includes(error.code);
  return new CliError(isConfig ? 'config' : 'network', error.code, `Tor transport rejected (${error.code}): ${error.message}.`);
}

/** Map typed chain-adapter failures to sanitized CLI errors without leaking provider payloads. */
export function chainAdapterErrorToCli(error: ChainAdapterError): CliError {
  const kind = ['RPC_FAILURE', 'RESPONSE_TOO_LARGE'].includes(error.code) ? 'network'
    : ['RPC_URL_REJECTED', 'CHAIN_MISMATCH', 'INVALID_MANIFEST', 'DEPLOYMENT_UNVERIFIED'].includes(error.code) ? 'config'
      : error.code === 'CHAIN_DISABLED' ? 'unsupported' : 'fail';
  return new CliError(kind, error.code, `chain operation rejected (${error.code}).`);
}

/** Sanitize library/provider failures without leaking their response bodies or endpoints. */
export async function chainBoundary<T>(operation: () => Promise<T> | T): Promise<T> {
  try { return await operation(); } catch (error) {
    if (error instanceof CliError) throw error;
    if (error instanceof NetTransportError) throw mapNetTransportError(error);
    if (error instanceof ChainAdapterError) throw chainAdapterErrorToCli(error);
    // A retired recipient format has one fix (ask for the current one), so its code and the library's fixed,
    // value-free message reach the user; every other chain failure stays generic.
    if ((error instanceof SolanaStealthError || error instanceof TronError) && error.code === 'LEGACY_META_ADDRESS')
      throw failError(error.code, `chain input rejected (${error.code}): ${error.message}.`);
    throw failError('INVALID_INPUT', 'chain input or evidence is invalid.');
  }
}

/**
 * Resolves Tor settings from `GHOSTPAY_TOR_*` environment variables and CLI Tor flags.
 * Only called inside explicitly online commands (offline commands must not touch `env`).
 */
export function resolveCliTorConfig(ctx: Ctx, a: Parsed, forceEnabled = false): TorConfig {
  const proxyFlag = a.values.get('tor-proxy');
  const isolateFlag = a.values.get('tor-isolate');
  const timeoutFlag = a.values.get('tor-timeout-ms');
  // A Tor flag turns Tor on whatever the environment says, so it must also win over an environment that has
  // GHOSTPAY_TOR_STRICT=1 but no enabled Tor: parseTorEnv rejects that combination before any flag is read.
  // Without a Tor flag the environment is parsed unchanged, so STRICT=1 with Tor otherwise off stays refused.
  const flagEnabled = forceEnabled || a.flags.has('tor') || a.flags.has('tor-strict') || proxyFlag !== undefined;
  const envCfg = parseTorEnv(flagEnabled ? { ...ctx.io.env, GHOSTPAY_TOR_ENABLED: '1' } : ctx.io.env);
  const enabled = flagEnabled || envCfg.enabled;
  const torOptionEnv = [
    'GHOSTPAY_TOR_ISOLATE',
    'GHOSTPAY_TOR_CONNECT_TIMEOUT_MS',
    'GHOSTPAY_TOR_REQUEST_TIMEOUT_MS',
    'GHOSTPAY_TOR_RETRIES',
    'GHOSTPAY_TOR_BASE_DELAY_MS',
    'GHOSTPAY_TOR_ALLOW_ONION',
    'GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY',
  ].some((name) => {
    const value = ctx.io.env[name];
    return value !== undefined && value.trim() !== '';
  });
  if (!enabled && (isolateFlag !== undefined || timeoutFlag !== undefined || a.flags.has('tor-allow-non-loopback-proxy') || torOptionEnv)) {
    throw usageError('TOR_NOT_ENABLED', 'Tor options (--tor-isolate, --tor-timeout-ms, --tor-allow-non-loopback-proxy, or GHOSTPAY_TOR_* settings) need --tor, --tor-proxy or GHOSTPAY_TOR_ENABLED=1; refusing a direct connection.');
  }
  const requestTimeoutMs = timeoutFlag === undefined
    ? envCfg.requestTimeoutMs
    : parseIntOption(timeoutFlag, 'tor-timeout-ms', 1_000, 120_000);
  const connectTimeoutMs = Math.min(envCfg.connectTimeoutMs, requestTimeoutMs);
  const envStrictSet = ctx.io.env['GHOSTPAY_TOR_STRICT'] !== undefined && ctx.io.env['GHOSTPAY_TOR_STRICT'].trim() !== '';
  const strict = a.flags.has('tor-strict')
    ? true
    : envStrictSet
      ? envCfg.strict
      : enabled;
  const merged: Record<string, unknown> = {
    enabled,
    strict,
    proxyUrl: proxyFlag ?? envCfg.proxyUrl,
    isolate: isolateFlag ?? envCfg.isolate,
    connectTimeoutMs: enabled ? connectTimeoutMs : DEFAULT_TOR_CONFIG.connectTimeoutMs,
    requestTimeoutMs,
    retries: envCfg.retries,
    baseDelayMs: envCfg.baseDelayMs,
    allowOnion: envCfg.allowOnion,
    allowNonLoopbackProxy: a.flags.has('tor-allow-non-loopback-proxy') || envCfg.allowNonLoopbackProxy,
  };
  return parseTorConfig(merged);
}

/** Reads and validates a private RPC endpoint from `--<prefix>-file` or `--<prefix>-env`. */
export async function readRpcEndpoint(
  ctx: Ctx,
  a: Parsed,
  prefix: 'rpc' | 'secondary-rpc',
  opts: { readonly allowInsecureLocalhost: boolean; readonly torEnabled: boolean; readonly allowOnion: boolean },
): Promise<string> {
  const path = a.values.get(`${prefix}-file`);
  const name = a.values.get(`${prefix}-env`);
  if (path !== undefined && name !== undefined) throw usageError('RPC_SOURCE_AMBIGUOUS', 'choose one file or named environment source for each RPC endpoint.');
  if (path === undefined && name === undefined) throw usageError('RPC_SOURCE_MISSING', 'a private RPC endpoint source is required: --rpc-file PATH or --rpc-env NAME.');
  let value: string;
  if (path !== undefined) value = await ctx.secret(path);
  else {
    if (name === undefined || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) throw usageError('BAD_ENV_NAME', 'RPC environment options take a variable NAME, never its value.');
    const configured = ctx.io.env[name];
    if (configured === undefined || configured === '') throw ioError('ENV_UNSET', 'the requested RPC environment variable is not set.');
    value = configured;
  }
  const raw = value.trim();
  if (raw.length > 4096) throw new CliError('config', 'RPC_URL_REJECTED', 'RPC endpoint is too long.');
  if (ONION_HOST_RE.test(raw) && !opts.torEnabled) {
    throw new CliError('config', 'TOR_REQUIRED_FOR_ONION', 'a .onion RPC endpoint requires --tor (or GHOSTPAY_TOR_ENABLED=1) with a SOCKS5h proxy.');
  }
  if (ONION_HOST_RE.test(raw) && !opts.allowOnion) {
    throw new CliError('config', 'ONION_URL', 'onion destinations are disabled (GHOSTPAY_TOR_ALLOW_ONION=0).');
  }
  const url = validateRpcUrl(raw, {
    allowInsecureLocalhost: opts.allowInsecureLocalhost,
    allowOnionHttp: opts.torEnabled && opts.allowOnion,
  });
  if (!url.startsWith('https:') && !url.startsWith('http:')) throw new CliError('config', 'RPC_URL_REJECTED', 'the CLI RPC transport requires HTTPS, or explicit loopback HTTP.');
  return url;
}

export function configuredChain(a: Parsed, enabledOnly = false): ChainConfig {
  const id = parseIntOption(requireValue(a, 'chain'), 'chain', 1, Number.MAX_SAFE_INTEGER);
  const chain = findChain(id);
  if (chain === undefined) throw new CliError('unsupported', 'UNSUPPORTED_CHAIN', 'unknown chain identifier.');
  if (enabledOnly && (!chain.enabled || !chain.testnet))
    throw new CliError('unsupported', 'CHAIN_DISABLED', 'live GhostPay verification is limited to enabled testnets.');
  return chain;
}

export async function readManifest(ctx: Ctx, path: string, chainId: number): Promise<DeploymentManifest> {
  const text = await ctx.read(path);
  if (new TextEncoder().encode(text).length > MAX_MANIFEST_BYTES) throw failError('INVALID_MANIFEST', 'deployment manifest exceeds its size limit.');
  return validateManifest(parseStrictJson(text), chainId);
}

export function manifestTrust(m: DeploymentManifest, a: Parsed, required: boolean): {
  readonly digest: string; readonly trusted: boolean; readonly signature: ManifestSignatureResult;
} {
  const digest = manifestDigest(m);
  const requested = a.values.get('manifest-digest');
  if (requested !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(requested)) throw usageError('BAD_MANIFEST_DIGEST', '--manifest-digest must be a 32-byte 0x-hex digest obtained independently.');
  if (requested !== undefined && requested.toLowerCase() !== digest.toLowerCase())
    throw new CliError('config', 'MANIFEST_PIN_MISMATCH', 'manifest differs from the independently supplied digest.');
  const keys = a.multi.get('release-key') ?? [];
  if (keys.length > 16 || keys.some((key) => !/^(?:02|03)[0-9a-fA-F]{64}$/.test(key)))
    throw usageError('BAD_RELEASE_KEY', '--release-key requires a compressed secp256k1 public key (maximum 16).');
  const signature = verifyObjectManifestSignature(m, keys);
  if (keys.length > 0 && signature.status !== 'valid')
    throw new CliError('config', 'MANIFEST_SIGNATURE_INVALID', 'manifest does not have a valid signature from the supplied release keys.');
  const trusted = requested !== undefined || signature.status === 'valid';
  if (required && !trusted) throw new CliError('config', 'MANIFEST_TRUST_REQUIRED', 'supply an independently obtained --manifest-digest or --release-key before live verification.');
  return { digest, trusted, signature };
}

export interface RpcSession {
  readonly client: RpcClient;
  readonly secondary?: RpcClient;
  /** Binds the captured endpoint configuration without exposing endpoint values. */
  readonly providerFingerprint: string;
  readonly stats: { calls: number; bytes: number; transportFailures: number };
}

/** Explicit opt-in, private endpoints, one shared request/byte/time budget per invocation. */
export async function rpcSession(ctx: Ctx, a: Parsed, chain: ChainConfig, purpose: Purpose = 'read-address'): Promise<RpcSession> {
  if (!a.flags.has('online')) throw usageError('ONLINE_REQUIRED', 'this command needs explicit --online consent for read-only RPC requests.');
  const torConfig = resolveCliTorConfig(ctx, a);
  const allowInsecureLocalhost = a.flags.has('allow-insecure-localhost');
  const endpointOpts = { allowInsecureLocalhost, torEnabled: torConfig.enabled, allowOnion: torConfig.allowOnion };
  const primary = await readRpcEndpoint(ctx, a, 'rpc', endpointOpts);
  const secondaryUrl = a.values.has('secondary-rpc-file') || a.values.has('secondary-rpc-env')
    ? await readRpcEndpoint(ctx, a, 'secondary-rpc', endpointOpts)
    : undefined;
  if (secondaryUrl === primary) throw new CliError('config', 'DUPLICATE_PROVIDER', 'the secondary endpoint must differ from the primary endpoint.');

  // The session clock is the CLI's own (`ctx.io.nowSeconds()`, whole seconds), so the limit below holds to about
  // one second. It starts before the transports exist because the Tor wrappers are given the session deadline.
  const started = ctx.io.nowSeconds() * 1000;
  const deadlineMs = torConfig.enabled ? Math.max(RPC_DEADLINE_MS, torConfig.requestTimeoutMs * 6) : RPC_DEADLINE_MS;
  let primaryTransport: RpcTransport;
  let secondaryTransport: RpcTransport;
  if (torConfig.enabled) {
    if (ctx.io.createTorTransport === undefined) {
      throw new CliError('network', 'TOR_UNAVAILABLE', 'Tor transport is not available in this runtime; refusing clearnet fallback.');
    }
    const torPrimary = ctx.io.createTorTransport(torConfig);
    const check = await torPrimary.selfTest();
    if (!check.ok) {
      throw new CliError('network', 'TOR_PROXY_UNREACHABLE', 'Tor SOCKS5h proxy self-test failed; refusing clearnet fallback.');
    }
    // Retries live here, not in createClient: this wrapper backs off, rotates the circuit on every retry and
    // retries only transient failures (permanent SOCKS replies, redirects, 4xx and aborts are never retried).
    // Each provider's wrapper owns its factory, so rotating one never touches the other's circuit.
    // `deadlineAtMs` makes the session deadline a hard limit for retried requests too: wrapTransport below only
    // clamps a call at entry, and the wrapper gives every attempt a fresh per-attempt limit. It is on the same
    // CLI clock (whole seconds) as `started`, so the wrapper must read that clock rather than Date.now.
    const resilience = {
      maxRetries: torConfig.retries,
      baseDelayMs: torConfig.baseDelayMs,
      now: () => ctx.io.nowSeconds() * 1000,
      deadlineAtMs: started + deadlineMs,
    };
    primaryTransport = createResilientTorTransport(torPrimary, purpose, resilience);
    // Secondary provider uses an independent Tor credential source so two providers never share one circuit.
    secondaryTransport = secondaryUrl === undefined
      ? primaryTransport
      : createResilientTorTransport(ctx.io.createTorTransport(torConfig), purpose, resilience);
  } else {
    const direct = ctx.io.rpcTransport;
    if (direct === undefined) throw new CliError('network', 'RPC_UNAVAILABLE', 'no RPC transport is available in this runtime.');
    primaryTransport = direct;
    secondaryTransport = direct;
  }

  const fingerprintPayload = torConfig.enabled
    ? { chainId: chain.chainId, primary, secondary: secondaryUrl ?? null, allowInsecureLocalhost, tor: true, torIsolate: torConfig.isolate }
    : { chainId: chain.chainId, primary, secondary: secondaryUrl ?? null, allowInsecureLocalhost };
  const providerFingerprint = createHash('sha256').update('GhostPay/cli-rpc-configuration/v1\n').update(JSON.stringify(fingerprintPayload)).digest('hex');
  const stats = { calls: 0, bytes: 0, transportFailures: 0 };
  // Reserve each outstanding response's *maximum* before starting transport.
  // Both providers share this budget, including their initialization calls.
  let reservedBytes = 0;
  const wrapTransport = (inner: RpcTransport): RpcTransport => ({
    async send(url, body, init) {
      const remaining = deadlineMs - (ctx.io.nowSeconds() * 1000 - started);
      if (stats.calls >= MAX_RPC_CALLS || remaining <= 0)
        throw new ChainAdapterError('RPC_FAILURE', 'command RPC budget exhausted');
      const availableBytes = MAX_RPC_BYTES - stats.bytes - reservedBytes;
      // A sequential final read may use the smaller *remaining* cumulative
      // allowance. Concurrent reads must each reserve their full declared
      // allowance before entering transport, to avoid oversubscription.
      if (!Number.isSafeInteger(init.maxBytes) || init.maxBytes <= 0 ||
          availableBytes <= 0 || (reservedBytes > 0 && init.maxBytes > availableBytes))
        throw new ChainAdapterError('RPC_FAILURE', 'command RPC byte budget exhausted');
      stats.calls++;
      const allowance = Math.min(init.maxBytes, availableBytes);
      reservedBytes += allowance;
      try {
        // Forward the caller's AbortSignal so cancelling a command stops the in-flight request; the
        // inner transport composes it with the (budget-clamped) timeout below.
        const text = await inner.send(url, body, {
          timeoutMs: Math.min(init.timeoutMs, remaining),
          maxBytes: allowance,
          ...(init.signal === undefined ? {} : { signal: init.signal }),
        });
        // Do not trust injected or nonconforming transports to enforce maxBytes.
        // Precheck UTF-16 length before allocating a UTF-8 buffer.
        if (text.length > allowance) throw new ChainAdapterError('RESPONSE_TOO_LARGE', 'RPC response exceeds its reserved byte limit');
        const bytes = new TextEncoder().encode(text).length;
        if (bytes > allowance) throw new ChainAdapterError('RESPONSE_TOO_LARGE', 'RPC response exceeds its reserved byte limit');
        stats.bytes += bytes;
        return text;
      } catch (e) {
        stats.transportFailures++;
        if (e instanceof ChainAdapterError && (e.code === 'RESPONSE_TOO_LARGE' || e.code === 'ABORTED' || e.code === 'RPC_URL_REJECTED')) throw e;
        if (e instanceof RpcHttpError) throw e;
        if (e instanceof NetTransportError) {
          if (['PROXY_LOCAL_DNS', 'INVALID_CONFIG', 'ONION_URL', 'URL_REJECTED'].includes(e.code)) {
            throw new ChainAdapterError('RPC_URL_REJECTED', 'Tor transport configuration rejected');
          }
          throw new ChainAdapterError('RPC_FAILURE', 'bounded RPC request failed');
        }
        if (e instanceof DOMException && e.name === 'AbortError') {
          throw new ChainAdapterError('ABORTED', 'bounded RPC request aborted');
        }
        throw new ChainAdapterError('RPC_FAILURE', 'bounded RPC request failed');
      } finally {
        reservedBytes -= allowance;
      }
    },
  });
  const baseOptions = {
    // Always 0: over Tor the resilient transport above retries (a second layer would multiply attempts, and
    // would retry permanent errors it cannot classify); without Tor the CLI makes a single attempt.
    retries: 0,
    timeoutMs: torConfig.enabled ? torConfig.requestTimeoutMs : 5000,
    maxResponseBytes: 1024 * 1024,
    allowInsecureLocalhost,
    allowOnionHttp: torConfig.enabled && torConfig.allowOnion,
    chainRecheckMs: 0,
    now: () => ctx.io.nowSeconds() * 1000,
  };
  const client = await createClient(chain, primary, { ...baseOptions, transport: wrapTransport(primaryTransport) });
  const secondary = secondaryUrl === undefined
    ? undefined
    : await createClient(chain, secondaryUrl, { ...baseOptions, transport: wrapTransport(secondaryTransport) });
  return { client, ...(secondary === undefined ? {} : { secondary }), providerFingerprint, stats };
}

export interface VerifiedContext extends RpcSession {
  readonly manifest: DeploymentManifest;
  readonly manifestDigest: string;
}

export async function verifiedContext(ctx: Ctx, a: Parsed, chain: ChainConfig, purpose: Purpose = 'read-address'): Promise<VerifiedContext> {
  if (!chain.enabled || !chain.testnet) throw new CliError('unsupported', 'CHAIN_DISABLED', 'live GhostPay verification is limited to enabled testnets.');
  const manifest = await readManifest(ctx, requireValue(a, 'manifest'), chain.chainId);
  const trust = manifestTrust(manifest, a, true);
  const session = await rpcSession(ctx, a, chain, purpose);
  await verifyDeployment(manifest, session.client, session.secondary === undefined ? {} : { secondary: session.secondary });
  return { ...session, manifest, manifestDigest: trust.digest };
}
