import { EXTRA_CHAINS, findExtraChain } from './chains.js';
import { isHexBytes } from './hex.js';
import { validateManifests } from './manifest-check.js';
import { verifyChain, type ChainRpc, type RpcCallOptions, type VerifyReport } from './verify.js';

const MAX_URL_LENGTH = 2048;
const MAX_RPC_RESPONSE_BYTES = 512 * 1024;
const MAX_CODE_HEX_LENGTH = 2 + 2 * 128 * 1024;
const MAX_ARGV_LENGTH = 64;
const MAX_ERROR_LENGTH = 256;
const MAX_HASH_ARG_LENGTH = 128;

const URL_GLOBAL_RE = /https?:\/\/\S+/gi;
const CHAIN_ID_DEC_RE = /^[1-9][0-9]{0,15}$/;
const CHAIN_ID_HEX_RE = /^0x[1-9a-fA-F][0-9a-fA-F]{0,15}$/;
const TIMEOUT_DEC_RE = /^[1-9][0-9]{0,6}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ALLOWED_FLAGS = new Set(['--chain', '--rpc', '--announcer-hash', '--deployer-hash', '--timeout-ms']);

function hasControlOrSpace(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return false;
}

function hasAnyControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

function stripAnsiAndControl(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x1b && s.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < s.length) {
        const ch = s.charCodeAt(j);
        if ((ch >= 0x30 && ch <= 0x39) || ch === 0x3b) {
          j++;
          continue;
        }
        if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x61 && ch <= 0x7a)) {
          i = j;
        }
        break;
      }
      continue;
    }
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) continue;
    out += s.charAt(i);
  }
  return out;
}

function hasRawUserinfoOrBackslash(urlStr: string): boolean {
  const schemeEnd = urlStr.indexOf('://');
  if (schemeEnd === -1) return true;
  const rest = urlStr.slice(schemeEnd + 3);
  const delim = rest.search(/[/?#]/);
  const authority = delim === -1 ? rest : rest.slice(0, delim);
  return authority.includes('@') || authority.includes('\\');
}

function getDescriptorValue(target: object, desc: PropertyDescriptor): unknown {
  if (Object.hasOwn(desc, 'get')) {
    const getter: unknown = Reflect.get(desc, 'get');
    return typeof getter === 'function' ? Reflect.apply(getter, target, []) : undefined;
  }
  return Object.hasOwn(desc, 'value') ? desc.value : undefined;
}

function readOwn(target: object, key: PropertyKey): unknown {
  const desc = Object.getOwnPropertyDescriptor(target, key);
  return desc === undefined ? undefined : getDescriptorValue(target, desc);
}

function sanitizeMessage(message: string, secretUrl?: string): string {
  let out = message;
  if (secretUrl !== undefined && secretUrl !== '') {
    out = out.split(secretUrl).join('[redacted-url]');
  }
  out = out.replace(URL_GLOBAL_RE, '[redacted-url]');
  out = stripAnsiAndControl(out);
  return out.slice(0, MAX_ERROR_LENGTH);
}

/** Minimal fetch signature used by the JSON-RPC client (injected in tests). */
export type FetchLike = (
  url: string,
  init: {
    method: 'POST';
    headers: Record<string, string>;
    body: string;
    signal: AbortSignal;
    redirect?: 'error';
  },
) => Promise<{ ok: boolean; status: number; redirected?: boolean; text(): Promise<string> }>;

/**
 * Plain-fetch JSON-RPC client implementing {@link ChainRpc}.
 *
 * @security The URL is supplied by the operator at runtime and never logged or placed in errors
 * (API keys often live in the path). Only `https:` is accepted, or `http:` on loopback.
 * Redirects, embedded credentials, control characters, oversized responses, prototype-inherited
 * fields, and raw JSON.parse syntax errors are rejected/sanitized.
 * @param url RPC endpoint.
 * @param fetchImpl Fetch implementation.
 * @returns A read-only RPC.
 * @throws {TypeError} When `fetchImpl` is not a function.
 * @throws {Error} When the URL is invalid or uses a disallowed scheme/credentials.
 */
export function createFetchRpc(url: string, fetchImpl: FetchLike): ChainRpc {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation must be a function');
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_URL_LENGTH || hasControlOrSpace(url) || !/^https?:\/\//i.test(url)) {
    throw new Error('invalid RPC URL');
  }
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error('invalid RPC URL');
  }
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) throw new Error('RPC URL must be https (or loopback http)');
  if (u.username !== '' || u.password !== '') throw new Error('RPC URL must not embed credentials');
  if (hasRawUserinfoOrBackslash(url)) throw new Error('invalid RPC URL');
  const targetUrl = u.href;
  let nextId = 1;
  const call = async (method: string, params: readonly unknown[], opts: RpcCallOptions | undefined): Promise<unknown> => {
    if (!Number.isSafeInteger(nextId)) throw new Error('JSON-RPC id exhausted');
    const id = nextId++;
    let res: { ok: boolean; status: number; redirected?: boolean; text(): Promise<string> };
    try {
      res = await fetchImpl(targetUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: opts?.signal ?? new AbortController().signal,
        redirect: 'error',
      });
    } catch {
      throw new Error('RPC request failed');
    }
    if (typeof res !== 'object' || res === null || typeof res.text !== 'function') throw new Error('malformed response');
    if (res.redirected === true) throw new Error('HTTP redirect rejected');
    const status = res.status;
    const validStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599;
    if (res.ok !== true || !validStatus || status < 200 || status >= 300) {
      throw new Error(validStatus ? `HTTP ${String(status)}` : 'HTTP error');
    }
    let text: string;
    try {
      text = await res.text();
    } catch {
      throw new Error('malformed response');
    }
    if (typeof text !== 'string' || text.length > MAX_RPC_RESPONSE_BYTES) throw new Error('malformed response');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('malformed response');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('malformed response');
    const jsonrpc = readOwn(parsed, 'jsonrpc');
    const respId = readOwn(parsed, 'id');
    const hasError = Object.getOwnPropertyDescriptor(parsed, 'error') !== undefined;
    const resultDesc = Object.getOwnPropertyDescriptor(parsed, 'result');
    if (jsonrpc !== '2.0' || typeof respId !== 'number' || respId !== id) throw new Error('JSON-RPC error');
    if (hasError || resultDesc === undefined) throw new Error('JSON-RPC error');
    const result = getDescriptorValue(parsed, resultDesc);
    if (result === undefined) throw new Error('JSON-RPC error');
    return result;
  };
  return {
    async getChainId(opts) {
      const r = await call('eth_chainId', [], opts);
      if (typeof r !== 'string' || r.length < 3 || r.length > 18 || !CHAIN_ID_HEX_RE.test(r)) {
        throw new Error('malformed chain id');
      }
      return BigInt(r);
    },
    async getCode(address, opts) {
      if (typeof address !== 'string' || address.length !== 42 || address.charCodeAt(0) !== 0x30 || address.charCodeAt(1) !== 0x78 || !ADDR_RE.test(address)) {
        throw new Error('invalid address');
      }
      const r = await call('eth_getCode', [address, 'latest'], opts);
      if (!isHexBytes(r) || r.length > MAX_CODE_HEX_LENGTH) throw new Error('malformed code');
      return r;
    },
  };
}

