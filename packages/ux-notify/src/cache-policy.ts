import { isRecord, readOwn, readStringArray, safeArrayLength } from './common.js';
import { hasUnsafeTextChars } from './redact.js';
import { hasSensitiveQuery, hasUrlCredentials } from './urlsafety.js';

/**
 * Service-worker cache policy planner. Pure data in, decisions out: nothing
 * here performs or schedules network access, so a SW shell can call it and act.
 *
 * @security Default-deny. Only same-origin, secret-free GETs matching the
 * static allowlist are ever cacheable; API paths, auth-bearing requests,
 * secret-looking queries and any URL with a fragment are never cached.
 */
export interface CachePolicyConfig {
  /** Own origin, e.g. "https://app.example". */
  origin: string;
  /** Path prefixes of hashed build assets, e.g. ["/assets/"]. */
  staticPrefixes: string[];
  /** Exact extra paths (shell, manifest, icons, offline page). */
  staticExact: string[];
  staticExtensions: string[];
  /** Require a content hash in filenames under staticPrefixes (immutable assets). */
  requireContentHash: boolean;
  apiPrefixes: string[];
  /** Precached page shown when a navigation fails. */
  offlineRoute: string;
}

export const DEFAULT_CACHE_CONFIG: Omit<CachePolicyConfig, 'origin'> = {
  staticPrefixes: ['/assets/'],
  staticExact: ['/', '/index.html', '/offline.html', '/manifest.webmanifest', '/favicon.ico'],
  staticExtensions: ['js', 'css', 'woff2', 'png', 'svg', 'webp', 'ico', 'webmanifest', 'html'],
  requireContentHash: true,
  apiPrefixes: ['/api', '/rpc', '/relay', '/relayer', '/auth', '/graphql', '/v1', '/v2', '/ws', '/socket'],
  offlineRoute: '/offline.html',
};

export interface CacheRequest {
  url: string;
  method: string;
  mode?: 'navigate' | 'same-origin' | 'cors' | 'no-cors';
  hasAuthorization?: boolean;
  hasCookies?: boolean;
}

export type CacheReason =
  | 'static_asset'
  | 'static_exact'
  | 'navigation'
  | 'invalid_url'
  | 'non_get'
  | 'cross_origin'
  | 'insecure_scheme'
  | 'api_path'
  | 'sensitive_query'
  | 'has_fragment'
  | 'authenticated'
  | 'not_allowlisted'
  | 'unhashed_asset';

export interface CacheDecision {
  strategy: 'cache-first' | 'network-only' | 'navigation';
  cacheable: boolean;
  /** Show the offline page if the network fails. */
  offlineFallback: boolean;
  reason: CacheReason;
}

const deny = (reason: CacheReason, offlineFallback = false): CacheDecision => ({
  strategy: 'network-only',
  cacheable: false,
  offlineFallback,
  reason,
});

const segPrefix = (path: string, prefix: string): boolean => {
  const p = prefix.toLowerCase();
  if (p.endsWith('/')) return path === p || path.startsWith(p);
  return path === p || path.startsWith(p + '/') || path.startsWith(p + ';');
};

