import { describe, expect, it } from 'vitest';
import { ScanSourceError } from './errors.js';
import { createIndexerSource } from './indexer.js';
import { createRangeSource } from './range.js';
import { CHAIN_HEAD, blockHash, fakeBackend, fakeIndexer, fakeSecond, headOf, inRange, rawAnn, type IndexerTamper } from './testutil.js';
import { setHash } from './validate.js';
import type { HttpTransport } from './types.js';

const codeOf = async (f: () => unknown): Promise<string | undefined> => {
  try {
    await f();
  } catch (e) {
    return e instanceof ScanSourceError ? e.code : 'other';
  }
  return undefined;
};
const mk = (t: IndexerTamper = {}, second = fakeSecond(), extra: Record<string, unknown> = {}) => {
  const tr = fakeIndexer(t);
  return { tr, src: createIndexerSource({ chainId: 31337, baseUrl: 'https://indexer.example.org/api/', transport: tr, secondSource: second, ...extra }) };
};
const REQ = { chainId: 31337, fromBlock: 1200n, toBlock: 1700n } as const;

describe('indexer source', () => {
  it('returns the same announcement set as the range source (hash equality)', async () => {
    const { src } = mk();
    const a = await src.fetch(REQ);
    const b = await createRangeSource({ chainId: 31337, backend: fakeBackend() }).fetch(REQ);
    expect(a.coverage).toEqual(b.coverage);
    expect(setHash(a.announcements)).toBe(setHash(b.announcements));
    expect(a.announcements.length).toBeGreaterThan(3);
    expect(a.head).toEqual({ number: 1999n, hash: blockHash(1999n) });
    expect(src.kind).toBe('indexer');
  });
  it('AT-NP-13: the request URL has only chainId, padded window and pageSize (no key/tag/address)', async () => {
    const { src, tr } = mk();
    await src.fetch(REQ);
    expect(tr.urls).toEqual(['https://indexer.example.org/api/v1/logs?chainId=31337&from=1000&to=1999&pageSize=1000']);
    for (const u of tr.urls) expect(u).toMatch(/^https:\/\/[^?]+\?chainId=\d+&from=\d+&to=\d+&pageSize=\d+$/);
  });
  it('clamps to the second-source head', async () => {
    const { src } = mk({}, fakeSecond(headOf(1500n)));
    const r = await src.fetch(REQ);
    expect(r.coverage).toEqual({ fromBlock: 1000n, toBlock: 1500n });
    expect(r.head.number).toBe(1500n);
    expect(await codeOf(() => mk({}, fakeSecond(headOf(500n))).src.fetch(REQ))).toBe('OUT_OF_RANGE');
  });
  it('AT-NP-15: forked indexer (different hashes from block 1500) is rejected', async () => {
    expect(await codeOf(() => mk({ forkFrom: 1500n }).src.fetch(REQ))).toBe('HEAD_MISMATCH');
  });
  it('fork only in the middle with intact ends is caught via announcement-block cross-check', async () => {
    const tr: HttpTransport = {
      request: async (r) => {
        const res = await fakeIndexer().request(r);
        const j = JSON.parse(new TextDecoder().decode(res.body)) as { announcements: { blockNumber: string; blockHash: string }[]; headers: { number: string; hash: string; parentHash: string }[] };
        // rewrite block 1500 hash consistently in headers and announcements (parent of 1501 follows)
        const fake = `0x${'ee'.repeat(32)}`;
        for (const h of j.headers) {
          if (h.number === '1500') h.hash = fake;
          if (h.number === '1501') h.parentHash = fake;
        }
        for (const a of j.announcements) if (a.blockNumber === '1500') a.blockHash = fake;
        return { status: 200, body: new TextEncoder().encode(JSON.stringify(j)) };
      },
    };
    const src = createIndexerSource({ chainId: 31337, baseUrl: 'https://i.example.org', transport: tr, secondSource: fakeSecond() });
    expect(await codeOf(() => src.fetch(REQ))).toBe('HEAD_MISMATCH');
  });
  it('gap, broken parent chain, withheld tail are continuity errors', async () => {
    expect(await codeOf(() => mk({ dropHeaderAt: 1300n }).src.fetch(REQ))).toBe('CONTINUITY');
    expect(await codeOf(() => mk({ breakParentAt: 1300n }).src.fetch(REQ))).toBe('CONTINUITY');
    expect(await codeOf(() => mk({ truncateTail: 10 }).src.fetch(REQ))).toBe('CONTINUITY');
  });
  it('announcement whose blockHash is not in the headers is dropped, not trusted', async () => {
    const { src } = mk({ extraRaw: [{ ...rawAnn(1300, 0), blockHash: `0x${'11'.repeat(32)}` }, { junk: 1 }] });
    const r = await src.fetch(REQ);
    expect(r.skipped).toBe(2);
    expect(r.announcements.every((a) => a.blockHash === blockHash(a.blockNumber))).toBe(true);
  });
  it('malformed bodies are BAD_RESPONSE', async () => {
    for (const rawBody of ['not json', 'null', '[]', '{"headers":[]}', '{"headers":[{"number":"1"}],"announcements":[]}', '{"headers":5,"announcements":[]}', JSON.stringify({ headers: [{ number: '1000', hash: blockHash(1000n), parentHash: blockHash(999n) }], announcements: 'x' }), '{"headers":[null],"announcements":[]}']) {
      expect(await codeOf(() => mk({ rawBody }).src.fetch(REQ)), rawBody).toBe('BAD_RESPONSE');
    }
  });
  it('transport failures have fixed text with no URL; non-200 is TRANSPORT', async () => {
    const boom: HttpTransport = { request: () => Promise.reject(new Error('failed https://indexer.example.org/secret')) };
    const src = createIndexerSource({ chainId: 31337, baseUrl: 'https://indexer.example.org', transport: boom, secondSource: fakeSecond() });
    try {
      await src.fetch(REQ);
      expect.unreachable();
    } catch (e) {
      expect((e as ScanSourceError).code).toBe('TRANSPORT');
      expect((e as Error).message).not.toContain('indexer.example.org');
    }
    expect(await codeOf(() => mk({ status: 503 }).src.fetch(REQ))).toBe('TRANSPORT');
  });
  it('too many cross-check blocks is TRUNCATED', async () => {
    expect(await codeOf(() => mk({}, fakeSecond(), { maxCrossChecks: 2 }).src.fetch({ chainId: 31337, fromBlock: 0n, toBlock: CHAIN_HEAD }))).toBe('TRUNCATED');
  });
  it('guards and options', async () => {
    const tr = fakeIndexer();
    expect(() => createIndexerSource({ chainId: 1, baseUrl: 'https://i.example.org', transport: tr, secondSource: fakeSecond() })).toThrow(/testnet/);
    expect(() => createIndexerSource({ chainId: 31337, baseUrl: 'nope', transport: tr, secondSource: fakeSecond() })).toThrow(ScanSourceError);
    expect(() => createIndexerSource({ chainId: 31337, baseUrl: 'ftp://i.example.org', transport: tr, secondSource: fakeSecond() })).toThrow(ScanSourceError);
    expect(() => createIndexerSource({ chainId: 31337, baseUrl: 'https://i.example.org', transport: tr, secondSource: fakeSecond(), pageSize: 0 })).toThrow(ScanSourceError);
    const { src } = mk();
    expect(await codeOf(() => src.fetch({ ...REQ, chainId: 1 }))).toBe('TESTNET_ONLY');
    expect(await codeOf(() => src.fetch({ ...REQ, chainId: 84532 }))).toBe('INVALID_ARGUMENT');
  });
});

