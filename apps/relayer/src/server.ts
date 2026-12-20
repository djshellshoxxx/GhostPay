import { RejectSpikeDetector } from './rejectSpike.js';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  TokenBucketLimiter,
  TrustedProxies,
  bucketKey,
  groupKey,
  monotonicNow,
  resolveClientIp,
} from '@ghostpay/relayer-guard';
import { nullAlerts, type AlertSink } from './alerts.js';
import type { RelayerConfig } from './config.js';
import { RelayerError, invalid } from './errors.js';
import type { Metrics } from './metrics.js';
import type { RateLimiter } from './limiter.js';
import { nullLogger, type Logger } from './log.js';
import type { RelayerService } from './service.js';
import { parseQuoteRequest, parseSweepRequest } from './validate.js';

/** Maximum accepted request body in bytes (16 KiB). */
export const MAX_BODY_BYTES = 16 * 1024;

/** Dependencies of {@link RelayerHttpServer}. */
export interface HttpDeps {
  readonly config: RelayerConfig;
  readonly service: RelayerService;
  readonly ipLimiter: RateLimiter;
  /** `/v1/quote` limiter keyed by the client's network group (IPv4 /24, IPv6 /48). */
  readonly quoteGroupLimiter: RateLimiter;
  readonly alerts?: AlertSink;
  readonly logger?: Logger;
  readonly metrics?: Metrics;
  /** Monotonic ms clock for the global quote budget (default: `performance.now`). */
  readonly monotonic?: () => number;
  /** Request id generator (tests). */
  readonly newRequestId?: () => string;
}

type Route = '/healthz' | '/v1/info' | '/v1/quote' | '/v1/sweep';
const ROUTES: Readonly<Record<Route, 'GET' | 'POST'>> = {
  '/healthz': 'GET',
  '/v1/info': 'GET',
  '/v1/quote': 'POST',
  '/v1/sweep': 'POST',
};

const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Resource-Policy': 'same-site',
  'Permissions-Policy': 'interest-cohort=()',
};

interface Ctx {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly requestId: string;
  route: string;
  chainId?: number;
  status: number;
  errorClass: string | undefined;
}

function isRoute(p: string): p is Route {
  return Object.hasOwn(ROUTES, p);
}

/** Reads the body with a hard byte cap, rejecting early on an oversized `Content-Length`. */
function readBody(req: IncomingMessage, cap: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      // Node's HTTP parser already guarantees a numeric Content-Length.
      if (Number(declared) > cap) return reject(new RelayerError(413, 'body_too_large'));
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      req.removeListener('data', onData);
      fn();
    };
    const onData = (c: Buffer): void => {
      total += c.length;
      if (total > cap) finish(() => reject(new RelayerError(413, 'body_too_large')));
      else chunks.push(c);
    };
    req.on('data', onData);
    req.once('end', () => finish(() => resolve(Buffer.concat(chunks))));
    req.once('error', () => finish(() => reject(invalid('body'))));
    req.once('close', () => finish(() => reject(invalid('body'))));
  });
}

function parseJson(buf: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return JSON.parse(text) as unknown;
  } catch {
    throw invalid('json');
  }
}