/** Decide how the SW may treat a request. */
export function classifyRequest(cfg: CachePolicyConfig, req: CacheRequest): CacheDecision {
  try {
    if (!isRecord(cfg) || !isRecord(req)) return deny('invalid_url');
    const origin = readOwn(cfg, 'origin');
    const staticPrefixes = readStringArray(readOwn(cfg, 'staticPrefixes'));
    const staticExact = readStringArray(readOwn(cfg, 'staticExact'));
    const staticExtensions = readStringArray(readOwn(cfg, 'staticExtensions'));
    const requireContentHash = readOwn(cfg, 'requireContentHash');
    const apiPrefixes = readStringArray(readOwn(cfg, 'apiPrefixes'));
    if (
      typeof origin !== 'string' ||
      staticPrefixes === null ||
      staticExact === null ||
      staticExtensions === null ||
      typeof requireContentHash !== 'boolean' ||
      apiPrefixes === null
    ) {
      return deny('invalid_url');
    }

    const rawUrl = readOwn(req, 'url');
    const method = readOwn(req, 'method');
    const mode = readOwn(req, 'mode');
    const hasAuthorization = readOwn(req, 'hasAuthorization');
    const hasCookies = readOwn(req, 'hasCookies');

    if (
      typeof rawUrl !== 'string' ||
      rawUrl === '' ||
      rawUrl.includes(' ') ||
      rawUrl.includes('\\') ||
      hasUnsafeTextChars(rawUrl)
    ) {
      return deny('invalid_url');
    }

    let u: URL;
    try {
      u = new URL(rawUrl);
    } catch {
      return deny('invalid_url');
    }
    if (hasUrlCredentials(rawUrl) || u.username !== '' || u.password !== '') return deny('invalid_url');
    if (typeof method !== 'string' || method.toUpperCase() !== 'GET') return deny('non_get');
    const secure =
      u.protocol === 'https:' ||
      (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'));
    if (!secure) return deny('insecure_scheme');
    if (u.origin !== origin) return deny('cross_origin');
    const nav = mode === 'navigate';
    const path = u.pathname.toLowerCase();
    if (/%2f|%5c|%00|%252f|%255c/i.test(path) || path.includes('//')) return deny('invalid_url', nav);
    if (apiPrefixes.some((p) => segPrefix(path, p))) return deny('api_path', nav);
    if (u.hash !== '' || rawUrl.includes('#')) return deny('has_fragment', nav);
    if (hasSensitiveQuery(u.search)) return deny('sensitive_query', nav);
    if (hasAuthorization === true || hasCookies === true) return deny('authenticated', nav);
    if (nav) return { strategy: 'navigation', cacheable: false, offlineFallback: true, reason: 'navigation' };
    const ext = path.slice(path.lastIndexOf('.') + 1);
    if (u.search === '' && staticExact.includes(u.pathname) && staticExtensions.includes(ext)) {
      return { strategy: 'cache-first', cacheable: true, offlineFallback: false, reason: 'static_exact' };
    }
    if (staticPrefixes.some((p) => segPrefix(path, p)) && staticExtensions.includes(ext)) {
      const file = path.slice(path.lastIndexOf('/') + 1);
      if (requireContentHash && !/[-.][a-z0-9_]{8,}\.[a-z0-9]+$/.test(file)) return deny('unhashed_asset');
      return { strategy: 'cache-first', cacheable: true, offlineFallback: false, reason: 'static_asset' };
    }
    return deny('not_allowlisted');
  } catch {
    return deny('invalid_url');
  }
}

export interface ResponseInfo {
  status: number;
  /** Fetch response type; opaque/cors responses are not stored. */
  type: 'basic' | 'cors' | 'opaque' | 'opaqueredirect' | 'error' | 'default';
  cacheControl?: string;
  vary?: string;
  contentType?: string;
  hasSetCookie?: boolean;
}

const STORABLE_TYPES =
  /^(text\/(css|javascript|html)|application\/(javascript|manifest\+json)|font\/woff2|image\/(png|svg\+xml|webp|x-icon|vnd\.microsoft\.icon))(;|$)/i;
const NO_CACHE_DIRECTIVES =
  /(?:^|[,;\s])(?:no-store|private|no-cache|must-revalidate|proxy-revalidate|(?:s-maxage|max-age)="?0+"?)(?=$|[\s,;=])/i;
const UNSAFE_VARY = /(?:^|[,;\s])(?:\*|cookie|authorization)(?=$|[\s,;])/i;

/** Whether a fetched response may be written to the cache for an already-cacheable request. */
export function shouldStoreResponse(decision: CacheDecision, res: ResponseInfo): boolean {
  try {
    if (!isRecord(decision) || !isRecord(res)) return false;
    const cacheable = readOwn(decision, 'cacheable');
    const status = readOwn(res, 'status');
    const type = readOwn(res, 'type');
    const hasSetCookie = readOwn(res, 'hasSetCookie');
    const cacheControl = readOwn(res, 'cacheControl');
    const vary = readOwn(res, 'vary');
    const contentType = readOwn(res, 'contentType');

    if (cacheable !== true || status !== 200 || type !== 'basic' || hasSetCookie === true) return false;
    if (cacheControl !== undefined) {
      if (typeof cacheControl !== 'string' || hasUnsafeTextChars(cacheControl)) return false;
      // A cache-first consumer cannot perform revalidation and must never store private/no-store/0-TTL responses.
      if (NO_CACHE_DIRECTIVES.test(cacheControl)) return false;
    }
    if (vary !== undefined) {
      if (typeof vary !== 'string' || hasUnsafeTextChars(vary)) return false;
      if (vary.includes('*') || UNSAFE_VARY.test(vary)) return false;
    }
    if (typeof contentType !== 'string' || hasUnsafeTextChars(contentType)) return false;
    return STORABLE_TYPES.test(contentType);
  } catch {
    return false;
  }
}

export type FallbackAction = 'network' | 'cache' | 'offline-page' | 'error';

export interface FallbackInput {
  decision: CacheDecision;
  networkOk: boolean;
  cachedAvailable: boolean;
  offlinePageCached: boolean;
}

/** Offline-fallback routing given the outcome facts. */
export function planFallback(i: FallbackInput): FallbackAction {
  try {
    if (!isRecord(i)) return 'error';
    const decision = readOwn(i, 'decision');
    if (!isRecord(decision)) return 'error';
    const strategy = readOwn(decision, 'strategy');
    const offlineFallback = readOwn(decision, 'offlineFallback');
    const networkOk = readOwn(i, 'networkOk');
    const cachedAvailable = readOwn(i, 'cachedAvailable');
    const offlinePageCached = readOwn(i, 'offlinePageCached');
    if (strategy === 'cache-first' && cachedAvailable === true) return 'cache';
    if (networkOk === true) return 'network';
    if (offlineFallback === true && offlinePageCached === true) return 'offline-page';
    return 'error';
  } catch {
    return 'error';
  }
}

function allPathsAsOffenders(paths: unknown): string[] {
  const len = safeArrayLength(paths);
  if (len === null) return [''];
  const arr = paths as readonly unknown[];
  const offenders: string[] = [];
  for (let idx = 0; idx < len; idx++) {
    try {
      if (!Object.hasOwn(arr, idx)) {
        offenders.push('');
        continue;
      }
      const p: unknown = arr[idx];
      offenders.push(typeof p === 'string' ? p : '');
    } catch {
      offenders.push('');
    }
  }
  return offenders.length > 0 ? offenders : [''];
}

/** Validate that every precache URL is itself cacheable under the policy. Returns offenders. */
export function auditPrecache(cfg: CachePolicyConfig, paths: string[]): string[] {
  try {
    const len = safeArrayLength(paths);
    if (len === null) return [''];
    if (!isRecord(cfg)) return allPathsAsOffenders(paths);
    const origin = readOwn(cfg, 'origin');
    if (typeof origin !== 'string' || origin === '') return allPathsAsOffenders(paths);

    const offenders: string[] = [];
    for (let idx = 0; idx < len; idx++) {
      let p: unknown;
      try {
        if (!Object.hasOwn(paths, idx)) {
          offenders.push('');
          continue;
        }
        p = paths[idx];
      } catch {
        offenders.push('');
        continue;
      }
      if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//')) {
        offenders.push(typeof p === 'string' ? p : '');
        continue;
      }
      if (!classifyRequest(cfg, { url: origin + p, method: 'GET', mode: 'no-cors' }).cacheable) {
        offenders.push(p);
      }
    }
    return offenders;
  } catch {
    return allPathsAsOffenders(paths);
  }
}

