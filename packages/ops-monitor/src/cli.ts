import { randomBytes } from 'node:crypto';
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import {
  createClient,
  findChain,
  loadDeployment,
  verifyObjectManifestSignature,
  validateRpcUrl,
  type DeploymentManifest,
  type RpcClient,
} from '@ghostpay/chain-adapters';
import { parseOpsConfig, type Env, type OpsConfig } from './config.js';
import { MonitorError, requireConfig } from './errors.js';
import { assertRoutableHost, defaultFetch } from './fetcher.js';
import { MAX_METRICS_BYTES, extractRelayerChainMetrics, parsePrometheusText, type RelayerChainMetrics } from './metrics.js';
import { MAX_DEDUPE_ENTRIES, toPrometheus, toWebhook, createDedupeState } from './output.js';
import { runOnce } from './run.js';
import type { FetchLike, Finding, MonitorContext, Probe, WebhookPayload } from './types.js';
import { validateFetchUrl, validatePublicHttpsUrl } from './url.js';
import { errTag } from './util.js';
import { w1Probe } from './w1.js';
import { createW2Probe } from './w2.js';
import { w3Probe } from './w3.js';
import { createW4Probe } from './w4.js';
import { createW5Probe } from './w5.js';
import { createW6Probe } from './w6.js';