/** Removes an existing stale socket ONLY if `lstat` confirms it is a Unix socket; refuses regular files or symlinks. */
function removeStaleSocket(path: string): void {
  try {
    const st = lstatSync(path);
    if (!st.isSocket()) throw new Error('listen.unix target exists and is not a socket');
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

/**
 * The HTTP front end: routing, CORS allowlist, security headers, body limits, IP or owner+global rate limit and
 * graceful shutdown. All business rules live in {@link RelayerService}.
 */
export class RelayerHttpServer {
  private readonly server: Server;
  private readonly origins: ReadonlySet<string>;
  private readonly logger: Logger;
  private readonly proxies: TrustedProxies;
  private readonly quoteBudget: TokenBucketLimiter;
  private draining = false;
  private boundUnixPath: string | undefined;
  private readonly rejects: RejectSpikeDetector;

  public constructor(private readonly d: HttpDeps) {
    this.origins = new Set(d.config.allowedOrigins);
    this.logger = d.logger ?? nullLogger;
    this.proxies = new TrustedProxies(d.config.trustedProxies);
    this.rejects = new RejectSpikeDetector(d.config.chains.map((chain) => chain.chainId), d.alerts ?? nullAlerts, d.monotonic ?? monotonicNow);
    const rl = d.config.rateLimit;
    this.quoteBudget = new TokenBucketLimiter(
      { ratePerSecond: rl.quoteGlobalPerMinute / 60, burst: rl.quoteGlobalBurst, maxKeys: 1 },
      d.monotonic ?? monotonicNow,
    );
    this.server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
      void this.handle(req, res);
    });
    const torInbound = d.config.listenUnix !== undefined || d.config.allowOnionOrigins || rl.bucketBy === 'owner+global';
    this.server.headersTimeout = torInbound ? 20_000 : 10_000;
    this.server.requestTimeout = torInbound ? 30_000 : 15_000;
    this.server.keepAliveTimeout = 5_000;
    this.server.maxConnections = 1024;
  }

  /**
   * Starts listening on the configured Unix socket (`listenUnix`) or TCP host/port.
   *
   * @returns The bound address (port 0 binds an ephemeral port; Unix sockets report `{ address: path, family: 'unix', port: 0 }`).
   */
  public listen(): Promise<AddressInfo> {
    const unixPath = this.d.config.listenUnix;
    if (unixPath !== undefined) {
      return new Promise((resolve, reject) => {
        try {
          removeStaleSocket(unixPath);
        } catch (e) {
          return reject(e instanceof Error ? e : new Error('failed to prepare Unix socket'));
        }
        this.server.once('error', reject);
        this.server.listen(unixPath, () => {
          this.server.removeListener('error', reject);
          try {
            chmodSync(unixPath, 0o600);
          } catch (e) {
            this.server.close();
            return reject(e instanceof Error ? e : new Error('failed to chmod Unix socket'));
          }
          this.boundUnixPath = unixPath;
          resolve({ address: unixPath, family: 'unix', port: 0 });
        });
      });
    }
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.d.config.port, this.d.config.host, () => {
        this.server.removeListener('error', reject);
        resolve(this.server.address() as AddressInfo);
      });
    });
  }

  /**
   * Graceful shutdown: stop accepting, answer new requests 503, let queued sweeps settle, then close
   * all connections after the configured grace period at the latest and clean up any bound Unix socket.
   */
  public async close(): Promise<void> {
    this.draining = true;
    const closed = new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
    this.server.closeIdleConnections();
    const grace = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, this.d.config.shutdownGraceSeconds * 1000);
      t.unref();
    });
    await Promise.race([Promise.all([this.d.service.shutdown(), closed]), grace]);
    this.server.closeAllConnections();
    await closed;
    if (this.boundUnixPath !== undefined) {
      const path = this.boundUnixPath;
      this.boundUnixPath = undefined;
      try {
        removeStaleSocket(path);
      } catch {
        // Best-effort cleanup on shutdown.
      }
    }
  }

  private send(c: Ctx, status: number, body: unknown, extra: Readonly<Record<string, string>> = {}): void {
    if (c.res.headersSent) return;
    const payload = JSON.stringify(body);
    c.status = status;
    c.res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
      ...extra,
    });
    c.res.end(payload);
  }

  /**
   * Canonical rate-limit bucket (IPv4 /32, IPv6 /64). `X-Forwarded-For` is honoured only when the
   * socket peer is in `trustedProxies`; an unparseable peer or a broken forwarded chain is refused
   * rather than collapsed into one shared bucket (S3-07).
   */
  private clientKeys(req: IncomingMessage): { readonly key: string; readonly group: string } {
    const peer = req.socket.remoteAddress;
    const r = resolveClientIp({ peer, forwardedFor: req.headers['x-forwarded-for'], trusted: this.proxies });
    if (r === null) throw new RelayerError(400, 'invalid_client_address');
    return { key: bucketKey(r.ip), group: groupKey(r.ip) };
  }

  /**
   * Process-wide `/v1/quote` budget (S3-07). A refusal here means many networks are quoting at once (RELAYER-01):
   * it is counted and alerted so an operator sees a drain instead of only 429s.
   */
  private takeQuoteBudget(): void {
    const g = this.quoteBudget.take('quote');
    if (g.ok) return;
    this.d.metrics?.inc('relayer_quote_budget_denied_total');
    (this.d.alerts ?? nullAlerts).send({ kind: 'quote_budget_exhausted' });
    throw new RelayerError(429, 'rate_limited_global', Math.max(1, Math.ceil(g.retryAfterMs / 1000)));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const c: Ctx = {
      req,
      res,
      requestId: this.d.newRequestId?.() ?? randomUUID(),
      route: 'other',
      status: 500,
      errorClass: undefined,
    };
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    res.setHeader('Vary', 'Origin');
    try {
      await this.dispatch(c);
    } catch (e) {
      if (e instanceof RelayerError) {
        c.errorClass = e.code;
        const extra: Record<string, string> = {};
        if (e.retryAfterSeconds !== undefined) extra['Retry-After'] = String(e.retryAfterSeconds);
        if (e.status === 413 || e.status === 503) extra['Connection'] = 'close';
        this.send(c, e.status, { error: { code: e.code } }, extra);
        if (e.status === 413) res.once('finish', () => req.destroy());
      } else {
        c.errorClass = 'internal_error';
        this.send(c, 500, { error: { code: 'internal_error' } });
      }
    }
    if (c.status >= 400 && (c.route === '/v1/quote' || c.route === '/v1/sweep')) {
      this.rejects.record(c.chainId);
      this.d.metrics?.inc('relayer_reject_total', { reason: c.errorClass ?? 'internal_error' });
    }
    this.d.metrics?.inc('relayer_http_requests_total', { route: c.route, status: c.status });
    this.logger.log(c.status >= 500 ? 'error' : 'info', 'request', {
      requestId: c.requestId,
      route: c.route,
      status: c.status,
      ...(c.errorClass === undefined ? {} : { errorClass: c.errorClass }),
    });
  }

  private async dispatch(c: Ctx): Promise<void> {
    const { req, res } = c;
    // Reject query-bearing requests: these endpoints never accept URL parameters, which could leak sensitive data into logs.
    const target = new URL(req.url ?? '/', 'http://relayer.invalid');
    if (target.search !== '') throw new RelayerError(400, 'unexpected_query');
    const path = target.pathname;
    if (isRoute(path)) c.route = path;

    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!this.origins.has(origin)) throw new RelayerError(403, 'origin_not_allowed');
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    if (this.draining) throw new RelayerError(503, 'shutting_down');

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      c.status = 204;
      res.writeHead(204);
      res.end();
      return;
    }
    if (!isRoute(path)) throw new RelayerError(404, 'not_found');
    if (req.method !== ROUTES[path]) {
      res.setHeader('Allow', ROUTES[path]);
      throw new RelayerError(405, 'method_not_allowed');
    }

    switch (path) {
      case '/healthz': {
        const h = this.d.service.health();
        this.send(c, h.status === 'ok' ? 200 : 503, h);
        return;
      }
      case '/v1/info':
        this.send(c, 200, this.d.service.info());
        return;
      case '/v1/quote':
      case '/v1/sweep': {
        let clientKey: string | undefined;
        let clientGroupKey: string | undefined;
        if (this.d.config.rateLimit.bucketBy !== 'owner+global') {
          const keys = this.clientKeys(req);
          clientKey = keys.key;
          clientGroupKey = keys.group;
          const limit = this.d.ipLimiter.take(clientKey, clientGroupKey);
          if (!limit.ok) throw new RelayerError(429, 'rate_limited_ip', limit.retryAfterSeconds);
          if (path === '/v1/quote') {
            // Many /32s or /64s of one network share a group budget, so one network cannot drain the global one (L5-03).
            const group = this.d.quoteGroupLimiter.take(clientGroupKey);
            if (!group.ok) throw new RelayerError(429, 'rate_limited_ip', group.retryAfterSeconds);
          }
        }
        const ct = req.headers['content-type'];
        if (ct === undefined || !JSON_TYPE.test(ct)) throw new RelayerError(415, 'unsupported_media_type');
        const body = parseJson(await readBody(req, MAX_BODY_BYTES));
        if (path === '/v1/quote') {
          const quote = parseQuoteRequest(body);
          c.chainId = quote.chainId;
          this.takeQuoteBudget(); // only a well-formed request spends the process-wide budget
          this.send(c, 200, await this.d.service.quote(quote));
        } else {
          const sweep = parseSweepRequest(body);
          c.chainId = sweep.chainId;
          const ownerBucket = `onion:${sweep.sweep.owner.toLowerCase()}`;
          this.send(
            c,
            200,
            await this.d.service.sweep(sweep, {
              requestId: c.requestId,
              clientKey: clientKey ?? ownerBucket,
              clientGroupKey: clientGroupKey ?? ownerBucket,
            }),
          );
        }
        return;
      }
    }
  }
}