/** Cache bucket name for a version. */
export function cacheName(version: string): string {
  return `app-static-${version}`;
}

/** Existing cache names this app owns but which are not the current one (safe to delete). */
export function obsoleteCaches(existing: string[], currentVersion: string): string[] {
  try {
    const len = safeArrayLength(existing);
    if (len === null || typeof currentVersion !== 'string') return [];
    const cur = cacheName(currentVersion);
    const out: string[] = [];
    for (let i = 0; i < len; i++) {
      try {
        if (!Object.hasOwn(existing, i)) continue;
        const n: unknown = existing[i];
        if (typeof n === 'string' && n.startsWith('app-static-') && n !== cur) out.push(n);
      } catch {
        continue;
      }
    }
    return out;
  } catch {
    return [];
  }
}

/* ---------------------------------------------------------------- updates */

export interface UpdateInput {
  runningVersion: string;
  /** Version of the installed-but-waiting worker, if any. */
  waitingVersion?: string;
  /** Oldest version still compatible with stored data / relayer protocol. */
  minSupportedVersion: string;
  openClients: number;
  /** User is mid-flow (signing, composing, unsaved form). */
  inSensitiveFlow: boolean;
}

export type UpdateAction = 'none' | 'prompt' | 'apply-on-idle' | 'defer' | 'apply-now' | 'invalid';