/** Exit codes: 0 healthy, 1 at least one warn, 2 at least one page, 3 the runner itself could not run. */
export type ExitCode = 0 | 1 | 2 | 3;

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SUMS_BYTES = 2 * 1024 * 1024;
const MAX_STATE_BYTES = 1024 * 1024;
const METRICS_TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{1,512}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Seams for tests; defaults use the real file system, network and clock. */
export interface CliDeps {
  readonly readText: (path: string, maxBytes?: number) => Promise<string>;
  readonly writeAtomic: (path: string, text: string) => Promise<void>;
  /** Compressed secp256k1 public keys, configured by GHOSTPAY_RELEASE_PUBKEYS. */
  readonly releaseKeys?: readonly string[] | undefined;
  readonly createRpc: (chainId: number, url: string) => Promise<RpcClient>;
  readonly postJson: (url: string, body: string) => Promise<boolean>;
  readonly now: () => number;
  /** Replaces the release-file fetch (default: global fetch, no redirects, 10 s). */
  readonly fetchFile?: FetchLike;
  /** Replaces the relayer `/metrics` scrape (default: streamed byte-capped HTTP GET, no redirects, 10 s). */
  readonly fetchMetrics?: (url: string, bearerToken?: string) => Promise<string>;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

/** @internal Real file system, network and clock; exported for tests. */
export const defaultDeps: CliDeps = {
  readText: async (p, maxBytes = MAX_SUMS_BYTES) => {
    const info = await stat(p);
    if (!info.isFile() || info.size > maxBytes) {
      throw new MonitorError('INVALID_CONFIG', 'file exceeds maximum size');
    }
    return readFile(p, 'utf8');
  },
  writeAtomic: async (p, text) => {
    const tmp = `${p}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, text, { mode: 0o600, flag: 'wx' });
      await rename(tmp, p);
    } catch (e) {
      await unlink(tmp).catch(() => undefined);
      throw e;
    }
  },
  createRpc: async (chainId, url) => {
    const chain = findChain(chainId);
    if (chain === undefined) throw new MonitorError('INVALID_CONFIG', 'unknown chain');
    return createClient(chain, url, { timeoutMs: 10_000 });
  },
  postJson: async (url, body) => {
    assertRoutableHost(url);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    try { void r.body?.cancel().catch(() => undefined); } catch { /* Best-effort body cleanup. */ }
    return r.ok;
  },
  fetchMetrics: async (url, bearerToken) => {
    const headers = bearerToken === undefined ? undefined : { authorization: `Bearer ${bearerToken}` };
    const r = await defaultFetch(url, MAX_METRICS_BYTES, headers);
    if (!r.ok) throw new MonitorError('FETCH_FAILED', 'http status');
    const buf = await r.arrayBuffer();
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      throw new MonitorError('FETCH_FAILED', 'invalid utf-8');
    }
  },
  now: Date.now,
  stdout: (l) => process.stdout.write(`${l}\n`),
  stderr: (l) => process.stderr.write(`${l}\n`),
};

const USAGE = 'usage: ghostpay-ops-monitor --config <file> [--dry-run] [--print]\n  --dry-run  run the probes and print findings; write no file and send no webhook\n  --print    also print the Prometheus text to stdout';

interface Args {
  readonly config: string;
  readonly dryRun: boolean;
  readonly print: boolean;
}

/** @internal Strict argument parsing: unknown flags, duplicate `--config`, and empty `--config` are errors. */
export function parseArgs(argv: readonly string[]): Args | undefined {
  let config: string | undefined;
  let dryRun = false;
  let print = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--config') {
      if (config !== undefined) return undefined;
      config = argv[++i];
      if (config === undefined || config === '' || config.startsWith('--')) return undefined;
    } else if (a === '--dry-run') dryRun = true;
    else if (a === '--print') print = true;
    else return undefined;
  }
  return config === undefined ? undefined : { config, dryRun, print };
}

function readBoundedText(text: string, maxBytes: number, what: string): string {
  requireConfig(typeof text === 'string' && text.length <= maxBytes && Buffer.byteLength(text, 'utf8') <= maxBytes, `${what} too large`);
  return text;
}

async function buildContext(cfg: OpsConfig, env: Env, d: CliDeps): Promise<{ ctx: MonitorContext; manifests: DeploymentManifest[]; probes: Probe[] }> {
  const rpcs: RpcClient[] = [];
  const manifests: DeploymentManifest[] = [];
  const manifestCopies: Record<number, string> = {};
  for (const c of cfg.chains) {
    const text = readBoundedText(await d.readText(c.manifestFile, MAX_MANIFEST_BYTES), MAX_MANIFEST_BYTES, 'manifest');
    // Authenticate the structured manifest before trusting it; no configured key always fails closed.
    // The on-chain read-back is the W1 probe, which pages on any mismatch.
    try {
      const manifest = loadDeployment(text, c.chainId);
      if (verifyObjectManifestSignature(manifest, d.releaseKeys ?? []).status !== 'valid') {
        throw new Error('manifest signature invalid or unverifiable');
      }
      manifests.push(manifest);
    } catch {
      throw new MonitorError('INVALID_CONFIG', 'manifest signature check failed');
    }
    manifestCopies[c.chainId] = text;
    const seenChainUrls = new Set<string>();
    for (const name of c.rpcUrlEnvs) {
      const url = env[name];
      if (url === undefined || url === '') throw new MonitorError('INVALID_CONFIG', 'rpc env var not set');
      const normalized = validateRpcUrl(url);
      if (seenChainUrls.has(normalized)) throw new MonitorError('INVALID_CONFIG', 'duplicate rpc URL for chain');
      seenChainUrls.add(normalized);
      rpcs.push(await d.createRpc(c.chainId, normalized));
    }
  }
  let release: MonitorContext['release'];
  if (cfg.release !== undefined) {
    const sha256sums = readBoundedText(await d.readText(cfg.release.sha256sumsFile, MAX_SUMS_BYTES), MAX_SUMS_BYTES, 'sha256sumsFile');
    release = { mirrors: cfg.release.mirrors, sha256sums, files: cfg.release.files, manifestCopies, ...(d.fetchFile === undefined ? {} : { fetch: d.fetchFile }) };
  }
  const ctx: MonitorContext = { rpcs, manifests, now: d.now(), ...(release === undefined ? {} : { release }) };
  const probes: Probe[] = [
    w1Probe,
    createW2Probe({ tokensByChain: Object.fromEntries(cfg.chains.map((c) => [c.chainId, c.tokens])) }),
    createW6Probe(),
  ];
  if (cfg.release !== undefined) probes.push(w3Probe);
  if (cfg.announcements !== undefined) probes.push(createW5Probe(cfg.announcements));
  if (cfg.relayer !== undefined) {
    const r = cfg.relayer;
    let metricsUrl: string | undefined;
    let metricsToken: string | undefined;
    if (r.metricsUrlEnv !== undefined) {
      const rawUrl = env[r.metricsUrlEnv];
      if (rawUrl === undefined || rawUrl === '') throw new MonitorError('INVALID_CONFIG', 'relayer metrics env var not set');
      metricsUrl = validateFetchUrl(rawUrl, 'relayer.metricsUrlEnv').toString();
      if (r.metricsTokenEnv !== undefined) {
        const tok = env[r.metricsTokenEnv];
        if (tok === undefined || !METRICS_TOKEN_SHAPE.test(tok)) {
          throw new MonitorError('INVALID_CONFIG', 'relayer metrics token env var invalid');
        }
        metricsToken = tok;
      }
    }
    probes.push(
      createW4Probe(async () => {
        const rpc = rpcs.find((x) => x.chainId === r.chainId);
        if (rpc === undefined) throw new MonitorError('INVALID_CONFIG', 'no rpc for relayer chain');
        const hex = async (m: string, p: unknown[]): Promise<bigint> => {
          const v = await rpc.request(m, p);
          if (typeof v !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(v)) throw new MonitorError('FETCH_FAILED', 'malformed');
          return BigInt(v);
        };
        const toSafeNonce = (v: bigint): number => {
          if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new MonitorError('FETCH_FAILED', 'nonce overflow');
          return Number(v);
        };
        const balanceWei = await hex('eth_getBalance', [r.address, 'latest']);
        const latestNonce = toSafeNonce(await hex('eth_getTransactionCount', [r.address, 'latest']));
        const pendingNonce = toSafeNonce(await hex('eth_getTransactionCount', [r.address, 'pending']));

        let relayerMetrics: RelayerChainMetrics | undefined;
        let metricsError: string | undefined;
        if (metricsUrl !== undefined) {
          const scrape = d.fetchMetrics ?? defaultDeps.fetchMetrics;
          try {
            if (scrape === undefined) throw new MonitorError('FETCH_FAILED', 'no metrics fetcher');
            const body = await scrape(metricsUrl, metricsToken);
            relayerMetrics = extractRelayerChainMetrics(parsePrometheusText(body), r.chainId);
          } catch (e) {
            metricsError = errTag(e);
          }
        }

        return {
          chainId: r.chainId,
          address: r.address,
          balanceWei,
          balanceFloorWei: r.balanceFloorWei,
          latestNonce,
          pendingNonce,
          maxNonceGap: r.maxNonceGap,
          dailyUnreimbursedCapWei: r.dailyUnreimbursedCapWei,
          ...(relayerMetrics === undefined
            ? {}
            : { relayerMetrics, ...(relayerMetrics.lossWeiTotal === undefined ? {} : { unreimbursedGasWeiToday: relayerMetrics.lossWeiTotal }) }),
          ...(metricsError === undefined ? {} : { metricsError }),
        };
      }),
    );
  }
  return { ctx, manifests, probes };
}

/** Parse the release-key allowlist from its comma-separated environment setting. */
export function parseReleaseKeys(value: string | undefined): readonly string[] {
  if (value === undefined || value.trim() === '') return [];
  const keys = value.split(',').map((key) => key.trim());
  if (keys.length > 8 || keys.some((key) => !/^(?:02|03)[0-9a-fA-F]{64}$/.test(key))) {
    throw new MonitorError('INVALID_CONFIG', 'GHOSTPAY_RELEASE_PUBKEYS must contain up to 8 compressed secp256k1 keys');
  }
  return keys;
}

function exitFor(findings: readonly Finding[]): ExitCode {
  if (findings.some((f) => f.severity === 'page')) return 2;
  if (findings.some((f) => f.severity === 'warn')) return 1;
  return 0;
}

async function loadState(path: string | undefined, d: CliDeps): Promise<Map<string, number>> {
  const state = createDedupeState();
  if (path === undefined) return state;
  try {
    const text = await d.readText(path, MAX_STATE_BYTES);
    if (typeof text !== 'string' || text.length > MAX_STATE_BYTES || Buffer.byteLength(text, 'utf8') > MAX_STATE_BYTES) {
      return state;
    }
    const raw: unknown = JSON.parse(text);
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      const proto: unknown = Object.getPrototypeOf(raw);
      if (proto !== null && proto !== Object.prototype) return state;
      for (const [k, v] of Object.entries(raw)) {
        if (FORBIDDEN_KEYS.has(k) || k.length > 1024) continue;
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          state.set(k, v);
          if (state.size >= MAX_DEDUPE_ENTRIES) break;
        }
      }
    }
  } catch {
    /* first run or unreadable state: start empty (may re-send once) */
  }
  return state;
}

function serializeState(state: ReadonlyMap<string, number>): string {
  const out = Object.create(null) as Record<string, number>;
  for (const [k, v] of state) {
    if (!FORBIDDEN_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
  }
  return JSON.stringify(out);
}

/**
 * Runs the monitor once.
 *
 * @param argv Arguments after the program name.
 * @param env Environment (RPC URLs and the webhook URL are read from named variables only).
 * @param deps Test seams.
 * @returns Exit code; the process wrapper calls `process.exit` with it.
 * @security Read-only against the chain. Writes only the configured Prometheus and state files. Output lines carry
 * finding ids, severities and configured subjects, never RPC URLs or keys.
 */
export async function runCli(argv: readonly string[], env: Env, deps: Partial<CliDeps> = {}): Promise<ExitCode> {
  const args = parseArgs(argv);
  const stderr = deps.stderr ?? defaultDeps.stderr;
  if (args === undefined) {
    stderr(USAGE);
    return 3;
  }
  let releaseKeys: readonly string[];
  try {
    releaseKeys = deps.releaseKeys ?? parseReleaseKeys(env['GHOSTPAY_RELEASE_PUBKEYS']);
  } catch {
    stderr('fatal: INVALID_CONFIG: GHOSTPAY_RELEASE_PUBKEYS must contain up to 8 compressed secp256k1 keys');
    return 3;
  }
  const d: CliDeps = { ...defaultDeps, ...deps, releaseKeys };
  let findings: Finding[];
  let cfg: OpsConfig;
  try {
    const rawConfig = readBoundedText(await d.readText(args.config, MAX_CONFIG_BYTES), MAX_CONFIG_BYTES, 'config');
    cfg = parseOpsConfig(JSON.parse(rawConfig) as unknown);
    const { ctx, probes } = await buildContext(cfg, env, d);
    findings = await runOnce(probes, ctx);
  } catch (e) {
    d.stderr(`fatal: ${e instanceof MonitorError ? `${e.code}: ${e.message}` : 'could not run the monitor'}`);
    return 3;
  }
  for (const f of findings) d.stdout(`${f.severity} ${f.id}${f.chainId === undefined ? '' : ` chain=${String(f.chainId)}`} ${f.subject} ${f.detail}`);
  if (findings.length === 0) d.stdout('info monitor no findings');
  if (args.print) d.stdout(toPrometheus(findings));
  if (args.dryRun) return exitFor(findings);

  let code = exitFor(findings);
  try {
    if (cfg.output.prometheusFile !== undefined) await d.writeAtomic(cfg.output.prometheusFile, toPrometheus(findings));
    if (cfg.output.webhookUrlEnv !== undefined) {
      const url = env[cfg.output.webhookUrlEnv];
      let parsed: URL | undefined;
      try {
        parsed = url === undefined ? undefined : validatePublicHttpsUrl(url, 'webhookUrlEnv');
      } catch {
        parsed = undefined;
      }
      if (parsed === undefined) {
        d.stderr('fatal: webhook env var must hold a public https URL without credentials');
        return 3;
      }
      const state = await loadState(cfg.output.stateFile, d);
      const payload: WebhookPayload | null = toWebhook(findings, cfg.output.dedupeMinutes * 60_000, state, d.now());
      if (payload !== null) {
        const sent = await d.postJson(parsed.toString(), JSON.stringify(payload, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
        if (sent) {
          if (cfg.output.stateFile !== undefined) await d.writeAtomic(cfg.output.stateFile, serializeState(state));
        } else {
          d.stderr('webhook delivery failed');
          code = 3;
        }
      } else if (cfg.output.stateFile !== undefined) {
        await d.writeAtomic(cfg.output.stateFile, serializeState(state));
      }
    }
  } catch {
    d.stderr('fatal: could not write output or deliver the webhook');
    return 3;
  }
  return code;
}