/** Parsed CLI arguments. */
export interface CliArgs {
  readonly chainId: number;
  readonly rpcUrl: string;
  readonly expectedAnnouncerCodeHash?: string;
  readonly expectedDeployerCodeHash?: string;
  readonly timeoutMs?: number;
}

/**
 * Parses `--chain <id> [--rpc <url>] [--announcer-hash <h>] [--deployer-hash <h>] [--timeout-ms <n>]`.
 * The RPC URL falls back to `env.GHOSTPAY_RPC_URL`.
 *
 * @param argv Arguments after the script name.
 * @param env Environment.
 * @returns Parsed args.
 * @throws {Error} On unknown/duplicate/missing/malformed options.
 */
export function parseArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>>): CliArgs {
  if (!Array.isArray(argv)) throw new Error('invalid arguments');
  const len = argv.length;
  if (len > MAX_ARGV_LENGTH) throw new Error('too many arguments');
  const vals = new Map<string, string>();
  for (let i = 0; i < len; i += 2) {
    const kDesc = Object.getOwnPropertyDescriptor(argv, i);
    const k = kDesc === undefined ? undefined : getDescriptorValue(argv, kDesc);
    if (typeof k !== 'string' || !ALLOWED_FLAGS.has(k)) throw new Error('unknown option');
    if (vals.has(k)) throw new Error('duplicate option');
    const vDesc = Object.getOwnPropertyDescriptor(argv, i + 1);
    const v = vDesc === undefined ? undefined : getDescriptorValue(argv, vDesc);
    if (typeof v !== 'string') throw new Error('missing option value');
    vals.set(k, v);
  }
  const chain = vals.get('--chain');
  if (chain === undefined || chain.length > 16 || !CHAIN_ID_DEC_RE.test(chain)) {
    throw new Error('--chain <positive integer> required');
  }
  const chainId = Number(chain);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error('--chain <positive integer> required');
  const envUrl = typeof env === 'object' && env !== null ? readOwn(env, 'GHOSTPAY_RPC_URL') : undefined;
  const rpcUrl = vals.get('--rpc') ?? (typeof envUrl === 'string' ? envUrl : undefined);
  if (rpcUrl === undefined || rpcUrl === '' || rpcUrl.length > MAX_URL_LENGTH || hasControlOrSpace(rpcUrl)) {
    throw new Error('RPC URL required via --rpc or GHOSTPAY_RPC_URL');
  }
  const t = vals.get('--timeout-ms');
  if (t !== undefined && (t.length > 7 || !TIMEOUT_DEC_RE.test(t))) {
    throw new Error('--timeout-ms must be a positive integer');
  }
  const a = vals.get('--announcer-hash');
  if (a !== undefined && (a.length > MAX_HASH_ARG_LENGTH || hasAnyControl(a))) {
    throw new Error('invalid --announcer-hash');
  }
  const d = vals.get('--deployer-hash');
  if (d !== undefined && (d.length > MAX_HASH_ARG_LENGTH || hasAnyControl(d))) {
    throw new Error('invalid --deployer-hash');
  }
  return {
    chainId,
    rpcUrl,
    ...(a === undefined ? {} : { expectedAnnouncerCodeHash: a }),
    ...(d === undefined ? {} : { expectedDeployerCodeHash: d }),
    ...(t === undefined ? {} : { timeoutMs: Number(t) }),
  };
}

