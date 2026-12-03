import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { testConfig } from './harness.testutil.js';
import type { RateLimiter } from './limiter.js';
import { MAX_BODY_BYTES, RelayerHttpServer } from './server.js';
import type { RelayerService } from './service.js';
import { parseQuoteRequest, parseSweepRequest, type QuoteRequest, type SweepRequest } from './validate.js';
import {
  assertNoPollution,
  assertQuoteInvariants,
  assertSweepInvariants,
  mutatedJson,
  validQuoteBody,
  validSweepBody,
} from './fuzz-r2.testutil.js';

/**
 * Parser fuzz round 2 for the HTTP body path (content type, body size cap, UTF-8 and JSON decoding), driven
 * in-process through the server's request handler with fake request/response objects: no listener, no network.
 */

interface Reply {
  status: number;
  body: string;
  headers: Record<string, string | number>;
}

class FakeRes extends EventEmitter {
  public headersSent = false;
  public statusCode = 0;
  public readonly headers: Record<string, string | number> = {};
  public body = '';
  public setHeader(k: string, v: string | number): void {
    this.headers[k.toLowerCase()] = v;
  }
  public writeHead(status: number, h: Record<string, string | number> = {}): this {
    this.statusCode = status;
    for (const [k, v] of Object.entries(h)) this.headers[k.toLowerCase()] = v;
    this.headersSent = true;
    return this;
  }
  public end(payload?: string): void {
    this.body = payload ?? '';
    this.emit('finish');
  }
}

function fakeReq(method: string, url: string, headers: Record<string, string>, chunks: readonly Buffer[]): IncomingMessage {
  const s = new PassThrough();
  Object.assign(s, { method, url, headers, socket: { remoteAddress: '203.0.113.9' } });
  queueMicrotask(() => {
    for (const c of chunks) s.write(c);
    s.end();
  });
  return s as unknown as IncomingMessage;
}

const allow = { take: () => ({ ok: true as const }) } as unknown as RateLimiter;
const seen: { quote: QuoteRequest[]; sweep: SweepRequest[] } = { quote: [], sweep: [] };
const service = {
  quote: (q: QuoteRequest) => {
    seen.quote.push(q);
    return Promise.resolve({ ok: true });
  },
  sweep: (r: SweepRequest) => {
    seen.sweep.push(r);
    return Promise.resolve({ ok: true });
  },
  health: () => ({ status: 'ok', chains: [] }),
  info: () => ({}),
  shutdown: () => Promise.resolve(),
} as unknown as RelayerService;

const base = testConfig();
const server = new RelayerHttpServer({
  config: { ...base, rateLimit: { ...base.rateLimit, quoteGlobalPerMinute: 6e9, quoteGlobalBurst: 1e9 } },
  service,
  ipLimiter: allow,
  quoteGroupLimiter: allow,
});
const handle = (server as unknown as { handle(req: IncomingMessage, res: ServerResponse): Promise<void> }).handle.bind(server);

async function send(path: string, headers: Record<string, string>, chunks: readonly Buffer[]): Promise<Reply> {
  const res = new FakeRes();
  const t0 = performance.now();
  await handle(fakeReq('POST', path, headers, chunks), res as unknown as ServerResponse);
  expect(performance.now() - t0).toBeLessThan(250);
  return { status: res.statusCode, body: res.body, headers: res.headers };
}

function split(buf: Buffer, cuts: readonly number[]): Buffer[] {
  const pts = [...new Set(cuts.map((c) => c % (buf.length + 1)))].sort((a, b) => a - b);
  const out: Buffer[] = [];
  let prev = 0;
  for (const p of pts) {
    out.push(buf.subarray(prev, p));
    prev = p;
  }
  out.push(buf.subarray(prev));
  return out.filter((b) => b.length > 0);
}

const ALLOWED_ERRORS = new Set(['unsupported_media_type', 'body_too_large', 'invalid_json', 'invalid_body']);

/** Strictly reproduces the documented decoding: fatal UTF-8 (BOM stripped as TextDecoder does), then JSON.parse. */
function referenceDecode(buf: Buffer): { ok: true; v: unknown } | { ok: false } {
  try {
    return { ok: true, v: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf)) as unknown };
  } catch {
    return { ok: false };
  }
}

const contentType = fc.oneof(
  fc.constantFrom(
    'application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON;CHARSET=UTF-8', 'application/json ; charset=utf-8',
    'application/json; charset=latin1', 'application/json; charset=utf-16', 'text/plain', 'application/json\u0000',
    'application/jsonp', ' application/json', 'application/json;', 'application/x-www-form-urlencoded', '',
    'application/json; charset=utf-8; boundary=x', 'multipart/form-data', 'application/ld+json',
  ),
  fc.string({ maxLength: 40 }),
);
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;