export interface UpdateDecision {
  action: UpdateAction;
  reason: string;
}

/** Strict semver core parse (no prerelease/build). */
export function parseVersion(v: string): [number, number, number] | null {
  if (typeof v !== 'string') return null;
  const m = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** -1, 0, 1. Throws never; caller must have parsed. */
export function compareVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    const d = (a[i] as number) - (b[i] as number);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Decide how to roll a waiting worker out.
 *
 * @security Never interrupt a signing/compose flow, even if the running
 * version is unsupported (the user is told to finish first). Multiple tabs on
 * mixed versions cause skew, so they are prompted instead of auto-activated.
 */
export function decideUpdate(i: UpdateInput): UpdateDecision {
  try {
    if (!isRecord(i)) return { action: 'invalid', reason: 'bad_input' };
    const runningVersion = readOwn(i, 'runningVersion');
    const waitingVersion = readOwn(i, 'waitingVersion');
    const minSupportedVersion = readOwn(i, 'minSupportedVersion');
    const openClients = readOwn(i, 'openClients');
    const inSensitiveFlow = readOwn(i, 'inSensitiveFlow');

    const run = parseVersion(runningVersion as string);
    const min = parseVersion(minSupportedVersion as string);
    if (
      !run ||
      !min ||
      typeof openClients !== 'number' ||
      !Number.isSafeInteger(openClients) ||
      openClients < 0 ||
      typeof inSensitiveFlow !== 'boolean'
    ) {
      return { action: 'invalid', reason: 'bad_input' };
    }
    if (waitingVersion === undefined) return { action: 'none', reason: 'no_waiting_worker' };
    const wait = parseVersion(waitingVersion as string);
    if (!wait) return { action: 'invalid', reason: 'bad_waiting_version' };
    if (compareVersions(wait, run) <= 0) return { action: 'none', reason: 'waiting_not_newer' };
    if (compareVersions(wait, min) < 0) return { action: 'invalid', reason: 'waiting_below_min_supported' };
    const unsupported = compareVersions(run, min) < 0;
    if (inSensitiveFlow)
      return { action: 'defer', reason: unsupported ? 'unsupported_but_in_flow' : 'in_flow' };
    if (unsupported) return { action: 'apply-now', reason: 'running_unsupported' };
    if (wait[0] !== run[0]) return { action: 'prompt', reason: 'major_change' };
    if (openClients > 1) return { action: 'prompt', reason: 'multiple_tabs' };
    return { action: 'apply-on-idle', reason: 'compatible_single_client' };
  } catch {
    return { action: 'invalid', reason: 'bad_input' };
  }
}

/** Version skew between a page and its worker/data: same major required. */
export function isSkewed(pageVersion: string, workerVersion: string): boolean {
  const a = parseVersion(pageVersion),
    b = parseVersion(workerVersion);
  return !a || !b || a[0] !== b[0];
}