const PAGE1 = 'https://indexer.example.org/api/v1/logs?chainId=31337&from=1000&to=1999&pageSize=1000';

type Doc = Record<string, unknown> & { headers: { number: string; hash: string; parentHash: string }[]; announcements: { blockNumber: string; logIndex: number }[]; next: unknown };
const decode = (b: Uint8Array): Doc => JSON.parse(new TextDecoder().decode(b)) as Doc;

/**
 * The fake indexer cut into pages that start at `from` and at each of `cuts`. `edit` changes one page (0-based) before it
 * is sent; `tamper(page)` picks the fake chain that page is read from.
 */
function paged(cuts: readonly number[], edit: (d: Doc, page: number) => void = () => undefined, tamper: (page: number) => IndexerTamper = () => ({})) {
  const urls: string[] = [];
  const sizes: number[] = [];
  const caps: number[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const request: HttpTransport['request'] = async (r) => {
    const page = urls.length;
    urls.push(r.url);
    caps.push(r.maxBytes);
    signals.push(r.signal);
    const full = decode((await fakeIndexer(tamper(page)).request(r)).body);
    const q = new URL(r.url).searchParams;
    const start = Number(q.get('cursor') ?? q.get('from'));
    const next = cuts.find((c) => c > start);
    const inPage = (n: string): boolean => Number(n) >= start && (next === undefined || Number(n) < next);
    const d: Doc = {
      ...full,
      version: 1,
      chainId: 31337,
      announcer: `0x${'55'.repeat(20)}`,
      headers: full.headers.filter((h) => inPage(h.number)),
      announcements: full.announcements.filter((a) => inPage(a.blockNumber)),
      next: next === undefined ? null : String(next),
    };
    edit(d, page);
    const body = new TextEncoder().encode(JSON.stringify(d));
    sizes.push(body.byteLength);
    return { status: 200, body };
  };
  return { urls, sizes, caps, signals, request };
}
const over = (transport: HttpTransport, extra: Record<string, unknown> = {}, second = fakeSecond()) =>
  createIndexerSource({ chainId: 31337, baseUrl: 'https://indexer.example.org/api/', transport, secondSource: second, ...extra });
const everyBlock = Array.from({ length: 999 }, (_, i) => 1001 + i);

describe('indexer source: continuation pages', () => {
  it('follows next and returns the same result as one page', async () => {
    const tr = paged([1300, 1501]);
    const r = await over(tr).fetch(REQ);
    expect(tr.urls).toEqual([PAGE1, `${PAGE1}&cursor=1300`, `${PAGE1}&cursor=1501`]);
    expect(r).toEqual(await mk().src.fetch(REQ));
  });
  it.each([null, undefined])('headers cut short with next %s are a continuity error', async (value) => {
    const tr = paged([1300], (d) => {
      d.next = value;
    });
    expect(await codeOf(() => over(tr).fetch(REQ))).toBe('CONTINUITY');
    expect(tr.urls).toHaveLength(1);
  });
  it.each(['1000', '999', '2000', '01300', '+1300', '0x514', '', 1300, {}])('does not follow next %s', async (value) => {
    const tr = paged([1300], (d) => {
      d.next = value;
    });
    expect(await codeOf(() => over(tr).fetch(REQ))).toBe('CONTINUITY');
    expect(tr.urls).toHaveLength(1);
  });
  it('stops at a next that does not move past the page it came with', async () => {
    const tr = paged([1300, 1501], (d, page) => {
      if (page === 1) d.next = '1300';
    });
    expect(await codeOf(() => over(tr).fetch(REQ))).toBe('CONTINUITY');
    expect(tr.urls).toHaveLength(2);
  });
  it('does not follow next beyond the second-source head', async () => {
    const tr = paged([1501]);
    const r = await over(tr, {}, fakeSecond(headOf(1500n))).fetch(REQ);
    expect(r.coverage.toBlock).toBe(1500n);
    expect(tr.urls).toEqual([PAGE1]);
  });
  it('a fork between pages is a continuity error', async () => {
    const tr = paged([1400], undefined, (page) => (page === 0 ? {} : { forkFrom: 1399n }));
    expect(await codeOf(() => over(tr).fetch(REQ))).toBe('CONTINUITY');
    expect(tr.urls).toHaveLength(2);
  });
  it.each([
    ['chain id', 'chainId', 84532],
    ['announcer', 'announcer', `0x${'66'.repeat(20)}`],
    ['version', 'version', 2],
    ['head at one height', 'head', { number: '1999', hash: `0x${'99'.repeat(32)}` }],
    ['head moving back', 'head', { number: '1998', hash: blockHash(1998n) }],
    ['missing head', 'head', undefined],
    ['unreadable head', 'head', { number: 2001, hash: 'x' }],
  ])('pages that disagree on the %s are a continuity error', async (_name, field, value) => {
    const tr = paged([1400], (d, page) => {
      if (page === 1) d[field] = value;
    });
    expect(await codeOf(() => over(tr).fetch(REQ))).toBe('CONTINUITY');
  });
  it('the head may advance between pages', async () => {
    const tr = paged([1400], (d, page) => {
      if (page === 1) d['head'] = { number: '2001', hash: blockHash(2001n) };
    });
    expect((await over(tr).fetch(REQ)).coverage.toBlock).toBe(1999n);
  });
  it('compares each page with the one before it, not with the first', async () => {
    const heads = [2999n, 3005n, 3001n];
    const tr = paged([1300, 1501], (d, page) => {
      d['head'] = { number: String(heads[page]), hash: blockHash(heads[page] as bigint) };
    });
    expect(await codeOf(() => over(tr).fetch(REQ))).toBe('CONTINUITY');
    expect(tr.urls).toHaveLength(3);
  });
  it('accepts pages that all come without a head', async () => {
    const tr = paged([1400], (d) => {
      d['head'] = undefined;
    });
    expect((await over(tr).fetch(REQ)).coverage.toBlock).toBe(1999n);
    expect(tr.urls).toHaveLength(2);
  });
  it('reads at most 64 pages', async () => {
    const tr = paged(everyBlock);
    expect(await codeOf(() => over(tr).fetch(REQ))).toBe('TRUNCATED');
    expect(tr.urls).toHaveLength(64);
    const last = paged(everyBlock.slice(0, 63));
    const r = await over(last).fetch(REQ);
    expect(last.urls).toHaveLength(64);
    expect(r.coverage.toBlock).toBe(1999n);
  });
  it('maxBytes is the budget for all pages together', async () => {
    const probe = paged([1300]);
    await over(probe).fetch(REQ);
    const [a, b] = probe.sizes as [number, number];
    const exact = paged([1300]);
    await over(exact, { maxBytes: a + b }).fetch(REQ);
    expect(exact.caps).toEqual([a + b, b]);
    const short = paged([1300]);
    expect(await codeOf(() => over(short, { maxBytes: a + b - 1 }).fetch(REQ))).toBe('BAD_RESPONSE');
    const spent = paged([1300]);
    expect(await codeOf(() => over(spent, { maxBytes: a }).fetch(REQ))).toBe('BAD_RESPONSE');
    expect(spent.urls).toHaveLength(1);
  });
  it('every request gets the signal, and an abort between pages sends no further request', async () => {
    const live = new AbortController();
    const all = paged([1300, 1501]);
    await over(all).fetch(REQ, live.signal);
    expect(all.signals).toEqual([live.signal, live.signal, live.signal]);
    const stop = new AbortController();
    const tr = paged([1300, 1501], () => stop.abort());
    expect(await codeOf(() => over(tr).fetch(REQ, stop.signal))).toBe('TRANSPORT');
    expect(tr.urls).toHaveLength(1);
  });
  it('a record repeated on a later page is returned once', async () => {
    const tr = paged([1300], (d, page) => {
      if (page === 1) d.announcements.push(...(inRange(1000n, 1299n) as Doc['announcements']).map((a) => ({ ...a, blockHash: blockHash(BigInt(a.blockNumber)) })));
    });
    const r = await over(tr).fetch(REQ);
    const one = await mk().src.fetch(REQ);
    expect(r.announcements).toEqual(one.announcements);
    expect(r.rejected).toBeUndefined();
    expect(r.skipped).toBe(inRange(1000n, 1299n).length);
  });
});