const bodyBytes = fc.oneof(
  mutatedJson(validQuoteBody()).map((t) => Buffer.from(t, 'utf8')),
  mutatedJson(validSweepBody(true)).map((t) => Buffer.from(t, 'utf8')),
  fc.uint8Array({ maxLength: 300 }).map((b) => Buffer.from(b)),
  fc.constantFrom(
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(validQuoteBody()))]),
    Buffer.from(JSON.stringify(validQuoteBody()), 'utf16le'),
    Buffer.concat([Buffer.from(JSON.stringify(validQuoteBody()).slice(0, -1)), Buffer.from([0xc0, 0xaf]), Buffer.from('}')]),
    Buffer.from(`${JSON.stringify(validQuoteBody())}${' '.repeat(MAX_BODY_BYTES)}`),
    Buffer.from(`{"a":"${'x'.repeat(MAX_BODY_BYTES - 8)}"}`),
    Buffer.from(`${'['.repeat(MAX_BODY_BYTES / 2 - 1)}${']'.repeat(MAX_BODY_BYTES / 2 - 1)}`),
    Buffer.from('{"__proto__":{"polluted":1},"chainId":1}'),
    Buffer.alloc(0),
  ),
);

describe('HTTP body handling fuzz r2 (in-process, no listener)', () => {
  it('the valid fixtures pass through the handler', async () => {
    const q = await send('/v1/quote', { 'content-type': 'application/json' }, [Buffer.from(JSON.stringify(validQuoteBody()))]);
    expect(q.status).toBe(200);
    const s = await send('/v1/sweep', { 'content-type': 'application/json' }, [Buffer.from(JSON.stringify(validSweepBody()))]);
    expect(s.status).toBe(200);
  });

  it('every body is a 200 for a fully valid request or a typed 4xx, never a 500, and the cap holds', async () => {
    const statuses = new Set<number>();
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('/v1/quote', '/v1/sweep'),
        contentType,
        bodyBytes,
        fc.array(fc.nat({ max: 20_000 }), { maxLength: 6 }),
        fc.option(fc.constantFrom('honest', 'under', 'over', 'huge'), { nil: undefined }),
        async (path, ct, body, cuts, cl) => {
          seen.quote.length = 0;
          seen.sweep.length = 0;
          const headers: Record<string, string> = { 'content-type': ct };
          if (cl === 'honest') headers['content-length'] = String(body.length);
          if (cl === 'under') headers['content-length'] = String(Math.max(0, body.length - 1));
          if (cl === 'over') headers['content-length'] = String(body.length + 1);
          if (cl === 'huge') headers['content-length'] = String(MAX_BODY_BYTES + 1);
          const r = await send(path, headers, split(body, cuts));
          statuses.add(r.status);
          const parsed = JSON.parse(r.body) as { error?: { code?: unknown } };
          if (r.status === 200) {
            // only a JSON content type, a body within the cap and a request the validator accepts get through
            expect(JSON_TYPE.test(ct)).toBe(true);
            expect(body.length).toBeLessThanOrEqual(MAX_BODY_BYTES);
            expect(cl).not.toBe('huge');
            const ref = referenceDecode(body);
            expect(ref.ok).toBe(true);
            if (path === '/v1/quote') {
              expect(seen.quote).toHaveLength(1);
              assertQuoteInvariants(seen.quote[0] as QuoteRequest);
              expect(seen.quote[0]).toEqual(parseQuoteRequest((ref as { v: unknown }).v));
            } else {
              expect(seen.sweep).toHaveLength(1);
              assertSweepInvariants(seen.sweep[0] as SweepRequest);
              expect(seen.sweep[0]).toEqual(parseSweepRequest((ref as { v: unknown }).v));
            }
          } else {
            expect(r.status).not.toBe(500);
            expect([400, 413, 415]).toContain(r.status);
            const code = parsed.error?.code;
            expect(typeof code).toBe('string');
            expect(ALLOWED_ERRORS.has(code as string) || /^invalid_[A-Za-z]+$/.test(code as string)).toBe(true);
            expect(Object.keys(parsed)).toEqual(['error']);
            if (!JSON_TYPE.test(ct)) expect(r.status).toBe(415);
            else if (body.length > MAX_BODY_BYTES || cl === 'huge') expect(r.status).toBe(413);
            expect(seen.quote.length + seen.sweep.length).toBe(0);
          }
          assertNoPollution();
        },
      ),
      { seed: 0x51a7e10, numRuns: 1500 },
    );
    // the generator is not vacuous: every outcome class was reached
    expect([...statuses].sort()).toEqual([200, 400, 413, 415]);
  });
});