/** Result of {@link runCli}. */
export interface CliOutcome {
  /** Process exit code: 0 only when the report is `ok`. */
  readonly exitCode: number;
  /** JSON text for stdout (report, or `{error}`), no URLs. */
  readonly output: string;
}

function isOnionUrl(raw: string): boolean {
  try {
    return new URL(raw).hostname.replace(/\.+$/, '').toLowerCase().endsWith('.onion');
  } catch {
    return false;
  }
}

/**
 * Runs the CLI logic: validates manifests offline, then verifies the chosen chain.
 *
 * @security Fail-closed exit code: anything but `ok` is non-zero. Output never contains the RPC URL
 * or raw control/ANSI characters.
 * @param argv Arguments.
 * @param env Environment.
 * @param fetchImpl Fetch implementation.
 * @param signal Optional abort signal.
 * @param options Optional transport flags (`allowOnion` confirms `fetchImpl` routes `.onion` through Tor).
 * @returns Exit code and JSON output.
 */
export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
  options?: { readonly allowOnion?: boolean },
): Promise<CliOutcome> {
  const fail = (m: string, code = 2, secretUrl?: string): CliOutcome => ({
    exitCode: code,
    output: JSON.stringify({ error: sanitizeMessage(m, secretUrl) }),
  });
  let args: CliArgs;
  try {
    args = parseArgs(argv, env);
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'bad arguments');
  }
  // The CLI has no Tor transport: Node's fetch would look the name up in the local DNS (RFC 7686).
  // Identity comparison alone misses wrapped/bound globalThis.fetch, so callers must explicitly confirm Tor routing.
  const injectedFetch: FetchLike | null | undefined = fetchImpl;
  if (isOnionUrl(args.rpcUrl) && (options?.allowOnion !== true || injectedFetch === undefined || injectedFetch === null || injectedFetch === globalThis.fetch)) {
    return fail('onion RPC URLs are not supported', 2, args.rpcUrl);
  }
  const manifest = findExtraChain(args.chainId);
  if (manifest === undefined) return fail('chain not in manifest', 2, args.rpcUrl);
  const issues = validateManifests(EXTRA_CHAINS);
  if (issues.length > 0) return fail('manifest invariants violated', 3, args.rpcUrl);
  let report: VerifyReport;
  try {
    const rpc = createFetchRpc(args.rpcUrl, fetchImpl);
    report = await verifyChain(manifest, rpc, {
      ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
      ...(signal === undefined ? {} : { signal }),
      ...(args.expectedAnnouncerCodeHash === undefined ? {} : { expectedAnnouncerCodeHash: args.expectedAnnouncerCodeHash }),
      ...(args.expectedDeployerCodeHash === undefined ? {} : { expectedDeployerCodeHash: args.expectedDeployerCodeHash }),
    });
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'verification failed', 2, args.rpcUrl);
  }
  return { exitCode: report.result === 'ok' ? 0 : 1, output: JSON.stringify(report, null, 2) };
}
